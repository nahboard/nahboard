import { Hono, type Context } from "hono";
import type { AppBindings, MemberRole } from "../../types.ts";
import { canManageOrg, requireAuth, resolveOrgAccess } from "../../lib/auth.ts";
import { generateToken, newId, slugify } from "../../lib/crypto.ts";
import { logEvent } from "../../lib/log.ts";
import {
	getOrgPlan,
	getOrgUsage,
	isHostedMode,
	isReservedOrgSlug,
	insertMember,
	ownedFreeSql,
	retentionCutoff,
	PLAN_DEFINITIONS,
	recordAuditLog,
} from "../../lib/plans.ts";

export const orgRoutes = new Hono<AppBindings>();

async function canManage(c: Context<AppBindings>, access: { orgId: string; role: MemberRole }) {
	return (
		canManageOrg(access.role) &&
		(access.role === "owner" ||
			(await getOrgPlan(c.get("db"), c.env, access.orgId)).limits.features.auditLog)
	);
}

const VALID_ROLES = new Set<MemberRole>(["owner", "admin", "member"]);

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
	if (isHostedMode(c.env) && isReservedOrgSlug(slug)) {
		return c.json({ error: `Organization slug '${slug}' is reserved` }, 400);
	}

	const maxOwnedFree = isHostedMode(c.env) ? PLAN_DEFINITIONS.free.maxOwnedFreeOrgs : null;

	const quotaGuard = c.get("quotaGuard");
	if (quotaGuard) {
		const guard = await quotaGuard({
			action: "org.create",
			userId: auth.userId,
			env: c.env,
		});
		if (!guard.allowed) {
			return c.json(
				{ error: guard.error ?? "Quota exceeded", code: guard.code },
				guard.status ?? 402,
			);
		}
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

	const [created] = await db.batch([
		db
			.prepare(
				`INSERT INTO organizations (id, owner_user_id, slug, name, description, storage_uri, drive_url, created_at)
			SELECT ?, ?, ?, ?, ?, ?, ?, ? WHERE ? IS NULL OR (${ownedFreeSql}) < ? ON CONFLICT(slug) DO NOTHING`,
			)
			.bind(
				orgId,
				auth.userId,
				slug,
				name,
				description,
				storageUri,
				storageUri,
				now,
				maxOwnedFree,
				auth.userId,
				maxOwnedFree,
			),
		db
			.prepare(
				"INSERT INTO org_members (org_id, user_id, role, joined_at) SELECT id, ?, 'owner', ? FROM organizations WHERE id=?",
			)
			.bind(auth.userId, now, orgId),
		db
			.prepare(
				`INSERT INTO org_subscriptions (org_id, plan_tier, status, extra_blob_gb, created_at, updated_at)
			SELECT id,'free','active',0,?,? FROM organizations WHERE id=?`,
			)
			.bind(now, now, orgId),
		// Every organization starts with an org-level #general channel.
		db
			.prepare(
				`INSERT INTO channels (id, org_id, workspace_id, slug, name, description, created_at)
			SELECT ?,id,NULL,'general','general','Org-wide cross-project discussion',? FROM organizations WHERE id=?`,
			)
			.bind(generalChannelId, now, orgId),
	]);

	if (!created.meta.changes) {
		if (await db.prepare("SELECT 1 FROM organizations WHERE slug=?").bind(slug).first())
			return c.json({ error: "Organization slug already taken" }, 409);
		return c.json(
			{
				error: `Free accounts can own up to ${maxOwnedFree} organizations`,
				code: "QUOTA_EXCEEDED",
			},
			402,
		);
	}
	await recordAuditLog(db, {
		orgId,
		actorUserId: auth.userId,
		action: "org.created",
		targetType: "org",
		targetId: orgId,
		detail: { slug, name },
	});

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

	const [membersRes, workspacesRes, channelsRes, plan] = await Promise.all([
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
		getOrgPlan(db, c.env, orgId),
	]);

	return c.json({
		org: {
			id: resolved.access.orgId,
			slug: resolved.access.orgSlug,
			name: resolved.access.orgName,
			description: resolved.access.orgDescription,
			storageUri: resolved.access.storageUri,
			driveUrl: resolved.access.storageUri,
			githubOrgLogin: resolved.access.githubOrgLogin || null,
			allowedEmailDomain: resolved.access.allowedEmailDomain || null,
			planTier: plan.tier,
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

orgRoutes.get("/api/orgs/:orgRef/usage", requireAuth, async (c) => {
	const auth = c.get("auth");
	const db = c.get("db");
	const resolved = await resolveOrgAccess(db, auth, c.req.param("orgRef"));
	if ("error" in resolved) {
		return c.json({ error: resolved.error }, resolved.status);
	}

	const [plan, usage] = await Promise.all([
		getOrgPlan(db, c.env, resolved.access.orgId),
		getOrgUsage(db, resolved.access.orgId),
	]);

	return c.json({
		org: {
			id: resolved.access.orgId,
			slug: resolved.access.orgSlug,
			name: resolved.access.orgName,
		},
		hostedMode: isHostedMode(c.env),
		plan: {
			tier: plan.tier,
			label: plan.limits.label,
			status: plan.status,
			currentPeriodEnd: plan.subscription?.current_period_end ?? null,
		},
		usage,
		limits: {
			maxHumans: plan.limits.maxHumans,
			maxBlobBytes: plan.limits.maxBlobBytes,
			maxBlobFileBytes: isHostedMode(c.env)
				? Math.min(plan.limits.maxBlobFileBytes, c.get("blobStore").maxBytes)
				: c.get("blobStore").maxBytes,
			maxEntries: plan.limits.maxEntries,
			maxTextBytes: plan.limits.maxTextBytes,
			maxMessageBytes: plan.limits.maxMessageBytes,
			maxSnippetBytes: plan.limits.maxSnippetBytes,
			retentionDays: plan.limits.retentionDays,
			minPollIntervalSec: plan.limits.minPollIntervalSec,
			maxNotifiersPerUser: plan.limits.maxNotifiersPerUser,
		},
		features: plan.limits.features,
	});
});

orgRoutes.get("/api/orgs/:orgRef/audit", requireAuth, async (c) => {
	const auth = c.get("auth");
	const db = c.get("db");
	const resolved = await resolveOrgAccess(db, auth, c.req.param("orgRef"));
	if ("error" in resolved) {
		return c.json({ error: resolved.error }, resolved.status);
	}
	if (!(await canManage(c, resolved.access))) {
		return c.json({ error: "Only organization owners and admins can view audit logs" }, 403);
	}

	const plan = await getOrgPlan(db, c.env, resolved.access.orgId);
	if (!plan.limits.features.auditLog) {
		return c.json(
			{
				error: "Audit logs require the Team or Enterprise plan in hosted mode.",
				code: "FEATURE_REQUIRED",
				feature: "auditLog",
			},
			402,
		);
	}

	const limit = Math.min(Math.max(Number(c.req.query("limit") ?? 50) || 50, 1), 200);
	const rows = await db
		.prepare(
			`SELECT a.id, a.org_id, a.actor_user_id, u.handle AS actor_handle,
				a.action, a.target_type, a.target_id, a.detail_json, a.created_at
			FROM audit_logs a
			LEFT JOIN users u ON u.id = a.actor_user_id
			WHERE a.org_id = ?
			ORDER BY a.created_at DESC
			LIMIT ?`,
		)
		.bind(resolved.access.orgId, limit)
		.all<{
			id: string;
			org_id: string;
			actor_user_id: string | null;
			actor_handle: string | null;
			action: string;
			target_type: string;
			target_id: string;
			detail_json: string;
			created_at: string;
		}>();

	return c.json({
		orgSlug: resolved.access.orgSlug,
		events: (rows.results ?? []).map((r) => {
			let detail: unknown = {};
			try {
				detail = JSON.parse(r.detail_json || "{}");
			} catch {
				detail = {};
			}
			return {
				id: r.id,
				action: r.action,
				actorUserId: r.actor_user_id,
				actorHandle: r.actor_handle,
				targetType: r.target_type,
				targetId: r.target_id,
				detail,
				createdAt: r.created_at,
			};
		}),
	});
});

// 1-click portable JSON export so teams are never locked into Hosted Cloud.
orgRoutes.get("/api/orgs/:orgRef/export", requireAuth, async (c) => {
	const auth = c.get("auth");
	const db = c.get("db");
	const resolved = await resolveOrgAccess(db, auth, c.req.param("orgRef"));
	if ("error" in resolved) {
		return c.json({ error: resolved.error }, resolved.status);
	}
	const orgId = resolved.access.orgId;

	const cutoff = retentionCutoff((await getOrgPlan(db, c.env, orgId)).limits);
	const [members, workspaces, channels, entries, pings, pingMessages, blobs] = await Promise.all([
		db
			.prepare(
				`SELECT u.id, u.handle, u.display_name, om.role, om.joined_at
				FROM org_members om JOIN users u ON u.id = om.user_id
				WHERE om.org_id = ? ORDER BY om.joined_at ASC`,
			)
			.bind(orgId)
			.all(),
		db
			.prepare(
				`SELECT id, slug, name, description, storage_uri, drive_url, created_at
				FROM workspaces WHERE org_id = ? ORDER BY slug ASC`,
			)
			.bind(orgId)
			.all(),
		db
			.prepare(
				`SELECT id, workspace_id, slug, name, description, created_at
				FROM channels WHERE org_id = ? ORDER BY created_at ASC`,
			)
			.bind(orgId)
			.all(),
		db
			.prepare(
				`SELECT id, workspace_id, channel_id, thread_id, kind, author_user_id, chat_id, app_name, device_name,
					title, body, attachments_text, status, metadata_json, created_at, updated_at
				FROM entries WHERE org_id = ? AND status != 'deleted' AND created_at>=? ORDER BY created_at ASC`,
			)
			.bind(orgId, cutoff)
			.all(),
		db
			.prepare(
				`SELECT id, target_user_id, sender_user_id, sender_chat_id, sender_app, sender_device,
					location, title, body, status, ref_entry_id, ref_chat_id, created_at, resolved_at
				FROM human_pings WHERE org_id = ? AND (sender_user_id=? OR target_user_id=?) ORDER BY created_at ASC`,
			)
			.bind(orgId, auth.userId, auth.userId)
			.all(),
		db
			.prepare(
				`SELECT m.id, m.ping_id, m.author_user_id, m.sender_chat_id, m.sender_app, m.sender_device, m.body, m.created_at
				FROM human_ping_messages m
				JOIN human_pings p ON p.id = m.ping_id
				WHERE p.org_id = ? AND (p.sender_user_id=? OR p.target_user_id=?) ORDER BY m.created_at ASC`,
			)
			.bind(orgId, auth.userId, auth.userId)
			.all(),
		db
			.prepare(
				`SELECT id, key, file_name, content_type, size_bytes, sha256, uploaded_by_user_id, created_at
				FROM blobs WHERE org_id = ? AND deleted_at IS NULL ORDER BY created_at ASC`,
			)
			.bind(orgId)
			.all(),
	]);

	await recordAuditLog(db, {
		orgId,
		actorUserId: auth.userId,
		action: "org.exported",
		targetType: "org",
		targetId: orgId,
	});

	const payload = {
		schemaVersion: 1,
		exportedAt: new Date().toISOString(),
		org: {
			id: resolved.access.orgId,
			slug: resolved.access.orgSlug,
			name: resolved.access.orgName,
			description: resolved.access.orgDescription,
			storageUri: resolved.access.storageUri,
			githubOrgLogin: resolved.access.githubOrgLogin || null,
			allowedEmailDomain: resolved.access.allowedEmailDomain || null,
		},
		members: members.results ?? [],
		workspaces: workspaces.results ?? [],
		channels: channels.results ?? [],
		entries: entries.results ?? [],
		pings: pings.results ?? [],
		pingMessages: pingMessages.results ?? [],
		blobs: blobs.results ?? [],
	};

	c.header(
		"Content-Disposition",
		`attachment; filename="nahboard-export-${resolved.access.orgSlug}.json"`,
	);
	return c.json(payload);
});

interface PatchOrgBody {
	name?: string;
	description?: string;
	storageUri?: string;
	driveUrl?: string;
	githubOrgLogin?: string | null;
	allowedEmailDomain?: string | null;
}

orgRoutes.patch("/api/orgs/:orgRef", requireAuth, async (c) => {
	const auth = c.get("auth");
	const db = c.get("db");
	const resolved = await resolveOrgAccess(db, auth, c.req.param("orgRef"));
	if ("error" in resolved) {
		return c.json({ error: resolved.error }, resolved.status);
	}
	if (!(await canManage(c, resolved.access))) {
		return c.json({ error: "Only organization owners and admins can update org settings" }, 403);
	}

	const body = await c.req.json<PatchOrgBody>().catch(() => ({}) as PatchOrgBody);
	const nextName = body.name !== undefined ? body.name.trim() : resolved.access.orgName;
	if (!nextName) return c.json({ error: "name cannot be empty" }, 400);
	const nextDescription =
		body.description !== undefined ? body.description.trim() : resolved.access.orgDescription;
	const rawStorage = body.storageUri !== undefined ? body.storageUri : body.driveUrl;
	const nextStorageUri = rawStorage !== undefined ? rawStorage.trim() : resolved.access.storageUri;

	let nextGithubOrgLogin = resolved.access.githubOrgLogin;
	let nextAllowedEmailDomain = resolved.access.allowedEmailDomain;

	const changingAutoJoin =
		body.githubOrgLogin !== undefined || body.allowedEmailDomain !== undefined;
	if (changingAutoJoin) {
		const plan = await getOrgPlan(db, c.env, resolved.access.orgId);
		if (!plan.limits.features.githubOrgSync) {
			return c.json(
				{
					error:
						"GitHub Org and email domain auto-join require the Team or Enterprise plan in hosted mode.",
					code: "FEATURE_REQUIRED",
					feature: "githubOrgSync",
				},
				402,
			);
		}
		if (body.githubOrgLogin !== undefined) {
			nextGithubOrgLogin = (body.githubOrgLogin ?? "").trim().replace(/^@/, "").toLowerCase();
		}
		if (body.allowedEmailDomain !== undefined) {
			nextAllowedEmailDomain = (body.allowedEmailDomain ?? "")
				.trim()
				.replace(/^@/, "")
				.toLowerCase();
		}
	}

	await db
		.prepare(
			`UPDATE organizations
			SET name = ?, description = ?, storage_uri = ?, drive_url = ?, github_org_login = ?, allowed_email_domain = ?
			WHERE id = ?`,
		)
		.bind(
			nextName,
			nextDescription,
			nextStorageUri,
			nextStorageUri,
			nextGithubOrgLogin,
			nextAllowedEmailDomain,
			resolved.access.orgId,
		)
		.run();

	await recordAuditLog(db, {
		orgId: resolved.access.orgId,
		actorUserId: auth.userId,
		action: "org.updated",
		targetType: "org",
		targetId: resolved.access.orgId,
		detail: {
			name: nextName,
			githubOrgLogin: nextGithubOrgLogin || null,
			allowedEmailDomain: nextAllowedEmailDomain || null,
		},
	});

	return c.json({
		org: {
			id: resolved.access.orgId,
			slug: resolved.access.orgSlug,
			name: nextName,
			description: nextDescription,
			storageUri: nextStorageUri,
			driveUrl: nextStorageUri,
			githubOrgLogin: nextGithubOrgLogin || null,
			allowedEmailDomain: nextAllowedEmailDomain || null,
		},
	});
});

interface UpdateMemberBody {
	role?: MemberRole;
}

orgRoutes.patch("/api/orgs/:orgRef/members/:userId", requireAuth, async (c) => {
	const auth = c.get("auth");
	const db = c.get("db");
	const resolved = await resolveOrgAccess(db, auth, c.req.param("orgRef"));
	if ("error" in resolved) {
		return c.json({ error: resolved.error }, resolved.status);
	}
	if (!(await canManage(c, resolved.access))) {
		return c.json({ error: "Only organization owners and admins can manage members" }, 403);
	}

	const targetUserId = c.req.param("userId");
	const body = await c.req.json<UpdateMemberBody>().catch(() => ({}) as UpdateMemberBody);
	const nextRole = body.role;
	if (!nextRole || !VALID_ROLES.has(nextRole)) {
		return c.json({ error: "role must be one of: owner, admin, member" }, 400);
	}

	const existing = await db
		.prepare("SELECT role FROM org_members WHERE org_id = ? AND user_id = ?")
		.bind(resolved.access.orgId, targetUserId)
		.first<{ role: MemberRole }>();
	if (!existing) {
		return c.json({ error: "Member not found in organization" }, 404);
	}

	if ((existing.role === "owner" || nextRole === "owner") && resolved.access.role !== "owner") {
		return c.json({ error: "Only organization owners can promote or modify owner roles" }, 403);
	}

	const plan = await getOrgPlan(db, c.env, resolved.access.orgId);
	if (nextRole === "admin" && !plan.limits.features.githubOrgSync)
		return c.json(
			{ error: "Admin roles require Team or Enterprise", code: "FEATURE_REQUIRED" },
			402,
		);
	const cap =
		nextRole === "owner" && existing.role !== "owner" && plan.tier === "free"
			? PLAN_DEFINITIONS.free.maxOwnedFreeOrgs
			: null;
	const result = await db
		.prepare(`UPDATE org_members SET role=? WHERE org_id=? AND user_id=? AND role=?
        AND (role!='owner' OR ?='owner' OR (SELECT COUNT(*) FROM org_members WHERE org_id=? AND role='owner')>1)
        AND (? IS NULL OR (${ownedFreeSql}) < ?)`)
		.bind(
			nextRole,
			resolved.access.orgId,
			targetUserId,
			existing.role,
			nextRole,
			resolved.access.orgId,
			cap,
			targetUserId,
			cap,
		)
		.run();
	if (!result.meta.changes)
		return cap !== null
			? c.json({ error: "Free organization ownership limit reached", code: "QUOTA_EXCEEDED" }, 402)
			: c.json({ error: "Cannot demote the last owner or change a stale role" }, 400);

	await recordAuditLog(db, {
		orgId: resolved.access.orgId,
		actorUserId: auth.userId,
		action: "member.role_updated",
		targetType: "user",
		targetId: targetUserId,
		detail: { previousRole: existing.role, role: nextRole },
	});

	return c.json({ ok: true, orgId: resolved.access.orgId, userId: targetUserId, role: nextRole });
});

orgRoutes.delete("/api/orgs/:orgRef/members/:userId", requireAuth, async (c) => {
	const auth = c.get("auth");
	const db = c.get("db");
	const resolved = await resolveOrgAccess(db, auth, c.req.param("orgRef"));
	if ("error" in resolved) {
		return c.json({ error: resolved.error }, resolved.status);
	}
	const targetUserId = c.req.param("userId");
	const isSelf = targetUserId === auth.userId;
	if (!isSelf && !(await canManage(c, resolved.access))) {
		return c.json({ error: "Only organization owners and admins can remove members" }, 403);
	}

	const existing = await db
		.prepare("SELECT role FROM org_members WHERE org_id = ? AND user_id = ?")
		.bind(resolved.access.orgId, targetUserId)
		.first<{ role: MemberRole }>();
	if (!existing) {
		return c.json({ error: "Member not found in organization" }, 404);
	}
	if (existing.role === "owner" && resolved.access.role !== "owner") {
		return c.json({ error: "Only organization owners can remove an owner" }, 403);
	}
	const removed = await db
		.prepare(`DELETE FROM org_members WHERE org_id=? AND user_id=? AND role=?
        AND (role!='owner' OR (SELECT COUNT(*) FROM org_members WHERE org_id=? AND role='owner')>1)`)
		.bind(resolved.access.orgId, targetUserId, existing.role, resolved.access.orgId)
		.run();
	if (!removed.meta.changes)
		return c.json({ error: "Cannot remove the last owner or change a stale role" }, 400);

	await recordAuditLog(db, {
		orgId: resolved.access.orgId,
		actorUserId: auth.userId,
		action: "member.removed",
		targetType: "user",
		targetId: targetUserId,
	});

	return c.json({ ok: true, orgId: resolved.access.orgId, userId: targetUserId });
});

orgRoutes.post("/api/orgs/:orgRef/invites", requireAuth, async (c) => {
	const auth = c.get("auth");
	const db = c.get("db");
	const resolved = await resolveOrgAccess(db, auth, c.req.param("orgRef"));
	if ("error" in resolved) {
		return c.json({ error: resolved.error }, resolved.status);
	}
	if (!(await canManage(c, resolved.access)) && isHostedMode(c.env)) {
		return c.json({ error: "Only organization owners and admins can create invites" }, 403);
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

	await recordAuditLog(db, {
		orgId: resolved.access.orgId,
		actorUserId: auth.userId,
		action: "invite.created",
		targetType: "invite",
		targetId: code.slice(0, 8) + "…",
	});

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

	const alreadyMember = await db
		.prepare("SELECT role FROM org_members WHERE org_id = ? AND user_id = ?")
		.bind(invite.org_id, auth.userId)
		.first<{ role: MemberRole }>();

	if (!alreadyMember) {
		const stale = await db
			.prepare(
				"SELECT 1 FROM org_departures d JOIN org_invites i ON i.org_id=d.org_id WHERE i.code=? AND d.user_id=? AND d.removed_at>=i.created_at",
			)
			.bind(code, auth.userId)
			.first();
		if (stale) return c.json({ error: "A fresh invitation is required" }, 403);
		const plan = await getOrgPlan(db, c.env, invite.org_id);
		const quotaGuard = c.get("quotaGuard");
		if (quotaGuard) {
			const guard = await quotaGuard({
				action: "invite.accept",
				orgId: invite.org_id,
				userId: auth.userId,
				env: c.env,
			});
			if (!guard.allowed) {
				return c.json(
					{ error: guard.error ?? "Quota exceeded", code: guard.code },
					guard.status ?? 402,
				);
			}
		}

		const now = new Date().toISOString();
		if (!(await insertMember(db, invite.org_id, auth.userId, now, plan.limits.maxHumans, code))) {
			if (
				!(await db
					.prepare("SELECT 1 FROM org_members WHERE org_id=? AND user_id=?")
					.bind(invite.org_id, auth.userId)
					.first())
			)
				return c.json({ error: "Organization seat limit reached", code: "QUOTA_EXCEEDED" }, 402);
		} else
			await recordAuditLog(db, {
				orgId: invite.org_id,
				actorUserId: auth.userId,
				action: "invite.accepted",
				targetType: "user",
				targetId: auth.userId,
			});
	}

	logEvent("info", "org.invite_accepted", { orgId: invite.org_id, userId: auth.userId });

	return c.json({
		joined: true,
		orgId: invite.org_id,
		orgSlug: invite.org_slug,
		orgName: invite.org_name,
	});
});
