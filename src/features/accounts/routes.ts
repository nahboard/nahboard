import { Hono } from "hono";
import type { AppBindings } from "../../types.ts";
import { requireAccount, requireAuth, resolveOrgAccess } from "../../lib/auth.ts";
import { generateToken, newId, sha256Hex, slugify, timingSafeEqual } from "../../lib/crypto.ts";
import { logEvent } from "../../lib/log.ts";
import { isHostedMode, isHostedSignupsEnabled } from "../../lib/plans.ts";

export const accountRoutes = new Hono<AppBindings>();

interface SignupBody {
	handle?: string;
	displayName?: string;
	signupCode?: string;
}

accountRoutes.post("/api/signup", async (c) => {
	const hosted = isHostedMode(c.env);
	if (hosted && !isHostedSignupsEnabled(c.env)) {
		return c.json({ error: "Signups are temporarily paused on this server" }, 503);
	}

	const body = await c.req.json<SignupBody>().catch(() => ({}) as SignupBody);
	const expectedCode = (c.env.SIGNUP_CODE ?? "").trim();
	if (hosted && !expectedCode) {
		return c.json(
			{
				error:
					"Direct anonymous signup is disabled in hosted mode. Use 'nahboard login' (GitHub/Google/Magic Link) or provide a valid signup code.",
				code: "OAUTH_REQUIRED",
			},
			403,
		);
	}

	if (expectedCode) {
		const providedCode = (body.signupCode ?? "").trim();
		const matches = providedCode.length > 0 && (await timingSafeEqual(providedCode, expectedCode));
		if (!matches) {
			logEvent("warn", "user.signup_rejected", { reason: "invalid_signup_code" });
			return c.json({ error: "Invalid or missing signup code" }, 403);
		}
	}

	const handle = slugify(body.handle ?? "");
	const displayName = (body.displayName ?? body.handle ?? "").trim();

	if (!handle || handle.length < 2) {
		return c.json({ error: "handle must be at least 2 alphanumeric characters" }, 400);
	}
	if (!displayName) {
		return c.json({ error: "displayName is required" }, 400);
	}

	const db = c.get("db");
	const existing = await db
		.prepare("SELECT id FROM users WHERE handle = ?")
		.bind(handle)
		.first<{ id: string }>();
	if (existing) {
		return c.json({ error: `Handle '${handle}' is already taken` }, 409);
	}

	const now = new Date().toISOString();
	const userId = newId("usr");
	const tokenId = newId("tok");
	const rawToken = generateToken("nhb");
	const tokenHash = await sha256Hex(rawToken);

	await db.batch([
		db
			.prepare("INSERT INTO users (id, handle, display_name, created_at) VALUES (?, ?, ?, ?)")
			.bind(userId, handle, displayName, now),
		db
			.prepare(
				"INSERT INTO api_tokens (id, user_id, org_id, label, token_hash, created_at) VALUES (?, ?, NULL, ?, ?, ?)",
			)
			.bind(tokenId, userId, "default", tokenHash, now),
	]);

	logEvent("info", "user.signup", { userId, handle });

	return c.json(
		{
			user: { id: userId, handle, displayName },
			token: rawToken,
			tokenId,
		},
		201,
	);
});

accountRoutes.get("/api/me", requireAuth, async (c) => {
	const auth = c.get("auth");

	const tokenRows = await c
		.get("db")
		.prepare(
			`SELECT id, org_id, label, created_at
		FROM api_tokens
		WHERE user_id = ? AND revoked_at IS NULL AND (? IS NULL OR org_id = ?)
		ORDER BY created_at DESC`,
		)
		.bind(auth.userId, auth.tokenOrgId, auth.tokenOrgId)
		.all<{
			id: string;
			org_id: string | null;
			label: string;
			created_at: string;
		}>();

	return c.json({
		user: {
			id: auth.userId,
			handle: auth.handle,
			displayName: auth.displayName,
		},
		activeToken: {
			id: auth.tokenId,
			label: auth.tokenLabel,
			orgId: auth.tokenOrgId,
			kind: auth.authKind ?? "token",
		},
		tokens: (tokenRows.results ?? []).map((t) => ({
			id: t.id,
			orgId: t.org_id,
			label: t.label,
			createdAt: t.created_at,
		})),
	});
});

interface CreateTokenBody {
	orgId?: string | null;
	org?: string | null;
	label?: string;
}

accountRoutes.post("/api/tokens", requireAuth, async (c) => {
	const auth = c.get("auth");
	const body = await c.req.json<CreateTokenBody>().catch(() => ({}) as CreateTokenBody);
	const label = (body.label ?? "agent-token").trim() || "agent-token";

	const db = c.get("db");
	const orgRef = (body.orgId ?? body.org ?? "").trim();
	let scopedOrgId: string | null = null;
	if (orgRef) {
		const resolved = await resolveOrgAccess(db, auth, orgRef);
		if ("error" in resolved) {
			return c.json({ error: resolved.error }, resolved.status);
		}
		scopedOrgId = resolved.access.orgId;
	} else if (auth.tokenOrgId) {
		scopedOrgId = auth.tokenOrgId;
	}

	const now = new Date().toISOString();
	const tokenId = newId("tok");
	const rawToken = generateToken("nhb");
	const tokenHash = await sha256Hex(rawToken);

	await db
		.prepare(
			"INSERT INTO api_tokens (id, user_id, org_id, label, token_hash, created_at) VALUES (?, ?, ?, ?, ?, ?)",
		)
		.bind(tokenId, auth.userId, scopedOrgId, label, tokenHash, now)
		.run();

	logEvent("info", "token.created", {
		userId: auth.userId,
		orgId: scopedOrgId,
		tokenId,
	});

	return c.json(
		{
			tokenId,
			token: rawToken,
			orgId: scopedOrgId,
			label,
			createdAt: now,
		},
		201,
	);
});

accountRoutes.delete("/api/tokens/:tokenId", requireAuth, requireAccount, async (c) => {
	const auth = c.get("auth");
	const tokenId = c.req.param("tokenId");
	const now = new Date().toISOString();

	const res = await c
		.get("db")
		.prepare(
			"UPDATE api_tokens SET revoked_at = ? WHERE id = ? AND user_id = ? AND revoked_at IS NULL",
		)
		.bind(now, tokenId, auth.userId)
		.run();

	if (!res.meta.changes) {
		return c.json({ error: "Token not found or already revoked" }, 404);
	}
	return c.json({ ok: true, tokenId, revokedAt: now });
});
