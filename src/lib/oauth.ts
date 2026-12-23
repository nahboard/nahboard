import type { AuthProviderKind, RuntimeEnv } from "../types.ts";
import { sessionCookieName } from "./auth.ts";
import { generateToken, newId, sha256Hex, slugify } from "./crypto.ts";
import type { DbClient } from "./db.ts";
import { logEvent } from "./log.ts";
import { getOrgPlan, insertMember, isReservedOrgSlug, recordAuditLog } from "./plans.ts";

export interface OAuthUserInput {
	provider: AuthProviderKind;
	providerUserId: string;
	email: string;
	emailVerified: boolean;
	username: string;
	displayName: string;
	avatarUrl?: string;
	accountCreatedAt?: string | null;
	githubOrgs?: string[];
}

export interface ProvisionedUserResult {
	user: {
		id: string;
		handle: string;
		displayName: string;
		isNew: boolean;
	};
	defaultOrgSlug: string;
	joinedOrgs: string[];
}

const USER_CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";

export function formatUserCode(): string {
	const bytes = new Uint8Array(8);
	crypto.getRandomValues(bytes);
	let raw = "";
	for (let i = 0; i < 8; i += 1) {
		raw += USER_CODE_ALPHABET[bytes[i] % USER_CODE_ALPHABET.length];
	}
	return `${raw.slice(0, 4)}-${raw.slice(4, 8)}`;
}

export async function createWebSessionCookie(
	db: DbClient,
	userId: string,
	requestUrl: string,
): Promise<{ cookie: string; sessionId: string; expiresAt: string }> {
	const rawToken = generateToken("ses");
	const tokenHash = await sha256Hex(rawToken);
	const sessionId = newId("ses");
	const now = new Date();
	const maxAgeSec = 30 * 24 * 60 * 60;
	const expiresAt = new Date(now.getTime() + maxAgeSec * 1000).toISOString();

	await db
		.prepare(
			`INSERT INTO web_sessions (id, user_id, token_hash, expires_at, created_at, revoked_at)
			VALUES (?, ?, ?, ?, ?, NULL)`,
		)
		.bind(sessionId, userId, tokenHash, expiresAt, now.toISOString())
		.run();

	const isHttps = requestUrl.startsWith("https://");
	const parts = [
		`${sessionCookieName(requestUrl)}=${encodeURIComponent(rawToken)}`,
		"Path=/",
		"HttpOnly",
		"SameSite=Lax",
		`Max-Age=${maxAgeSec}`,
	];
	if (isHttps) parts.push("Secure");

	return { cookie: parts.join("; "), sessionId, expiresAt };
}

export function clearWebSessionCookie(requestUrl: string): string {
	const isHttps = requestUrl.startsWith("https://");
	const parts = [
		`${sessionCookieName(requestUrl)}=`,
		"Path=/",
		"HttpOnly",
		"SameSite=Lax",
		"Max-Age=0",
	];
	if (isHttps) parts.push("Secure");
	return parts.join("; ");
}

async function allocateUniqueHandle(db: DbClient, rawBase: string): Promise<string> {
	let base = slugify(rawBase).slice(0, 28);
	if (!base || base.length < 2) base = "dev";
	for (let i = 0; i < 20; i += 1) {
		const candidate = i === 0 ? base : `${base}-${Math.random().toString(36).slice(2, 6)}`;
		const existing = await db
			.prepare("SELECT id FROM users WHERE handle = ?")
			.bind(candidate)
			.first<{ id: string }>();
		if (!existing) return candidate;
	}
	return `dev-${newId("u").slice(4, 10).toLowerCase()}`;
}

async function allocateUniqueOrgSlug(db: DbClient, rawBase: string): Promise<string> {
	let base = slugify(rawBase).slice(0, 32);
	if (!base || base.length < 2 || isReservedOrgSlug(base)) {
		base = `${base || "my"}-board`;
	}
	for (let i = 0; i < 20; i += 1) {
		const candidate = i === 0 ? base : `${base}-${Math.random().toString(36).slice(2, 6)}`;
		if (isReservedOrgSlug(candidate)) continue;
		const existing = await db
			.prepare("SELECT id FROM organizations WHERE slug = ?")
			.bind(candidate)
			.first<{ id: string }>();
		if (!existing) return candidate;
	}
	return `org-${newId("o").slice(4, 10).toLowerCase()}`;
}

