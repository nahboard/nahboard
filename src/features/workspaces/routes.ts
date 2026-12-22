import { Hono } from "hono";
import type { AppBindings } from "../../types.ts";
import { requireAuth, resolveOrgAccess, resolveWorkspace } from "../../lib/auth.ts";
import { generateToken, newId, sha256Hex, slugify } from "../../lib/crypto.ts";
import { logEvent } from "../../lib/log.ts";

export const workspaceRoutes = new Hono<AppBindings>();

workspaceRoutes.get("/api/orgs/:orgRef/workspaces", requireAuth, async (c) => {
	const auth = c.get("auth");
	const db = c.get("db");
	const resolved = await resolveOrgAccess(db, auth, c.req.param("orgRef"));
	if ("error" in resolved) {
		return c.json({ error: resolved.error }, resolved.status);
	}

	const rows = await db
		.prepare(
			`SELECT w.id, w.slug, w.name, w.description, w.storage_uri, w.drive_url, w.created_at,
			(SELECT COUNT(*) FROM channels ch WHERE ch.workspace_id = w.id) AS channel_count,
			(SELECT MAX(e.created_at) FROM entries e WHERE e.workspace_id = w.id AND e.status != 'deleted') AS last_activity
		FROM workspaces w
		WHERE w.org_id = ?
		ORDER BY w.slug ASC`,
		)
		.bind(resolved.access.orgId)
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
		}>();

	return c.json({
		org: {
			id: resolved.access.orgId,
			slug: resolved.access.orgSlug,
			name: resolved.access.orgName,
		},
		workspaces: (rows.results ?? []).map((w) => {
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
	});
});

interface CreateWorkspaceBody {
	name?: string;
	slug?: string;
	description?: string;
	storageUri?: string;
	driveUrl?: string;
}

workspaceRoutes.post("/api/orgs/:orgRef/workspaces", requireAuth, async (c) => {
	const auth = c.get("auth");
	const db = c.get("db");
	const resolved = await resolveOrgAccess(db, auth, c.req.param("orgRef"));
	if ("error" in resolved) {
		return c.json({ error: resolved.error }, resolved.status);
	}

	const body = await c.req.json<CreateWorkspaceBody>().catch(() => ({}) as CreateWorkspaceBody);
	const name = (body.name ?? "").trim();
	if (!name) return c.json({ error: "name is required" }, 400);

	const slug = slugify(body.slug ?? name);
	if (!slug) return c.json({ error: "Workspace name must include alphanumeric characters" }, 400);

	const existing = await db
		.prepare("SELECT id FROM workspaces WHERE org_id = ? AND slug = ?")
		.bind(resolved.access.orgId, slug)
		.first<{ id: string }>();
	if (existing) {
		return c.json(
			{ error: `Workspace '${slug}' already exists in organization '${resolved.access.orgSlug}'` },
			409,
		);
	}

	const now = new Date().toISOString();
	const workspaceId = newId("ws");
	const generalChannelId = newId("chn");
	const ingestSecret = generateToken("ing");
	const ingestSecretHash = await sha256Hex(ingestSecret);
	const description = (body.description ?? "").trim();
	const storageUri = (body.storageUri ?? body.driveUrl ?? "").trim();

	await db.batch([
		db
			.prepare(
				`INSERT INTO workspaces (id, org_id, slug, name, description, storage_uri, drive_url, ingest_secret_hash, created_at)
			VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			)
			.bind(
				workspaceId,
				resolved.access.orgId,
				slug,
				name,
				description,
				storageUri,
				storageUri,
				ingestSecretHash,
				now,
			),
		// Every workspace starts with its own #general channel.
		db
			.prepare(
				`INSERT INTO channels (id, org_id, workspace_id, slug, name, description, created_at)
			VALUES (?, ?, ?, 'general', 'general', ?, ?)`,
			)
			.bind(
				generalChannelId,
				resolved.access.orgId,
				workspaceId,
				`General channel for ${name}`,
				now,
			),
	]);

	logEvent("info", "workspace.created", {
		orgId: resolved.access.orgId,
		workspaceId,
		slug,
		userId: auth.userId,
	});

	return c.json(
		{
			workspace: {
				id: workspaceId,
				orgId: resolved.access.orgId,
				orgSlug: resolved.access.orgSlug,
				slug,
				name,
				description,
				storageUri,
				driveUrl: storageUri,
				createdAt: now,
			},
			defaultChannel: {
				id: generalChannelId,
				slug: "general",
				name: "general",
				scope: "workspace" as const,
			},
			ingestSecret,
		},
		201,
	);
});

workspaceRoutes.get("/api/orgs/:orgRef/workspaces/:wsRef", requireAuth, async (c) => {
	const auth = c.get("auth");
	const db = c.get("db");
	const resolved = await resolveOrgAccess(db, auth, c.req.param("orgRef"));
	if ("error" in resolved) {
		return c.json({ error: resolved.error }, resolved.status);
	}

	const ws = await resolveWorkspace(db, resolved.access.orgId, c.req.param("wsRef"));
	if (!ws) return c.json({ error: "Workspace not found" }, 404);

	const channels = await db
		.prepare(
			`SELECT id, slug, name, description, created_at
		FROM channels
		WHERE workspace_id = ?
		ORDER BY slug ASC`,
		)
		.bind(ws.id)
		.all<{ id: string; slug: string; name: string; description: string; created_at: string }>();

	return c.json({
		workspace: {
			...ws,
			orgSlug: resolved.access.orgSlug,
		},
		channels: (channels.results ?? []).map((ch) => ({
			id: ch.id,
			scope: "workspace" as const,
			workspaceId: ws.id,
			workspaceSlug: ws.slug,
			slug: ch.slug,
			name: ch.name,
			description: ch.description,
			createdAt: ch.created_at,
		})),
	});
});

interface PatchWorkspaceBody {
	name?: string;
	description?: string;
	storageUri?: string;
	driveUrl?: string;
}

workspaceRoutes.patch("/api/orgs/:orgRef/workspaces/:wsRef", requireAuth, async (c) => {
	const auth = c.get("auth");
	const db = c.get("db");
	const resolved = await resolveOrgAccess(db, auth, c.req.param("orgRef"));
	if ("error" in resolved) {
		return c.json({ error: resolved.error }, resolved.status);
	}

	const ws = await resolveWorkspace(db, resolved.access.orgId, c.req.param("wsRef"));
	if (!ws) return c.json({ error: "Workspace not found" }, 404);

	const body = await c.req.json<PatchWorkspaceBody>().catch(() => ({}) as PatchWorkspaceBody);
	const nextName = body.name !== undefined ? body.name.trim() : ws.name;
	if (!nextName) return c.json({ error: "name cannot be empty" }, 400);
	const nextDescription = body.description !== undefined ? body.description.trim() : ws.description;
	const rawStorage = body.storageUri !== undefined ? body.storageUri : body.driveUrl;
	const nextStorageUri = rawStorage !== undefined ? rawStorage.trim() : ws.storageUri;

	await db
		.prepare(
			"UPDATE workspaces SET name = ?, description = ?, storage_uri = ?, drive_url = ? WHERE id = ?",
		)
		.bind(nextName, nextDescription, nextStorageUri, nextStorageUri, ws.id)
		.run();

	return c.json({
		workspace: {
			id: ws.id,
			orgId: ws.orgId,
			slug: ws.slug,
			name: nextName,
			description: nextDescription,
			storageUri: nextStorageUri,
			driveUrl: nextStorageUri,
		},
	});
});

workspaceRoutes.post(
	"/api/orgs/:orgRef/workspaces/:wsRef/rotate-ingest-secret",
	requireAuth,
	async (c) => {
		const auth = c.get("auth");
		const db = c.get("db");
		const resolved = await resolveOrgAccess(db, auth, c.req.param("orgRef"));
		if ("error" in resolved) {
			return c.json({ error: resolved.error }, resolved.status);
		}
		if (resolved.access.role !== "owner") {
			return c.json({ error: "Only organization owners can rotate ingest secrets" }, 403);
		}

		const ws = await resolveWorkspace(db, resolved.access.orgId, c.req.param("wsRef"));
		if (!ws) return c.json({ error: "Workspace not found" }, 404);

		const ingestSecret = generateToken("ing");
		const ingestSecretHash = await sha256Hex(ingestSecret);
		await db
			.prepare("UPDATE workspaces SET ingest_secret_hash = ? WHERE id = ?")
			.bind(ingestSecretHash, ws.id)
			.run();

		return c.json({ workspaceId: ws.id, ingestSecret });
	},
);
