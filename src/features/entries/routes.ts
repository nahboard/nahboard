import { Hono } from "hono";
import type {
	AppBindings,
	AttachmentKind,
	AttachmentRef,
	EntryKind,
	EntryMetadata,
	EntryRecord,
	EntrySender,
	EntryStatus,
} from "../../types.ts";
import { requireAuth, resolveChannel, resolveOrgAccess, resolveWorkspace } from "../../lib/auth.ts";
import { newId, slugify } from "../../lib/crypto.ts";
import { buildFtsQuery } from "../../lib/fts.ts";
import { scanForSecrets } from "../../lib/guardrails.ts";
import { logEvent } from "../../lib/log.ts";
import { formatBytes, getOrgPlan, getOrgUsage, isHostedMode } from "../../lib/plans.ts";
import { createNotificationsForEntry } from "../notifications/routes.ts";

export const entryRoutes = new Hono<AppBindings>();

const VALID_KINDS = new Set<string>(["message", "snippet"]);

function normalizeKind(kind: string | undefined): EntryKind {
	return kind === "snippet" ? "snippet" : "message";
}

function parseMetadata(raw: string | null | undefined): EntryMetadata {
	if (!raw) return {};
	try {
		const parsed: unknown = JSON.parse(raw);
		return typeof parsed === "object" && parsed !== null ? (parsed as EntryMetadata) : {};
	} catch {
		return {};
	}
}

function countWords(text: string): number {
	const trimmed = text.trim();
	if (!trimmed) return 0;
	return trimmed.split(/\s+/).length;
}

function parseSinceParam(raw: string | undefined): string | null {
	if (!raw) return null;
	const rel = /^(\d+)([mhd])$/i.exec(raw.trim());
	if (rel) {
		const value = Number(rel[1]);
		const unit = rel[2].toLowerCase();
		const ms =
			unit === "m" ? value * 60_000 : unit === "h" ? value * 3_600_000 : value * 86_400_000;
		return new Date(Date.now() - ms).toISOString();
	}
	const parsed = Date.parse(raw);
	return Number.isNaN(parsed) ? null : new Date(parsed).toISOString();
}

const VALID_ATTACHMENT_KINDS = new Set<AttachmentKind>(["artifact", "blob", "url", "gdrive"]);