async function autoJoinMatchingOrgs(
	db: DbClient,
	env: Partial<RuntimeEnv>,
	userId: string,
	input: OAuthUserInput,
): Promise<string[]> {
	const joined: string[] = [];
	const candidates = new Map<string, { id: string; slug: string; via: string }>();

	const githubOrgs = (input.githubOrgs ?? []).map((o) => o.trim().toLowerCase()).filter(Boolean);
	if (githubOrgs.length > 0) {
		const placeholders = githubOrgs.map(() => "?").join(", ");
		const rows = await db
			.prepare(
				`SELECT id, slug, github_org_login FROM organizations WHERE LOWER(github_org_login) IN (${placeholders})`,
			)
			.bind(...githubOrgs)
			.all<{ id: string; slug: string; github_org_login: string }>();
		for (const row of rows.results ?? []) {
			candidates.set(row.id, {
				id: row.id,
				slug: row.slug,
				via: `github_org:${row.github_org_login}`,
			});
		}
	}

	const normalizedEmail = input.emailVerified ? input.email.trim().toLowerCase() : "";
	if (input.emailVerified && normalizedEmail.includes("@")) {
		const domain = normalizedEmail.split("@")[1] ?? "";
		if (domain) {
			const rows = await db
				.prepare(
					"SELECT id, slug, allowed_email_domain FROM organizations WHERE LOWER(allowed_email_domain) = ?",
				)
				.bind(domain)
				.all<{ id: string; slug: string; allowed_email_domain: string }>();
			for (const row of rows.results ?? []) {
				if (!candidates.has(row.id)) {
					candidates.set(row.id, {
						id: row.id,
						slug: row.slug,
						via: `email_domain:${row.allowed_email_domain}`,
					});
				}
			}
		}
	}

	const now = new Date().toISOString();
	for (const org of candidates.values()) {
		const existing = await db
			.prepare("SELECT role FROM org_members WHERE org_id = ? AND user_id = ?")
			.bind(org.id, userId)
			.first<{ role: string }>();
		if (existing) continue;

		const plan = await getOrgPlan(db, env, org.id);
		if (!plan.limits.features.githubOrgSync) continue;
		if (!(await insertMember(db, org.id, userId, now, plan.limits.maxHumans))) continue;
		await recordAuditLog(db, {
			orgId: org.id,
			actorUserId: userId,
			action: "member.auto_joined",
			targetType: "user",
			targetId: userId,
			detail: { via: org.via },
		});
		joined.push(org.slug);
	}

	return joined;
}

