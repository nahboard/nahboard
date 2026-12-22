import { getOrgPlan } from "./plans.ts";
import type { RuntimeEnv } from "../types.ts";
import type { DbClient } from "./db.ts";
import { logEvent } from "./log.ts";

export interface OrgSlackAppRow {
	org_id: string;
	enabled: number;
	bot_token: string;
	signing_secret: string;
	team_id: string;
	bot_user_id: string;
	channel_id: string;
	group_dm_user_ids: string;
	user_map_json: string;
	ignore_prefix: string;
	created_at: string;
	updated_at: string;
}

export interface SlackDeliverySummary {
	attempted: boolean;
	delivered: boolean;
	channelId?: string;
	threadTs?: string;
	reason?: string;
}

export interface SlackPingPayload {
	pingId: string;
	orgId: string;
	orgSlug: string;
	targetHandle: string;
	senderChatId: string;
	subtitle: string;
	location: string;
	title: string;
	body: string;
}

const DEFAULT_SLACK_API_BASE = "https://slack.com/api";
const SLACK_TIMESTAMP_MAX_SKEW_SEC = 300;

function getSlackApiBase(env?: Partial<RuntimeEnv>): string {
	return (env?.SLACK_API_BASE_URL ?? DEFAULT_SLACK_API_BASE).replace(/\/+$/, "");
}

export function parseUserMap(raw: string | null | undefined): Record<string, string> {
	if (!raw) return {};
	try {
		const parsed = JSON.parse(raw) as unknown;
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
		const out: Record<string, string> = {};
		for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
			const handle = k.trim().replace(/^@+/, "").toLowerCase();
			const slackId = typeof v === "string" ? v.trim() : "";
			if (handle && slackId) out[handle] = slackId;
		}
		return out;
	} catch {
		return {};
	}
}

export function parseStringList(raw: string | null | undefined): string[] {
	if (!raw) return [];
	try {
		const parsed = JSON.parse(raw) as unknown;
		if (!Array.isArray(parsed)) return [];
		return [...new Set(parsed.map((item) => String(item ?? "").trim()).filter(Boolean))];
	} catch {
		return [];
	}
}

export function findHandleForSlackUser(
	userMap: Record<string, string>,
	slackUserId: string,
): string | null {
	for (const [handle, mappedId] of Object.entries(userMap)) {
		if (mappedId === slackUserId) return handle;
	}
	return null;
}

function constantTimeEqual(a: string, b: string): boolean {
	if (a.length !== b.length) return false;
	let diff = 0;
	for (let i = 0; i < a.length; i++) {
		diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
	}
	return diff === 0;
}

export async function signSlackRequest(
	signingSecret: string,
	timestamp: string,
	rawBody: string,
): Promise<string> {
	const enc = new TextEncoder();
	const key = await crypto.subtle.importKey(
		"raw",
		enc.encode(signingSecret),
		{ name: "HMAC", hash: "SHA-256" },
		false,
		["sign"],
	);
	const sig = await crypto.subtle.sign("HMAC", key, enc.encode(`v0:${timestamp}:${rawBody}`));
	const hex = [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, "0")).join("");
	return `v0=${hex}`;
}

export async function verifySlackSignature(
	signingSecret: string,
	timestampHeader: string | undefined,
	signatureHeader: string | undefined,
	rawBody: string,
	nowSec = Math.floor(Date.now() / 1000),
): Promise<boolean> {
	if (!signingSecret || !timestampHeader || !signatureHeader) return false;
	const ts = Number(timestampHeader);
	if (!Number.isFinite(ts) || Math.abs(nowSec - ts) > SLACK_TIMESTAMP_MAX_SKEW_SEC) {
		return false;
	}
	const expected = await signSlackRequest(signingSecret, timestampHeader, rawBody);
	return constantTimeEqual(expected, signatureHeader);
}

export async function slackApi<T = Record<string, unknown>>(
	botToken: string,
	method: string,
	payload: Record<string, unknown> = {},
	env?: Partial<RuntimeEnv>,
): Promise<{ ok: boolean; error?: string; data: T }> {
	const url = `${getSlackApiBase(env)}/${method}`;
	try {
		const res = await fetch(url, {
			method: "POST",
			headers: {
				Authorization: `Bearer ${botToken}`,
				"Content-Type": "application/json; charset=utf-8",
			},
			body: JSON.stringify(payload),
		});
		const json = (await res.json().catch(() => ({}))) as { ok?: boolean; error?: string } & T;
		if (!res.ok || !json.ok) {
			return {
				ok: false,
				error: json.error ?? `http_${res.status}`,
				data: json,
			};
		}
		return { ok: true, data: json };
	} catch (err) {
		return {
			ok: false,
			error: err instanceof Error ? err.message : "network_error",
			data: {} as T,
		};
	}
}

