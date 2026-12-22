import { Hono } from "hono";
import type { AppBindings, NotifierKind } from "../../types.ts";
import {
	isApnsConfigured,
	pushToUserDevices,
	type ApnsEnvironment,
	type PushDispatchSummary,
} from "../../lib/apns.ts";
import { requireAccount, requireAuth, resolveOrgAccess } from "../../lib/auth.ts";
import { newId, slugify } from "../../lib/crypto.ts";
import type { DbClient, DbPreparedStatement } from "../../lib/db.ts";
import { scanForSecrets } from "../../lib/guardrails.ts";
import { logEvent } from "../../lib/log.ts";
import {
	dispatchUserNotifiers,
	isSafeNotifierUrl,
	shouldAllowPrivateNotifierUrls,
	VALID_NOTIFIER_KINDS,
	type NotifierDispatchSummary,
	type UserNotifierRow,
} from "../../lib/notifiers.ts";
import { isHostedMode, userLimits, retentionCutoff, getOrgPlan } from "../../lib/plans.ts";
import {
	markSlackPingResolved,
	postPingReplyToSlack,
	postPingToSlack,
	type SlackDeliverySummary,
} from "../../lib/slack.ts";
import { buildSender, formatAttribution } from "../entries/routes.ts";

export const pushRoutes = new Hono<AppBindings>();

export type PingStatus = "open" | "resolved";

interface RegisterDeviceBody {
	deviceToken?: string;
	environment?: string;
	bundleId?: string;
	deviceName?: string;
}

interface DirectPingBody {
	targetHandle?: string;
	to?: string;
	chatId?: string;
	title?: string;
	body?: string;
	app?: string | null;
	device?: string | null;
	location?: string;
	refEntryId?: string | null;
	refChatId?: string | null;
}

interface TestPushBody {
	title?: string;
	body?: string;
}

interface ReplyPingBody {
	body?: string;
	chatId?: string;
	app?: string | null;
	device?: string | null;
}

interface HumanPingRow {
	id: string;
	org_id: string;
	org_slug: string;
	org_name: string;
	entry_id: string | null;
	thread_id: string | null;
	ref_entry_id: string | null;
	ref_chat_id: string;
	status: PingStatus;
	resolved_at: string | null;
	target_user_id: string;
	target_handle: string;
	target_display_name: string;
	sender_chat_id: string;
	sender_app: string;
	sender_device: string;
	sender_user_id: string | null;
	sender_handle: string | null;
	location: string;
	title: string;
	body: string;
	created_at: string;
	read_at: string | null;
	reply_count: number;
}

interface PingMessageRow {
	id: string;
	ping_id: string;
	author_user_id: string | null;
	author_handle: string | null;
	sender_chat_id: string;
	sender_app: string;
	sender_device: string;
	body: string;
	created_at: string;
}

function normalizeDeviceToken(raw: string | undefined): string {
	return (raw ?? "")
		.trim()
		.replace(/[<>\s-]/g, "")
		.toLowerCase();
}

function normalizeEnvironment(raw: string | undefined): ApnsEnvironment | null {
	const cleaned = (raw ?? "").trim().toLowerCase();
	if (cleaned === "sandbox" || cleaned === "development") return "sandbox";
	if (cleaned === "production") return "production";
	return null;
}

function formatPingRow(r: HumanPingRow) {
	const sender = buildSender(r.sender_chat_id, r.sender_app, r.sender_device, r.sender_handle);
	const effectiveRefEntryId = r.ref_entry_id ?? r.thread_id ?? r.entry_id;
	return {
		id: r.id,
		status: r.status,
		resolvedAt: r.resolved_at,
		org: { id: r.org_id, slug: r.org_slug, name: r.org_name },
		target: {
			id: r.target_user_id,
			handle: r.target_handle,
			displayName: r.target_display_name,
		},
		refEntryId: effectiveRefEntryId,
		refChatId: r.ref_chat_id || null,
		location: r.location,
		title: r.title,
		body: r.body,
		sender,
		attribution: formatAttribution(sender),
		replyCount: r.reply_count ?? 0,
		createdAt: r.created_at,
		readAt: r.read_at,
	};
}

function formatPingMessageRow(m: PingMessageRow) {
	const sender = buildSender(m.sender_chat_id, m.sender_app, m.sender_device, m.author_handle);
	return {
		id: m.id,
		pingId: m.ping_id,
		body: m.body,
		sender,
		attribution: formatAttribution(sender),
		createdAt: m.created_at,
	};
}

