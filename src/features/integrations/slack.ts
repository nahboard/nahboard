import { Hono } from "hono";
import type { AppBindings, RuntimeEnv } from "../../types.ts";
import { requireAuth, resolveOrgAccess } from "../../lib/auth.ts";
import { newId } from "../../lib/crypto.ts";
import type { DbClient, DbPreparedStatement } from "../../lib/db.ts";
import { scanForSecrets } from "../../lib/guardrails.ts";
import { logEvent } from "../../lib/log.ts";
import { getOrgPlan } from "../../lib/plans.ts";
import {
	autoMapSlackUsers,
	buildSlackAppManifest,
	buildSlackCreateUrl,
	findHandleForSlackUser,
	listSlackWorkspaceUsers,
	loadOrgSlackApp,
	markSlackPingResolved,
	parseStringList,
	parseUserMap,
	resolveSlackTargetChannel,
	slackApi,
	verifySlackSignature,
	type OrgSlackAppRow,
	type SlackPingPayload,
	type SlackWorkspaceUser,
} from "../../lib/slack.ts";

export const slackIntegrationRoutes = new Hono<AppBindings>();

interface PutSlackConfigBody {
	enabled?: boolean;
	botToken?: string;
	signingSecret?: string;
	channelId?: string;
	groupDmUserIds?: string[];
	userMap?: Record<string, string>;
	autoMap?: boolean;
	ignorePrefix?: string;
	verify?: boolean;
}

interface ManifestRequestBody {
	serverUrl?: string;
}

const SETUP_TOKEN_PREFIX = "setup:";
const SETUP_TOKEN_TTL_MS = 30 * 60 * 1000;

function isSetupPlaceholder(cfg: OrgSlackAppRow | null): boolean {
	return Boolean(cfg && !cfg.bot_token && cfg.signing_secret.startsWith(SETUP_TOKEN_PREFIX));
}

function parseSetupTokenSecret(raw: string): { token: string; expiresAtMs: number } | null {
	if (!raw.startsWith(SETUP_TOKEN_PREFIX)) return null;
	const parts = raw.split(":");
	if (parts.length < 3) return null;
	const token = parts[1] ?? "";
	const expiresAtMs = Number(parts[2]);
	if (!token || !Number.isFinite(expiresAtMs)) return null;
	return { token, expiresAtMs };
}

interface SlackEventEnvelope {
	type?: string;
	challenge?: string;
	team_id?: string;
	event?: {
		type?: string;
		subtype?: string;
		bot_id?: string;
		user?: string;
		text?: string;
		channel?: string;
		ts?: string;
		thread_ts?: string;
		reaction?: string;
		item?: {
			type?: string;
			channel?: string;
			ts?: string;
		};
	};
}

interface SlackInteractionPayload {
	type?: string;
	team?: { id?: string };
	user?: { id?: string; username?: string };
	actions?: Array<{ action_id?: string; value?: string }>;
}

interface LinkedPingRow {
	id: string;
	org_id: string;
	org_slug: string;
	status: string;
	resolved_at: string | null;
	target_user_id: string;
	target_handle: string;
	sender_chat_id: string;
	sender_app: string;
	sender_device: string;
	sender_user_id: string | null;
	sender_handle: string | null;
	location: string;
	title: string;
	body: string;
}

function maskSecret(secret: string): string {
	if (!secret) return "";
	if (secret.length <= 8) return "****";
	return `${secret.slice(0, 6)}...${secret.slice(-4)}`;
}

function formatSlackConfig(cfg: OrgSlackAppRow) {
	return {
		configured: true,
		enabled: Boolean(cfg.enabled),
		botTokenHint: maskSecret(cfg.bot_token),
		signingSecretConfigured: Boolean(cfg.signing_secret),
		teamId: cfg.team_id || null,
		botUserId: cfg.bot_user_id || null,
		channelId: cfg.channel_id || null,
		groupDmUserIds: parseStringList(cfg.group_dm_user_ids),
		userMap: parseUserMap(cfg.user_map_json),
		ignorePrefix: cfg.ignore_prefix,
		createdAt: cfg.created_at,
		updatedAt: cfg.updated_at,
	};
}

