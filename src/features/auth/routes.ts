import { Hono } from "hono";
import type { AppBindings } from "../../types.ts";
import {
	authenticateSession,
	extractCookieValue,
	requireAuth,
	SESSION_COOKIE_NAME,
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
	return (c.env.APP_BASE_URL ?? "").trim().replace(/\/+$/, "") || new URL(c.req.url).origin;
}

authRoutes.get("/api/auth/providers", (c) => {
	const hosted = isHostedMode(c.env);
	const signupCodeRequired = Boolean((c.env.SIGNUP_CODE ?? "").trim());
	const flags = getAuthProviderFlags(c.env);
	return c.json({
		hostedMode: hosted,
		signupsEnabled: !hosted || isHostedSignupsEnabled(c.env),
		...flags,
		openSignup: !hosted && !signupCodeRequired,
		signupCodeRequired,
	});
});

authRoutes.post("/api/auth/logout", async (c) => {
	const cookieVal = extractCookieValue(c.req.header("Cookie"), SESSION_COOKIE_NAME);
	if (cookieVal) {
		const tokenHash = await sha256Hex(cookieVal);
		await c
			.get("db")
			.prepare("UPDATE web_sessions SET revoked_at = ? WHERE token_hash = ? AND revoked_at IS NULL")
			.bind(new Date().toISOString(), tokenHash)
			.run();
	}
	c.header("Set-Cookie", clearWebSessionCookie(c.req.url));
	return c.json({ ok: true });
});

// --- RFC 8628 CLI Device Authorization Flow ---

interface DeviceCodeBody {
	clientName?: string;
}