export async function loadOrgSlackApp(db: DbClient, orgId: string): Promise<OrgSlackAppRow | null> {
	return db
		.prepare(
			`SELECT
				org_id, enabled, bot_token, signing_secret, team_id, bot_user_id,
				channel_id, group_dm_user_ids, user_map_json, ignore_prefix, created_at, updated_at
			FROM org_slack_apps
			WHERE org_id = ?
			LIMIT 1`,
		)
		.bind(orgId)
		.first<OrgSlackAppRow>();
}

// Resolves either an explicit channel_id or opens/caches the group DM (MPDM) for configured humans.
export async function resolveSlackTargetChannel(
	db: DbClient,
	cfg: OrgSlackAppRow,
	env?: Partial<RuntimeEnv>,
): Promise<{ ok: true; channelId: string } | { ok: false; error: string }> {
	if (cfg.channel_id.trim()) {
		return { ok: true, channelId: cfg.channel_id.trim() };
	}

	let userIds = parseStringList(cfg.group_dm_user_ids);
	if (userIds.length === 0) {
		userIds = [...new Set(Object.values(parseUserMap(cfg.user_map_json)))];
	}
	if (userIds.length === 0) {
		return { ok: false, error: "no_channel_or_group_dm_users_configured" };
	}

	const opened = await slackApi<{ channel?: { id?: string } }>(
		cfg.bot_token,
		"conversations.open",
		{ users: userIds.join(",") },
		env,
	);
	const channelId = opened.data?.channel?.id?.trim();
	if (!opened.ok || !channelId) {
		return { ok: false, error: opened.error ?? "conversations_open_failed" };
	}

	await db
		.prepare("UPDATE org_slack_apps SET channel_id = ?, updated_at = ? WHERE org_id = ?")
		.bind(channelId, new Date().toISOString(), cfg.org_id)
		.run();

	return { ok: true, channelId };
}

export function buildSlackPingBlocks(
	payload: SlackPingPayload,
	mention: string,
	ignorePrefix: string,
	resolvedNote?: string,
) {
	const meta = [payload.location, payload.subtitle].filter(Boolean).join(" · ");
	const statusPrefix = resolvedNote
		? `~${payload.title}~ — *${resolvedNote}*`
		: `*${payload.title}*`;
	const headerText = `${mention} · ${statusPrefix}${meta ? `\n_${meta}_` : ""}`;
	const replyHint = ignorePrefix
		? `Reply in this thread to answer the agent (prefix with \`${ignorePrefix}\` for side-chat)`
		: "Reply in this thread to answer the agent";

	const blocks: Record<string, unknown>[] = [
		{
			type: "section",
			text: { type: "mrkdwn", text: `${headerText}\n\n${payload.body}` },
		},
		{
			type: "context",
			elements: [{ type: "mrkdwn", text: replyHint }],
		},
	];

	if (!resolvedNote) {
		blocks.push({
			type: "actions",
			elements: [
				{
					type: "button",
					text: { type: "plain_text", text: "Resolve" },
					style: "primary",
					action_id: "nahboard_resolve_ping",
					value: payload.pingId,
				},
			],
		});
	}

	return blocks;
}