async function verifyWebhookForOrg(
	db: DbClient,
	teamId: string | undefined,
	timestamp: string | undefined,
	signature: string | undefined,
	rawBody: string,
): Promise<OrgSlackAppRow | null> {
	const rowsRes = teamId
		? await db
				.prepare(
					`SELECT
						org_id, enabled, bot_token, signing_secret, team_id, bot_user_id,
						channel_id, group_dm_user_ids, user_map_json, ignore_prefix, created_at, updated_at
					FROM org_slack_apps
					WHERE enabled = 1 AND (team_id = ? OR team_id = '')`,
				)
				.bind(teamId)
				.all<OrgSlackAppRow>()
		: await db
				.prepare(
					`SELECT
						org_id, enabled, bot_token, signing_secret, team_id, bot_user_id,
						channel_id, group_dm_user_ids, user_map_json, ignore_prefix, created_at, updated_at
					FROM org_slack_apps
					WHERE enabled = 1`,
				)
				.all<OrgSlackAppRow>();

	for (const cfg of rowsRes.results ?? []) {
		if (await verifySlackSignature(cfg.signing_secret, timestamp, signature, rawBody)) {
			return cfg;
		}
	}
	return null;
}

async function resolveSlackActor(
	db: DbClient,
	orgId: string,
	userMap: Record<string, string>,
	slackUserId: string,
): Promise<{ userId: string | null; handle: string }> {
	const mappedHandle = findHandleForSlackUser(userMap, slackUserId);
	if (mappedHandle) {
		const member = await db
			.prepare(
				`SELECT u.id, u.handle
				FROM users u
				JOIN org_members om ON om.user_id = u.id
				WHERE om.org_id = ? AND LOWER(u.handle) = ?
				LIMIT 1`,
			)
			.bind(orgId, mappedHandle.toLowerCase())
			.first<{ id: string; handle: string }>();
		if (member) {
			return { userId: member.id, handle: member.handle };
		}
		return { userId: null, handle: mappedHandle };
	}
	return { userId: null, handle: `slack:${slackUserId}` };
}

async function loadPingById(
	db: DbClient,
	orgId: string,
	pingId: string,
): Promise<LinkedPingRow | null> {
	return db
		.prepare(
			`SELECT
				p.id,
				p.org_id,
				o.slug AS org_slug,
				p.status,
				p.resolved_at,
				p.target_user_id,
				tu.handle AS target_handle,
				p.sender_chat_id,
				p.sender_app,
				p.sender_device,
				p.sender_user_id,
				su.handle AS sender_handle,
				p.location,
				p.title,
				p.body
			FROM human_pings p
			JOIN organizations o ON o.id = p.org_id
			JOIN users tu ON tu.id = p.target_user_id
			LEFT JOIN users su ON su.id = p.sender_user_id
			WHERE p.id = ? AND p.org_id = ?
			LIMIT 1`,
		)
		.bind(pingId, orgId)
		.first<LinkedPingRow>();
}

function buildSlackPingPayloadFromRow(ping: LinkedPingRow): SlackPingPayload {
	const subtitleParts = [
		ping.sender_handle && ping.sender_handle !== ping.target_handle
			? `${ping.sender_handle}'s agent`
			: null,
		ping.sender_chat_id,
	].filter(Boolean);
	return {
		pingId: ping.id,
		orgId: ping.org_id,
		orgSlug: ping.org_slug,
		targetHandle: ping.target_handle,
		senderChatId: ping.sender_chat_id,
		subtitle: subtitleParts.join(" · "),
		location: ping.location,
		title: ping.title,
		body: ping.body,
	};
}

async function resolvePingFromSlack(
	db: DbClient,
	env: Partial<RuntimeEnv> | undefined,
	ping: LinkedPingRow,
	actorHandle: string,
): Promise<void> {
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

	await markSlackPingResolved(db, env, {
		orgId: ping.org_id,
		pingId: ping.id,
		resolvedByHandle: actorHandle,
		ping: buildSlackPingPayloadFromRow(ping),
	});

	logEvent("info", "slack.ping_resolved", {
		orgId: ping.org_id,
		pingId: ping.id,
		by: actorHandle,
	});
}

