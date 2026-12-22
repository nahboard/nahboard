import { Hono } from "hono";
import type { AppBindings } from "../../types.ts";
import { requireAuth, resolveOrgAccess, resolveWorkspace } from "../../lib/auth.ts";
import { newId, slugify } from "../../lib/crypto.ts";
import { logEvent } from "../../lib/log.ts";

export const channelRoutes = new Hono<AppBindings>();

channelRoutes.get("/api/orgs/:orgRef/channels", requireAuth, async (c) => {
	const auth = c.get("auth");
	const db = c.get("db");
	const resolved = await resolveOrgAccess(db, auth, c.req.param("orgRef"));
	if ("error" in resolved) {
		return c.json({ error: resolved.error }, resolved.status);
	}

	const orgId = resolved.access.orgId;
	const wsQuery = (c.req.query("workspace") ?? "").trim();
	const orgOnly = c.req.query("orgOnly") === "true";

	const whereParts = ["c.org_id = ?"];
	const binds: unknown[] = [orgId];

	if (orgOnly) {
		whereParts.push("c.workspace_id IS NULL");
	} else if (wsQuery) {
		const ws = await resolveWorkspace(db, orgId, wsQuery);
		if (!ws) return c.json({ error: `Workspace '${wsQuery}' not found` }, 404);
		whereParts.push("c.workspace_id = ?");
		binds.push(ws.id);
	}

	const rows = await db
		.prepare(
			`SELECT c.id, c.workspace_id, w.slug AS workspace_slug, w.name AS workspace_name,
			c.slug, c.name, c.description, c.created_at,
			(SELECT COUNT(*) FROM entries e WHERE e.channel_id = c.id AND e.thread_id IS NULL AND e.status != 'deleted') AS entry_count,
			(SELECT MAX(e.created_at) FROM entries e WHERE e.channel_id = c.id AND e.status != 'deleted') AS last_activity
		FROM channels c
		LEFT JOIN workspaces w ON w.id = c.workspace_id
		WHERE ${whereParts.join(" AND ")}
		ORDER BY CASE WHEN c.workspace_id IS NULL THEN 0 ELSE 1 END, w.slug ASC, c.slug ASC`,
		)
		.bind(...binds)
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
		}>();

	return c.json({
		org: { id: orgId, slug: resolved.access.orgSlug, name: resolved.access.orgName },
		channels: (rows.results ?? []).map((ch) => ({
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

interface CreateChannelBody {
	name?: string;
	slug?: string;
	description?: string;
	workspace?: string | null;
}

channelRoutes.post("/api/orgs/:orgRef/channels", requireAuth, async (c) => {
	const auth = c.get("auth");
	const db = c.get("db");
	const resolved = await resolveOrgAccess(db, auth, c.req.param("orgRef"));
	if ("error" in resolved) {
		return c.json({ error: resolved.error }, resolved.status);
	}

	const orgId = resolved.access.orgId;
	const body = await c.req.json<CreateChannelBody>().catch(() => ({}) as CreateChannelBody);
	const rawName = (body.name ?? body.slug ?? "").trim().replace(/^#/, "");
	if (!rawName) return c.json({ error: "name is required" }, 400);

	const slug = slugify(body.slug ? body.slug.replace(/^#/, "") : rawName);
	if (!slug) return c.json({ error: "Channel name must include alphanumeric characters" }, 400);

	let workspaceId: string | null = null;
	let workspaceSlug: string | null = null;
	let workspaceName: string | null = null;
	const wsRef = (body.workspace ?? "").trim();
	if (wsRef) {
		const ws = await resolveWorkspace(db, orgId, wsRef);
		if (!ws) return c.json({ error: `Workspace '${wsRef}' not found` }, 404);
		workspaceId = ws.id;
		workspaceSlug = ws.slug;
		workspaceName = ws.name;
	}

	const existing = workspaceId
		? await db
				.prepare("SELECT id FROM channels WHERE workspace_id = ? AND slug = ?")
				.bind(workspaceId, slug)
				.first<{ id: string }>()
		: await db
				.prepare("SELECT id FROM channels WHERE org_id = ? AND workspace_id IS NULL AND slug = ?")
				.bind(orgId, slug)
				.first<{ id: string }>();

	if (existing) {
		const scopeLabel = workspaceSlug
			? `workspace '${workspaceSlug}'`
			: `organization '${resolved.access.orgSlug}'`;
		return c.json({ error: `Channel '#${slug}' already exists in ${scopeLabel}` }, 409);
	}

	const now = new Date().toISOString();
	const channelId = newId("chn");
	const description = (body.description ?? "").trim();

	await db
		.prepare(
			`INSERT INTO channels (id, org_id, workspace_id, slug, name, description, created_at)
		VALUES (?, ?, ?, ?, ?, ?, ?)`,
		)
		.bind(channelId, orgId, workspaceId, slug, rawName, description, now)
		.run();

	logEvent("info", "channel.created", {
		orgId,
		workspaceId,
		channelId,
		slug,
		userId: auth.userId,
	});

	return c.json(
		{
			channel: {
				id: channelId,
				orgId,
				scope: workspaceId ? ("workspace" as const) : ("org" as const),
				workspaceId,
				workspaceSlug,
				workspaceName,
				slug,
				name: rawName,
				description,
				createdAt: now,
			},
		},
		201,
	);
});
