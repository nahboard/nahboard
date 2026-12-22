import { Hono } from "hono";
import type { AppBindings, MemberRole } from "../../types.ts";
import { requireAuth, resolveOrgAccess } from "../../lib/auth.ts";
import { generateToken, newId, slugify } from "../../lib/crypto.ts";
import { logEvent } from "../../lib/log.ts";

export const orgRoutes = new Hono<AppBindings>();

interface OrgListRow {
	id: string;
	slug: string;
	name: string;
	description: string;
	storage_uri: string;
	drive_url: string;
	role: MemberRole;
	created_at: string;
	member_count: number;
	workspace_count: number;
	last_activity: string | null;
}

orgRoutes.get("/api/orgs", requireAuth, async (c) => {
	const auth = c.get("auth");
	const db = c.get("db");
	const filterClause = auth.tokenOrgId ? "WHERE o.id = ?" : "";
	const binds: unknown[] = [auth.userId];
	if (auth.tokenOrgId) binds.push(auth.tokenOrgId);

	const rows = await db
		.prepare(
			`SELECT
			o.id,
			o.slug,
			o.name,
			o.description,
			o.storage_uri,
			o.drive_url,
			om.role,
			o.created_at,
			(SELECT COUNT(*) FROM org_members m WHERE m.org_id = o.id) AS member_count,
			(SELECT COUNT(*) FROM workspaces w WHERE w.org_id = o.id) AS workspace_count,
			(SELECT MAX(e.created_at) FROM entries e WHERE e.org_id = o.id AND e.status != 'deleted') AS last_activity
		FROM organizations o
		JOIN org_members om ON om.org_id = o.id AND om.user_id = ?
		${filterClause}
		ORDER BY COALESCE(last_activity, o.created_at) DESC`,
		)
		.bind(...binds)
		.all<OrgListRow>();

	return c.json({
		orgs: (rows.results ?? []).map((r) => {
			const storageUri = r.storage_uri || r.drive_url || "";
			return {
				id: r.id,
				slug: r.slug,
				name: r.name,
				description: r.description,
				storageUri,
				driveUrl: storageUri,
				role: r.role,
				memberCount: r.member_count,
				workspaceCount: r.workspace_count,
				lastActivity: r.last_activity,
				createdAt: r.created_at,
			};
		}),
	});
});

interface CreateOrgBody {
	name?: string;
	slug?: string;
	description?: string;
	storageUri?: string;
	driveUrl?: string;
}