// Org-level Slack App configuration (group DM or channel threads).
slackIntegrationRoutes.get("/api/orgs/:orgRef/integrations/slack", requireAuth, async (c) => {
	const auth = c.get("auth");
	const db = c.get("db");
	const resolved = await resolveOrgAccess(db, auth, c.req.param("orgRef"));
	if ("error" in resolved) {
		return c.json({ error: resolved.error }, resolved.status);
	}

	const cfg = await loadOrgSlackApp(db, resolved.access.orgId);
	if (!cfg || isSetupPlaceholder(cfg)) {
		return c.json({ slack: { configured: false, enabled: false } });
	}
	return c.json({ slack: formatSlackConfig(cfg) });
});

// Generates a 1-click Slack App creation link + short-lived url_verification setup token.
slackIntegrationRoutes.post(
	"/api/orgs/:orgRef/integrations/slack/manifest",
	requireAuth,
	async (c) => {
		const auth = c.get("auth");
		const db = c.get("db");
		const resolved = await resolveOrgAccess(db, auth, c.req.param("orgRef"));
		if ("error" in resolved) {
			return c.json({ error: resolved.error }, resolved.status);
		}
		if (resolved.access.role !== "owner") {
			return c.json({ error: "Only organization owners can generate a Slack manifest" }, 403);
		}

		if (!(await getOrgPlan(db, c.env, resolved.access.orgId)).limits.features.slackBridge)
			return c.json({ error: "Slack requires Pro or Team" }, 402);
		const input = await c.req.json<ManifestRequestBody>().catch(() => ({}) as ManifestRequestBody);
		const reqOrigin = new URL(c.req.url).origin;
		const serverUrl = (input.serverUrl ?? "").trim().replace(/\/+$/, "") || reqOrigin;

		const existing = await loadOrgSlackApp(db, resolved.access.orgId);
		let setupToken: string | undefined;
		let setupTokenExpiresAt: string | null = null;

		if (!existing || isSetupPlaceholder(existing)) {
			setupToken = newId("stp");
			const expiresAtMs = Date.now() + SETUP_TOKEN_TTL_MS;
			setupTokenExpiresAt = new Date(expiresAtMs).toISOString();
			const now = new Date().toISOString();
			await db
				.prepare(
					`INSERT INTO org_slack_apps
						(org_id, enabled, bot_token, signing_secret, team_id, bot_user_id, channel_id, group_dm_user_ids, user_map_json, ignore_prefix, created_at, updated_at)
					VALUES (?, 0, '', ?, '', '', '', '[]', '{}', '//', ?, ?)
					ON CONFLICT(org_id) DO UPDATE SET
						signing_secret = excluded.signing_secret,
						updated_at = excluded.updated_at`,
				)
				.bind(resolved.access.orgId, `${SETUP_TOKEN_PREFIX}${setupToken}:${expiresAtMs}`, now, now)
				.run();
		}

		const manifest = buildSlackAppManifest(serverUrl, setupToken);
		const createUrl = buildSlackCreateUrl(manifest);

		return c.json({
			serverUrl,
			createUrl,
			manifest,
			setupTokenExpiresAt,
		});
	},
);

slackIntegrationRoutes.get("/api/orgs/:orgRef/integrations/slack/users", requireAuth, async (c) => {
	const auth = c.get("auth");
	const db = c.get("db");
	const resolved = await resolveOrgAccess(db, auth, c.req.param("orgRef"));
	if ("error" in resolved) {
		return c.json({ error: resolved.error }, resolved.status);
	}
	if (resolved.access.role !== "owner") {
		return c.json({ error: "Only organization owners can list Slack workspace users" }, 403);
	}

	if (!(await getOrgPlan(db, c.env, resolved.access.orgId)).limits.features.slackBridge)
		return c.json({ error: "Slack requires Pro or Team" }, 402);
	const cfg = await loadOrgSlackApp(db, resolved.access.orgId);
	if (!cfg || isSetupPlaceholder(cfg)) {
		return c.json({ error: "Slack App is not configured for this organization" }, 404);
	}

	const listed = await listSlackWorkspaceUsers(cfg.bot_token, c.env);
	if (!listed.ok) {
		return c.json({ error: `Slack users.list failed: ${listed.error}` }, 400);
	}
	return c.json({ users: listed.users });
});