export async function postPingToSlack(
	db: DbClient,
	env: Partial<RuntimeEnv> | undefined,
	payload: SlackPingPayload,
): Promise<SlackDeliverySummary> {
	if (!(await getOrgPlan(db, env, payload.orgId)).limits.features.slackBridge)
		return { attempted: false, delivered: false };
	const cfg = await loadOrgSlackApp(db, payload.orgId);
	if (!cfg || !cfg.enabled) {
		return { attempted: false, delivered: false };
	}

	const resolved = await resolveSlackTargetChannel(db, cfg, env);
	if (!resolved.ok) {
		logEvent("warn", "slack.ping_channel_failed", {
			orgId: payload.orgId,
			pingId: payload.pingId,
			reason: resolved.error,
		});
		return { attempted: true, delivered: false, reason: resolved.error };
	}

	const userMap = parseUserMap(cfg.user_map_json);
	const targetSlackId = userMap[payload.targetHandle.toLowerCase()];
	const mention = targetSlackId ? `<@${targetSlackId}>` : `@${payload.targetHandle}`;
	const fallbackText = `${mention}: ${payload.title} — ${payload.body}`;

	const posted = await slackApi<{ ts?: string; channel?: string }>(
		cfg.bot_token,
		"chat.postMessage",
		{
			channel: resolved.channelId,
			text: fallbackText,
			blocks: buildSlackPingBlocks(payload, mention, cfg.ignore_prefix),
		},
		env,
	);

	const threadTs = posted.data?.ts?.trim();
	const channelId = posted.data?.channel?.trim() || resolved.channelId;
	if (!posted.ok || !threadTs) {
		logEvent("warn", "slack.ping_post_failed", {
			orgId: payload.orgId,
			pingId: payload.pingId,
			reason: posted.error ?? "post_failed",
		});
		return { attempted: true, delivered: false, reason: posted.error ?? "post_failed" };
	}

	await db
		.prepare(
			`INSERT OR REPLACE INTO ping_slack_threads
				(ping_id, org_id, slack_channel_id, slack_thread_ts, created_at)
			VALUES (?, ?, ?, ?, ?)`,
		)
		.bind(payload.pingId, payload.orgId, channelId, threadTs, new Date().toISOString())
		.run();

	logEvent("info", "slack.ping_posted", {
		orgId: payload.orgId,
		pingId: payload.pingId,
		channelId,
		threadTs,
	});

	return { attempted: true, delivered: true, channelId, threadTs };
}

export async function postPingReplyToSlack(
	db: DbClient,
	env: Partial<RuntimeEnv> | undefined,
	params: {
		orgId: string;
		pingId: string;
		authorLabel: string;
		body: string;
	},
): Promise<SlackDeliverySummary> {
	if (!(await getOrgPlan(db, env, params.orgId)).limits.features.slackBridge)
		return { attempted: false, delivered: false };
	const [cfg, link] = await Promise.all([
		loadOrgSlackApp(db, params.orgId),
		db
			.prepare(
				"SELECT slack_channel_id, slack_thread_ts FROM ping_slack_threads WHERE ping_id = ? LIMIT 1",
			)
			.bind(params.pingId)
			.first<{ slack_channel_id: string; slack_thread_ts: string }>(),
	]);

	if (!cfg || !cfg.enabled || !link) {
		return { attempted: false, delivered: false };
	}

	const res = await slackApi<{ ts?: string }>(
		cfg.bot_token,
		"chat.postMessage",
		{
			channel: link.slack_channel_id,
			thread_ts: link.slack_thread_ts,
			text: `*${params.authorLabel}*\n${params.body}`,
		},
		env,
	);

	if (!res.ok) {
		logEvent("warn", "slack.reply_post_failed", {
			orgId: params.orgId,
			pingId: params.pingId,
			reason: res.error ?? "post_failed",
		});
		return { attempted: true, delivered: false, reason: res.error ?? "post_failed" };
	}

	return {
		attempted: true,
		delivered: true,
		channelId: link.slack_channel_id,
		threadTs: link.slack_thread_ts,
	};
}

export async function markSlackPingResolved(
	db: DbClient,
	env: Partial<RuntimeEnv> | undefined,
	params: {
		orgId: string;
		pingId: string;
		resolvedByHandle: string;
		ping?: SlackPingPayload;
	},
): Promise<void> {
	if (!(await getOrgPlan(db, env, params.orgId)).limits.features.slackBridge) return;
	const [cfg, link] = await Promise.all([
		loadOrgSlackApp(db, params.orgId),
		db
			.prepare(
				"SELECT slack_channel_id, slack_thread_ts FROM ping_slack_threads WHERE ping_id = ? LIMIT 1",
			)
			.bind(params.pingId)
			.first<{ slack_channel_id: string; slack_thread_ts: string }>(),
	]);

	if (!cfg || !cfg.enabled || !link) return;

	const tasks: Promise<unknown>[] = [
		slackApi(
			cfg.bot_token,
			"reactions.add",
			{
				channel: link.slack_channel_id,
				timestamp: link.slack_thread_ts,
				name: "white_check_mark",
			},
			env,
		),
	];

	if (params.ping) {
		const userMap = parseUserMap(cfg.user_map_json);
		const targetSlackId = userMap[params.ping.targetHandle.toLowerCase()];
		const mention = targetSlackId ? `<@${targetSlackId}>` : `@${params.ping.targetHandle}`;
		tasks.push(
			slackApi(
				cfg.bot_token,
				"chat.update",
				{
					channel: link.slack_channel_id,
					ts: link.slack_thread_ts,
					text: `${mention}: ${params.ping.title} (Resolved by @${params.resolvedByHandle})`,
					blocks: buildSlackPingBlocks(
						params.ping,
						mention,
						cfg.ignore_prefix,
						`Resolved by @${params.resolvedByHandle}`,
					),
				},
				env,
			),
		);
	} else {
		tasks.push(
			slackApi(
				cfg.bot_token,
				"chat.postMessage",
				{
					channel: link.slack_channel_id,
					thread_ts: link.slack_thread_ts,
					text: `:white_check_mark: Resolved by @${params.resolvedByHandle}`,
				},
				env,
			),
		);
	}

	await Promise.allSettled(tasks);
}