async function countOpenUnread(
	db: DbClient,
	userId: string,
	tokenOrgId: string | null,
): Promise<{ openCount: number; unreadCount: number }> {
	const row = await db
		.prepare(
			tokenOrgId
				? `SELECT
					COUNT(*) AS open_count,
					SUM(CASE WHEN read_at IS NULL THEN 1 ELSE 0 END) AS unread_count
				FROM human_pings
 WHERE org_id IN (SELECT org_id FROM org_members WHERE user_id=target_user_id) AND target_user_id = ? AND org_id = ? AND status = 'open'`
				: `SELECT
					COUNT(*) AS open_count,
					SUM(CASE WHEN read_at IS NULL THEN 1 ELSE 0 END) AS unread_count
				FROM human_pings
 WHERE org_id IN (SELECT org_id FROM org_members WHERE user_id=target_user_id) AND target_user_id = ? AND status = 'open'`,
		)
		.bind(...(tokenOrgId ? [userId, tokenOrgId] : [userId]))
		.first<{ open_count: number; unread_count: number | null }>();

	return {
		openCount: row?.open_count ?? 0,
		unreadCount: row?.unread_count ?? 0,
	};
}

async function loadPingForParticipant(
	db: DbClient,
	pingId: string,
	userId: string,
): Promise<HumanPingRow | null> {
	return db
		.prepare(
			`SELECT
				p.id,
				p.org_id,
				o.slug AS org_slug,
				o.name AS org_name,
				p.entry_id,
				p.thread_id,
				p.ref_entry_id,
				p.ref_chat_id,
				p.status,
				p.resolved_at,
				p.target_user_id,
				tu.handle AS target_handle,
				tu.display_name AS target_display_name,
				p.sender_chat_id,
				p.sender_app,
				p.sender_device,
				p.sender_user_id,
				su.handle AS sender_handle,
				p.location,
				p.title,
				p.body,
				p.created_at,
				p.read_at,
				(SELECT COUNT(*) FROM human_ping_messages m WHERE m.ping_id = p.id) AS reply_count
			FROM human_pings p
			JOIN organizations o ON o.id = p.org_id
			JOIN users tu ON tu.id = p.target_user_id
			LEFT JOIN users su ON su.id = p.sender_user_id
			WHERE p.id = ? AND EXISTS (SELECT 1 FROM org_members om WHERE om.org_id=p.org_id AND om.user_id=?)
				AND (
					p.target_user_id = ?
					OR p.sender_user_id = ?
					OR EXISTS (
						SELECT 1 FROM human_ping_messages m
						WHERE m.ping_id = p.id AND m.author_user_id = ?
					)
				)
			LIMIT 1`,
		)
		.bind(pingId, userId, userId, userId, userId)
		.first<HumanPingRow>();
}