slackIntegrationRoutes.put("/api/orgs/:orgRef/integrations/slack", requireAuth, async (c) => {
	const auth = c.get("auth");
	const db = c.get("db");
	const resolved = await resolveOrgAccess(db, auth, c.req.param("orgRef"));
	if ("error" in resolved) {
		return c.json({ error: resolved.error }, resolved.status);
	}
	if (resolved.access.role !== "owner") {
		return c.json({ error: "Only organization owners can configure Slack integrations" }, 403);
	}

	const plan = await getOrgPlan(db, c.env, resolved.access.orgId);
	if (!plan.limits.features.slackBridge) {
		return c.json(
			{
				error:
					"Managed two-way Slack App integration requires the Pro or Team plan in hosted mode.",
				code: "FEATURE_REQUIRED",
				feature: "slackBridge",
			},
			402,
		);
	}

	const input = await c.req.json<PutSlackConfigBody>().catch(() => ({}) as PutSlackConfigBody);
	const rawExisting = await loadOrgSlackApp(db, resolved.access.orgId);
	const existing = isSetupPlaceholder(rawExisting) ? null : rawExisting;

	const botToken = (input.botToken ?? existing?.bot_token ?? "").trim();
	const signingSecret = (input.signingSecret ?? existing?.signing_secret ?? "").trim();
	if (!botToken) {
		return c.json({ error: "botToken (xoxb-...) is required" }, 400);
	}
	if (!signingSecret) {
		return c.json({ error: "signingSecret is required" }, 400);
	}

	let normalizedUserMap: Record<string, string> =
		input.userMap !== undefined
			? parseUserMap(JSON.stringify(input.userMap))
			: parseUserMap(existing?.user_map_json);

	let autoMapped: Record<string, string> | undefined;
	let unmatchedHandles: string[] | undefined;
	let slackUsers: SlackWorkspaceUser[] | undefined;

	if (input.autoMap && input.verify !== false) {
		const [membersRes, listed] = await Promise.all([
			db
				.prepare(
					`SELECT u.handle, u.display_name
					FROM users u
					JOIN org_members om ON om.user_id = u.id
					WHERE om.org_id = ?`,
				)
				.bind(resolved.access.orgId)
				.all<{ handle: string; display_name: string }>(),
			listSlackWorkspaceUsers(botToken, c.env),
		]);
		if (!listed.ok) {
			return c.json({ error: `Slack users.list failed during --auto-map: ${listed.error}` }, 400);
		}
		slackUsers = listed.users;
		const mapped = autoMapSlackUsers(
			(membersRes.results ?? []).map((m) => ({ handle: m.handle, displayName: m.display_name })),
			listed.users,
		);
		autoMapped = mapped.matched;
		unmatchedHandles = mapped.unmatchedHandles;
		normalizedUserMap = { ...mapped.matched, ...normalizedUserMap };
	}

	const groupDmUsers =
		input.groupDmUserIds !== undefined
			? [...new Set(input.groupDmUserIds.map((u) => String(u ?? "").trim()).filter(Boolean))]
			: input.autoMap && Object.keys(normalizedUserMap).length > 0
				? [...new Set(Object.values(normalizedUserMap))]
				: parseStringList(existing?.group_dm_user_ids);

	// Clear cached channel_id if groupDmUserIds or autoMap changed without an explicit channelId.
	let channelId =
		input.channelId !== undefined
			? input.channelId.trim()
			: input.groupDmUserIds !== undefined || input.autoMap
				? ""
				: (existing?.channel_id ?? "").trim();

	const ignorePrefix =
		input.ignorePrefix !== undefined
			? input.ignorePrefix.trim().slice(0, 16)
			: (existing?.ignore_prefix ?? "//");
	const enabled = input.enabled !== undefined ? (input.enabled ? 1 : 0) : (existing?.enabled ?? 1);

	let teamId = existing?.team_id ?? "";
	let botUserId = existing?.bot_user_id ?? "";

	if (input.verify !== false) {
		const authCheck = await slackApi<{ team_id?: string; user_id?: string }>(
			botToken,
			"auth.test",
			{},
			c.env,
		);
		if (!authCheck.ok) {
			return c.json(
				{ error: `Slack auth.test failed: ${authCheck.error ?? "invalid_token"}` },
				400,
			);
		}
		teamId = authCheck.data.team_id?.trim() || teamId;
		botUserId = authCheck.data.user_id?.trim() || botUserId;
	}

	const now = new Date().toISOString();
	const createdAt = existing?.created_at ?? now;

	await db
		.prepare(
			`INSERT INTO org_slack_apps
				(org_id, enabled, bot_token, signing_secret, team_id, bot_user_id, channel_id, group_dm_user_ids, user_map_json, ignore_prefix, created_at, updated_at)
			VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
			ON CONFLICT(org_id) DO UPDATE SET
				enabled = excluded.enabled,
				bot_token = excluded.bot_token,
				signing_secret = excluded.signing_secret,
				team_id = excluded.team_id,
				bot_user_id = excluded.bot_user_id,
				channel_id = excluded.channel_id,
				group_dm_user_ids = excluded.group_dm_user_ids,
				user_map_json = excluded.user_map_json,
				ignore_prefix = excluded.ignore_prefix,
				updated_at = excluded.updated_at`,
		)
		.bind(
			resolved.access.orgId,
			enabled,
			botToken,
			signingSecret,
			teamId,
			botUserId,
			channelId,
			JSON.stringify(groupDmUsers),
			JSON.stringify(normalizedUserMap),
			ignorePrefix,
			createdAt,
			now,
		)
		.run();

	const saved = await loadOrgSlackApp(db, resolved.access.orgId);
	if (
		saved &&
		input.verify !== false &&
		!channelId &&
		(groupDmUsers.length > 0 || Object.keys(normalizedUserMap).length > 0)
	) {
		const opened = await resolveSlackTargetChannel(db, saved, c.env);
		if (!opened.ok) {
			return c.json(
				{
					error: `Saved Slack credentials, but opening group DM failed: ${opened.error}`,
					slack: formatSlackConfig(saved),
				},
				400,
			);
		}
		channelId = opened.channelId;
	}

	const finalCfg = (await loadOrgSlackApp(db, resolved.access.orgId))!;
	logEvent("info", "slack.config_saved", {
		orgId: resolved.access.orgId,
		teamId: finalCfg.team_id || null,
		channelId: finalCfg.channel_id || null,
		mappedUsers: Object.keys(normalizedUserMap).length,
		enabled: Boolean(finalCfg.enabled),
	});

	return c.json({
		slack: formatSlackConfig(finalCfg),
		...(autoMapped ? { autoMapped, unmatchedHandles, slackUsers } : {}),
	});
});

