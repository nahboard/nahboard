import { Hono } from "hono";
import type { AppBindings } from "../../types.ts";
import {
	authenticateSession,
	extractCookieValue,
	requireAuth,
	requireAccount,
	sessionCookieName,
} from "../../lib/auth.ts";
import { generateToken, newId, sha256Hex } from "../../lib/crypto.ts";
import { logEvent } from "../../lib/log.ts";
import {
	approveDeviceCodeForUser,
	clearWebSessionCookie,
	createWebSessionCookie,
	formatUserCode,
	getAuthProviderFlags,
	provisionOAuthUser,
	sendMagicLinkEmail,
} from "../../lib/oauth.ts";
import { isHostedMode, isHostedSignupsEnabled } from "../../lib/plans.ts";
import { checkAuthIpRateLimit, getClientIp } from "../../lib/ratelimit.ts";
import { getTurnstileSiteKey, verifyTurnstileToken } from "../../lib/turnstile.ts";

export const authRoutes = new Hono<AppBindings>();

function escapeHtml(raw: string): string {
	return raw
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;")
		.replace(/"/g, "&quot;")
		.replace(/'/g, "&#39;");
}

function renderAuthShell(title: string, bodyHtml: string): string {
	return `<!doctype html>
<html lang="en">
<head>
	<meta charset="utf-8" />
	<meta name="viewport" content="width=device-width, initial-scale=1" />
	<title>${escapeHtml(title)} — Nahboard</title>
	<style>
		body { margin: 0; font-family: -apple-system, BlinkMacSystemFont, "Inter", "Segoe UI", sans-serif; background: #fafaf9; color: #171717; display: grid; place-items: center; min-height: 100vh; padding: 24px; }
		.card { width: 100%; max-width: 440px; background: #fff; border: 1px solid #e5e5e4; border-radius: 10px; padding: 24px; box-shadow: 0 1px 2px rgba(0,0,0,0.03); }
		h1 { font-size: 20px; margin: 0 0 8px; letter-spacing: -0.02em; }
		p { color: #525252; font-size: 14px; line-height: 1.5; margin: 0 0 16px; }
		.btn { display: block; width: 100%; text-align: center; text-decoration: none; box-sizing: border-box; padding: 10px 14px; border-radius: 7px; font-weight: 600; font-size: 14px; border: 1px solid #d4d4d4; background: #fff; color: #171717; cursor: pointer; margin-bottom: 10px; }
		.btn.primary { background: #171717; color: #fff; border-color: #171717; }
		.btn:hover { opacity: 0.92; }
		.code-box { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 22px; font-weight: 700; letter-spacing: 0.12em; text-align: center; padding: 12px; background: #f5f5f4; border: 1px solid #e5e5e4; border-radius: 8px; margin: 12px 0 18px; }
		input { width: 100%; box-sizing: border-box; padding: 9px 11px; border-radius: 7px; border: 1px solid #d4d4d4; font-size: 14px; margin-bottom: 10px; }
		.muted { font-size: 12px; color: #737373; }
	</style>
</head>
<body>
	<div class="card">${bodyHtml}</div>
</body>
</html>`;
}

function getBaseUrl(c: { req: { url: string }; env: { APP_BASE_URL?: string } }): string {
	return new URL(c.env.APP_BASE_URL?.trim() || c.req.url).origin;
}

function flowCookie(base: string, name: string) {
	return (base.startsWith("https:") ? "__Host-" : "") + "nahboard_" + name;
}

function bindBrowser(base: string, name: string, value: string) {
	return (
		flowCookie(base, name) +
		"=" +
		value +
		"; Path=/; HttpOnly; SameSite=Lax; Max-Age=900" +
		(base.startsWith("https:") ? "; Secure" : "")
	);
}

export function safeRedirect(raw: string) {
	if (
		!raw.startsWith("/") ||
		raw.includes("\\") ||
		raw.split("").some((ch) => ch.charCodeAt(0) < 32 || ch.charCodeAt(0) === 127) ||
		raw.startsWith("//")
	)
		return "/";
	return raw;
}

authRoutes.use("*", async (c, next) => {
	if (!c.req.path.startsWith("/api/auth/") && !c.req.path.startsWith("/device")) return next();
	if (isHostedMode(c.env) && c.req.path !== "/api/auth/providers") {
		const base = new URL(getBaseUrl(c));
		if (
			base.protocol !== "https:" &&
			!(base.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(base.hostname))
		) {
			return c.json({ error: "Hosted login requires an HTTPS origin" }, 503);
		}
	}
	if (
		isHostedMode(c.env) &&
		!isHostedSignupsEnabled(c.env) &&
		!["/api/auth/logout", "/api/auth/providers"].includes(c.req.path)
	) {
		return c.json({ error: "Signups and logins are temporarily paused" }, 503);
	}
	await next();
});

authRoutes.get("/api/auth/providers", (c) => {
	const hosted = isHostedMode(c.env);
	const signupCodeRequired = Boolean((c.env.SIGNUP_CODE ?? "").trim());
	const flags = getAuthProviderFlags(c.env);
	return c.json({
		hostedMode: hosted,
		signupsEnabled: !hosted || isHostedSignupsEnabled(c.env),
		...flags,
		turnstileSiteKey: getTurnstileSiteKey(c.env),
		openSignup: !hosted && !signupCodeRequired,
		signupCodeRequired,
	});
});

authRoutes.post("/api/auth/logout", async (c) => {
	const cookieVal = extractCookieValue(c.req.header("Cookie"), sessionCookieName(getBaseUrl(c)));
	if (cookieVal) {
		const tokenHash = await sha256Hex(cookieVal);
		await c
			.get("db")
			.prepare("UPDATE web_sessions SET revoked_at = ? WHERE token_hash = ? AND revoked_at IS NULL")
			.bind(new Date().toISOString(), tokenHash)
			.run();
	}
	c.header("Set-Cookie", clearWebSessionCookie(getBaseUrl(c)));
	return c.json({ ok: true });
});

// --- RFC 8628 CLI Device Authorization Flow ---

interface DeviceCodeBody {
	clientName?: string;
}

authRoutes.post("/api/auth/device/code", async (c) => {
	const limit = checkAuthIpRateLimit(c, "device_code", { maxRequests: 15, windowMs: 60_000 });
	if (!limit.allowed) {
		c.header("Retry-After", String(limit.retryAfterSec));
		return c.json(
			{ error: "Too many login attempts. Please try again shortly.", code: "RATE_LIMITED" },
			429,
		);
	}
	const body = await c.req.json<DeviceCodeBody>().catch(() => ({}) as DeviceCodeBody);
	const clientName =
		(typeof body?.clientName === "string" ? body.clientName.trim().slice(0, 80) : "") ||
		"nahboard-cli";
	const db = c.get("db");
	const now = new Date();
	const expiresIn = 600;
	const expiresAt = new Date(now.getTime() + expiresIn * 1000).toISOString();
	await db.batch([
		db.prepare("DELETE FROM device_auth_codes WHERE expires_at<=?").bind(now.toISOString()),
		db.prepare("DELETE FROM oauth_states WHERE expires_at<=?").bind(now.toISOString()),
		db.prepare("DELETE FROM magic_links WHERE expires_at<=?").bind(now.toISOString()),
	]);
	const deviceCode = generateToken("dvc");
	const deviceHash = await sha256Hex(deviceCode);
	let userCode = formatUserCode();

	for (let i = 0; i < 5; i += 1) {
		const existing = await db
			.prepare("SELECT device_code FROM device_auth_codes WHERE user_code = ?")
			.bind(userCode)
			.first<{ device_code: string }>();
		if (!existing) break;
		userCode = formatUserCode();
	}

	await db
		.prepare(
			`INSERT INTO device_auth_codes
				(device_code, user_code, client_name, status, interval_sec, expires_at, created_at)
			VALUES (?, ?, ?, 'pending', 5, ?, ?)`,
		)
		.bind(deviceHash, userCode, clientName, expiresAt, now.toISOString())
		.run();

	const baseUrl = getBaseUrl(c);
	const verificationUri = `${baseUrl}/device`;
	const verificationUriComplete = `${verificationUri}?code=${encodeURIComponent(userCode)}`;

	return c.json(
		{
			deviceCode,
			userCode,
			verificationUri,
			verificationUriComplete,
			expiresIn,
			interval: 5,
		},
		201,
	);
});

authRoutes.post("/api/auth/device/approve", requireAuth, requireAccount, async (c) => {
	const auth = c.get("auth");
	const db = c.get("db");
	const body = await c.req.json<{ userCode?: string }>().catch(() => null);
	const userCode = typeof body?.userCode === "string" ? body.userCode.trim().toUpperCase() : "";
	if (!userCode) return c.json({ error: "userCode is required" }, 400);
	const approved = await approveDeviceCodeForUser(db, {
		userCode,
		userId: auth.userId,
		defaultOrgSlug: await firstOrg(db, auth.userId),
	});
	if (!approved) return c.json({ error: "Device code is expired or already used" }, 410);
	return c.json({ ok: true, userCode, handle: auth.handle });
});

async function firstOrg(db: import("../../lib/db.ts").DbClient, userId: string) {
	const org = await db
		.prepare(`SELECT o.slug FROM organizations o JOIN org_members om ON om.org_id=o.id
        WHERE om.user_id=? ORDER BY om.joined_at ASC LIMIT 1`)
		.bind(userId)
		.first<{ slug: string }>();
	return org?.slug ?? "";
}

interface DeviceTokenBody {
	deviceCode?: string;
}

authRoutes.post("/api/auth/device/token", async (c) => {
	const body = await c.req.json<DeviceTokenBody>().catch(() => ({}) as DeviceTokenBody);
	const deviceCode = typeof body?.deviceCode === "string" ? body.deviceCode.trim() : "";
	if (!deviceCode) {
		return c.json({ error: "deviceCode is required" }, 400);
	}

	const db = c.get("db");
	const deviceHash = await sha256Hex(deviceCode);
	const row = await db
		.prepare(`SELECT d.status,d.user_id,d.default_org_slug,d.expires_at,u.handle,u.display_name
        FROM device_auth_codes d LEFT JOIN users u ON u.id=d.user_id WHERE d.device_code=?`)
		.bind(deviceHash)
		.first<{
			status: string;
			user_id: string | null;
			default_org_slug: string;
			expires_at: string;
			handle: string;
			display_name: string;
		}>();
	if (!row) return c.json({ error: "invalid_grant" }, 404);
	if (!(Date.parse(row.expires_at) > Date.now())) return c.json({ error: "expired_token" }, 410);
	if (row.status === "pending") {
		if (isHostedMode(c.env)) {
			const pollMs = Date.now();
			const accepted = await db
				.prepare(`UPDATE device_auth_codes SET last_poll_ms=?
				WHERE device_code=? AND status='pending' AND last_poll_ms+interval_sec*1000<=?`)
				.bind(pollMs, deviceHash, pollMs)
				.run();
			if (!accepted.meta.changes) {
				c.header("Retry-After", "5");
				return c.json({ error: "slow_down" }, 429);
			}
		}
		return c.json({ error: "authorization_pending" }, 428);
	}
	if (row.status === "denied") return c.json({ error: "access_denied" }, 403);
	if (row.status !== "approved" || !row.user_id) return c.json({ error: "expired_token" }, 410);
	// Mint only during redemption. Both statements run under the same write transaction.
	const token = generateToken("nhb");
	const hash = await sha256Hex(token);
	const now = new Date().toISOString();
	const [issued] = await db.batch([
		db
			.prepare(`INSERT INTO api_tokens (id,user_id,org_id,label,token_hash,created_at)
            SELECT ?,user_id,NULL,client_name,?,? FROM device_auth_codes
            WHERE device_code=? AND status='approved' AND user_id=? AND expires_at>?`)
			.bind(newId("tok"), hash, now, deviceHash, row.user_id, now),
		db
			.prepare(
				"UPDATE device_auth_codes SET status='consumed',api_token_raw='' WHERE device_code=? AND status='approved' AND expires_at>?",
			)
			.bind(deviceHash, now),
	]);
	if (!issued.meta.changes) return c.json({ error: "expired_token" }, 410);
	return c.json({
		token,
		user: { id: row.user_id, handle: row.handle, displayName: row.display_name },
		defaultOrgSlug: row.default_org_slug || null,
	});
});

// Browser verification page for `nahboard login`.
authRoutes.get("/device", async (c) => {
	const db = c.get("db");
	const codeParam = (c.req.query("code") ?? "").trim().toUpperCase();
	const flags = getAuthProviderFlags(c.env);

	const pending = codeParam
		? await db
				.prepare(
					"SELECT client_name FROM device_auth_codes WHERE user_code=? AND status='pending' AND expires_at>?",
				)
				.bind(codeParam, new Date().toISOString())
				.first<{ client_name: string }>()
		: null;
	if (codeParam && !pending) return c.json({ error: "Invalid or expired user code" }, 410);
	const cookieVal = extractCookieValue(c.req.header("Cookie"), sessionCookieName(getBaseUrl(c)));
	const session = cookieVal ? await authenticateSession(db, cookieVal) : null;

	if (session && pending) {
		return c.html(
			renderAuthShell(
				"Approve CLI Login",
				`<h1>Approve Nahboard CLI</h1>
				<p>Signed in as <strong>@${escapeHtml(session.handle)}</strong>. Only approve if you requested access for <strong>${escapeHtml(pending.client_name)}</strong> and this code matches your terminal:</p>
				<div class="code-box">${escapeHtml(codeParam)}</div>
				<form method="POST" action="/device/approve">
					<input type="hidden" name="userCode" value="${escapeHtml(codeParam)}" />
					<button class="btn primary" type="submit">Approve CLI Login</button>
				</form>
				<p class="muted">You can close this tab after approving.</p>`,
			),
		);
	}

	const qs = pending ? `?userCode=${encodeURIComponent(codeParam)}` : "";
	const buttons: string[] = [];
	if (flags.github) {
		buttons.push(
			`<a class="btn primary" href="/api/auth/github/start${qs}">Continue with GitHub</a>`,
		);
	}
	if (flags.google) {
		buttons.push(`<a class="btn" href="/api/auth/google/start${qs}">Continue with Google</a>`);
	}
	const turnstileSiteKey = getTurnstileSiteKey(c.env);
	const magicForm = flags.magicLink
		? `${turnstileSiteKey ? '<script src="https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit" async defer></script>' : ""}
		<form id="mlForm" style="margin-top:12px;">
			<input type="email" name="email" placeholder="you@company.com" required />
			${turnstileSiteKey ? '<div id="mlTurnstile" style="margin-bottom:10px;"></div>' : ""}
			<button class="btn" type="submit">Send Email Magic Link</button>
		</form>
		<p class="muted" id="mlStatus"></p>
		<script>
		(function() {
			const siteKey = ${JSON.stringify(turnstileSiteKey)};
			let widgetId = null;
			let tsToken = "";
			function mountTurnstile() {
				if (!siteKey) return;
				if (!window.turnstile) { setTimeout(mountTurnstile, 150); return; }
				const el = document.getElementById("mlTurnstile");
				if (!el || widgetId !== null) return;
				widgetId = window.turnstile.render(el, {
					sitekey: siteKey,
					action: "magic_link",
					callback: (t) => { tsToken = t; },
					"expired-callback": () => { tsToken = ""; },
					"error-callback": () => { tsToken = ""; },
				});
			}
			mountTurnstile();
			document.getElementById("mlForm").addEventListener("submit", async (e) => {
				e.preventDefault();
				const email = new FormData(e.target).get("email");
				const res = await fetch("/api/auth/magic-link", {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({
						email,
						userCode: ${JSON.stringify(pending ? codeParam : "")},
						turnstileToken: tsToken || undefined,
					}),
				});
				const data = await res.json().catch(() => ({}));
				document.getElementById("mlStatus").textContent = res.ok
					? "Check your inbox for the sign-in link."
					: (data.error || "Could not send link.");
				if (widgetId !== null && window.turnstile) {
					tsToken = "";
					window.turnstile.reset(widgetId);
				}
			});
		})();
		</script>`
		: "";

	return c.html(
		renderAuthShell(
			"Sign in",
			`<h1>Sign in to Nahboard</h1>
			<p>${codeParam ? "Confirm this code matches your terminal and choose a sign-in method." : "Choose a sign-in method to authorize your CLI."}</p>
			${codeParam ? `<div class="code-box">${escapeHtml(codeParam)}</div>` : ""}
			${buttons.join("\n") || '<p class="muted">No OAuth providers configured on this server.</p>'}
			${magicForm}`,
		),
	);
});

authRoutes.post("/device/approve", async (c) => {
	const db = c.get("db");
	const cookieVal = extractCookieValue(c.req.header("Cookie"), sessionCookieName(getBaseUrl(c)));
	const session = cookieVal ? await authenticateSession(db, cookieVal) : null;
	if (!session) {
		return c.redirect("/device", 302);
	}
	const form = await c.req.parseBody();
	const userCode = typeof form.userCode === "string" ? form.userCode.trim().toUpperCase() : "";
	const approved = await approveDeviceCodeForUser(db, {
		userCode,
		userId: session.userId,
		defaultOrgSlug: await firstOrg(db, session.userId),
	});
	if (!approved) return c.json({ error: "Device code is expired or already used" }, 410);
	return c.html(
		renderAuthShell(
			"CLI Approved",
			`<h1>You're signed in</h1>
			<p>Nahboard CLI is authorized as <strong>@${escapeHtml(session.handle)}</strong>. You can return to your terminal and close this tab.</p>`,
		),
	);
});

// --- GitHub OAuth ---

authRoutes.get("/api/auth/github/start", async (c) => {
	const limit = checkAuthIpRateLimit(c, "oauth_github", { maxRequests: 20, windowMs: 60_000 });
	if (!limit.allowed) {
		c.header("Retry-After", String(limit.retryAfterSec));
		return c.json({ error: "Too many sign-in attempts. Please try again shortly." }, 429);
	}
	const clientId = (c.env.GITHUB_CLIENT_ID ?? "").trim();
	if (!clientId || !c.env.GITHUB_CLIENT_SECRET?.trim()) {
		return c.json({ error: "GitHub OAuth is not configured on this server" }, 501);
	}

	const state = generateToken("ost");
	c.header("Set-Cookie", bindBrowser(getBaseUrl(c), "github", state));
	const userCode = (c.req.query("userCode") ?? "").trim().toUpperCase();
	const redirectTo = (c.req.query("redirect") ?? "").trim();
	const now = new Date();
	await c
		.get("db")
		.prepare("DELETE FROM oauth_states WHERE expires_at<=?")
		.bind(now.toISOString())
		.run();
	const expiresAt = new Date(now.getTime() + 10 * 60 * 1000).toISOString();

	await c
		.get("db")
		.prepare(
			"INSERT INTO oauth_states (state, provider, redirect_to, device_code, expires_at, created_at) VALUES (?, 'github', ?, ?, ?, ?)",
		)
		.bind(await sha256Hex(state), safeRedirect(redirectTo), userCode, expiresAt, now.toISOString())
		.run();

	const oauthBase =
		(c.env.GITHUB_OAUTH_BASE_URL ?? "").trim().replace(/\/+$/, "") || "https://github.com";
	const callbackUrl = `${getBaseUrl(c)}/api/auth/github/callback`;
	const params = new URLSearchParams({
		client_id: clientId,
		redirect_uri: callbackUrl,
		scope: "read:user user:email read:org",
		state,
	});
	return c.redirect(`${oauthBase}/login/oauth/authorize?${params.toString()}`, 302);
});

authRoutes.get("/api/auth/github/callback", async (c) => {
	const code = (c.req.query("code") ?? "").trim();
	const state = (c.req.query("state") ?? "").trim();
	if (!code || !state) {
		return c.json({ error: "Missing OAuth code or state" }, 400);
	}

	const db = c.get("db");
	if (extractCookieValue(c.req.header("Cookie"), flowCookie(getBaseUrl(c), "github")) !== state)
		return c.json({ error: "Invalid OAuth state" }, 400);
	const stateRow = await db
		.prepare(
			"DELETE FROM oauth_states WHERE state=? AND provider='github' AND expires_at>? RETURNING redirect_to,device_code",
		)
		.bind(await sha256Hex(state), new Date().toISOString())
		.first<{ redirect_to: string; device_code: string }>();
	if (!stateRow) return c.json({ error: "Invalid or expired OAuth state" }, 400);
	const clientId = (c.env.GITHUB_CLIENT_ID ?? "").trim();
	const clientSecret = (c.env.GITHUB_CLIENT_SECRET ?? "").trim();
	const oauthBase =
		(c.env.GITHUB_OAUTH_BASE_URL ?? "").trim().replace(/\/+$/, "") || "https://github.com";
	const apiBase =
		(c.env.GITHUB_API_BASE_URL ?? "").trim().replace(/\/+$/, "") || "https://api.github.com";

	const tokenRes = await fetch(`${oauthBase}/login/oauth/access_token`, {
		method: "POST",
		redirect: "error",
		headers: {
			Accept: "application/json",
			"Content-Type": "application/json",
		},
		body: JSON.stringify({
			client_id: clientId,
			client_secret: clientSecret,
			code,
			redirect_uri: `${getBaseUrl(c)}/api/auth/github/callback`,
		}),
	});
	const tokenData = (await tokenRes.json().catch(() => ({}))) as { access_token?: string };
	if (!tokenRes.ok || !tokenData.access_token) {
		return c.json({ error: "GitHub OAuth token exchange failed" }, 401);
	}

	const ghHeaders = {
		Authorization: `Bearer ${tokenData.access_token}`,
		Accept: "application/vnd.github+json",
		"User-Agent": "nahboard",
	};

	const [userRes, emailsRes, orgsRes] = await Promise.all([
		fetch(`${apiBase}/user`, { headers: ghHeaders }),
		fetch(`${apiBase}/user/emails`, { headers: ghHeaders }).catch(() => null),
		fetch(`${apiBase}/user/orgs`, { headers: ghHeaders }).catch(() => null),
	]);
	if (!userRes.ok) {
		return c.json({ error: "Failed to fetch GitHub user profile" }, 401);
	}
	const ghUser = (await userRes.json()) as {
		id: number;
		login: string;
		name?: string;
		email?: string | null;
		avatar_url?: string;
		created_at?: string;
	};

	if (!Number.isSafeInteger(ghUser.id) || ghUser.id <= 0 || !ghUser.login)
		return c.json({ error: "Invalid GitHub user" }, 401);
	let email = "";
	let emailVerified = false;
	if (emailsRes?.ok) {
		const emails = (await emailsRes.json().catch(() => [])) as Array<{
			email: string;
			primary?: boolean;
			verified?: boolean;
		}>;
		const primary = emails.find((e) => e.primary && e.verified) ?? emails.find((e) => e.verified);
		if (primary) {
			email = primary.email;
			emailVerified = true;
		}
	}

	const githubOrgs: string[] = [];
	if (orgsRes?.ok) {
		const orgs = (await orgsRes.json().catch(() => [])) as Array<{ login?: string }>;
		for (const o of orgs) {
			if (o.login) githubOrgs.push(o.login);
		}
	}

	const provisioned = await provisionOAuthUser(db, c.env, {
		provider: "github",
		providerUserId: String(ghUser.id),
		email,
		emailVerified,
		username: ghUser.login,
		displayName: ghUser.name || ghUser.login,
		avatarUrl: ghUser.avatar_url,
		accountCreatedAt: ghUser.created_at ?? null,
		githubOrgs,
	});

	const session = await createWebSessionCookie(db, provisioned.user.id, getBaseUrl(c));
	c.header("Set-Cookie", session.cookie);

	return c.redirect(
		stateRow.device_code
			? "/device?code=" + encodeURIComponent(stateRow.device_code)
			: safeRedirect(stateRow.redirect_to),
		302,
	);
});

// --- Google OAuth ---

authRoutes.get("/api/auth/google/start", async (c) => {
	const limit = checkAuthIpRateLimit(c, "oauth_google", { maxRequests: 20, windowMs: 60_000 });
	if (!limit.allowed) {
		c.header("Retry-After", String(limit.retryAfterSec));
		return c.json({ error: "Too many sign-in attempts. Please try again shortly." }, 429);
	}
	const clientId = (c.env.GOOGLE_CLIENT_ID ?? "").trim();
	if (!clientId || !c.env.GOOGLE_CLIENT_SECRET?.trim()) {
		return c.json({ error: "Google OAuth is not configured on this server" }, 501);
	}

	const state = generateToken("ost");
	c.header("Set-Cookie", bindBrowser(getBaseUrl(c), "google", state));
	const userCode = (c.req.query("userCode") ?? "").trim().toUpperCase();
	const redirectTo = (c.req.query("redirect") ?? "").trim();
	const now = new Date();
	await c
		.get("db")
		.prepare("DELETE FROM oauth_states WHERE expires_at<=?")
		.bind(now.toISOString())
		.run();
	const expiresAt = new Date(now.getTime() + 10 * 60 * 1000).toISOString();

	await c
		.get("db")
		.prepare(
			"INSERT INTO oauth_states (state, provider, redirect_to, device_code, expires_at, created_at) VALUES (?, 'google', ?, ?, ?, ?)",
		)
		.bind(await sha256Hex(state), safeRedirect(redirectTo), userCode, expiresAt, now.toISOString())
		.run();

	const oauthBase =
		(c.env.GOOGLE_OAUTH_BASE_URL ?? "").trim().replace(/\/+$/, "") || "https://accounts.google.com";
	const params = new URLSearchParams({
		client_id: clientId,
		redirect_uri: `${getBaseUrl(c)}/api/auth/google/callback`,
		response_type: "code",
		scope: "openid email profile",
		state,
	});
	return c.redirect(`${oauthBase}/o/oauth2/v2/auth?${params.toString()}`, 302);
});

authRoutes.get("/api/auth/google/callback", async (c) => {
	const code = (c.req.query("code") ?? "").trim();
	const state = (c.req.query("state") ?? "").trim();
	if (!code || !state) {
		return c.json({ error: "Missing OAuth code or state" }, 400);
	}

	const db = c.get("db");
	if (extractCookieValue(c.req.header("Cookie"), flowCookie(getBaseUrl(c), "google")) !== state)
		return c.json({ error: "Invalid OAuth state" }, 400);
	const stateRow = await db
		.prepare(
			"DELETE FROM oauth_states WHERE state=? AND provider='google' AND expires_at>? RETURNING redirect_to,device_code",
		)
		.bind(await sha256Hex(state), new Date().toISOString())
		.first<{ redirect_to: string; device_code: string }>();
	if (!stateRow) return c.json({ error: "Invalid or expired OAuth state" }, 400);
	const clientId = (c.env.GOOGLE_CLIENT_ID ?? "").trim();
	const clientSecret = (c.env.GOOGLE_CLIENT_SECRET ?? "").trim();
	const oauthBase =
		(c.env.GOOGLE_OAUTH_BASE_URL ?? "").trim().replace(/\/+$/, "") ||
		"https://oauth2.googleapis.com";
	const apiBase =
		(c.env.GOOGLE_API_BASE_URL ?? "").trim().replace(/\/+$/, "") ||
		"https://openidconnect.googleapis.com";

	const tokenRes = await fetch(`${oauthBase}/token`, {
		method: "POST",
		redirect: "error",
		headers: { "Content-Type": "application/x-www-form-urlencoded" },
		body: new URLSearchParams({
			code,
			client_id: clientId,
			client_secret: clientSecret,
			redirect_uri: `${getBaseUrl(c)}/api/auth/google/callback`,
			grant_type: "authorization_code",
		}).toString(),
	});
	const tokenData = (await tokenRes.json().catch(() => ({}))) as { access_token?: string };
	if (!tokenRes.ok || !tokenData.access_token) {
		return c.json({ error: "Google OAuth token exchange failed" }, 401);
	}

	const userRes = await fetch(`${apiBase}/v1/userinfo`, {
		headers: { Authorization: `Bearer ${tokenData.access_token}` },
	});
	if (!userRes.ok) {
		return c.json({ error: "Failed to fetch Google user profile" }, 401);
	}
	const gUser = (await userRes.json()) as {
		sub: string;
		email?: string;
		email_verified?: boolean;
		name?: string;
		picture?: string;
	};

	if (!gUser.sub?.trim()) return c.json({ error: "Invalid Google user" }, 401);
	const provisioned = await provisionOAuthUser(db, c.env, {
		provider: "google",
		providerUserId: gUser.sub,
		email: gUser.email ?? "",
		emailVerified: gUser.email_verified === true,
		username: (gUser.email ?? "").split("@")[0] || "dev",
		displayName: gUser.name || (gUser.email ?? "").split("@")[0] || "Developer",
		avatarUrl: gUser.picture,
	});

	const session = await createWebSessionCookie(db, provisioned.user.id, getBaseUrl(c));
	c.header("Set-Cookie", session.cookie);

	return c.redirect(
		stateRow.device_code
			? "/device?code=" + encodeURIComponent(stateRow.device_code)
			: safeRedirect(stateRow.redirect_to),
		302,
	);
});

// --- Email Magic Link ---

interface MagicLinkBody {
	email?: string;
	userCode?: string;
	turnstileToken?: string;
	"cf-turnstile-response"?: string;
}

authRoutes.post("/api/auth/magic-link", async (c) => {
	if (c.req.header("Origin") && c.req.header("Origin") !== getBaseUrl(c))
		return c.json({ error: "Same-origin request required" }, 403);
	const limit = checkAuthIpRateLimit(c, "magic_link", { maxRequests: 10, windowMs: 60_000 });
	if (!limit.allowed) {
		c.header("Retry-After", String(limit.retryAfterSec));
		return c.json(
			{ error: "Too many sign-in requests. Please try again later.", code: "RATE_LIMITED" },
			429,
		);
	}
	const body = await c.req.json<MagicLinkBody>().catch(() => ({}) as MagicLinkBody);
	const tsCheck = await verifyTurnstileToken(c.env, {
		token: body?.turnstileToken ?? body?.["cf-turnstile-response"],
		expectedAction: "magic_link",
		remoteIp: getClientIp(c),
	});
	if (!tsCheck.ok) {
		return c.json(
			{ error: "Bot verification failed. Please retry.", code: "TURNSTILE_FAILED" },
			403,
		);
	}
	const email = typeof body?.email === "string" ? body.email.trim().toLowerCase() : "";
	if (
		email.length > 254 ||
		!/^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-z0-9-]+(?:\.[a-z0-9-]+)+$/i.test(email)
	) {
		return c.json({ error: "A valid email address is required" }, 400);
	}
	if (!getAuthProviderFlags(c.env).magicLink || !c.env.APP_BASE_URL?.trim())
		return c.json(
			{ error: "Magic link delivery requires a configured origin and mail provider" },
			501,
		);
	const userCode = typeof body?.userCode === "string" ? body.userCode.trim().toUpperCase() : "";
	const browser = generateToken("browser");
	const rawToken = generateToken("mlk");
	const tokenHash = await sha256Hex(rawToken + "." + browser);
	const now = new Date();
	const expiresAt = new Date(now.getTime() + 15 * 60 * 1000).toISOString();

	const db = c.get("db");
	await db.prepare("DELETE FROM magic_links WHERE expires_at<=?").bind(now.toISOString()).run();
	const queued = await db
		.prepare(`INSERT INTO magic_links (id,email,token_hash,device_code,expires_at,used_at,created_at)
        SELECT ?,?,?,?,?,NULL,? WHERE ?=0 OR (SELECT COUNT(*) FROM magic_links WHERE email=? AND created_at>=?)<3`)
		.bind(
			newId("mlk"),
			email,
			tokenHash,
			userCode,
			expiresAt,
			now.toISOString(),
			Number(isHostedMode(c.env)),
			email,
			new Date(now.getTime() - 600000).toISOString(),
		)
		.run();
	if (!queued.meta.changes)
		return c.json({ error: "Too many sign-in requests. Please try again later." }, 429);
	const verifyUrl = `${getBaseUrl(c)}/api/auth/magic-link/verify?token=${encodeURIComponent(rawToken)}`;
	const sent = await sendMagicLinkEmail(c.env, { email, verifyUrl });
	if (!sent.sent) {
		return c.json({ error: sent.reason ?? "Failed to send magic link" }, 501);
	}

	c.header("Set-Cookie", bindBrowser(getBaseUrl(c), "magic", browser));
	logEvent("info", "auth.magic_link_sent", { domain: email.split("@")[1] ?? "" });
	return c.json({ ok: true, sent: true });
});

authRoutes.get("/api/auth/magic-link/verify", async (c) => {
	const rawToken = (c.req.query("token") ?? "").trim();
	if (!rawToken) {
		return c.json({ error: "Missing magic link token" }, 400);
	}

	const db = c.get("db");
	const browser = extractCookieValue(c.req.header("Cookie"), flowCookie(getBaseUrl(c), "magic"));
	if (!browser)
		return c.json({ error: "Open the link in the browser where you requested it" }, 400);
	const tokenHash = await sha256Hex(rawToken + "." + browser);
	const now = new Date().toISOString();
	const row = await db
		.prepare(
			"UPDATE magic_links SET used_at=? WHERE token_hash=? AND used_at IS NULL AND expires_at>? RETURNING email,device_code",
		)
		.bind(now, tokenHash, now)
		.first<{ email: string; device_code: string }>();
	if (!row) return c.json({ error: "Magic link is invalid or expired" }, 400);
	const provisioned = await provisionOAuthUser(db, c.env, {
		provider: "email",
		providerUserId: row.email,
		email: row.email,
		emailVerified: true,
		username: row.email.split("@")[0] || "dev",
		displayName: row.email.split("@")[0] || "Developer",
	});

	const session = await createWebSessionCookie(db, provisioned.user.id, getBaseUrl(c));
	c.header("Set-Cookie", session.cookie);

	return c.redirect(
		row.device_code ? "/device?code=" + encodeURIComponent(row.device_code) : "/",
		302,
	);
});

// --- Friendly Invite Landing Page ---

authRoutes.get("/join/:code", async (c) => {
	const code = c.req.param("code");
	const db = c.get("db");
	const invite = await db
		.prepare(
			`SELECT i.code, i.expires_at, o.slug AS org_slug, o.name AS org_name
			FROM org_invites i
			JOIN organizations o ON o.id = i.org_id
			WHERE i.code = ?
			LIMIT 1`,
		)
		.bind(code)
		.first<{ code: string; expires_at: string; org_slug: string; org_name: string }>();

	if (!invite || Date.parse(invite.expires_at) <= Date.now()) {
		return c.html(
			renderAuthShell(
				"Invite Expired",
				`<h1>Invite not found or expired</h1><p>Ask an organization admin to generate a fresh invite link.</p>`,
			),
			404,
		);
	}

	const baseUrl = getBaseUrl(c);
	return c.html(
		renderAuthShell(
			`Join ${invite.org_name}`,
			`<h1>Join ${escapeHtml(invite.org_name)}</h1>
			<p>Accept this invite to share agent memory, channels, and blocker pings in <code>${escapeHtml(invite.org_slug)}</code>.</p>
			<div class="code-box" style="font-size:14px; letter-spacing:0.02em;">nahboard login --server ${escapeHtml(baseUrl)}</div>
			<p class="muted">After signing in, run:</p>
			<div class="code-box" style="font-size:13px; letter-spacing:0;">nahboard org join ${escapeHtml(invite.code)}</div>
			<a class="btn primary" href="/">Open Web UI</a>`,
		),
	);
});
