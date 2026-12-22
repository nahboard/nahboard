import { createMiddleware } from "hono/factory";
import type {
	AppBindings,
	AuthContext,
	ChannelRef,
	MemberRole,
	OrgAccess,
	WorkspaceRef,
} from "../types.ts";
import { sha256Hex, slugify } from "./crypto.ts";
import type { DbClient } from "./db.ts";

export function sessionCookieName(url: string) {
	return url.startsWith("https:") ? "__Host-nahboard_session" : "nahboard_session";
}

interface TokenLookupRow {
	token_id: string;
	token_label: string;
	token_org_id: string | null;
	user_id: string;
	handle: string;
	display_name: string;
}

interface SessionLookupRow {
	session_id: string;
	user_id: string;
	handle: string;
	display_name: string;
	expires_at: string;
}

interface OrgLookupRow {
	org_id: string;
	slug: string;
	name: string;
	description: string;
	storage_uri: string;
	drive_url: string;
	github_org_login: string | null;
	allowed_email_domain: string | null;
	shard_id: string | null;
	role: MemberRole;
}

interface WorkspaceLookupRow {
	id: string;
	org_id: string;
	slug: string;
	name: string;
	description: string;
	storage_uri: string;
	drive_url: string;
}

interface ChannelLookupRow {
	id: string;
	org_id: string;
	workspace_id: string | null;
	workspace_slug: string | null;
	workspace_name: string | null;
	slug: string;
	name: string;
	description: string;
}

export function canManageOrg(role: MemberRole): boolean {
	return role === "owner" || role === "admin";
}

export function extractBearerToken(headerValue: string | undefined): string | null {
	if (!headerValue) return null;
	const match = /^Bearer\s+(\S+)$/i.exec(headerValue.trim());
	return match ? match[1] : null;
}

export function extractCookieValue(cookieHeader: string | undefined, name: string): string | null {
	if (!cookieHeader) return null;
	const parts = cookieHeader.split(";");
	for (const part of parts) {
		const idx = part.indexOf("=");
		if (idx === -1) continue;
		const k = part.slice(0, idx).trim();
		if (k === name) {
			try {
				return decodeURIComponent(part.slice(idx + 1).trim());
			} catch {
				return null;
			}
		}
	}
	return null;
}

export async function authenticateToken(
	db: DbClient,
	rawToken: string,
): Promise<AuthContext | null> {
	const tokenHash = await sha256Hex(rawToken);
	const row = await db
		.prepare(
			`SELECT
				t.id AS token_id,
				t.label AS token_label,
				t.org_id AS token_org_id,
				u.id AS user_id,
				u.handle AS handle,
				u.display_name AS display_name
			FROM api_tokens t
			JOIN users u ON u.id = t.user_id
			WHERE t.token_hash = ? AND t.revoked_at IS NULL
            AND (t.org_id IS NULL OR EXISTS (SELECT 1 FROM org_members m WHERE m.org_id = t.org_id AND m.user_id = t.user_id))
			LIMIT 1`,
		)
		.bind(tokenHash)
		.first<TokenLookupRow>();

	if (!row) return null;
	return {
		tokenId: row.token_id,
		tokenLabel: row.token_label,
		tokenOrgId: row.token_org_id,
		userId: row.user_id,
		handle: row.handle,
		displayName: row.display_name,
		authKind: "token",
	};
}

export async function authenticateSession(
	db: DbClient,
	rawSessionToken: string,
): Promise<AuthContext | null> {
	const tokenHash = await sha256Hex(rawSessionToken);
	const row = await db
		.prepare(
			`SELECT
				s.id AS session_id,
				u.id AS user_id,
				u.handle AS handle,
				u.display_name AS display_name,
				s.expires_at AS expires_at
			FROM web_sessions s
			JOIN users u ON u.id = s.user_id
			WHERE s.token_hash = ? AND s.revoked_at IS NULL
			LIMIT 1`,
		)
		.bind(tokenHash)
		.first<SessionLookupRow>();

	if (!row) return null;
	if (!(Date.parse(row.expires_at) > Date.now())) return null;
	return {
		tokenId: row.session_id,
		tokenLabel: "web-session",
		tokenOrgId: null,
		userId: row.user_id,
		handle: row.handle,
		displayName: row.display_name,
		authKind: "session",
	};
}

export const requireAuth = createMiddleware<AppBindings>(async (c, next) => {
	const db = c.get("db");
	const token = extractBearerToken(c.req.header("Authorization"));
	if (c.req.header("Authorization") !== undefined && !token)
		return c.json({ error: "Invalid Authorization header" }, 401);
	if (token) {
		const auth = await authenticateToken(db, token);
		if (!auth) {
			return c.json({ error: "Invalid or revoked API token" }, 401);
		}
		c.set("auth", auth);
		await next();
		return;
	}

	const sessionCookie = extractCookieValue(
		c.req.header("Cookie"),
		sessionCookieName(c.env.APP_BASE_URL?.trim() || c.req.url),
	);
	if (sessionCookie) {
		const auth = await authenticateSession(db, sessionCookie);
		if (auth) {
			c.set("auth", auth);
			await next();
			return;
		}
	}

	return c.json({ error: "Missing Authorization: Bearer <token> header" }, 401);
});