slackIntegrationRoutes.delete("/api/orgs/:orgRef/integrations/slack", requireAuth, async (c) => {
	const auth = c.get("auth");
	const db = c.get("db");
	const resolved = await resolveOrgAccess(db, auth, c.req.param("orgRef"));
	if ("error" in resolved) {
		return c.json({ error: resolved.error }, resolved.status);
	}
	if (resolved.access.role !== "owner") {
		return c.json({ error: "Only organization owners can remove Slack integrations" }, 403);
	}

	const res = await db
		.prepare("DELETE FROM org_slack_apps WHERE org_id = ?")
		.bind(resolved.access.orgId)
		.run();

	return c.json({ ok: true, deleted: (res.meta.changes ?? 0) > 0 });
});

// Inbound Slack Events API webhook: thread replies wake the waiting agent; ✅ reactions resolve pings.
slackIntegrationRoutes.post("/api/integrations/slack/events", async (c) => {
	const db = c.get("db");
	const rawBody = await c.req.text();
	let payload: SlackEventEnvelope;
	try {
		payload = JSON.parse(rawBody) as SlackEventEnvelope;
	} catch {
		return c.json({ error: "Invalid JSON payload" }, 400);
	}

	const timestamp = c.req.header("X-Slack-Request-Timestamp");
	const signature = c.req.header("X-Slack-Signature");

	// Allow url_verification via short-lived ?setup=<token> during first-time manifest install.
	const setupTokenParam = (c.req.query("setup") ?? "").trim();
	if (payload.type === "url_verification" && setupTokenParam) {
		const placeholders = await db
			.prepare(
				"SELECT org_id, signing_secret FROM org_slack_apps WHERE bot_token = '' AND signing_secret LIKE 'setup:%'",
			)
			.all<{ org_id: string; signing_secret: string }>();
		const nowMs = Date.now();
		for (const row of placeholders.results ?? []) {
			const parsed = parseSetupTokenSecret(row.signing_secret);
			if (parsed && parsed.token === setupTokenParam && parsed.expiresAtMs > nowMs) {
				return c.json({ challenge: payload.challenge ?? "" });
			}
		}
	}

	const cfg = await verifyWebhookForOrg(db, payload.team_id, timestamp, signature, rawBody);
	if (!cfg) {
		return c.json({ error: "Invalid Slack signature" }, 401);
	}
	if (!(await getOrgPlan(db, c.env, cfg.org_id)).limits.features.slackBridge)
		return c.json({ ok: true, ignored: "unavailable" });

	if (payload.type === "url_verification") {
		return c.json({ challenge: payload.challenge ?? "" });
	}

	if (payload.type !== "event_callback" || !payload.event) {
		return c.json({ ok: true, ignored: "unsupported_event" });
	}

	const event = payload.event;
	const userMap = parseUserMap(cfg.user_map_json);

	// ✅ reaction on the parent ping message resolves the ping.
	if (
		event.type === "reaction_added" &&
		event.reaction === "white_check_mark" &&
		event.item?.type === "message" &&
		event.item.channel &&
		event.item.ts
	) {
		if (cfg.bot_user_id && event.user === cfg.bot_user_id) {
			return c.json({ ok: true, ignored: "self_reaction" });
		}
		const link = await db
			.prepare(
				`SELECT ping_id FROM ping_slack_threads
				WHERE org_id = ? AND slack_channel_id = ? AND slack_thread_ts = ?
				LIMIT 1`,
			)
			.bind(cfg.org_id, event.item.channel, event.item.ts)
			.first<{ ping_id: string }>();
		if (!link) {
			return c.json({ ok: true, ignored: "not_a_ping_thread" });
		}
		const ping = await loadPingById(db, cfg.org_id, link.ping_id);
		if (!ping || ping.status === "resolved") {
			return c.json({ ok: true, ignored: "already_resolved" });
		}
		const actor = await resolveSlackActor(db, cfg.org_id, userMap, event.user ?? "");
		await resolvePingFromSlack(db, c.env, ping, actor.handle);
		return c.json({ ok: true, action: "resolved", pingId: ping.id });
	}

	if (event.type !== "message") {
		return c.json({ ok: true, ignored: "non_message" });
	}

	// Ignore bot echoes, edits/deletes, and top-level messages outside a ping thread.
	if (
		event.bot_id ||
		event.subtype ||
		!event.user ||
		(cfg.bot_user_id && event.user === cfg.bot_user_id) ||
		!event.channel ||
		!event.thread_ts ||
		event.thread_ts === event.ts
	) {
		return c.json({ ok: true, ignored: "not_a_human_thread_reply" });
	}

	const bodyText = (event.text ?? "").trim();
	if (!bodyText) {
		return c.json({ ok: true, ignored: "empty_text" });
	}

	// Side-chat prefix lets humans discuss in-thread without waking the waiting agent.
	if (cfg.ignore_prefix && bodyText.startsWith(cfg.ignore_prefix)) {
		return c.json({ ok: true, ignored: "side_chat" });
	}

	const link = await db
		.prepare(
			`SELECT ping_id FROM ping_slack_threads
			WHERE org_id = ? AND slack_channel_id = ? AND slack_thread_ts = ?
			LIMIT 1`,
		)
		.bind(cfg.org_id, event.channel, event.thread_ts)
		.first<{ ping_id: string }>();
	if (!link) {
		return c.json({ ok: true, ignored: "not_a_ping_thread" });
	}

	const ping = await loadPingById(db, cfg.org_id, link.ping_id);
	if (!ping) {
		return c.json({ ok: true, ignored: "ping_not_found" });
	}

	const actor = await resolveSlackActor(db, cfg.org_id, userMap, event.user);
	const normalizedCmd = bodyText.toLowerCase();
	if (normalizedCmd === "resolve" || normalizedCmd === "/resolve" || normalizedCmd === "resolved") {
		await resolvePingFromSlack(db, c.env, ping, actor.handle);
		return c.json({ ok: true, action: "resolved", pingId: ping.id });
	}

	const findings = scanForSecrets(bodyText);
	if (findings.length > 0) {
		await slackApi(
			cfg.bot_token,
			"chat.postMessage",
			{
				channel: event.channel,
				thread_ts: event.thread_ts,
				text: `:warning: Reply blocked by Nahboard secret scanner (${findings.map((f) => f.rule).join(", ")}). Store secrets in your vault and reference them here instead.`,
			},
			c.env,
		);
		return c.json({ ok: true, blocked: "secret_detected" });
	}

	const now = new Date().toISOString();
	const messageId = newId("pmsg");
	const replyChatId = `human:${actor.handle}`;

	const statements: DbPreparedStatement[] = [
		db
			.prepare(
				`INSERT INTO human_ping_messages
					(id, ping_id, author_user_id, sender_chat_id, sender_app, sender_device, body, created_at)
				VALUES (?, ?, ?, ?, 'slack', 'slack', ?, ?)`,
			)
			.bind(messageId, ping.id, actor.userId, replyChatId, bodyText, now),
		db
			.prepare("UPDATE human_pings SET read_at = COALESCE(read_at, ?) WHERE id = ?")
			.bind(now, ping.id),
	];

	const notifiedChats: string[] = [];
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

	await db.batch(statements);

	logEvent("info", "slack.thread_reply_received", {
		orgId: ping.org_id,
		pingId: ping.id,
		messageId,
		fromHandle: actor.handle,
		notifiedChats,
	});

	return c.json({ ok: true, pingId: ping.id, messageId, notifiedChats });
});