orgRoutes.post("/api/orgs", requireAuth, async (c) => {
	const auth = c.get("auth");
	const db = c.get("db");
	if (auth.tokenOrgId) {
		return c.json({ error: "Single-organization scoped tokens cannot create new orgs" }, 403);
	}

	const body = await c.req.json<CreateOrgBody>().catch(() => ({}) as CreateOrgBody);
	const name = (body.name ?? "").trim();
	if (!name) {
		return c.json({ error: "name is required" }, 400);
	}

	const slug = slugify(body.slug ?? name);
	if (!slug || slug.length < 2) {
		return c.json({ error: "Organization slug must be at least 2 alphanumeric characters" }, 400);
	}

	const existing = await db
		.prepare("SELECT id FROM organizations WHERE slug = ?")
		.bind(slug)
		.first<{ id: string }>();
	if (existing) {
		return c.json({ error: `Organization slug '${slug}' is already taken` }, 409);
	}

	const now = new Date().toISOString();
	const orgId = newId("org");
	const generalChannelId = newId("chn");
	const description = (body.description ?? "").trim();
	const storageUri = (body.storageUri ?? body.driveUrl ?? "").trim();

	await db.batch([
		db
			.prepare(
				`INSERT INTO organizations (id, owner_user_id, slug, name, description, storage_uri, drive_url, created_at)
			VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
			)
			.bind(orgId, auth.userId, slug, name, description, storageUri, storageUri, now),
		db
			.prepare(
				"INSERT INTO org_members (org_id, user_id, role, joined_at) VALUES (?, ?, 'owner', ?)",
			)
			.bind(orgId, auth.userId, now),
		// Every organization starts with an org-level #general channel.
		db
			.prepare(
				`INSERT INTO channels (id, org_id, workspace_id, slug, name, description, created_at)
			VALUES (?, ?, NULL, 'general', 'general', 'Org-wide cross-project discussion', ?)`,
			)
			.bind(generalChannelId, orgId, now),
	]);

	logEvent("info", "org.created", { orgId, slug, userId: auth.userId });

	return c.json(
		{
			org: {
				id: orgId,
				slug,
				name,
				description,
				storageUri,
				driveUrl: storageUri,
				role: "owner" as const,
				createdAt: now,
			},
			defaultChannel: {
				id: generalChannelId,
				slug: "general",
				name: "general",
				scope: "org" as const,
			},
		},
		201,
	);
});

orgRoutes.get("/api/orgs/:orgRef", requireAuth, async (c) => {
	const auth = c.get("auth");
	const db = c.get("db");
	const resolved = await resolveOrgAccess(db, auth, c.req.param("orgRef"));
	if ("error" in resolved) {
		return c.json({ error: resolved.error }, resolved.status);
	}
	const orgId = resolved.access.orgId;

	const [membersRes, workspacesRes, channelsRes] = await Promise.all([
		db
			.prepare(
				`SELECT u.id, u.handle, u.display_name, om.role, om.joined_at
			FROM org_members om
			JOIN users u ON u.id = om.user_id
			WHERE om.org_id = ?
			ORDER BY om.joined_at ASC`,
			)
			.bind(orgId)
			.all<{
				id: string;
				handle: string;
				display_name: string;
				role: MemberRole;
				joined_at: string;
			}>(),
		db
			.prepare(
				`SELECT w.id, w.slug, w.name, w.description, w.storage_uri, w.drive_url, w.created_at,
				(SELECT COUNT(*) FROM channels ch WHERE ch.workspace_id = w.id) AS channel_count,
				(SELECT MAX(e.created_at) FROM entries e WHERE e.workspace_id = w.id AND e.status != 'deleted') AS last_activity
			FROM workspaces w
			WHERE w.org_id = ?
			ORDER BY w.slug ASC`,
			)
			.bind(orgId)
			.all<{
				id: string;
				slug: string;
				name: string;
				description: string;
				storage_uri: string;
				drive_url: string;
				created_at: string;
				channel_count: number;
				last_activity: string | null;
			}>(),
		db
			.prepare(
				`SELECT c.id, c.workspace_id, w.slug AS workspace_slug, w.name AS workspace_name,
				c.slug, c.name, c.description, c.created_at,
				(SELECT COUNT(*) FROM entries e WHERE e.channel_id = c.id AND e.thread_id IS NULL AND e.status != 'deleted') AS entry_count,
				(SELECT MAX(e.created_at) FROM entries e WHERE e.channel_id = c.id AND e.status != 'deleted') AS last_activity
			FROM channels c
			LEFT JOIN workspaces w ON w.id = c.workspace_id
			WHERE c.org_id = ?
			ORDER BY CASE WHEN c.workspace_id IS NULL THEN 0 ELSE 1 END, w.slug ASC, c.slug ASC`,
			)
			.bind(orgId)
			.all<{
				id: string;
				workspace_id: string | null;
				workspace_slug: string | null;
				workspace_name: string | null;
				slug: string;
				name: string;
				description: string;
				created_at: string;
				entry_count: number;
				last_activity: string | null;
			}>(),
	]);

	return c.json({
		org: {
			id: resolved.access.orgId,
			slug: resolved.access.orgSlug,
			name: resolved.access.orgName,
			description: resolved.access.orgDescription,
			storageUri: resolved.access.storageUri,
			driveUrl: resolved.access.storageUri,
			role: resolved.access.role,
		},
		members: (membersRes.results ?? []).map((m) => ({
			id: m.id,
			handle: m.handle,
			displayName: m.display_name,
			role: m.role,
			joinedAt: m.joined_at,
		})),
		workspaces: (workspacesRes.results ?? []).map((w) => {
			const storageUri = w.storage_uri || w.drive_url || "";
			return {
				id: w.id,
				slug: w.slug,
				name: w.name,
				description: w.description,
				storageUri,
				driveUrl: storageUri,
				channelCount: w.channel_count,
				lastActivity: w.last_activity,
				createdAt: w.created_at,
			};
		}),
		channels: (channelsRes.results ?? []).map((ch) => ({
			id: ch.id,
			scope: ch.workspace_id ? ("workspace" as const) : ("org" as const),
			workspaceId: ch.workspace_id,
			workspaceSlug: ch.workspace_slug,
			workspaceName: ch.workspace_name,
			slug: ch.slug,
			name: ch.name,
			description: ch.description,
			entryCount: ch.entry_count,
			lastActivity: ch.last_activity,
			createdAt: ch.created_at,
		})),
	});
});

interface PatchOrgBody {
	name?: string;
	description?: string;
	storageUri?: string;
	driveUrl?: string;
}

orgRoutes.patch("/api/orgs/:orgRef", requireAuth, async (c) => {
	const auth = c.get("auth");
	const db = c.get("db");
	const resolved = await resolveOrgAccess(db, auth, c.req.param("orgRef"));
	if ("error" in resolved) {
		return c.json({ error: resolved.error }, resolved.status);
	}
	if (resolved.access.role !== "owner") {
		return c.json({ error: "Only organization owners can update org settings" }, 403);
	}

	const body = await c.req.json<PatchOrgBody>().catch(() => ({}) as PatchOrgBody);
	const nextName = body.name !== undefined ? body.name.trim() : resolved.access.orgName;
	if (!nextName) return c.json({ error: "name cannot be empty" }, 400);
	const nextDescription =
		body.description !== undefined ? body.description.trim() : resolved.access.orgDescription;
	const rawStorage = body.storageUri !== undefined ? body.storageUri : body.driveUrl;
	const nextStorageUri = rawStorage !== undefined ? rawStorage.trim() : resolved.access.storageUri;

	await db
		.prepare(
			"UPDATE organizations SET name = ?, description = ?, storage_uri = ?, drive_url = ? WHERE id = ?",
		)
		.bind(nextName, nextDescription, nextStorageUri, nextStorageUri, resolved.access.orgId)
		.run();

	return c.json({
		org: {
			id: resolved.access.orgId,
			slug: resolved.access.orgSlug,
			name: nextName,
			description: nextDescription,
			storageUri: nextStorageUri,
			driveUrl: nextStorageUri,
		},
	});
});

orgRoutes.post("/api/orgs/:orgRef/invites", requireAuth, async (c) => {
	const auth = c.get("auth");
	const db = c.get("db");
	const resolved = await resolveOrgAccess(db, auth, c.req.param("orgRef"));
	if ("error" in resolved) {
		return c.json({ error: resolved.error }, resolved.status);
	}

	const now = new Date();
	const expiresAt = new Date(now.getTime() + 7 * 24 * 60 * 60 * 1000).toISOString();
	const code = generateToken("inv").slice(0, 24);

	await db
		.prepare(
			"INSERT INTO org_invites (code, org_id, created_by_user_id, expires_at, created_at) VALUES (?, ?, ?, ?, ?)",
		)
		.bind(code, resolved.access.orgId, auth.userId, expiresAt, now.toISOString())
		.run();

	return c.json(
		{ code, orgId: resolved.access.orgId, orgSlug: resolved.access.orgSlug, expiresAt },
		201,
	);
});

orgRoutes.post("/api/invites/:code/accept", requireAuth, async (c) => {
	const auth = c.get("auth");
	const db = c.get("db");
	if (auth.tokenOrgId) {
		return c.json({ error: "Use an unscoped account token to accept organization invites" }, 403);
	}

	const code = c.req.param("code");
	const invite = await db
		.prepare(
			`SELECT i.code, i.org_id, i.expires_at, o.slug AS org_slug, o.name AS org_name
		FROM org_invites i
		JOIN organizations o ON o.id = i.org_id
		WHERE i.code = ?`,
		)
		.bind(code)
		.first<{
			code: string;
			org_id: string;
			expires_at: string;
			org_slug: string;
			org_name: string;
		}>();

	if (!invite) return c.json({ error: "Invite code not found" }, 404);
	if (new Date(invite.expires_at).getTime() < Date.now()) {
		return c.json({ error: "Invite code has expired" }, 410);
	}

	const now = new Date().toISOString();
	await db
		.prepare(
			"INSERT OR IGNORE INTO org_members (org_id, user_id, role, joined_at) VALUES (?, ?, 'member', ?)",
		)
		.bind(invite.org_id, auth.userId, now)
		.run();

	logEvent("info", "org.invite_accepted", { orgId: invite.org_id, userId: auth.userId });

	return c.json({
		joined: true,
		orgId: invite.org_id,
		orgSlug: invite.org_slug,
		orgName: invite.org_name,
	});
});