export async function provisionOAuthUser(
	db: DbClient,
	env: Partial<RuntimeEnv>,
	input: OAuthUserInput,
): Promise<ProvisionedUserResult> {
	const now = new Date().toISOString();
	const normalizedEmail = input.emailVerified ? input.email.trim().toLowerCase() : "";

	const existingIdentity = await db
		.prepare(
			"SELECT id, user_id FROM auth_identities WHERE provider = ? AND provider_user_id = ? LIMIT 1",
		)
		.bind(input.provider, input.providerUserId)
		.first<{ id: string; user_id: string }>();

	let userId = existingIdentity?.user_id ?? null;
	let isNew = false;

	if (!userId && input.emailVerified && normalizedEmail) {
		const byEmail = await db
			.prepare("SELECT user_id FROM auth_identities WHERE email = ? AND email_verified=1 LIMIT 1")
			.bind(normalizedEmail)
			.first<{ user_id: string }>();
		if (byEmail) {
			userId = byEmail.user_id;
		}
	}

	let handle = "";
	let displayName = "";

	if (userId) {
		const userRow = await db
			.prepare("SELECT id, handle, display_name FROM users WHERE id = ? LIMIT 1")
			.bind(userId)
			.first<{ id: string; handle: string; display_name: string }>();
		if (!userRow) {
			userId = null;
		} else {
			handle = userRow.handle;
			displayName = userRow.display_name;
		}
	}

	if (!userId) {
		isNew = true;
		userId = newId("usr");
		const baseHandle = input.username || normalizedEmail.split("@")[0] || "dev";
		handle = await allocateUniqueHandle(db, baseHandle);
		displayName = (input.displayName || handle).trim();

		// Auto-provision a Personal Org so new users immediately have a working board.
		const personalSlug = await allocateUniqueOrgSlug(db, handle);
		const orgId = newId("org");
		const generalChannelId = newId("chn");

		await db.batch([
			db
				.prepare("INSERT INTO users (id, handle, display_name, created_at) VALUES (?, ?, ?, ?)")
				.bind(userId, handle, displayName, now),
			db
				.prepare(
					`INSERT INTO organizations (id, owner_user_id, slug, name, description, storage_uri, drive_url, created_at)
					VALUES (?, ?, ?, ?, 'Personal workspace', '', '', ?)`,
				)
				.bind(orgId, userId, personalSlug, `${displayName}'s Board`, now),
			db
				.prepare(
					"INSERT INTO org_members (org_id, user_id, role, joined_at) VALUES (?, ?, 'owner', ?)",
				)
				.bind(orgId, userId, now),
			db
				.prepare(
					`INSERT INTO org_subscriptions (org_id, plan_tier, status, extra_blob_gb, created_at, updated_at)
					VALUES (?, 'free', 'active', 0, ?, ?)`,
				)
				.bind(orgId, now, now),
			db
				.prepare(
					`INSERT INTO channels (id, org_id, workspace_id, slug, name, description, created_at)
					VALUES (?, ?, NULL, 'general', 'general', 'Org-wide cross-project discussion', ?)`,
				)
				.bind(generalChannelId, orgId, now),
		]);

		await recordAuditLog(db, {
			orgId,
			actorUserId: userId,
			action: "org.created",
			targetType: "org",
			targetId: orgId,
			detail: { slug: personalSlug, autoProvisioned: true, provider: input.provider },
		});
	}

	if (existingIdentity) {
		await db
			.prepare(
				`UPDATE auth_identities
				SET email = ?, email_verified=?, provider_username = ?, avatar_url = ?, updated_at = ?
				WHERE id = ?`,
			)
			.bind(
				normalizedEmail,
				Number(input.emailVerified),
				input.username || "",
				input.avatarUrl || "",
				now,
				existingIdentity.id,
			)
			.run();
	} else {
		await db
			.prepare(
				`INSERT INTO auth_identities
					(id, user_id, provider, provider_user_id, email, email_verified, provider_username, avatar_url, account_created_at, created_at, updated_at)
				VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
				ON CONFLICT(provider, provider_user_id) DO UPDATE SET
					email = excluded.email,email_verified=excluded.email_verified,
					provider_username = excluded.provider_username,
					avatar_url = excluded.avatar_url,
					updated_at = excluded.updated_at`,
			)
			.bind(
				newId("idn"),
				userId,
				input.provider,
				input.providerUserId,
				normalizedEmail,
				Number(input.emailVerified),
				input.username || "",
				input.avatarUrl || "",
				input.accountCreatedAt ?? null,
				now,
				now,
			)
			.run();
	}

	const joinedOrgs = await autoJoinMatchingOrgs(db, env, userId, input);

	const defaultOrgRow = await db
		.prepare(
			`SELECT o.slug FROM organizations o
			JOIN org_members om ON om.org_id = o.id
			WHERE om.user_id = ?
			ORDER BY om.joined_at ASC
			LIMIT 1`,
		)
		.bind(userId)
		.first<{ slug: string }>();

	logEvent("info", "auth.oauth_provisioned", {
		userId,
		handle,
		provider: input.provider,
		isNew,
		joinedOrgsCount: joinedOrgs.length,
	});

	return {
		user: { id: userId, handle, displayName, isNew },
		defaultOrgSlug: defaultOrgRow?.slug ?? "",
		joinedOrgs,
	};
}

export async function approveDeviceCodeForUser(
	db: DbClient,
	params: { userCode: string; userId: string; defaultOrgSlug: string },
): Promise<boolean> {
	const now = new Date().toISOString();
	const changed = await db
		.prepare(`UPDATE device_auth_codes
        SET status = 'approved', user_id = ?, default_org_slug = ?, approved_at = ?
        WHERE user_code = ? AND status = 'pending' AND expires_at > ?`)
		.bind(params.userId, params.defaultOrgSlug, now, params.userCode, now)
		.run();
	return changed.meta.changes === 1;
}

function hasCloudflareEmailBinding(env: Partial<RuntimeEnv> | undefined): boolean {
	return Boolean(
		env?.EMAIL && typeof env.EMAIL.send === "function" && (env.EMAIL_FROM ?? "").trim(),
	);
}

function parseEmailFrom(raw: string): string | { email: string; name: string } {
	const trimmed = raw.trim();
	const match = /^(.+?)\s*<([^<>@\s]+@[^<>@\s]+)>$/.exec(trimmed);
	if (!match) return trimmed;
	const email = match[2].trim();
	const name = match[1]
		.trim()
		.replace(/^"(.*)"$/, "$1")
		.trim();
	return name ? { name, email } : email;
}