// Inbound Slack Interactivity webhook (Block Kit "Resolve" button).
slackIntegrationRoutes.post("/api/integrations/slack/interactions", async (c) => {
	const db = c.get("db");
	const rawBody = await c.req.text();
	const params = new URLSearchParams(rawBody);
	const rawPayload = params.get("payload");
	if (!rawPayload) {
		return c.json({ error: "Missing Slack interaction payload" }, 400);
	}

	let payload: SlackInteractionPayload;
	try {
		payload = JSON.parse(rawPayload) as SlackInteractionPayload;
	} catch {
		return c.json({ error: "Invalid Slack interaction JSON" }, 400);
	}

	const timestamp = c.req.header("X-Slack-Request-Timestamp");
	const signature = c.req.header("X-Slack-Signature");
	const cfg = await verifyWebhookForOrg(db, payload.team?.id, timestamp, signature, rawBody);
	if (!cfg) {
		return c.json({ error: "Invalid Slack signature" }, 401);
	}
	if (!(await getOrgPlan(db, c.env, cfg.org_id)).limits.features.slackBridge)
		return c.json({ ok: true, ignored: "unavailable" });

	const action = payload.actions?.find((a) => a.action_id === "nahboard_resolve_ping");
	const pingId = action?.value?.trim();
	if (!pingId) {
		return c.json({ ok: true, ignored: "unsupported_action" });
	}

	const ping = await loadPingById(db, cfg.org_id, pingId);
	if (!ping) {
		return c.json({ ok: true, ignored: "ping_not_found" });
	}

	const userMap = parseUserMap(cfg.user_map_json);
	const actor = await resolveSlackActor(db, cfg.org_id, userMap, payload.user?.id ?? "");
	await resolvePingFromSlack(db, c.env, ping, actor.handle);

	return c.json({ ok: true, action: "resolved", pingId: ping.id });
});
