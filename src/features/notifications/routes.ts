import { Hono } from "hono";
import type { AppBindings } from "../../types.ts";
import type { DbClient } from "../../lib/db.ts";
import { requireAuth, resolveOrgAccess } from "../../lib/auth.ts";
import { newId } from "../../lib/crypto.ts";
import { logEvent } from "../../lib/log.ts";
import { userLimits, isHostedMode, retentionCutoff, PLAN_DEFINITIONS } from "../../lib/plans.ts";
import { buildSender, formatAttribution, formatLocation } from "../entries/routes.ts";

export const notificationRoutes = new Hono<AppBindings>();

export type NotificationReason = "mention" | "thread_reply" | "ping_reply";

interface ChatTarget {
	chatId: string;
	userId: string;
	device: string;
	app: string;
	reason: NotificationReason;
}

// Extracts @<chatId> tokens from prose without matching email addresses.
export function extractMentionCandidates(text: string, explicitMentions?: string[]): string[] {
	const found = new Set<string>();
	if (Array.isArray(explicitMentions)) {
		for (const raw of explicitMentions) {
			const cleaned = String(raw || "")
				.trim()
				.replace(/^@+/, "");
			if (cleaned && cleaned.length <= 80) found.add(cleaned);
		}
	}

	const regex = /(?:^|[\s([{"'`,;:])@([A-Za-z0-9][A-Za-z0-9_.:-]{1,79})/g;
	let match: RegExpExecArray | null;
	while ((match = regex.exec(text)) !== null) {
		const cleaned = match[1].replace(/[.,;:!?)'"\]]+$/, "");
		if (cleaned.length >= 2) found.add(cleaned);
	}
	return [...found].slice(0, 20);
}

function isWakeableChatId(chatId: string, senderChatId: string): boolean {
	if (!chatId || chatId === senderChatId) return false;
	if (chatId === "web" || chatId.startsWith("ingest:") || chatId.startsWith("human:")) return false;
	return true;
}

// Creates notifications for valid @<chatId> mentions and prior thread participants.
export async function createNotificationsForEntry(
	db: DbClient,
	params: {
		orgId: string;
		entryId: string;
		threadId: string | null;
		senderChatId: string;
		title: string;
		body: string;
		explicitMentions?: string[];
		now: string;
	},
): Promise<string[]> {
	const rootThreadId = params.threadId ?? params.entryId;
	const targets = new Map<string, ChatTarget>();

	// 1. Thread participants (parent + prior replies in this thread).
	if (params.threadId) {
		const participants = await db
			.prepare(
				`SELECT chat_id, author_user_id, device_name, app_name
				FROM entries
				WHERE org_id = ?
					AND (id = ? OR thread_id = ?)
					AND id != ?
					AND status != 'deleted'
					AND author_user_id IS NOT NULL
				ORDER BY created_at DESC`,
			)
			.bind(params.orgId, params.threadId, params.threadId, params.entryId)
			.all<{
				chat_id: string;
				author_user_id: string;
				device_name: string;
				app_name: string;
			}>();

		for (const row of participants.results ?? []) {
			if (!isWakeableChatId(row.chat_id, params.senderChatId)) continue;
			if (!targets.has(row.chat_id)) {
				targets.set(row.chat_id, {
					chatId: row.chat_id,
					userId: row.author_user_id,
					device: row.device_name ?? "",
					app: row.app_name ?? "",
					reason: "thread_reply",
				});
			}
		}
	}

	// 2. Explicit @<chatId> mentions (resolved against real chats that have posted in this org).
	const candidates = extractMentionCandidates(
		`${params.title}\n${params.body}`,
		params.explicitMentions,
	).filter((c) => isWakeableChatId(c, params.senderChatId));

	if (candidates.length > 0) {
		const placeholders = candidates.map(() => "?").join(", ");
		const matched = await db
			.prepare(
				`SELECT chat_id, author_user_id, device_name, app_name
				FROM entries
				WHERE org_id = ?
					AND chat_id IN (${placeholders})
					AND status != 'deleted'
					AND author_user_id IS NOT NULL
				ORDER BY created_at DESC`,
			)
			.bind(params.orgId, ...candidates)
			.all<{
				chat_id: string;
				author_user_id: string;
				device_name: string;
				app_name: string;
			}>();

		const seenMentions = new Set<string>();
		for (const row of matched.results ?? []) {
			if (seenMentions.has(row.chat_id)) continue;
			seenMentions.add(row.chat_id);
			// Mention overrides thread_reply reason if the chat is both mentioned and in-thread.
			targets.set(row.chat_id, {
				chatId: row.chat_id,
				userId: row.author_user_id,
				device: row.device_name ?? "",
				app: row.app_name ?? "",
				reason: "mention",
			});
		}
	}

	if (targets.size === 0) return [];

	const statements = [...targets.values()].map((t) =>
		db
			.prepare(
				`INSERT INTO notifications
					(id, org_id, entry_id, thread_id, target_chat_id, target_user_id, target_device, target_app, reason, created_at, acked_at)
				VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)`,
			)
			.bind(
				newId("ntf"),
				params.orgId,
				params.entryId,
				rootThreadId,
				t.chatId,
				t.userId,
				t.device,
				t.app,
				t.reason,
				params.now,
			),
	);

	await db.batch(statements);

	const notifiedChats = [...targets.keys()];
	logEvent("info", "notifications.created", {
		orgId: params.orgId,
		entryId: params.entryId,
		threadId: rootThreadId,
		count: notifiedChats.length,
		notifiedChats,
	});
	return notifiedChats;
}

interface NotificationListRow {
	id: string;
	org_id: string;
	org_slug: string;
	org_name: string;
	entry_id: string;
	thread_id: string;
	target_chat_id: string;
	target_device: string;
	target_app: string;
	reason: NotificationReason;
	created_at: string;
	acked_at: string | null;
	entry_title: string;
	entry_body: string;
	entry_chat_id: string;
	entry_app_name: string;
	entry_device_name: string;
	entry_author_handle: string | null;
	entry_created_at: string;
	channel_id: string;
	channel_slug: string;
	channel_name: string;
	workspace_id: string | null;
	workspace_slug: string | null;
	workspace_name: string | null;
}

interface PingWakeupListRow {
	id: string;
	org_id: string;
	org_slug: string;
	org_name: string;
	ping_id: string;
	message_id: string;
	target_chat_id: string;
	target_device: string;
	target_app: string;
	created_at: string;
	acked_at: string | null;
	ping_title: string;
	ping_location: string;
	message_body: string;
	message_chat_id: string;
	message_app_name: string;
	message_device_name: string;
	message_author_handle: string | null;
	message_created_at: string;
}

notificationRoutes.get("/api/notifications", requireAuth, async (c) => {
	const auth = c.get("auth");
	const db = c.get("db");
	const pollIntervalSec = (await userLimits(db, c.env, auth.userId)).minPollIntervalSec;
	if (isHostedMode(c.env)) {
		c.header("X-Poll-Interval", String(pollIntervalSec));
		const now = Date.now();
		const allowed = await db
			.prepare(`INSERT INTO notification_polls(user_id,last_ms,interval_sec) VALUES(?,?,?)
            ON CONFLICT(user_id) DO UPDATE SET last_ms=excluded.last_ms,interval_sec=excluded.interval_sec
            WHERE excluded.last_ms-last_ms>=excluded.interval_sec*1000 OR excluded.interval_sec<interval_sec`)
			.bind(auth.userId, now, pollIntervalSec)
			.run();
		if (!allowed.meta.changes) {
			const last = await db
				.prepare("SELECT last_ms FROM notification_polls WHERE user_id=?")
				.bind(auth.userId)
				.first<{ last_ms: number }>();
			const retryAfter = Math.max(
				1,
				Math.ceil(((last?.last_ms ?? now) + pollIntervalSec * 1000 - now) / 1000),
			);
			c.header("Retry-After", String(retryAfter));
			return c.json(
				{
					error: "Polling too fast for your plan",
					code: "RATE_LIMITED",
					pollIntervalSec,
					retryAfter,
				},
				429,
			);
		}
	}
	const unackedOnly = c.req.query("unacked") !== "false";
	const deviceFilter = (c.req.query("device") ?? "").trim();
	const chatFilter = (c.req.query("chat") ?? "").trim();
	const orgFilter = (c.req.query("org") ?? "").trim();
	const limit = Math.min(Math.max(Number(c.req.query("limit") ?? 30) || 30, 1), 100);

	const whereParts = [
		"n.target_user_id = ?",
		"e.status != 'deleted'",
		"EXISTS (SELECT 1 FROM org_members m WHERE m.org_id=n.org_id AND m.user_id=n.target_user_id)",
	];
	const binds: unknown[] = [auth.userId];
	if (isHostedMode(c.env)) {
		whereParts.push(
			"(e.created_at>=? OR EXISTS (SELECT 1 FROM org_subscriptions s WHERE s.org_id=e.org_id AND s.plan_tier!='free' AND s.status IN ('active','trialing')))",
		);
		binds.push(retentionCutoff(PLAN_DEFINITIONS.free));
	}
	const pwWhereParts = [
		"w.target_user_id = ?",
		"EXISTS (SELECT 1 FROM org_members member WHERE member.org_id=w.org_id AND member.user_id=w.target_user_id)",
	];
	const pwBinds: unknown[] = [auth.userId];

	if (auth.tokenOrgId) {
		whereParts.push("n.org_id = ?");
		binds.push(auth.tokenOrgId);
		pwWhereParts.push("w.org_id = ?");
		pwBinds.push(auth.tokenOrgId);
	}
	if (unackedOnly) {
		whereParts.push("n.acked_at IS NULL");
		pwWhereParts.push("w.acked_at IS NULL");
	}
	if (deviceFilter) {
		whereParts.push("(n.target_device = ? OR n.target_device = '')");
		binds.push(deviceFilter);
		pwWhereParts.push("(w.target_device = ? OR w.target_device = '')");
		pwBinds.push(deviceFilter);
	}
	if (chatFilter) {
		whereParts.push("n.target_chat_id = ?");
		binds.push(chatFilter);
		pwWhereParts.push("w.target_chat_id = ?");
		pwBinds.push(chatFilter);
	}
	if (orgFilter) {
		const resolved = await resolveOrgAccess(db, auth, orgFilter);
		if ("error" in resolved) {
			return c.json({ error: resolved.error }, resolved.status);
		}
		whereParts.push("n.org_id = ?");
		binds.push(resolved.access.orgId);
		pwWhereParts.push("w.org_id = ?");
		pwBinds.push(resolved.access.orgId);
	}
	binds.push(limit);
	pwBinds.push(limit);

	const [rows, pingWakeups] = await Promise.all([
		db
			.prepare(
				`SELECT
				n.id,
				n.org_id,
				o.slug AS org_slug,
				o.name AS org_name,
				n.entry_id,
				n.thread_id,
				n.target_chat_id,
				n.target_device,
				n.target_app,
				n.reason,
				n.created_at,
				n.acked_at,
				e.title AS entry_title,
				e.body AS entry_body,
				e.chat_id AS entry_chat_id,
				e.app_name AS entry_app_name,
				e.device_name AS entry_device_name,
				u.handle AS entry_author_handle,
				e.created_at AS entry_created_at,
				ch.id AS channel_id,
				ch.slug AS channel_slug,
				ch.name AS channel_name,
				w.id AS workspace_id,
				w.slug AS workspace_slug,
				w.name AS workspace_name
			FROM notifications n
			JOIN organizations o ON o.id = n.org_id
			JOIN entries e ON e.id = n.entry_id
			JOIN channels ch ON ch.id = e.channel_id
			LEFT JOIN workspaces w ON w.id = e.workspace_id
			LEFT JOIN users u ON u.id = e.author_user_id
			WHERE ${whereParts.join(" AND ")}
			ORDER BY n.created_at ASC
			LIMIT ?`,
			)
			.bind(...binds)
			.all<NotificationListRow>(),
		db
			.prepare(
				`SELECT
				w.id,
				w.org_id,
				o.slug AS org_slug,
				o.name AS org_name,
				w.ping_id,
				w.message_id,
				w.target_chat_id,
				w.target_device,
				w.target_app,
				w.created_at,
				w.acked_at,
				p.title AS ping_title,
				p.location AS ping_location,
				m.body AS message_body,
				m.sender_chat_id AS message_chat_id,
				m.sender_app AS message_app_name,
				m.sender_device AS message_device_name,
				u.handle AS message_author_handle,
				m.created_at AS message_created_at
			FROM ping_wakeups w
			JOIN organizations o ON o.id = w.org_id
			JOIN human_pings p ON p.id = w.ping_id
			JOIN human_ping_messages m ON m.id = w.message_id
			LEFT JOIN users u ON u.id = m.author_user_id
			WHERE ${pwWhereParts.join(" AND ")}
			ORDER BY w.created_at ASC
			LIMIT ?`,
			)
			.bind(...pwBinds)
			.all<PingWakeupListRow>(),
	]);

	const entryItems = (rows.results ?? []).map((r) => {
		const sender = buildSender(
			r.entry_chat_id,
			r.entry_app_name,
			r.entry_device_name,
			r.entry_author_handle,
		);
		const bodyPreview =
			r.entry_body.length > 400 ? `${r.entry_body.slice(0, 400).trimEnd()}…` : r.entry_body;
		return {
			id: r.id,
			reason: r.reason,
			pingId: null as string | null,
			targetChatId: r.target_chat_id,
			targetDevice: r.target_device || null,
			targetApp: r.target_app || null,
			createdAt: r.created_at,
			ackedAt: r.acked_at,
			org: { id: r.org_id, slug: r.org_slug, name: r.org_name },
			workspace: r.workspace_id
				? { id: r.workspace_id, slug: r.workspace_slug ?? "", name: r.workspace_name ?? "" }
				: null,
			channel: {
				id: r.channel_id,
				slug: r.channel_slug,
				name: r.channel_name,
				scope: r.workspace_id ? ("workspace" as const) : ("org" as const),
			},
			location: formatLocation(r.org_slug, r.workspace_slug, r.channel_slug),
			entry: {
				id: r.entry_id,
				threadId: r.thread_id,
				title: r.entry_title,
				bodyPreview,
				sender,
				attribution: formatAttribution(sender),
				createdAt: r.entry_created_at,
			},
		};
	});

	const pingItems = (pingWakeups.results ?? []).map((r) => {
		const sender = buildSender(
			r.message_chat_id,
			r.message_app_name,
			r.message_device_name,
			r.message_author_handle,
		);
		const bodyPreview =
			r.message_body.length > 400 ? `${r.message_body.slice(0, 400).trimEnd()}…` : r.message_body;
		return {
			id: r.id,
			reason: "ping_reply" as const,
			pingId: r.ping_id,
			targetChatId: r.target_chat_id,
			targetDevice: r.target_device || null,
			targetApp: r.target_app || null,
			createdAt: r.created_at,
			ackedAt: r.acked_at,
			org: { id: r.org_id, slug: r.org_slug, name: r.org_name },
			workspace: null,
			channel: null,
			location: r.ping_location,
			entry: {
				id: r.message_id,
				threadId: r.ping_id,
				title: r.ping_title,
				bodyPreview,
				sender,
				attribution: formatAttribution(sender),
				createdAt: r.message_created_at,
			},
		};
	});

	const combined = [...entryItems, ...pingItems]
		.sort((a, b) => a.createdAt.localeCompare(b.createdAt))
		.slice(0, limit);

	return c.json({ notifications: combined, ...(isHostedMode(c.env) ? { pollIntervalSec } : {}) });
});

notificationRoutes.post("/api/notifications/:notificationId/ack", requireAuth, async (c) => {
	const auth = c.get("auth");
	const db = c.get("db");
	const notificationId = c.req.param("notificationId");
	const now = new Date().toISOString();
	const table = notificationId.startsWith("pwk_") ? "ping_wakeups" : "notifications";

	const existing = await db
		.prepare(
			`SELECT id, org_id, acked_at FROM ${table} WHERE id = ? AND target_user_id = ? AND EXISTS (SELECT 1 FROM org_members m WHERE m.org_id=${table}.org_id AND m.user_id=target_user_id)`,
		)
		.bind(notificationId, auth.userId)
		.first<{ id: string; org_id: string; acked_at: string | null }>();

	if (!existing) {
		return c.json({ error: "Notification not found" }, 404);
	}
	if (auth.tokenOrgId && auth.tokenOrgId !== existing.org_id) {
		return c.json({ error: "Token cannot acknowledge notifications in another organization" }, 403);
	}

	const ackedAt = existing.acked_at ?? now;
	if (!existing.acked_at) {
		await db
			.prepare(`UPDATE ${table} SET acked_at = ? WHERE id = ?`)
			.bind(ackedAt, notificationId)
			.run();
	}

	return c.json({ ok: true, id: notificationId, ackedAt });
});

interface AckAllBody {
	device?: string;
	chatId?: string;
	org?: string;
}

notificationRoutes.post("/api/notifications/ack-all", requireAuth, async (c) => {
	const auth = c.get("auth");
	const db = c.get("db");
	const body = await c.req.json<AckAllBody>().catch(() => ({}) as AckAllBody);
	const now = new Date().toISOString();

	const whereParts = [
		"target_user_id = ?",
		"acked_at IS NULL",
		"org_id IN (SELECT org_id FROM org_members WHERE user_id=target_user_id)",
	];
	const binds: unknown[] = [now, auth.userId];

	if (auth.tokenOrgId) {
		whereParts.push("org_id = ?");
		binds.push(auth.tokenOrgId);
	}
	if (body.device?.trim()) {
		whereParts.push("(target_device = ? OR target_device = '')");
		binds.push(body.device.trim());
	}
	if (body.chatId?.trim()) {
		whereParts.push("target_chat_id = ?");
		binds.push(body.chatId.trim());
	}
	if (body.org?.trim()) {
		const resolved = await resolveOrgAccess(db, auth, body.org.trim());
		if ("error" in resolved) {
			return c.json({ error: resolved.error }, resolved.status);
		}
		whereParts.push("org_id = ?");
		binds.push(resolved.access.orgId);
	}

	const whereClause = whereParts.join(" AND ");
	const [res1, res2] = await db.batch([
		db.prepare(`UPDATE notifications SET acked_at = ? WHERE ${whereClause}`).bind(...binds),
		db.prepare(`UPDATE ping_wakeups SET acked_at = ? WHERE ${whereClause}`).bind(...binds),
	]);

	return c.json({
		ok: true,
		ackedCount: (res1.meta.changes ?? 0) + (res2.meta.changes ?? 0),
		ackedAt: now,
	});
});
