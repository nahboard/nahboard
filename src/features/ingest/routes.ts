import { Hono } from "hono";
import type { Context } from "hono";
import type { AppBindings, EntryMetadata } from "../../types.ts";
import {
	authenticateToken,
	extractBearerToken,
	resolveChannel,
	resolveOrgAccess,
} from "../../lib/auth.ts";
import { newId, sha256Hex, timingSafeEqual } from "../../lib/crypto.ts";
import { scanForSecrets } from "../../lib/guardrails.ts";
import { logEvent } from "../../lib/log.ts";
import { formatBytes, getOrgPlan, entryQuota } from "../../lib/plans.ts";
import { buildSender, formatAttribution, formatLocation } from "../entries/routes.ts";

export const ingestRoutes = new Hono<AppBindings>();

interface SnippetIngestBody {
	channel?: string;
	title?: string;
	note?: string;
	message?: string;
	snippet?: string;
	body?: string;
	text?: string;
	chatId?: string;
	app?: string;
	device?: string;
	participants?: string[] | string;
	source?: string;
	recordedAt?: string;
}

function parseParticipants(raw: string[] | string | undefined): string[] {
	if (!raw) return [];
	if (Array.isArray(raw)) return raw.map((p) => String(p).trim()).filter(Boolean);
	return raw
		.split(",")
		.map((p) => p.trim())
		.filter(Boolean);
}