export function getAuthProviderFlags(env: Partial<RuntimeEnv> | undefined) {
	return {
		github: Boolean(
			(env?.GITHUB_CLIENT_ID ?? "").trim() && (env?.GITHUB_CLIENT_SECRET ?? "").trim(),
		),
		google: Boolean(
			(env?.GOOGLE_CLIENT_ID ?? "").trim() && (env?.GOOGLE_CLIENT_SECRET ?? "").trim(),
		),
		magicLink: Boolean(
			env?.APP_BASE_URL?.trim() &&
			(hasCloudflareEmailBinding(env) ||
				env.RESEND_API_KEY?.trim() ||
				env.EMAIL_WEBHOOK_URL?.trim()),
		),
		deviceFlow: true,
	};
}

async function signEmailWebhookHmac(secret: string, body: string): Promise<string> {
	const enc = new TextEncoder();
	const key = await crypto.subtle.importKey(
		"raw",
		enc.encode(secret),
		{ name: "HMAC", hash: "SHA-256" },
		false,
		["sign"],
	);
	const sig = await crypto.subtle.sign("HMAC", key, enc.encode(body));
	const hex = [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, "0")).join("");
	return `sha256=${hex}`;
}

export async function sendMagicLinkEmail(
	env: Partial<RuntimeEnv>,
	params: { email: string; verifyUrl: string },
): Promise<{ sent: boolean; reason?: string }> {
	const emailFrom = (env.EMAIL_FROM ?? "").trim() || "Nahboard <login@nahboard.com>";
	if (env.EMAIL && typeof env.EMAIL.send === "function" && (env.EMAIL_FROM ?? "").trim()) {
		try {
			await env.EMAIL.send({
				from: parseEmailFrom(emailFrom),
				to: params.email,
				subject: "Sign in to Nahboard",
				text: `Click to sign in to Nahboard (expires in 15 minutes):\n\n${params.verifyUrl}\n`,
				html: `<p>Click below to sign in to <strong>Nahboard</strong> (expires in 15 minutes):</p><p><a href="${params.verifyUrl}">Sign in to Nahboard</a></p>`,
			});
			return { sent: true };
		} catch (err) {
			const code =
				err && typeof err === "object" && "code" in err && typeof err.code === "string"
					? err.code
					: "SEND_FAILED";
			logEvent("warn", "auth.magic_link_cf_email_failed", {
				code,
				message: err instanceof Error ? err.message : String(err),
			});
			return { sent: false, reason: `Cloudflare Email send failed (${code})` };
		}
	}

	const resendKey = (env.RESEND_API_KEY ?? "").trim();
	if (resendKey) {
		const res = await fetch("https://api.resend.com/emails", {
			method: "POST",
			headers: {
				Authorization: `Bearer ${resendKey}`,
				"Content-Type": "application/json",
			},
			body: JSON.stringify({
				from: emailFrom,
				to: [params.email],
				subject: "Sign in to Nahboard",
				text: `Click to sign in to Nahboard (expires in 15 minutes):\n\n${params.verifyUrl}\n`,
				html: `<p>Click below to sign in to <strong>Nahboard</strong> (expires in 15 minutes):</p><p><a href="${params.verifyUrl}">Sign in to Nahboard</a></p>`,
			}),
		});
		return res.ok ? { sent: true } : { sent: false, reason: `Resend HTTP ${res.status}` };
	}

	const webhookUrl = (env.EMAIL_WEBHOOK_URL ?? "").trim();
	if (webhookUrl) {
		const body = JSON.stringify({
			event: "nahboard.magic_link",
			email: params.email,
			verifyUrl: params.verifyUrl,
			timestamp: new Date().toISOString(),
		});
		const headers: Record<string, string> = { "Content-Type": "application/json" };
		const secret = (env.EMAIL_WEBHOOK_SECRET ?? "").trim();
		if (secret) {
			headers["X-Nahboard-Signature"] = await signEmailWebhookHmac(secret, body);
		}
		const res = await fetch(webhookUrl, { method: "POST", headers, body, redirect: "error" });
		return res.ok ? { sent: true } : { sent: false, reason: `Email webhook HTTP ${res.status}` };
	}

	return { sent: false, reason: "Email magic link delivery is not configured on this server" };
}