pushRoutes.post("/api/push/devices", requireAuth, requireAccount, async (c) => {
	const auth = c.get("auth");
	const input = await c.req.json<RegisterDeviceBody>().catch(() => ({}) as RegisterDeviceBody);
	const deviceToken = normalizeDeviceToken(input.deviceToken);
	const environment = normalizeEnvironment(input.environment);
	const bundleId = (input.bundleId ?? "").trim();
	const deviceName = (input.deviceName ?? "").trim().slice(0, 80);

	if (!/^[a-f0-9]{32,256}$/.test(deviceToken)) {
		return c.json({ error: "deviceToken must be a valid hex APNs token" }, 400);
	}
	if (!environment) {
		return c.json({ error: "environment must be 'sandbox' or 'production'" }, 400);
	}
	if (!bundleId || bundleId.length > 160) {
		return c.json({ error: "bundleId is required" }, 400);
	}

	const db = c.get("db");
	if (isHostedMode(c.env)) {
		const hasApns = (await userLimits(db, c.env, auth.userId)).features.apnsPush;
		if (!hasApns) {
			return c.json(
				{
					error: "Managed APNs push notifications require a Pro or Team plan in hosted mode.",
					code: "FEATURE_REQUIRED",
					feature: "apnsPush",
				},
				402,
			);
		}
	}
	const now = new Date().toISOString();
	const existing = await db
		.prepare("SELECT id FROM push_devices WHERE device_token = ? LIMIT 1")
		.bind(deviceToken)
		.first<{ id: string }>();

	const deviceId = existing?.id ?? newId("dev");
	if (existing) {
		await db
			.prepare(
				`UPDATE push_devices
			SET user_id = ?, environment = ?, bundle_id = ?, device_name = ?, updated_at = ?
			WHERE id = ?`,
			)
			.bind(auth.userId, environment, bundleId, deviceName, now, deviceId)
			.run();
	} else {
		await db
			.prepare(
				`INSERT INTO push_devices
				(id, user_id, device_token, environment, bundle_id, device_name, created_at, updated_at)
			VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
			)
			.bind(deviceId, auth.userId, deviceToken, environment, bundleId, deviceName, now, now)
			.run();
	}

	logEvent("info", "push_device.registered", {
		userId: auth.userId,
		deviceId,
		environment,
		bundleId,
		deviceName: deviceName || null,
	});

	return c.json(
		{
			device: {
				id: deviceId,
				environment,
				bundleId,
				deviceName,
				updatedAt: now,
			},
			apnsConfigured: isApnsConfigured(c.env),
		},
		existing ? 200 : 201,
	);
});

pushRoutes.get("/api/push/devices", requireAuth, requireAccount, async (c) => {
	const auth = c.get("auth");
	const rows = await c
		.get("db")
		.prepare(
			`SELECT id, device_token, environment, bundle_id, device_name, created_at, updated_at
		FROM push_devices
		WHERE user_id = ?
		ORDER BY updated_at DESC`,
		)
		.bind(auth.userId)
		.all<{
			id: string;
			device_token: string;
			environment: ApnsEnvironment;
			bundle_id: string;
			device_name: string;
			created_at: string;
			updated_at: string;
		}>();

	return c.json({
		apnsConfigured: isApnsConfigured(c.env),
		devices: (rows.results ?? []).map((r) => ({
			id: r.id,
			tokenPreview: `${r.device_token.slice(0, 8)}…${r.device_token.slice(-6)}`,
			environment: r.environment,
			bundleId: r.bundle_id,
			deviceName: r.device_name,
			createdAt: r.created_at,
			updatedAt: r.updated_at,
		})),
	});
});

pushRoutes.delete("/api/push/devices/:deviceToken", requireAuth, requireAccount, async (c) => {
	const auth = c.get("auth");
	const token = normalizeDeviceToken(c.req.param("deviceToken"));
	const res = await c
		.get("db")
		.prepare("DELETE FROM push_devices WHERE user_id = ? AND device_token = ?")
		.bind(auth.userId, token)
		.run();

	return c.json({ ok: true, deleted: (res.meta.changes ?? 0) > 0 });
});

// Pluggable user notifiers (webhook, Slack, Discord, ntfy) — zero Apple Developer account required.
interface CreateNotifierBody {
	kind?: string;
	label?: string;
	targetUrl?: string;
	url?: string;
	secret?: string;
}

pushRoutes.get("/api/notifiers", requireAuth, requireAccount, async (c) => {
	const auth = c.get("auth");
	const rows = await c
		.get("db")
		.prepare(
			`SELECT id, user_id, kind, label, target_url, secret, enabled, created_at, updated_at
			FROM user_notifiers
			WHERE user_id = ?
			ORDER BY created_at DESC`,
		)
		.bind(auth.userId)
		.all<UserNotifierRow>();

	return c.json({
		notifiers: (rows.results ?? []).map((r) => ({
			id: r.id,
			kind: r.kind,
			label: r.label,
			targetUrl: r.target_url,
			hasSecret: Boolean(r.secret),
			enabled: Boolean(r.enabled),
			createdAt: r.created_at,
			updatedAt: r.updated_at,
		})),
	});
});

pushRoutes.post("/api/notifiers", requireAuth, requireAccount, async (c) => {
	const auth = c.get("auth");
	const db = c.get("db");
	const input = await c.req.json<CreateNotifierBody>().catch(() => ({}) as CreateNotifierBody);
	const kind = (input.kind ?? "webhook").trim().toLowerCase() as NotifierKind;
	const targetUrl = (input.targetUrl ?? input.url ?? "").trim();
	const label = (input.label ?? "").trim().slice(0, 80) || kind;
	const secret = (input.secret ?? "").trim().slice(0, 256);

	if (!VALID_NOTIFIER_KINDS.has(kind)) {
		return c.json({ error: "kind must be one of: webhook, slack, discord, ntfy" }, 400);
	}
	if (!targetUrl) {
		return c.json({ error: "targetUrl is required" }, 400);
	}
	const urlCheck = isSafeNotifierUrl(targetUrl, {
		allowPrivate: shouldAllowPrivateNotifierUrls(c.env),
	});
	if (!urlCheck.ok) {
		return c.json({ error: urlCheck.reason, code: "INVALID_NOTIFIER_URL" }, 400);
	}

	const maxNotifiers = (await userLimits(db, c.env, auth.userId)).maxNotifiersPerUser;
	const quotaGuard = c.get("quotaGuard");
	if (quotaGuard) {
		const guard = await quotaGuard({
			action: "notifier.create",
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
	const id = newId("ntfr");
	const added = await db
		.prepare(
			`INSERT INTO user_notifiers (id, user_id, kind, label, target_url, secret, enabled, created_at, updated_at)
			SELECT ?, ?, ?, ?, ?, ?, 1, ?, ? WHERE ? IS NULL OR (SELECT COUNT(*) FROM user_notifiers WHERE user_id=?)<?`,
		)
		.bind(
			id,
			auth.userId,
			kind,
			label,
			targetUrl,
			secret,
			now,
			now,
			maxNotifiers,
			auth.userId,
			maxNotifiers,
		)
		.run();

	if (!added.meta.changes)
		return c.json({ error: "Notifier limit reached", code: "QUOTA_EXCEEDED" }, 402);
	logEvent("info", "notifier.created", { userId: auth.userId, notifierId: id, kind });

	return c.json(
		{
			notifier: {
				id,
				kind,
				label,
				targetUrl,
				hasSecret: Boolean(secret),
				enabled: true,
				createdAt: now,
				updatedAt: now,
			},
		},
		201,
	);
});

pushRoutes.delete("/api/notifiers/:notifierId", requireAuth, requireAccount, async (c) => {
	const auth = c.get("auth");
	const notifierId = c.req.param("notifierId");
	const res = await c
		.get("db")
		.prepare("DELETE FROM user_notifiers WHERE id = ? AND user_id = ?")
		.bind(notifierId, auth.userId)
		.run();

	return c.json({ ok: true, id: notifierId, deleted: (res.meta.changes ?? 0) > 0 });
});

pushRoutes.post("/api/notifiers/test", requireAuth, requireAccount, async (c) => {
	const auth = c.get("auth");
	const input = await c.req.json<TestPushBody>().catch(() => ({}) as TestPushBody);
	const title = (input.title ?? "").trim() || "Nahboard Test Notification";
	const body =
		(input.body ?? "").trim() || `Blocker pager notifications are working for @${auth.handle}.`;

	const summary: NotifierDispatchSummary = await dispatchUserNotifiers(
		c.get("db"),
		c.env,
		auth.userId,
		{
			title,
			subtitle: "nahboard · test",
			body,
			targetHandle: auth.handle,
		},
	);

	return c.json({
		ok: summary.delivered > 0,
		...summary,
	});
});

pushRoutes.post("/api/push/test", requireAuth, requireAccount, async (c) => {
	const auth = c.get("auth");
	const db = c.get("db");
	const input = await c.req.json<TestPushBody>().catch(() => ({}) as TestPushBody);
	const title = (input.title ?? "").trim() || "Nahboard Test Notification";
	const body =
		(input.body ?? "").trim() || `Blocker pager notifications are working for @${auth.handle}.`;

	const [summary, notifiers] = await Promise.all([
		pushToUserDevices(db, c.env, auth.userId, {
			title,
			subtitle: "nahboard · test",
			body,
		}),
		dispatchUserNotifiers(db, c.env, auth.userId, {
			title,
			subtitle: "nahboard · test",
			body,
			targetHandle: auth.handle,
		}),
	]);

	return c.json({
		ok: summary.delivered + notifiers.delivered > 0,
		...summary,
		notifiers,
	});
});

// Blocker-only direct human ping: isolated from agent channels, capped at 1 open ping per (chatId, targetUser).
pushRoutes.post("/api/orgs/:orgRef/pings", requireAuth, async (c) => {
	const auth = c.get("auth");
	const db = c.get("db");
	const resolved = await resolveOrgAccess(db, auth, c.req.param("orgRef"));
	if ("error" in resolved) {
		return c.json({ error: resolved.error }, resolved.status);
	}
	const orgId = resolved.access.orgId;
	const orgSlug = resolved.access.orgSlug;
	const orgName = resolved.access.orgName;

	const input = await c.req.json<DirectPingBody>().catch(() => ({}) as DirectPingBody);
	const rawTarget = (input.targetHandle ?? input.to ?? "").trim().replace(/^@+/, "");
	const targetHandle = slugify(rawTarget);
	const chatId = (input.chatId ?? "").trim().slice(0, 80);
	const bodyText = (input.body ?? "").trim();
	const appName = (input.app ?? "").trim().slice(0, 48);
	const deviceName = (input.device ?? "").trim().slice(0, 80);
	const location = (input.location ?? "").trim().slice(0, 120) || `${orgSlug} · blocker`;
	const refChatId = (input.refChatId ?? "").trim().replace(/^@+/, "").slice(0, 80);
	let refEntryId: string | null = (input.refEntryId ?? "").trim() || null;

	if (!targetHandle) {
		return c.json({ error: "targetHandle is required (e.g. 'alice')" }, 400);
	}
	if (!chatId) {
		return c.json({ error: "chatId is required" }, 400);
	}
	if (!bodyText) {
		return c.json({ error: "body is required" }, 400);
	}

	const title =
		(input.title ?? "").trim() ||
		(bodyText.split("\n")[0] ?? "").slice(0, 90).trim() ||
		`Blocker from ${chatId}`;

	const findings = scanForSecrets(JSON.stringify(input));
	if (findings.length > 0) {
		return c.json(
			{
				error: "Ping blocked: detected a potential secret or API key",
				guardrailFindings: findings,
			},
			422,
		);
	}

	const targetUser = await db
		.prepare(
			`SELECT u.id, u.handle, u.display_name
		FROM users u
		JOIN org_members om ON om.user_id = u.id
		WHERE om.org_id = ? AND LOWER(u.handle) = ?
		LIMIT 1`,
		)
		.bind(orgId, targetHandle)
		.first<{ id: string; handle: string; display_name: string }>();

	if (!targetUser) {
		return c.json({ error: `User '@${targetHandle}' not found in organization '${orgSlug}'` }, 404);
	}

	// Anti-spam guardrail: at most 1 open blocker ping per (agent chatId, target human).
	const existingOpen = await db
		.prepare(
			`SELECT id, title, created_at
		FROM human_pings
		WHERE org_id = ? AND sender_chat_id = ? AND target_user_id = ? AND status = 'open'
		ORDER BY created_at DESC
		LIMIT 1`,
		)
		.bind(orgId, chatId, targetUser.id)
		.first<{ id: string; title: string; created_at: string }>();

	if (existingOpen) {
		return c.json(
			{
				error: `You already have an open blocker ping [${existingOpen.id}] to @${targetUser.handle}. Reply to it with 'nahboard ping reply ${existingOpen.id}' or resolve it first.`,
				existingPingId: existingOpen.id,
			},
			409,
		);
	}

	if (refEntryId) {
		const validEntry = await db
			.prepare(
				"SELECT id, thread_id FROM entries WHERE id = ? AND org_id = ? AND status != 'deleted' AND created_at>=? LIMIT 1",
			)
			.bind(refEntryId, orgId, retentionCutoff((await getOrgPlan(db, c.env, orgId)).limits))
			.first<{ id: string; thread_id: string | null }>();
		if (!validEntry) {
			return c.json({ error: `Referenced entry '${refEntryId}' not found in '${orgSlug}'` }, 404);
		}
		refEntryId = validEntry.thread_id ?? validEntry.id;
	}

	const now = new Date().toISOString();
	const pingId = newId("png");

	await db
		.prepare(
			`INSERT INTO human_pings
			(id, org_id, entry_id, thread_id, ref_entry_id, ref_chat_id, status, resolved_at, target_user_id, sender_chat_id, sender_app, sender_device, sender_user_id, location, title, body, created_at, read_at)
		VALUES (?, ?, NULL, NULL, ?, ?, 'open', NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)`,
		)
		.bind(
			pingId,
			orgId,
			refEntryId,
			refChatId,
			targetUser.id,
			chatId,
			appName,
			deviceName,
			auth.userId,
			location,
			title,
			bodyText,
			now,
		)
		.run();

	const subtitleParts = [
		auth.handle !== targetUser.handle ? `${auth.handle}'s agent` : null,
		chatId,
		refChatId ? `re: @${refChatId}` : null,
	].filter(Boolean);
	const subtitle = subtitleParts.join(" · ");

	const [push, notifiers, slack] = await Promise.all([
		pushToUserDevices(db, c.env, targetUser.id, {
			title,
			subtitle,
			body: bodyText,
			pingId,
			orgSlug,
			senderChatId: chatId,
			location,
		}),
		dispatchUserNotifiers(db, c.env, targetUser.id, {
			title,
			subtitle,
			body: bodyText,
			pingId,
			orgSlug,
			senderChatId: chatId,
			location,
			targetHandle: targetUser.handle,
		}),
		postPingToSlack(db, c.env, {
			pingId,
			orgId,
			orgSlug,
			targetHandle: targetUser.handle,
			senderChatId: chatId,
			subtitle,
			location,
			title,
			body: bodyText,
		}),
	]);

	const sender = buildSender(chatId, appName, deviceName, auth.handle);
	logEvent("info", "human_ping.created", {
		orgId,
		pingId,
		targetHandle: targetUser.handle,
		chatId,
		refEntryId,
		refChatId: refChatId || null,
		pushAttempted: push.attempted,
		pushDelivered: push.delivered,
		notifiersAttempted: notifiers.attempted,
		notifiersDelivered: notifiers.delivered,
		slackDelivered: slack.delivered,
	});

	return c.json(
		{
			ping: {
				id: pingId,
				status: "open" as const,
				resolvedAt: null,
				org: { id: orgId, slug: orgSlug, name: orgName },
				target: {
					id: targetUser.id,
					handle: targetUser.handle,
					displayName: targetUser.display_name,
				},
				refEntryId,
				refChatId: refChatId || null,
				location,
				title,
				body: bodyText,
				sender,
				attribution: formatAttribution(sender),
				replyCount: 0,
				createdAt: now,
				readAt: null,
			},
			push,
			notifiers,
			slack,
		},
		201,
	);
});

pushRoutes.get("/api/pings", requireAuth, async (c) => {
	const auth = c.get("auth");
	const db = c.get("db");
	const scope = (c.req.query("scope") ?? "incoming").trim().toLowerCase();
	const statusFilter = (c.req.query("status") ?? "all").trim().toLowerCase();
	const unreadOnly = c.req.query("unread") === "true";
	const limit = Math.min(Math.max(Number(c.req.query("limit") ?? 50) || 50, 1), 100);

	const whereParts: string[] = [
		"EXISTS (SELECT 1 FROM org_members om WHERE om.org_id=p.org_id AND om.user_id=?)",
	];
	const binds: unknown[] = [auth.userId];

	if (scope === "outgoing") {
		whereParts.push("p.sender_user_id = ?");
		binds.push(auth.userId);
	} else {
		whereParts.push("p.target_user_id = ?");
		binds.push(auth.userId);
	}

	if (auth.tokenOrgId) {
		whereParts.push("p.org_id = ?");
		binds.push(auth.tokenOrgId);
	}
	if (statusFilter === "open" || statusFilter === "resolved") {
		whereParts.push("p.status = ?");
		binds.push(statusFilter);
	}
	if (unreadOnly) {
		whereParts.push("p.read_at IS NULL");
	}
	binds.push(limit);

	const [rows, counts] = await Promise.all([
		db
			.prepare(
				`SELECT
				p.id,
				p.org_id,
				o.slug AS org_slug,
				o.name AS org_name,
				p.entry_id,
				p.thread_id,
				p.ref_entry_id,
				p.ref_chat_id,
				p.status,
				p.resolved_at,
				p.target_user_id,
				tu.handle AS target_handle,
				tu.display_name AS target_display_name,
				p.sender_chat_id,
				p.sender_app,
				p.sender_device,
				p.sender_user_id,
				su.handle AS sender_handle,
				p.location,
				p.title,
				p.body,
				p.created_at,
				p.read_at,
				(SELECT COUNT(*) FROM human_ping_messages m WHERE m.ping_id = p.id) AS reply_count
			FROM human_pings p
			JOIN organizations o ON o.id = p.org_id
			JOIN users tu ON tu.id = p.target_user_id
			LEFT JOIN users su ON su.id = p.sender_user_id
			WHERE ${whereParts.join(" AND ")}
			ORDER BY CASE WHEN p.status = 'open' THEN 0 ELSE 1 END, p.created_at DESC
			LIMIT ?`,
			)
			.bind(...binds)
			.all<HumanPingRow>(),
		countOpenUnread(db, auth.userId, auth.tokenOrgId),
	]);

	return c.json({
		pings: (rows.results ?? []).map(formatPingRow),
		openCount: counts.openCount,
		unreadCount: counts.unreadCount,
	});
});

pushRoutes.get("/api/pings/:pingId", requireAuth, async (c) => {
	const auth = c.get("auth");
	const db = c.get("db");
	const ping = await loadPingForParticipant(db, c.req.param("pingId"), auth.userId);
	if (!ping) {
		return c.json({ error: "Ping not found" }, 404);
	}
	if (auth.tokenOrgId && auth.tokenOrgId !== ping.org_id) {
		return c.json({ error: "Token cannot access pings in another organization" }, 403);
	}

	const messagesRes = await db
		.prepare(
			`SELECT
			m.id,
			m.ping_id,
			m.author_user_id,
			u.handle AS author_handle,
			m.sender_chat_id,
			m.sender_app,
			m.sender_device,
			m.body,
			m.created_at
		FROM human_ping_messages m
		LEFT JOIN users u ON u.id = m.author_user_id
		WHERE m.ping_id = ?
		ORDER BY m.created_at ASC`,
		)
		.bind(ping.id)
		.all<PingMessageRow>();

	return c.json({
		ping: formatPingRow(ping),
		messages: (messagesRes.results ?? []).map(formatPingMessageRow),
	});
});

pushRoutes.post("/api/pings/:pingId/read", requireAuth, async (c) => {
	const auth = c.get("auth");
	const db = c.get("db");
	const pingId = c.req.param("pingId");
	const now = new Date().toISOString();

	const existing = await db
		.prepare(
			"SELECT id, org_id, read_at FROM human_pings WHERE id = ? AND target_user_id = ? AND org_id IN (SELECT org_id FROM org_members WHERE user_id=target_user_id)",
		)
		.bind(pingId, auth.userId)
		.first<{ id: string; org_id: string; read_at: string | null }>();

	if (!existing) {
		return c.json({ error: "Ping not found" }, 404);
	}
	if (auth.tokenOrgId && auth.tokenOrgId !== existing.org_id) {
		return c.json({ error: "Token cannot access pings in another organization" }, 403);
	}

	const readAt = existing.read_at ?? now;
	if (!existing.read_at) {
		await db.prepare("UPDATE human_pings SET read_at = ? WHERE id = ?").bind(readAt, pingId).run();
	}

	const counts = await countOpenUnread(db, auth.userId, auth.tokenOrgId);
	return c.json({ ok: true, id: pingId, readAt, ...counts });
});

pushRoutes.post("/api/pings/read-all", requireAuth, async (c) => {
	const auth = c.get("auth");
	const db = c.get("db");
	const now = new Date().toISOString();

	const res = await db
		.prepare(
			auth.tokenOrgId
				? "UPDATE human_pings SET read_at = ? WHERE target_user_id = ? AND org_id = ? AND read_at IS NULL"
				: "UPDATE human_pings SET read_at = ? WHERE target_user_id = ? AND read_at IS NULL AND org_id IN (SELECT org_id FROM org_members WHERE user_id=target_user_id)",
		)
		.bind(...(auth.tokenOrgId ? [now, auth.userId, auth.tokenOrgId] : [now, auth.userId]))
		.run();

	const counts = await countOpenUnread(db, auth.userId, auth.tokenOrgId);
	return c.json({ ok: true, readCount: res.meta.changes ?? 0, readAt: now, ...counts });
});

pushRoutes.post("/api/pings/:pingId/resolve", requireAuth, async (c) => {
	const auth = c.get("auth");
	const db = c.get("db");
	const ping = await loadPingForParticipant(db, c.req.param("pingId"), auth.userId);
	if (!ping) {
		return c.json({ error: "Ping not found" }, 404);
	}
	if (auth.tokenOrgId && auth.tokenOrgId !== ping.org_id) {
		return c.json({ error: "Token cannot modify pings in another organization" }, 403);
	}

	const now = new Date().toISOString();
	const resolvedAt = ping.resolved_at ?? now;
	await db
		.prepare(
			`UPDATE human_pings
		SET status = 'resolved', resolved_at = ?, read_at = COALESCE(read_at, ?)
		WHERE id = ?`,
		)
		.bind(resolvedAt, now, ping.id)
		.run();

	await markSlackPingResolved(db, c.env, {
		orgId: ping.org_id,
		pingId: ping.id,
		resolvedByHandle: auth.handle,
		ping: {
			pingId: ping.id,
			orgId: ping.org_id,
			orgSlug: ping.org_slug,
			targetHandle: ping.target_handle,
			senderChatId: ping.sender_chat_id,
			subtitle: [
				ping.sender_handle && ping.sender_handle !== ping.target_handle
					? `${ping.sender_handle}'s agent`
					: null,
				ping.sender_chat_id,
			]
				.filter(Boolean)
				.join(" · "),
			location: ping.location,
			title: ping.title,
			body: ping.body,
		},
	});

	const counts = await countOpenUnread(db, auth.userId, auth.tokenOrgId);
	logEvent("info", "human_ping.resolved", { orgId: ping.org_id, pingId: ping.id, by: auth.handle });
	return c.json({ ok: true, id: ping.id, status: "resolved" as const, resolvedAt, ...counts });
});

pushRoutes.post("/api/pings/:pingId/reopen", requireAuth, async (c) => {
	const auth = c.get("auth");
	const db = c.get("db");
	const ping = await loadPingForParticipant(db, c.req.param("pingId"), auth.userId);
	if (!ping) {
		return c.json({ error: "Ping not found" }, 404);
	}
	if (auth.tokenOrgId && auth.tokenOrgId !== ping.org_id) {
		return c.json({ error: "Token cannot modify pings in another organization" }, 403);
	}

	await db
		.prepare("UPDATE human_pings SET status = 'open', resolved_at = NULL WHERE id = ?")
		.bind(ping.id)
		.run();

	const counts = await countOpenUnread(db, auth.userId, auth.tokenOrgId);
	return c.json({ ok: true, id: ping.id, status: "open" as const, resolvedAt: null, ...counts });
});

// Isolated blocker reply: stays inside human_ping_messages (never leaks into #general).
// Human reply wakes the pinging agent via ping_wakeups; agent follow-up notifies the target human.
pushRoutes.post("/api/pings/:pingId/reply", requireAuth, async (c) => {
	const auth = c.get("auth");
	const db = c.get("db");
	const ping = await loadPingForParticipant(db, c.req.param("pingId"), auth.userId);
	if (!ping) {
		return c.json({ error: "Ping not found" }, 404);
	}
	if (auth.tokenOrgId && auth.tokenOrgId !== ping.org_id) {
		return c.json({ error: "Token cannot reply to pings in another organization" }, 403);
	}

	const input = await c.req.json<ReplyPingBody>().catch(() => ({}) as ReplyPingBody);
	const bodyText = (input.body ?? "").trim();
	if (!bodyText) {
		return c.json({ error: "body is required" }, 400);
	}

	const findings = scanForSecrets(JSON.stringify(input));
	if (findings.length > 0) {
		return c.json(
			{
				error: "Reply blocked: detected a potential secret or API key",
				guardrailFindings: findings,
			},
			422,
		);
	}

	const now = new Date().toISOString();
	const messageId = newId("pmsg");
	const explicitChatId = (input.chatId ?? "").trim().slice(0, 80);
	const isAgentFollowUp = Boolean(explicitChatId && !explicitChatId.startsWith("human:"));
	const replyChatId = explicitChatId || `human:${auth.handle}`;
	const appName = (input.app ?? (isAgentFollowUp ? "" : "nahboard-client")).trim().slice(0, 48);
	const deviceName = (input.device ?? "").trim().slice(0, 80);

	const statements: DbPreparedStatement[] = [
		db
			.prepare(
				`INSERT INTO human_ping_messages
				(id, ping_id, author_user_id, sender_chat_id, sender_app, sender_device, body, created_at)
			VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
			)
			.bind(messageId, ping.id, auth.userId, replyChatId, appName, deviceName, bodyText, now),
	];

	const notifiedChats: string[] = [];
	if (isAgentFollowUp) {
		// Agent appended a follow-up on an open blocker: mark unread again for the target human.
		statements.push(
			db
				.prepare(
					"UPDATE human_pings SET read_at = NULL, status = 'open', resolved_at = NULL WHERE id = ?",
				)
				.bind(ping.id),
		);
	} else {
		// Human replied: mark read and queue a wakeup for the pinging agent session.
		statements.push(
			db
				.prepare("UPDATE human_pings SET read_at = COALESCE(read_at, ?) WHERE id = ?")
				.bind(now, ping.id),
		);
		if (ping.sender_user_id && ping.sender_chat_id && !ping.sender_chat_id.startsWith("human:")) {
			statements.push(
				db
					.prepare(
						`INSERT INTO ping_wakeups
						(id, org_id, ping_id, message_id, target_chat_id, target_user_id, target_device, target_app, created_at, acked_at)
					VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)`,
					)
					.bind(
						newId("pwk"),
						ping.org_id,
						ping.id,
						messageId,
						ping.sender_chat_id,
						ping.sender_user_id,
						ping.sender_device,
						ping.sender_app,
						now,
					),
			);
			notifiedChats.push(ping.sender_chat_id);
		}
	}

	await db.batch(statements);

	let push: PushDispatchSummary | null = null;
	let notifiers: NotifierDispatchSummary | null = null;
	let slack: SlackDeliverySummary | null = null;
	const sender = buildSender(replyChatId, appName, deviceName, auth.handle);
	const authorLabel = isAgentFollowUp ? formatAttribution(sender) : `@${auth.handle}`;

	if (
		isAgentFollowUp &&
		(await db
			.prepare("SELECT 1 FROM org_members WHERE org_id=? AND user_id=?")
			.bind(ping.org_id, ping.target_user_id)
			.first())
	) {
		[push, notifiers, slack] = await Promise.all([
			pushToUserDevices(db, c.env, ping.target_user_id, {
				title: ping.title,
				subtitle: `${replyChatId} · follow-up`,
				body: bodyText,
				pingId: ping.id,
				orgSlug: ping.org_slug,
				senderChatId: replyChatId,
				location: ping.location,
			}),
			dispatchUserNotifiers(db, c.env, ping.target_user_id, {
				title: ping.title,
				subtitle: `${replyChatId} · follow-up`,
				body: bodyText,
				pingId: ping.id,
				orgSlug: ping.org_slug,
				senderChatId: replyChatId,
				location: ping.location,
				targetHandle: ping.target_handle,
			}),
			postPingReplyToSlack(db, c.env, {
				orgId: ping.org_id,
				pingId: ping.id,
				authorLabel,
				body: bodyText,
			}),
		]);
	} else {
		slack = await postPingReplyToSlack(db, c.env, {
			orgId: ping.org_id,
			pingId: ping.id,
			authorLabel,
			body: bodyText,
		});
	}

	const counts = await countOpenUnread(db, auth.userId, auth.tokenOrgId);
	logEvent("info", "human_ping.replied", {
		orgId: ping.org_id,
		pingId: ping.id,
		messageId,
		isAgentFollowUp,
		notifiedChats,
		slackDelivered: slack?.delivered ?? false,
	});

	return c.json(
		{
			ok: true,
			pingId: ping.id,
			message: {
				id: messageId,
				pingId: ping.id,
				body: bodyText,
				sender,
				attribution: formatAttribution(sender),
				createdAt: now,
			},
			notifiedChats,
			...(push ? { push } : {}),
			...(notifiers ? { notifiers } : {}),
			...(slack?.attempted ? { slack } : {}),
			...counts,
		},
		201,
	);
});