// Accepts raw text snippets (meeting transcripts, logs, notes) into a workspace channel for FTS5 search.
async function handleSnippetIngest(c: Context<AppBindings>): Promise<Response> {
	const db = c.get("db");
	const workspaceId = c.req.param("workspaceId") ?? "";
	let authorUserId: string | null = null;
	let authorHandle: string | null = null;

	const wsRow = await db
		.prepare(
			`SELECT w.id, w.org_id, w.slug, w.name, w.ingest_secret_hash, o.slug AS org_slug
		FROM workspaces w
		JOIN organizations o ON o.id = w.org_id
		WHERE w.id = ?`,
		)
		.bind(workspaceId)
		.first<{
			id: string;
			org_id: string;
			slug: string;
			name: string;
			ingest_secret_hash: string;
			org_slug: string;
		}>();

	if (!wsRow) return c.json({ error: "Workspace not found" }, 404);

	const bearer = extractBearerToken(c.req.header("Authorization"));
	const ingestToken =
		c.req.header("X-Nahboard-Ingest-Token") ??
		c.req.header("X-Board-Ingest-Token") ??
		c.req.query("token") ??
		null;

	if (bearer) {
		const auth = await authenticateToken(db, bearer);
		if (!auth) return c.json({ error: "Invalid API token" }, 401);
		const resolved = await resolveOrgAccess(db, auth, wsRow.org_id);
		if ("error" in resolved) return c.json({ error: resolved.error }, resolved.status);
		authorUserId = auth.userId;
		authorHandle = auth.handle;
	} else if (ingestToken) {
		const candidateHash = await sha256Hex(ingestToken);
		const valid = await timingSafeEqual(candidateHash, wsRow.ingest_secret_hash);
		if (!valid) return c.json({ error: "Invalid ingest webhook token" }, 401);
	} else {
		return c.json(
			{ error: "Provide Authorization: Bearer <token> or X-Nahboard-Ingest-Token header" },
			401,
		);
	}

	const contentType = c.req.header("Content-Type") ?? "";
	let channelArg = (c.req.query("channel") ?? "general").trim();
	let title = (c.req.query("title") ?? "").trim();
	let note = (c.req.query("note") ?? c.req.query("message") ?? "").trim();
	let rawBody = "";
	let chatId = (c.req.query("chatId") ?? "").trim();
	let appName = (c.req.query("app") ?? "").trim();
	let deviceName = (c.req.query("device") ?? "").trim();
	let participants = parseParticipants(c.req.query("participants"));
	let source = (c.req.query("source") ?? "snippet").trim();
	let recordedAt = (c.req.query("recordedAt") ?? "").trim() || undefined;

	if (contentType.includes("application/json")) {
		const json = await c.req.json<SnippetIngestBody>().catch(() => ({}) as SnippetIngestBody);
		if (json.channel) channelArg = json.channel.trim();
		title = (json.title ?? title).trim();
		note = (json.note ?? json.message ?? note).trim();
		rawBody = (json.snippet ?? json.body ?? json.text ?? "").trim();
		chatId = (json.chatId ?? chatId).trim();
		appName = (json.app ?? appName).trim();
		deviceName = (json.device ?? deviceName).trim();
		if (json.participants) participants = parseParticipants(json.participants);
		if (json.source) source = json.source.trim();
		if (json.recordedAt) recordedAt = json.recordedAt.trim();
	} else {
		rawBody = (await c.req.text()).trim();
	}

	if (!rawBody) {
		return c.json({ error: "Snippet body cannot be empty" }, 400);
	}

	const plan = await getOrgPlan(db, c.env, wsRow.org_id);
	const bodyBytes = new TextEncoder().encode(rawBody).byteLength;
	if (plan.limits.maxSnippetBytes !== null && bodyBytes > plan.limits.maxSnippetBytes) {
		return c.json(
			{
				error: `Snippet body exceeds max size of ${formatBytes(plan.limits.maxSnippetBytes)} on the ${plan.limits.label} plan`,
				maxBytes: plan.limits.maxSnippetBytes,
			},
			413,
		);
	}
	if (!title) {
		title = `Snippet (${new Date().toISOString().slice(0, 10)})`;
	}

	const channel = await resolveChannel(db, wsRow.org_id, channelArg || "general", wsRow.id);
	if (!channel || channel.workspaceId !== wsRow.id) {
		return c.json({ error: `Channel '${channelArg}' not found in workspace '${wsRow.slug}'` }, 404);
	}

	const resolvedChatId = (chatId || `ingest:${source || "snippet"}`).slice(0, 80);

	const findings = scanForSecrets(
		[title, note, rawBody, chatId, appName, deviceName, source, recordedAt, ...participants].join(
			"\n",
		),
	);
	if (findings.length > 0) {
		return c.json(
			{
				error: "Snippet blocked: detected a potential secret or API key",
				guardrailFindings: findings,
			},
			422,
		);
	}

	const wordCount = rawBody.split(/\s+/).length;
	const metadata: EntryMetadata = {
		...(note ? { note } : {}),
		participants,
		source,
		recordedAt,
		wordCount,
	};

	const now = new Date().toISOString();
	const entryId = newId("ent");

	const meta = JSON.stringify(metadata);
	const quota = entryQuota(plan.limits, wsRow.org_id, [title, rawBody, note, meta]);
	const guard = c.get("quotaGuard");
	if (guard) {
		const check = await guard({
			action: "entry.create",
			orgId: wsRow.org_id,
			userId: authorUserId,
			env: c.env,
			sizeBytes: quota.sizeBytes,
		});
		if (!check.allowed)
			return c.json(
				{ error: check.error ?? "Quota exceeded", code: check.code },
				check.status ?? 402,
			);
	}
	const inserted = await db
		.prepare(
			`INSERT INTO entries
			(id, org_id, workspace_id, channel_id, thread_id, kind, author_user_id, chat_id, app_name, device_name, title, body, attachments_text, status, metadata_json, created_at, updated_at)
		SELECT ?, ?, ?, ?, NULL, 'snippet', ?, ?, ?, ?, ?, ?, ?, 'published', ?, ?, ? ${quota.where}`,
		)
		.bind(
			entryId,
			wsRow.org_id,
			channel.workspaceId,
			channel.id,
			authorUserId,
			resolvedChatId,
			appName.slice(0, 48),
			deviceName.slice(0, 80),
			title,
			rawBody,
			note,
			meta,
			now,
			now,
			...quota.binds,
		)
		.run();
	if (!inserted.meta.changes)
		return c.json(
			{ error: "Organization entry or text limit reached", code: "QUOTA_EXCEEDED" },
			402,
		);

	const sender = buildSender(resolvedChatId, appName, deviceName, authorHandle);

	logEvent("info", "snippet.ingested", {
		orgId: wsRow.org_id,
		workspaceId: channel.workspaceId,
		channelId: channel.id,
		entryId,
		chatId: resolvedChatId,
		source,
		wordCount,
	});

	return c.json(
		{
			entryId,
			orgId: wsRow.org_id,
			workspaceId: channel.workspaceId,
			channelId: channel.id,
			location: formatLocation(wsRow.org_slug, channel.workspaceSlug, channel.slug),
			kind: "snippet",
			title,
			note,
			wordCount,
			participants,
			source,
			sender,
			attribution: formatAttribution(sender),
			createdAt: now,
		},
		201,
	);
}

ingestRoutes.post("/api/ingest/:workspaceId/snippet", handleSnippetIngest);