export const requireAccount = createMiddleware<AppBindings>(async (c, next) => {
	if (c.get("auth").tokenOrgId)
		return c.json({ error: "An unscoped account credential is required" }, 403);
	await next();
});

// Accepts either an organization ID (org_...) or slug (e.g. acme) and verifies membership + token scope.
export async function resolveOrgAccess(
	db: DbClient,
	auth: AuthContext,
	orgRef: string,
): Promise<{ access: OrgAccess } | { error: string; status: 403 | 404 }> {
	const cleaned = orgRef.trim();
	const row = await db
		.prepare(
			`SELECT
				o.id AS org_id,
				o.slug AS slug,
				o.name AS name,
				o.description AS description,
				o.storage_uri AS storage_uri,
				o.drive_url AS drive_url,
				o.github_org_login AS github_org_login,
				o.allowed_email_domain AS allowed_email_domain,
				o.shard_id AS shard_id,
				om.role AS role
			FROM organizations o
			JOIN org_members om ON om.org_id = o.id AND om.user_id = ?
			WHERE o.id = ? OR o.slug = ?
			LIMIT 1`,
		)
		.bind(auth.userId, cleaned, cleaned.toLowerCase())
		.first<OrgLookupRow>();

	if (!row) {
		return { error: "Organization not found or you are not a member", status: 404 };
	}

	if (auth.tokenOrgId && auth.tokenOrgId !== row.org_id) {
		return {
			error: `Token is hard-scoped to organization ${auth.tokenOrgId} and cannot access ${row.org_id}`,
			status: 403,
		};
	}

	const storageUri = row.storage_uri || row.drive_url || "";
	return {
		access: {
			orgId: row.org_id,
			orgSlug: row.slug,
			orgName: row.name,
			orgDescription: row.description,
			storageUri,
			driveUrl: storageUri,
			githubOrgLogin: row.github_org_login ?? "",
			allowedEmailDomain: row.allowed_email_domain ?? "",
			shardId: row.shard_id || "primary",
			role: row.role,
		},
	};
}

export async function resolveWorkspace(
	db: DbClient,
	orgId: string,
	wsRef: string,
): Promise<WorkspaceRef | null> {
	const cleaned = wsRef.trim();
	if (!cleaned) return null;
	const row = await db
		.prepare(
			`SELECT id, org_id, slug, name, description, storage_uri, drive_url
			FROM workspaces
			WHERE org_id = ? AND (id = ? OR slug = ?)
			LIMIT 1`,
		)
		.bind(orgId, cleaned, cleaned.toLowerCase())
		.first<WorkspaceLookupRow>();

	if (!row) return null;
	const storageUri = row.storage_uri || row.drive_url || "";
	return {
		id: row.id,
		orgId: row.org_id,
		slug: row.slug,
		name: row.name,
		description: row.description,
		storageUri,
		driveUrl: storageUri,
	};
}

export async function resolveChannel(
	db: DbClient,
	orgId: string,
	channelRef: string,
	workspaceId: string | null,
): Promise<ChannelRef | null> {
	const cleaned = channelRef.trim().replace(/^#/, "");
	if (!cleaned) return null;

	// Direct lookup by channel ID works regardless of workspace argument.
	if (cleaned.startsWith("chn_")) {
		const byId = await db
			.prepare(
				`SELECT c.id, c.org_id, c.workspace_id, w.slug AS workspace_slug, w.name AS workspace_name, c.slug, c.name, c.description
				FROM channels c
				LEFT JOIN workspaces w ON w.id = c.workspace_id
				WHERE c.org_id = ? AND c.id = ?
				LIMIT 1`,
			)
			.bind(orgId, cleaned)
			.first<ChannelLookupRow>();
		if (!byId) return null;
		return toChannelRef(byId);
	}

	const slug = slugify(cleaned);
	if (!slug) return null;

	const row = workspaceId
		? await db
				.prepare(
					`SELECT c.id, c.org_id, c.workspace_id, w.slug AS workspace_slug, w.name AS workspace_name, c.slug, c.name, c.description
					FROM channels c
					LEFT JOIN workspaces w ON w.id = c.workspace_id
					WHERE c.org_id = ? AND c.workspace_id = ? AND c.slug = ?
					LIMIT 1`,
				)
				.bind(orgId, workspaceId, slug)
				.first<ChannelLookupRow>()
		: await db
				.prepare(
					`SELECT c.id, c.org_id, c.workspace_id, NULL AS workspace_slug, NULL AS workspace_name, c.slug, c.name, c.description
					FROM channels c
					WHERE c.org_id = ? AND c.workspace_id IS NULL AND c.slug = ?
					LIMIT 1`,
				)
				.bind(orgId, slug)
				.first<ChannelLookupRow>();

	return row ? toChannelRef(row) : null;
}

function toChannelRef(row: ChannelLookupRow): ChannelRef {
	return {
		id: row.id,
		orgId: row.org_id,
		workspaceId: row.workspace_id,
		workspaceSlug: row.workspace_slug,
		workspaceName: row.workspace_name,
		scope: row.workspace_id ? "workspace" : "org",
		slug: row.slug,
		name: row.name,
		description: row.description,
	};
}