export interface SlackWorkspaceUser {
	id: string;
	name: string;
	realName: string;
	displayName: string;
}

export function buildSlackAppManifest(serverUrl: string, setupToken?: string) {
	const base = serverUrl.replace(/\/+$/, "");
	const eventsUrl = setupToken
		? `${base}/api/integrations/slack/events?setup=${encodeURIComponent(setupToken)}`
		: `${base}/api/integrations/slack/events`;

	return {
		display_information: {
			name: "Nahboard",
			description: "Two-way blocker pager between coding agents and your team's Slack group DM.",
			background_color: "#20221e",
		},
		features: {
			bot_user: {
				display_name: "nahboard",
				always_online: true,
			},
		},
		oauth_config: {
			scopes: {
				bot: [
					"chat:write",
					"mpim:read",
					"mpim:write",
					"mpim:history",
					"groups:history",
					"channels:history",
					"reactions:read",
					"reactions:write",
					"users:read",
				],
			},
		},
		settings: {
			event_subscriptions: {
				request_url: eventsUrl,
				bot_events: ["message.mpim", "message.groups", "message.channels", "reaction_added"],
			},
			interactivity: {
				is_enabled: true,
				request_url: `${base}/api/integrations/slack/interactions`,
			},
			org_deploy_enabled: false,
			socket_mode_enabled: false,
			token_rotation_enabled: false,
		},
	};
}

export function buildSlackCreateUrl(manifest: ReturnType<typeof buildSlackAppManifest>): string {
	return `https://api.slack.com/apps?new_app=1&manifest_json=${encodeURIComponent(JSON.stringify(manifest))}`;
}

export async function listSlackWorkspaceUsers(
	botToken: string,
	env?: Partial<RuntimeEnv>,
): Promise<{ ok: true; users: SlackWorkspaceUser[] } | { ok: false; error: string }> {
	const res = await slackApi<{
		members?: Array<{
			id?: string;
			name?: string;
			real_name?: string;
			deleted?: boolean;
			is_bot?: boolean;
			profile?: { display_name?: string; real_name?: string };
		}>;
	}>(botToken, "users.list", { limit: 200 }, env);

	if (!res.ok) {
		return { ok: false, error: res.error ?? "users_list_failed" };
	}

	const users: SlackWorkspaceUser[] = [];
	for (const m of res.data.members ?? []) {
		if (!m.id || m.deleted || m.is_bot || m.id === "USLACKBOT") continue;
		users.push({
			id: m.id,
			name: (m.name ?? "").trim(),
			realName: (m.real_name ?? m.profile?.real_name ?? "").trim(),
			displayName: (m.profile?.display_name ?? "").trim(),
		});
	}
	return { ok: true, users };
}

function normalizeToken(value: string): string {
	return value
		.trim()
		.toLowerCase()
		.replace(/[^a-z0-9]/g, "");
}

// Matches Nahboard org members against Slack users by handle, display name, or first name.
export function autoMapSlackUsers(
	orgMembers: Array<{ handle: string; displayName: string }>,
	slackUsers: SlackWorkspaceUser[],
): { matched: Record<string, string>; unmatchedHandles: string[] } {
	const matched: Record<string, string> = {};
	const unmatchedHandles: string[] = [];

	for (const member of orgMembers) {
		const handle = member.handle.trim().toLowerCase();
		const handleNorm = normalizeToken(handle);
		const displayNorm = normalizeToken(member.displayName);
		const firstNorm = normalizeToken(member.displayName.split(/\s+/)[0] ?? "");
		const candidates = new Set([handleNorm, displayNorm, firstNorm].filter(Boolean));

		const matches = slackUsers.filter((u) => {
			const slackTokens = [
				normalizeToken(u.name),
				normalizeToken(u.displayName),
				normalizeToken(u.realName),
				normalizeToken(u.realName.split(/\s+/)[0] ?? ""),
			].filter(Boolean);
			return slackTokens.some((tok) => candidates.has(tok));
		});

		if (matches.length === 1) {
			matched[handle] = matches[0].id;
		} else {
			unmatchedHandles.push(handle);
		}
	}

	return { matched, unmatchedHandles };
}