function normalizeAttachments(
	raw: Array<{ name?: string; uri?: string; kind?: string; note?: string }> | undefined,
): AttachmentRef[] {
	if (!Array.isArray(raw)) return [];
	const out: AttachmentRef[] = [];
	for (const item of raw.slice(0, 16)) {
		if (!item || typeof item.uri !== "string") continue;
		const rawUri = item.uri.trim();
		if (!rawUri) continue;
		const isHttp = /^https?:\/\//i.test(rawUri);
		const isDriveHost = /^https?:\/\/(?:drive|docs)\.google\.com\//i.test(rawUri);
		const schemeMatch = /^([a-z][a-z0-9+.-]*):\/\//i.exec(rawUri);

		let uri: string;
		if (isHttp) {
			uri = rawUri;
		} else if (schemeMatch) {
			const scheme = schemeMatch[1].toLowerCase();
			const rest = rawUri.slice(schemeMatch[0].length).replace(/^\/+/, "");
			uri = `${scheme}://${rest}`;
		} else {
			// Normalize bare relative paths to artifact://<path> so external assets stay distinct from git paths.
			uri = `artifact://${rawUri.replace(/^\/+/, "")}`;
		}

		const pathForName = uri.replace(/^[a-z][a-z0-9+.-]*:\/\//i, "");
		const derivedName = pathForName.split("/").filter(Boolean).pop() || uri;
		const name = (typeof item.name === "string" ? item.name.trim() : "") || derivedName;

		let kind: AttachmentKind;
		if (typeof item.kind === "string" && VALID_ATTACHMENT_KINDS.has(item.kind as AttachmentKind)) {
			kind = item.kind as AttachmentKind;
		} else if (uri.startsWith("blob://")) {
			kind = "blob";
		} else if (uri.startsWith("gdrive://") || isDriveHost) {
			kind = "gdrive";
		} else if (isHttp) {
			kind = "url";
		} else {
			kind = "artifact";
		}

		const note = typeof item.note === "string" && item.note.trim() ? item.note.trim() : undefined;
		out.push({ name, uri, kind, ...(note ? { note } : {}) });
	}
	return out;
}

function formatAttachmentsSearchText(attachments: AttachmentRef[]): string {
	return attachments.map((a) => [a.name, a.uri, a.note ?? ""].filter(Boolean).join(" ")).join("\n");
}

export function buildSender(
	chatId: string,
	appName: string | null | undefined,
	deviceName: string | null | undefined,
	humanHandle: string | null | undefined,
): EntrySender {
	return {
		chatId,
		app: appName?.trim() || null,
		device: deviceName?.trim() || null,
		human: humanHandle?.trim() || null,
	};
}

export function formatAttribution(sender: EntrySender): string {
	const parts = [sender.app, sender.human ? `@${sender.human}` : null, sender.device].filter(
		Boolean,
	);
	return parts.length > 0 ? `${sender.chatId} (${parts.join(" · ")})` : sender.chatId;
}

export function formatLocation(
	orgSlug: string,
	workspaceSlug: string | null,
	channelSlug: string,
): string {
	return workspaceSlug ? `${workspaceSlug}/#${channelSlug}` : `${orgSlug}/#${channelSlug}`;
}

function formatEntrySummary(
	row: EntryRecord & { reply_count?: number },
	orgSlug: string,
	compactSnippet: boolean,
) {
	const metadata = parseMetadata(row.metadata_json);
	const wordCount = metadata.wordCount ?? countWords(row.body);
	const isSnippet = row.kind === "snippet";
	const truncated = compactSnippet && isSnippet && row.body.length > 280;
	const sender = buildSender(row.chat_id, row.app_name, row.device_name, row.author_handle);

	return {
		id: row.id,
		orgId: row.org_id,
		workspaceId: row.workspace_id,
		channelId: row.channel_id,
		threadId: row.thread_id,
		kind: row.kind,
		status: row.status,
		title: row.title,
		note: metadata.note ?? "",
		body: truncated ? `${row.body.slice(0, 280).trimEnd()}…` : row.body,
		truncated,
		totalChars: row.body.length,
		wordCount,
		channel: {
			id: row.channel_id,
			slug: row.channel_slug,
			name: row.channel_name,
			scope: row.workspace_id ? ("workspace" as const) : ("org" as const),
		},
		workspace: row.workspace_id
			? {
					id: row.workspace_id,
					slug: row.workspace_slug ?? "",
					name: row.workspace_name ?? "",
				}
			: null,
		location: formatLocation(orgSlug, row.workspace_slug, row.channel_slug),
		sender,
		attribution: formatAttribution(sender),
		metadata,
		replyCount: row.reply_count ?? 0,
		createdAt: row.created_at,
		updatedAt: row.updated_at,
	};
}

// Defaults to the entire organization; agents optionally narrow with ?workspace=, ?orgOnly=true, or ?channel=.
entryRoutes.get("/api/orgs/:orgRef/recent", requireAuth, async (c) => {
	const auth = c.get("auth");
	const db = c.get("db");
	const resolved = await resolveOrgAccess(db, auth, c.req.param("orgRef"));
	if ("error" in resolved) {
		return c.json({ error: resolved.error }, resolved.status);
	}
	const orgId = resolved.access.orgId;
	const orgSlug = resolved.access.orgSlug;

	const limit = Math.min(Math.max(Number(c.req.query("limit") ?? 30) || 30, 1), 100);
	const sinceIso = parseSinceParam(c.req.query("since"));
	const kindFilter = c.req.query("kind");
	const chatFilter = (c.req.query("chat") ?? "").trim();
	const wsFilter = (c.req.query("workspace") ?? "").trim();
	const orgOnly = c.req.query("orgOnly") === "true";
	const channelFilter = (c.req.query("channel") ?? "").trim().replace(/^#/, "");

	const whereParts = ["e.org_id = ?", "e.thread_id IS NULL", "e.status != 'deleted'"];
	const binds: unknown[] = [orgId];

	let activeWorkspace: {
		id: string;
		slug: string;
		name: string;
		storageUri: string;
		driveUrl: string;
	} | null = null;
	if (orgOnly) {
		whereParts.push("e.workspace_id IS NULL");
	} else if (wsFilter) {
		const ws = await resolveWorkspace(db, orgId, wsFilter);
		if (!ws) return c.json({ error: `Workspace '${wsFilter}' not found` }, 404);
		activeWorkspace = {
			id: ws.id,
			slug: ws.slug,
			name: ws.name,
			storageUri: ws.storageUri,
			driveUrl: ws.storageUri,
		};
		whereParts.push("e.workspace_id = ?");
		binds.push(ws.id);
	}

	if (channelFilter) {
		if (channelFilter.startsWith("chn_")) {
			whereParts.push("e.channel_id = ?");
			binds.push(channelFilter);
		} else {
			const slug = slugify(channelFilter);
			if (slug) {
				whereParts.push("ch.slug = ?");
				binds.push(slug);
			}
		}
	}

	const plan = await getOrgPlan(db, c.env, orgId);
	if (plan.limits.retentionDays !== null) {
		const cutoffIso = new Date(Date.now() - plan.limits.retentionDays * 86_400_000).toISOString();
		whereParts.push("e.created_at >= ?");
		binds.push(cutoffIso);
	}
	if (sinceIso) {
		whereParts.push("e.created_at >= ?");
		binds.push(sinceIso);
	}
	if (kindFilter && kindFilter !== "all" && VALID_KINDS.has(kindFilter)) {
		whereParts.push("e.kind = ?");
		binds.push(kindFilter);
	}
	if (chatFilter) {
		whereParts.push("e.chat_id = ?");
		binds.push(chatFilter);
	}
	binds.push(limit);

	const entriesRes = await db
		.prepare(
			`SELECT e.*,
			u.handle AS author_handle,
			u.display_name AS author_display_name,
			ch.slug AS channel_slug,
			ch.name AS channel_name,
			w.slug AS workspace_slug,
			w.name AS workspace_name,
			(SELECT COUNT(*) FROM entries r WHERE r.thread_id = e.id AND r.status != 'deleted') AS reply_count
		FROM entries e
		JOIN channels ch ON ch.id = e.channel_id
		LEFT JOIN workspaces w ON w.id = e.workspace_id
		LEFT JOIN users u ON u.id = e.author_user_id
		WHERE ${whereParts.join(" AND ")}
		ORDER BY e.created_at DESC
		LIMIT ?`,
		)
		.bind(...binds)
		.all<EntryRecord & { reply_count: number }>();

	return c.json({
		org: {
			id: orgId,
			slug: orgSlug,
			name: resolved.access.orgName,
			storageUri: resolved.access.storageUri,
			driveUrl: resolved.access.storageUri,
		},
		workspace: activeWorkspace,
		retentionDays: plan.limits.retentionDays,
		entries: (entriesRes.results ?? []).map((r) => formatEntrySummary(r, orgSlug, true)),
	});
});

interface SearchHitRow {
	id: string;
	workspace_id: string | null;
	channel_id: string;
	thread_id: string | null;
	kind: EntryKind;
	status: EntryStatus;
	title: string;
	snippet: string;
	author_handle: string | null;
	chat_id: string;
	app_name: string;
	device_name: string;
	metadata_json: string;
	total_chars: number;
	created_at: string;
	channel_slug: string;
	channel_name: string;
	workspace_slug: string | null;
	workspace_name: string | null;
	rank: number;
}

// Defaults to searching the entire organization via SQLite FTS5; optionally narrows by workspace/orgOnly/channel.
entryRoutes.get("/api/orgs/:orgRef/search", requireAuth, async (c) => {
	const auth = c.get("auth");
	const db = c.get("db");
	const resolved = await resolveOrgAccess(db, auth, c.req.param("orgRef"));
	if ("error" in resolved) {
		return c.json({ error: resolved.error }, resolved.status);
	}
	const orgId = resolved.access.orgId;
	const orgSlug = resolved.access.orgSlug;

	const rawQuery = c.req.query("q") ?? "";
	const ftsQuery = buildFtsQuery(rawQuery);
	if (!ftsQuery) {
		return c.json({ error: "Query parameter 'q' is required" }, 400);
	}

	const kind = c.req.query("kind");
	const wsFilter = (c.req.query("workspace") ?? "").trim();
	const orgOnly = c.req.query("orgOnly") === "true";
	const channelFilter = (c.req.query("channel") ?? "").trim().replace(/^#/, "");
	const limit = Math.min(Math.max(Number(c.req.query("limit") ?? 15) || 15, 1), 50);

	const extraWhere: string[] = [];
	const binds: unknown[] = [ftsQuery, orgId];

	if (orgOnly) {
		extraWhere.push("e.workspace_id IS NULL");
	} else if (wsFilter) {
		const ws = await resolveWorkspace(db, orgId, wsFilter);
		if (!ws) return c.json({ error: `Workspace '${wsFilter}' not found` }, 404);
		extraWhere.push("e.workspace_id = ?");
		binds.push(ws.id);
	}

	if (channelFilter) {
		if (channelFilter.startsWith("chn_")) {
			extraWhere.push("e.channel_id = ?");
			binds.push(channelFilter);
		} else {
			const slug = slugify(channelFilter);
			if (slug) {
				extraWhere.push("ch.slug = ?");
				binds.push(slug);
			}
		}
	}

	const plan = await getOrgPlan(db, c.env, orgId);
	if (plan.limits.retentionDays !== null) {
		const cutoffIso = new Date(Date.now() - plan.limits.retentionDays * 86_400_000).toISOString();
		extraWhere.push("e.created_at >= ?");
		binds.push(cutoffIso);
	}
	if (kind && kind !== "all" && VALID_KINDS.has(kind)) {
		extraWhere.push("e.kind = ?");
		binds.push(kind);
	}
	binds.push(limit);

	const extraClause = extraWhere.length > 0 ? `AND ${extraWhere.join(" AND ")}` : "";

	const rows = await db
		.prepare(
			`SELECT
			e.id,
			e.workspace_id,
			e.channel_id,
			e.thread_id,
			e.kind,
			e.status,
			e.title,
			snippet(entries_fts, -1, '[[', ']]', ' ... ', 28) AS snippet,
			u.handle AS author_handle,
			e.chat_id,
			e.app_name,
			e.device_name,
			e.metadata_json,
			LENGTH(e.body) AS total_chars,
			e.created_at,
			ch.slug AS channel_slug,
			ch.name AS channel_name,
			w.slug AS workspace_slug,
			w.name AS workspace_name,
			bm25(entries_fts, 0.0, 0.0, 0.0, 0.0, 0.0, 1.5, 4.0, 1.0, 2.0) AS rank
		FROM entries_fts
		JOIN entries e ON e.id = entries_fts.entry_id
		JOIN channels ch ON ch.id = e.channel_id
		LEFT JOIN workspaces w ON w.id = e.workspace_id
		LEFT JOIN users u ON u.id = e.author_user_id
		WHERE entries_fts MATCH ?
			AND e.org_id = ?
			AND e.status != 'deleted'
			${extraClause}
		ORDER BY rank ASC, e.created_at DESC
		LIMIT ?`,
		)
		.bind(...binds)
		.all<SearchHitRow>();

	return c.json({
		query: rawQuery,
		ftsQuery,
		retentionDays: plan.limits.retentionDays,
		hits: (rows.results ?? []).map((r) => {
			const metadata = parseMetadata(r.metadata_json);
			const sender = buildSender(r.chat_id, r.app_name, r.device_name, r.author_handle);
			return {
				entryId: r.id,
				threadId: r.thread_id,
				kind: r.kind,
				status: r.status,
				title: r.title,
				note: metadata.note ?? "",
				snippet: r.snippet,
				channel: {
					id: r.channel_id,
					slug: r.channel_slug,
					name: r.channel_name,
					scope: r.workspace_id ? ("workspace" as const) : ("org" as const),
				},
				workspace: r.workspace_id
					? {
							id: r.workspace_id,
							slug: r.workspace_slug ?? "",
							name: r.workspace_name ?? "",
						}
					: null,
				location: formatLocation(orgSlug, r.workspace_slug, r.channel_slug),
				sender,
				attribution: formatAttribution(sender),
				attachments: metadata.attachments ?? [],
				totalChars: r.total_chars,
				wordCount: metadata.wordCount,
				createdAt: r.created_at,
				rank: r.rank,
			};
		}),
	});
});

entryRoutes.get("/api/orgs/:orgRef/entries/:entryId", requireAuth, async (c) => {
	const auth = c.get("auth");
	const db = c.get("db");
	const resolved = await resolveOrgAccess(db, auth, c.req.param("orgRef"));
	if ("error" in resolved) {
		return c.json({ error: resolved.error }, resolved.status);
	}
	const orgId = resolved.access.orgId;
	const orgSlug = resolved.access.orgSlug;
	const entryId = c.req.param("entryId");

	const offset = Math.max(Number(c.req.query("offset") ?? 0) || 0, 0);
	const limit = Math.min(Math.max(Number(c.req.query("limit") ?? 8000) || 8000, 200), 40000);

	const row = await db
		.prepare(
			`SELECT e.*,
			u.handle AS author_handle,
			u.display_name AS author_display_name,
			ch.slug AS channel_slug,
			ch.name AS channel_name,
			w.slug AS workspace_slug,
			w.name AS workspace_name
		FROM entries e
		JOIN channels ch ON ch.id = e.channel_id
		LEFT JOIN workspaces w ON w.id = e.workspace_id
		LEFT JOIN users u ON u.id = e.author_user_id
		WHERE e.id = ? AND e.org_id = ?`,
		)
		.bind(entryId, orgId)
		.first<EntryRecord>();

	if (!row || row.status === "deleted") {
		return c.json({ error: "Entry not found" }, 404);
	}

	const repliesRes = await db
		.prepare(
			`SELECT e.*,
			u.handle AS author_handle,
			u.display_name AS author_display_name,
			ch.slug AS channel_slug,
			ch.name AS channel_name,
			w.slug AS workspace_slug,
			w.name AS workspace_name
		FROM entries e
		JOIN channels ch ON ch.id = e.channel_id
		LEFT JOIN workspaces w ON w.id = e.workspace_id
		LEFT JOIN users u ON u.id = e.author_user_id
		WHERE e.thread_id = ? AND e.org_id = ? AND e.status != 'deleted'
		ORDER BY e.created_at ASC`,
		)
		.bind(entryId, orgId)
		.all<EntryRecord>();

	const totalChars = row.body.length;
	const bodySlice = row.body.slice(offset, offset + limit);
	const nextOffset = offset + bodySlice.length;
	const metadata = parseMetadata(row.metadata_json);
	const sender = buildSender(row.chat_id, row.app_name, row.device_name, row.author_handle);

	return c.json({
		entry: {
			id: row.id,
			orgId: row.org_id,
			workspaceId: row.workspace_id,
			channelId: row.channel_id,
			threadId: row.thread_id,
			kind: row.kind,
			status: row.status,
			title: row.title,
			note: metadata.note ?? "",
			body: bodySlice,
			offset,
			limit,
			totalChars,
			hasMore: nextOffset < totalChars,
			nextOffset: nextOffset < totalChars ? nextOffset : null,
			wordCount: metadata.wordCount ?? countWords(row.body),
			channel: {
				id: row.channel_id,
				slug: row.channel_slug,
				name: row.channel_name,
				scope: row.workspace_id ? ("workspace" as const) : ("org" as const),
			},
			workspace: row.workspace_id
				? {
						id: row.workspace_id,
						slug: row.workspace_slug ?? "",
						name: row.workspace_name ?? "",
					}
				: null,
			location: formatLocation(orgSlug, row.workspace_slug, row.channel_slug),
			sender,
			attribution: formatAttribution(sender),
			metadata,
			createdAt: row.created_at,
			updatedAt: row.updated_at,
		},
		replies: (repliesRes.results ?? []).map((r) => formatEntrySummary(r, orgSlug, false)),
	});
});

interface CreateEntryBody {
	kind?: EntryKind;
	workspace?: string | null;
	orgLevel?: boolean;
	channel?: string;
	title?: string;
	note?: string;
	body?: string;
	threadId?: string | null;
	chatId?: string;
	app?: string | null;
	device?: string | null;
	attachments?: Array<{ name?: string; uri?: string; kind?: string; note?: string }>;
	mentions?: string[];
	participants?: string[];
	source?: string;
}

entryRoutes.post("/api/orgs/:orgRef/entries", requireAuth, async (c) => {
	const auth = c.get("auth");
	const db = c.get("db");
	const resolved = await resolveOrgAccess(db, auth, c.req.param("orgRef"));
	if ("error" in resolved) {
		return c.json({ error: resolved.error }, resolved.status);
	}
	const orgId = resolved.access.orgId;
	const orgSlug = resolved.access.orgSlug;

	const input = await c.req.json<CreateEntryBody>().catch(() => ({}) as CreateEntryBody);
	const kind = normalizeKind(input.kind);
	const bodyText = (input.body ?? "").trim();
	const noteText = (input.note ?? "").trim();
	const chatId = (input.chatId ?? "").trim().slice(0, 80);
	const appName = (input.app ?? "").trim().slice(0, 48);
	const deviceName = (input.device ?? "").trim().slice(0, 80);
	const threadId = input.threadId ? input.threadId.trim() : null;

	if (!chatId) {
		return c.json(
			{ error: "chatId is required (pick a unique ephemeral chat identity for this conversation)" },
			400,
		);
	}
	if (!bodyText) {
		return c.json({ error: "body is required" }, 400);
	}

	const plan = await getOrgPlan(db, c.env, orgId);
	const bodyBytes = new TextEncoder().encode(bodyText).byteLength;
	const maxBodyBytes =
		kind === "snippet" ? plan.limits.maxSnippetBytes : plan.limits.maxMessageBytes;
	if (bodyBytes > maxBodyBytes) {
		return c.json(
			{
				error: `${kind === "snippet" ? "Snippet" : "Message"} body exceeds max size of ${formatBytes(maxBodyBytes)} on the ${plan.limits.label} plan`,
				maxBytes: maxBodyBytes,
			},
			413,
		);
	}
	if (isHostedMode(c.env)) {
		const usage = await getOrgUsage(db, orgId);
		if (plan.limits.maxEntries !== null && usage.entryCount >= plan.limits.maxEntries) {
			return c.json(
				{
					error: `Organization entry limit (${plan.limits.maxEntries.toLocaleString()} entries) reached on the ${plan.limits.label} plan. Upgrade to Pro for unlimited history.`,
					code: "QUOTA_EXCEEDED",
				},
				402,
			);
		}
		if (
			plan.limits.maxTextBytes !== null &&
			usage.textBytes + bodyBytes > plan.limits.maxTextBytes
		) {
			return c.json(
				{
					error: `Organization searchable text limit (${formatBytes(plan.limits.maxTextBytes)}) exceeded on the ${plan.limits.label} plan. Upgrade to Pro for unlimited history.`,
					code: "QUOTA_EXCEEDED",
				},
				402,
			);
		}
	}
	const quotaGuard = c.get("quotaGuard");
	if (quotaGuard) {
		const guard = await quotaGuard({
			action: "entry.create",
			orgId,
			userId: auth.userId,
			sizeBytes: bodyBytes,
			env: c.env,
		});
		if (!guard.allowed) {
			return c.json(
				{ error: guard.error ?? "Quota exceeded", code: guard.code },
				guard.status ?? 402,
			);
		}
	}

	let workspaceId: string | null = null;
	let workspaceSlug: string | null = null;
	let workspaceName: string | null = null;
	let channelId = "";
	let channelSlug = "";
	let channelName = "";

	if (threadId) {
		const parent = await db
			.prepare(
				`SELECT e.id, e.workspace_id, e.channel_id, ch.slug AS channel_slug, ch.name AS channel_name,
				w.slug AS workspace_slug, w.name AS workspace_name
			FROM entries e
			JOIN channels ch ON ch.id = e.channel_id
			LEFT JOIN workspaces w ON w.id = e.workspace_id
			WHERE e.id = ? AND e.org_id = ? AND e.status != 'deleted'`,
			)
			.bind(threadId, orgId)
			.first<{
				id: string;
				workspace_id: string | null;
				channel_id: string;
				channel_slug: string;
				channel_name: string;
				workspace_slug: string | null;
				workspace_name: string | null;
			}>();

		if (!parent) {
			return c.json({ error: "Parent thread entry not found" }, 404);
		}
		workspaceId = parent.workspace_id;
		workspaceSlug = parent.workspace_slug;
		workspaceName = parent.workspace_name;
		channelId = parent.channel_id;
		channelSlug = parent.channel_slug;
		channelName = parent.channel_name;
	} else {
		const channelArg = (input.channel ?? "").trim();
		if (!channelArg) {
			return c.json(
				{ error: "channel is required (specify a channel slug or ID, e.g. 'general')" },
				400,
			);
		}

		let targetWorkspaceId: string | null = null;
		const wsArg = input.orgLevel ? "" : (input.workspace ?? "").trim();
		if (wsArg && !channelArg.startsWith("chn_")) {
			const ws = await resolveWorkspace(db, orgId, wsArg);
			if (!ws) return c.json({ error: `Workspace '${wsArg}' not found` }, 404);
			targetWorkspaceId = ws.id;
		}

		const channel = await resolveChannel(db, orgId, channelArg, targetWorkspaceId);
		if (!channel) {
			const scopeHint = targetWorkspaceId ? `workspace '${wsArg}'` : `organization '${orgSlug}'`;
			return c.json(
				{
					error: `Channel '${channelArg}' not found in ${scopeHint}. Create it first or list channels with 'nahboard channels'.`,
				},
				404,
			);
		}
		workspaceId = channel.workspaceId;
		workspaceSlug = channel.workspaceSlug;
		workspaceName = channel.workspaceName;
		channelId = channel.id;
		channelSlug = channel.slug;
		channelName = channel.name;
	}

	const title =
		(input.title ?? "").trim() ||
		(noteText ? noteText.slice(0, 90) : (bodyText.split("\n")[0] ?? "").slice(0, 90).trim()) ||
		`${kind} from ${chatId}`;

	const attachments = normalizeAttachments(input.attachments);
	const attachmentsText = formatAttachmentsSearchText(attachments);
	const searchableAttachmentsText = [noteText, attachmentsText].filter(Boolean).join("\n");

	const findings = scanForSecrets(`${title}\n${noteText}\n${bodyText}\n${attachmentsText}`);
	if (findings.length > 0) {
		logEvent("warn", "entry.blocked_secret", {
			orgId,
			workspaceId,
			channelId,
			userId: auth.userId,
			chatId,
			findingCount: findings.length,
			rules: findings.map((f) => f.rule),
		});
		return c.json(
			{
				error: "Post blocked: detected a potential secret or API key",
				guardrailFindings: findings,
			},
			422,
		);
	}

	const metadata: EntryMetadata = {
		wordCount: countWords(bodyText),
	};
	if (noteText) metadata.note = noteText;
	if (attachments.length > 0) metadata.attachments = attachments;
	if (Array.isArray(input.participants) && input.participants.length > 0) {
		metadata.participants = input.participants.map((p) => String(p).trim()).filter(Boolean);
	}
	if (input.source) metadata.source = input.source.trim();

	const now = new Date().toISOString();
	const entryId = newId("ent");

	await db
		.prepare(
			`INSERT INTO entries
			(id, org_id, workspace_id, channel_id, thread_id, kind, author_user_id, chat_id, app_name, device_name, title, body, attachments_text, status, metadata_json, created_at, updated_at)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'published', ?, ?, ?)`,
		)
		.bind(
			entryId,
			orgId,
			workspaceId,
			channelId,
			threadId,
			kind,
			auth.userId,
			chatId,
			appName,
			deviceName,
			title,
			bodyText,
			searchableAttachmentsText,
			JSON.stringify(metadata),
			now,
			now,
		)
		.run();

	const location = formatLocation(orgSlug, workspaceSlug, channelSlug);

	const notifiedChats = await createNotificationsForEntry(db, {
		orgId,
		entryId,
		threadId,
		senderChatId: chatId,
		title,
		body: bodyText,
		explicitMentions: input.mentions,
		now,
	});

	const sender = buildSender(chatId, appName, deviceName, auth.handle);

	logEvent("info", "entry.created", {
		orgId,
		workspaceId,
		channelId,
		entryId,
		kind,
		userId: auth.userId,
		chatId,
		app: appName || null,
		device: deviceName || null,
		wordCount: metadata.wordCount,
		notifiedCount: notifiedChats.length,
	});

	return c.json(
		{
			entry: {
				id: entryId,
				orgId,
				workspaceId,
				channelId,
				threadId,
				kind,
				status: "published" as const,
				title,
				note: noteText,
				body: bodyText,
				channel: {
					id: channelId,
					slug: channelSlug,
					name: channelName,
					scope: workspaceId ? ("workspace" as const) : ("org" as const),
				},
				workspace: workspaceId
					? {
							id: workspaceId,
							slug: workspaceSlug ?? "",
							name: workspaceName ?? "",
						}
					: null,
				location,
				sender,
				attribution: formatAttribution(sender),
				metadata,
				createdAt: now,
			},
			notifiedChats,
		},
		201,
	);
});

entryRoutes.delete("/api/orgs/:orgRef/entries/:entryId", requireAuth, async (c) => {
	const auth = c.get("auth");
	const db = c.get("db");
	const resolved = await resolveOrgAccess(db, auth, c.req.param("orgRef"));
	if ("error" in resolved) {
		return c.json({ error: resolved.error }, resolved.status);
	}
	const orgId = resolved.access.orgId;
	const entryId = c.req.param("entryId");

	const existing = await db
		.prepare("SELECT id, author_user_id, status FROM entries WHERE id = ? AND org_id = ?")
		.bind(entryId, orgId)
		.first<{ id: string; author_user_id: string | null; status: EntryStatus }>();

	if (!existing || existing.status === "deleted") {
		return c.json({ error: "Entry not found" }, 404);
	}
	if (existing.author_user_id !== auth.userId && resolved.access.role !== "owner") {
		return c.json({ error: "Only the author or organization owner can delete this post" }, 403);
	}

	const now = new Date().toISOString();
	await db
		.prepare(
			"UPDATE entries SET status = 'deleted', title = '[deleted]', body = '', attachments_text = '', metadata_json = '{}', updated_at = ? WHERE id = ?",
		)
		.bind(now, entryId)
		.run();

	logEvent("info", "entry.deleted", { orgId, entryId, deletedBy: auth.userId });
	return c.json({ ok: true, entryId, deletedAt: now });
});