authRoutes.post("/api/auth/device/code", async (c) => {
	if (isHostedMode(c.env) && !isHostedSignupsEnabled(c.env)) {
		return c.json({ error: "Signups and logins are temporarily paused" }, 503);
	}
	const body = await c.req.json<DeviceCodeBody>().catch(() => ({}) as DeviceCodeBody);
	const clientName = (body.clientName ?? "nahboard-cli").trim().slice(0, 80) || "nahboard-cli";
	const db = c.get("db");
	const now = new Date();
	const expiresIn = 600;
	const expiresAt = new Date(now.getTime() + expiresIn * 1000).toISOString();
	const deviceCode = generateToken("dvc");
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
		.bind(deviceCode, userCode, clientName, expiresAt, now.toISOString())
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

interface DeviceApproveBody {
	userCode?: string;
	deviceCode?: string;
}

authRoutes.post("/api/auth/device/approve", requireAuth, async (c) => {
	const auth = c.get("auth");
	const db = c.get("db");
	const body = await c.req.json<DeviceApproveBody>().catch(() => ({}) as DeviceApproveBody);
	const userCode = (body.userCode ?? "").trim().toUpperCase();
	const deviceCodeInput = (body.deviceCode ?? "").trim();

	let row: { device_code: string; user_code: string; client_name: string } | null = null;
	if (deviceCodeInput) {
		row = await db
			.prepare(
				"SELECT device_code, user_code, client_name FROM device_auth_codes WHERE device_code = ? LIMIT 1",
			)
			.bind(deviceCodeInput)
			.first();
	} else if (userCode) {
		row = await db
			.prepare(
				"SELECT device_code, user_code, client_name FROM device_auth_codes WHERE UPPER(user_code) = ? LIMIT 1",
			)
			.bind(userCode)
			.first();
	} else {
		return c.json({ error: "userCode or deviceCode is required" }, 400);
	}

	if (!row) {
		return c.json({ error: "Device code not found" }, 404);
	}

	const defaultOrgRow = await db
		.prepare(
			`SELECT o.slug FROM organizations o
			JOIN org_members om ON om.org_id = o.id
			WHERE om.user_id = ?
			ORDER BY om.joined_at ASC
			LIMIT 1`,
		)
		.bind(auth.userId)
		.first<{ slug: string }>();

	const approved = await approveDeviceCodeForUser(db, {
		deviceCode: row.device_code,
		userId: auth.userId,
		defaultOrgSlug: defaultOrgRow?.slug ?? "",
		clientName: row.client_name,
	});
	if (!approved.ok) {
		return c.json({ error: "Device code is expired or already used" }, 410);
	}

	return c.json({ ok: true, userCode: row.user_code, handle: auth.handle });
});

interface DeviceTokenBody {
	deviceCode?: string;
}

authRoutes.post("/api/auth/device/token", async (c) => {
	const body = await c.req.json<DeviceTokenBody>().catch(() => ({}) as DeviceTokenBody);
	const deviceCode = (body.deviceCode ?? "").trim();
	if (!deviceCode) {
		return c.json({ error: "deviceCode is required" }, 400);
	}

	const db = c.get("db");
	const row = await db
		.prepare(
			`SELECT d.device_code, d.status, d.user_id, d.default_org_slug, d.api_token_raw, d.expires_at,
				u.handle, u.display_name
			FROM device_auth_codes d
			LEFT JOIN users u ON u.id = d.user_id
			WHERE d.device_code = ?
			LIMIT 1`,
		)
		.bind(deviceCode)
		.first<{
			device_code: string;
			status: string;
			user_id: string | null;
			default_org_slug: string;
			api_token_raw: string;
			expires_at: string;
			handle: string | null;
			display_name: string | null;
		}>();

	if (!row) {
		return c.json({ error: "invalid_grant" }, 404);
	}
	if (Date.parse(row.expires_at) <= Date.now()) {
		return c.json({ error: "expired_token" }, 410);
	}
	if (row.status === "pending") {
		return c.json({ error: "authorization_pending" }, 428);
	}
	if (row.status === "denied") {
		return c.json({ error: "access_denied" }, 403);
	}
	if (row.status === "consumed" || !row.api_token_raw || !row.user_id) {
		return c.json({ error: "expired_token" }, 410);
	}

	// Single-use delivery: wipe raw token immediately upon consumption.
	await db
		.prepare(
			"UPDATE device_auth_codes SET status = 'consumed', api_token_raw = '' WHERE device_code = ? AND status = 'approved'",
		)
		.bind(deviceCode)
		.run();

	return c.json({
		token: row.api_token_raw,
		user: {
			id: row.user_id,
			handle: row.handle ?? "",
			displayName: row.display_name ?? "",
		},
		defaultOrgSlug: row.default_org_slug || null,
	});
});

// Browser verification page for `nahboard login`.
authRoutes.get("/device", async (c) => {
	const db = c.get("db");
	const codeParam = (c.req.query("code") ?? "").trim().toUpperCase();
	const flags = getAuthProviderFlags(c.env);

	let deviceCode = "";
	if (codeParam) {
		const found = await db
			.prepare(
				"SELECT device_code, status, expires_at FROM device_auth_codes WHERE UPPER(user_code) = ?",
			)
			.bind(codeParam)
			.first<{ device_code: string; status: string; expires_at: string }>();
		if (found && found.status === "pending" && Date.parse(found.expires_at) > Date.now()) {
			deviceCode = found.device_code;
		}
	}

	const cookieVal = extractCookieValue(c.req.header("Cookie"), SESSION_COOKIE_NAME);
	const session = cookieVal ? await authenticateSession(db, cookieVal) : null;

	if (session && deviceCode) {
		return c.html(
			renderAuthShell(
				"Approve CLI Login",
				`<h1>Approve Nahboard CLI</h1>
				<p>Signed in as <strong>@${escapeHtml(session.handle)}</strong>. Confirm this code matches your terminal:</p>
				<div class="code-box">${escapeHtml(codeParam)}</div>
				<form method="POST" action="/device/approve">
					<input type="hidden" name="deviceCode" value="${escapeHtml(deviceCode)}" />
					<button class="btn primary" type="submit">Approve CLI Login</button>
				</form>
				<p class="muted">You can close this tab after approving.</p>`,
			),
		);
	}

	const qs = deviceCode ? `?deviceCode=${encodeURIComponent(deviceCode)}` : "";
	const buttons: string[] = [];
	if (flags.github) {
		buttons.push(
			`<a class="btn primary" href="/api/auth/github/start${qs}">Continue with GitHub</a>`,
		);
	}
	if (flags.google) {
		buttons.push(`<a class="btn" href="/api/auth/google/start${qs}">Continue with Google</a>`);
	}
	const magicForm = flags.magicLink
		? `<form id="mlForm" style="margin-top:12px;">
			<input type="email" name="email" placeholder="you@company.com" required />
			<button class="btn" type="submit">Send Email Magic Link</button>
		</form>
		<p class="muted" id="mlStatus"></p>
		<script>
		document.getElementById("mlForm").addEventListener("submit", async (e) => {
			e.preventDefault();
			const email = new FormData(e.target).get("email");
			const res = await fetch("/api/auth/magic-link", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ email, deviceCode: ${JSON.stringify(deviceCode)} }),
			});
			const data = await res.json().catch(() => ({}));
			document.getElementById("mlStatus").textContent = res.ok
				? "Check your inbox for the sign-in link."
				: (data.error || "Could not send link.");
		});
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
	const cookieVal = extractCookieValue(c.req.header("Cookie"), SESSION_COOKIE_NAME);
	const session = cookieVal ? await authenticateSession(db, cookieVal) : null;
	if (!session) {
		return c.redirect("/device", 302);
	}
	const form = await c.req.parseBody();
	const deviceCode = typeof form.deviceCode === "string" ? form.deviceCode.trim() : "";
	const defaultOrgRow = await db
		.prepare(
			`SELECT o.slug FROM organizations o
			JOIN org_members om ON om.org_id = o.id
			WHERE om.user_id = ?
			ORDER BY om.joined_at ASC
			LIMIT 1`,
		)
		.bind(session.userId)
		.first<{ slug: string }>();

	await approveDeviceCodeForUser(db, {
		deviceCode,
		userId: session.userId,
		defaultOrgSlug: defaultOrgRow?.slug ?? "",
	});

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
	const clientId = (c.env.GITHUB_CLIENT_ID ?? "").trim();
	if (!clientId) {
		return c.json({ error: "GitHub OAuth is not configured on this server" }, 501);
	}
	if (isHostedMode(c.env) && !isHostedSignupsEnabled(c.env)) {
		return c.json({ error: "Signups are temporarily paused on this server" }, 503);
	}

	const state = generateToken("ost");
	const deviceCode = (c.req.query("deviceCode") ?? "").trim();
	const redirectTo = (c.req.query("redirect") ?? "").trim();
	const now = new Date();
	const expiresAt = new Date(now.getTime() + 10 * 60 * 1000).toISOString();

	await c
		.get("db")
		.prepare(
			"INSERT INTO oauth_states (state, provider, redirect_to, device_code, expires_at, created_at) VALUES (?, 'github', ?, ?, ?, ?)",
		)
		.bind(state, redirectTo, deviceCode, expiresAt, now.toISOString())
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
	const stateRow = await db
		.prepare(
			"SELECT state, provider, redirect_to, device_code, expires_at FROM oauth_states WHERE state = ? AND provider = 'github' LIMIT 1",
		)
		.bind(state)
		.first<{
			state: string;
			provider: string;
			redirect_to: string;
			device_code: string;
			expires_at: string;
		}>();

	if (!stateRow || Date.parse(stateRow.expires_at) <= Date.now()) {
		return c.json({ error: "Invalid or expired OAuth state" }, 400);
	}
	await db.prepare("DELETE FROM oauth_states WHERE state = ?").bind(state).run();

	const clientId = (c.env.GITHUB_CLIENT_ID ?? "").trim();
	const clientSecret = (c.env.GITHUB_CLIENT_SECRET ?? "").trim();
	const oauthBase =
		(c.env.GITHUB_OAUTH_BASE_URL ?? "").trim().replace(/\/+$/, "") || "https://github.com";
	const apiBase =
		(c.env.GITHUB_API_BASE_URL ?? "").trim().replace(/\/+$/, "") || "https://api.github.com";

	const tokenRes = await fetch(`${oauthBase}/login/oauth/access_token`, {
		method: "POST",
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

	let email = ghUser.email ?? "";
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

	const session = await createWebSessionCookie(db, provisioned.user.id, c.req.url);
	c.header("Set-Cookie", session.cookie);

	if (stateRow.device_code) {
		await approveDeviceCodeForUser(db, {
			deviceCode: stateRow.device_code,
			userId: provisioned.user.id,
			defaultOrgSlug: provisioned.defaultOrgSlug,
		});
		return c.html(
			renderAuthShell(
				"CLI Authorized",
				`<h1>You're signed in</h1>
				<p>Authorized Nahboard CLI as <strong>@${escapeHtml(provisioned.user.handle)}</strong>${provisioned.defaultOrgSlug ? ` (org: <code>${escapeHtml(provisioned.defaultOrgSlug)}</code>)` : ""}. You can return to your terminal.</p>`,
			),
		);
	}

	const safeRedirect =
		stateRow.redirect_to && stateRow.redirect_to.startsWith("/") ? stateRow.redirect_to : "/";
	return c.redirect(safeRedirect, 302);
});

// --- Google OAuth ---

authRoutes.get("/api/auth/google/start", async (c) => {
	const clientId = (c.env.GOOGLE_CLIENT_ID ?? "").trim();
	if (!clientId) {
		return c.json({ error: "Google OAuth is not configured on this server" }, 501);
	}
	if (isHostedMode(c.env) && !isHostedSignupsEnabled(c.env)) {
		return c.json({ error: "Signups are temporarily paused on this server" }, 503);
	}

	const state = generateToken("ost");
	const deviceCode = (c.req.query("deviceCode") ?? "").trim();
	const redirectTo = (c.req.query("redirect") ?? "").trim();
	const now = new Date();
	const expiresAt = new Date(now.getTime() + 10 * 60 * 1000).toISOString();

	await c
		.get("db")
		.prepare(
			"INSERT INTO oauth_states (state, provider, redirect_to, device_code, expires_at, created_at) VALUES (?, 'google', ?, ?, ?, ?)",
		)
		.bind(state, redirectTo, deviceCode, expiresAt, now.toISOString())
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
	const stateRow = await db
		.prepare(
			"SELECT state, redirect_to, device_code, expires_at FROM oauth_states WHERE state = ? AND provider = 'google' LIMIT 1",
		)
		.bind(state)
		.first<{
			state: string;
			redirect_to: string;
			device_code: string;
			expires_at: string;
		}>();

	if (!stateRow || Date.parse(stateRow.expires_at) <= Date.now()) {
		return c.json({ error: "Invalid or expired OAuth state" }, 400);
	}
	await db.prepare("DELETE FROM oauth_states WHERE state = ?").bind(state).run();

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

	const provisioned = await provisionOAuthUser(db, c.env, {
		provider: "google",
		providerUserId: gUser.sub,
		email: gUser.email ?? "",
		emailVerified: Boolean(gUser.email_verified),
		username: (gUser.email ?? "").split("@")[0] || "dev",
		displayName: gUser.name || (gUser.email ?? "").split("@")[0] || "Developer",
		avatarUrl: gUser.picture,
	});

	const session = await createWebSessionCookie(db, provisioned.user.id, c.req.url);
	c.header("Set-Cookie", session.cookie);

	if (stateRow.device_code) {
		await approveDeviceCodeForUser(db, {
			deviceCode: stateRow.device_code,
			userId: provisioned.user.id,
			defaultOrgSlug: provisioned.defaultOrgSlug,
		});
		return c.html(
			renderAuthShell(
				"CLI Authorized",
				`<h1>You're signed in</h1>
				<p>Authorized Nahboard CLI as <strong>@${escapeHtml(provisioned.user.handle)}</strong>. You can return to your terminal.</p>`,
			),
		);
	}

	const safeRedirect =
		stateRow.redirect_to && stateRow.redirect_to.startsWith("/") ? stateRow.redirect_to : "/";
	return c.redirect(safeRedirect, 302);
});

// --- Email Magic Link ---

interface MagicLinkBody {
	email?: string;
	deviceCode?: string;
}

authRoutes.post("/api/auth/magic-link", async (c) => {
	if (isHostedMode(c.env) && !isHostedSignupsEnabled(c.env)) {
		return c.json({ error: "Signups are temporarily paused on this server" }, 503);
	}
	const body = await c.req.json<MagicLinkBody>().catch(() => ({}) as MagicLinkBody);
	const email = (body.email ?? "").trim().toLowerCase();
	if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
		return c.json({ error: "A valid email address is required" }, 400);
	}
	const deviceCode = (body.deviceCode ?? "").trim();

	const rawToken = generateToken("mlk");
	const tokenHash = await sha256Hex(rawToken);
	const now = new Date();
	const expiresAt = new Date(now.getTime() + 15 * 60 * 1000).toISOString();

	await c
		.get("db")
		.prepare(
			"INSERT INTO magic_links (id, email, token_hash, device_code, expires_at, used_at, created_at) VALUES (?, ?, ?, ?, ?, NULL, ?)",
		)
		.bind(newId("mlk"), email, tokenHash, deviceCode, expiresAt, now.toISOString())
		.run();

	const verifyUrl = `${getBaseUrl(c)}/api/auth/magic-link/verify?token=${encodeURIComponent(rawToken)}`;
	const sent = await sendMagicLinkEmail(c.env, { email, verifyUrl });
	if (!sent.sent) {
		return c.json({ error: sent.reason ?? "Failed to send magic link" }, 501);
	}

	logEvent("info", "auth.magic_link_sent", { domain: email.split("@")[1] ?? "" });
	return c.json({ ok: true, sent: true });
});

authRoutes.get("/api/auth/magic-link/verify", async (c) => {
	const rawToken = (c.req.query("token") ?? "").trim();
	if (!rawToken) {
		return c.json({ error: "Missing magic link token" }, 400);
	}

	const db = c.get("db");
	const tokenHash = await sha256Hex(rawToken);
	const row = await db
		.prepare(
			"SELECT id, email, device_code, expires_at, used_at FROM magic_links WHERE token_hash = ? LIMIT 1",
		)
		.bind(tokenHash)
		.first<{
			id: string;
			email: string;
			device_code: string;
			expires_at: string;
			used_at: string | null;
		}>();

	if (!row || row.used_at || Date.parse(row.expires_at) <= Date.now()) {
		return c.json({ error: "Magic link is invalid or expired" }, 400);
	}

	await db
		.prepare("UPDATE magic_links SET used_at = ? WHERE id = ?")
		.bind(new Date().toISOString(), row.id)
		.run();

	const provisioned = await provisionOAuthUser(db, c.env, {
		provider: "email",
		providerUserId: row.email,
		email: row.email,
		emailVerified: true,
		username: row.email.split("@")[0] || "dev",
		displayName: row.email.split("@")[0] || "Developer",
	});

	const session = await createWebSessionCookie(db, provisioned.user.id, c.req.url);
	c.header("Set-Cookie", session.cookie);

	if (row.device_code) {
		await approveDeviceCodeForUser(db, {
			deviceCode: row.device_code,
			userId: provisioned.user.id,
			defaultOrgSlug: provisioned.defaultOrgSlug,
		});
		return c.html(
			renderAuthShell(
				"CLI Authorized",
				`<h1>You're signed in</h1>
				<p>Authorized Nahboard CLI as <strong>@${escapeHtml(provisioned.user.handle)}</strong>. Return to your terminal to continue.</p>`,
			),
		);
	}

	return c.redirect("/", 302);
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
