import { userLimits } from "./plans.ts";
import type { NotifierKind, RuntimeEnv } from "../types.ts";
import type { DbClient } from "./db.ts";
import { logEvent } from "./log.ts";

export interface UserNotifierRow {
	id: string;
	user_id: string;
	kind: NotifierKind;
	label: string;
	target_url: string;
	secret: string;
	enabled: number;
	created_at: string;
	updated_at: string;
}

export interface NotifierAlertPayload {
	title: string;
	subtitle?: string;
	body: string;
	pingId?: string;
	orgSlug?: string;
	senderChatId?: string;
	location?: string;
	targetHandle?: string;
}

export interface NotifierDeliveryResult {
	notifierId: string;
	kind: NotifierKind;
	label: string;
	ok: boolean;
	status: number;
	reason?: string;
}

export interface NotifierDispatchSummary {
	attempted: number;
	delivered: number;
	failed: number;
	results: NotifierDeliveryResult[];
}

export const VALID_NOTIFIER_KINDS = new Set<NotifierKind>(["webhook", "slack", "discord", "ntfy"]);

export function isValidNotifierUrl(raw: string): boolean {
	try {
		const url = new URL(raw);
		return url.protocol === "https:" || url.protocol === "http:";
	} catch {
		return false;
	}
}

// URL parsing canonicalizes integer, octal, hex, abbreviated and mapped addresses.
export function isPrivateHost(hostname: string): boolean {
	const host = hostname
		.toLowerCase()
		.replace(/^\[|\]$/g, "")
		.replace(/\.+$/, "");
	if (host.includes(":")) {
		// Accept only global unicast. Exclude transition/tunnel and special-purpose ranges.
		return (
			!/^[23][0-9a-f]{3}:/.test(host) ||
			/^(?:2002:|2001:(?:[0-9a-f]{1,2}|1[0-9a-f]{2}|db8):)/.test(host)
		);
	}
	if (
		!host.includes(".") ||
		/\.(localhost|local|internal|home|lan|arpa|localhost\.localdomain)$/.test(host)
	)
		return true;
	if (!/^(?:\d+\.){3}\d+$/.test(host)) return false;
	const [a, b, c] = host.split(".").map(Number);
	return (
		a === 0 ||
		a === 10 ||
		a === 127 ||
		a >= 224 ||
		(a === 169 && b === 254) ||
		(a === 172 && b >= 16 && b <= 31) ||
		(a === 192 && (b === 168 || (b === 0 && (c === 0 || c === 2)) || (b === 88 && c === 99))) ||
		(a === 100 && b >= 64 && b <= 127) ||
		(a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100))) ||
		(a === 203 && b === 0 && c === 113) ||
		host === "168.63.129.16"
	);
}

// Enforces HTTPS + blocks loopback/RFC1918/metadata targets in hosted mode to prevent SSRF.
export function isSafeNotifierUrl(
	raw: string,
	options: { allowPrivate?: boolean } = {},
): { ok: true } | { ok: false; reason: string } {
	let parsed: URL;
	try {
		parsed = new URL(raw);
	} catch {
		return { ok: false, reason: "targetUrl must be a valid URL" };
	}

	if (options.allowPrivate) {
		if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
			return { ok: false, reason: "targetUrl must be a valid http(s) URL" };
		}
		return { ok: true };
	}

	if (parsed.protocol !== "https:") {
		return { ok: false, reason: "targetUrl must use https:// in hosted mode" };
	}
	if (parsed.username || parsed.password || isPrivateHost(parsed.hostname)) {
		return {
			ok: false,
			reason: "targetUrl cannot point to localhost, private networks, or link-local addresses",
		};
	}
	return { ok: true };
}

export function shouldAllowPrivateNotifierUrls(env: Partial<RuntimeEnv> | undefined): boolean {
	const hosted = (env?.HOSTED_MODE ?? "").trim().toLowerCase() === "true";
	return !hosted;
}

async function signWebhookHmac(secret: string, body: string): Promise<string> {
	const enc = new TextEncoder();
	const key = await crypto.subtle.importKey(
		"raw",
		enc.encode(secret),
		{ name: "HMAC", hash: "SHA-256" },
		false,
		["sign"],
	);
	const sig = await crypto.subtle.sign("HMAC", key, enc.encode(body));
	const hex = [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, "0")).join("");
	return `sha256=${hex}`;
}

export async function formatNotifierRequest(
	notifier: { kind: NotifierKind; targetUrl: string; secret?: string },
	payload: NotifierAlertPayload,
): Promise<{ url: string; headers: Record<string, string>; body: string }> {
	const headerLine = [payload.location, payload.subtitle].filter(Boolean).join(" · ");

	if (notifier.kind === "slack") {
		const text = `*${payload.title}*${headerLine ? `\n_${headerLine}_` : ""}\n${payload.body}`;
		return {
			url: notifier.targetUrl,
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				text: `${payload.title}: ${payload.body}`,
				blocks: [
					{
						type: "section",
						text: { type: "mrkdwn", text },
					},
				],
			}),
		};
	}

	if (notifier.kind === "discord") {
		return {
			url: notifier.targetUrl,
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				content: payload.targetHandle ? `Blocker ping for @${payload.targetHandle}` : undefined,
				embeds: [
					{
						title: payload.title.slice(0, 250),
						description: payload.body.slice(0, 2000),
						color: 0xe67e22,
						footer: headerLine ? { text: headerLine.slice(0, 250) } : undefined,
					},
				],
			}),
		};
	}

	if (notifier.kind === "ntfy") {
		const headers: Record<string, string> = {
			"Content-Type": "text/plain; charset=utf-8",
			Title: payload.title.replace(/[\r\n]+/g, " ").slice(0, 120),
			Priority: "high",
			Tags: "rotating_light,robot",
		};
		if (notifier.secret?.trim()) {
			const trimmed = notifier.secret.trim();
			headers.Authorization =
				trimmed.startsWith("Bearer ") || trimmed.startsWith("Basic ")
					? trimmed
					: `Bearer ${trimmed}`;
		}
		const message = headerLine ? `[${headerLine}]\n${payload.body}` : payload.body;
		return { url: notifier.targetUrl, headers, body: message };
	}

	const body = JSON.stringify({
		event: "nahboard.ping",
		timestamp: new Date().toISOString(),
		...payload,
	});
	const headers: Record<string, string> = {
		"Content-Type": "application/json",
		"X-Nahboard-Event": "ping",
	};
	if (notifier.secret?.trim()) {
		headers["X-Nahboard-Signature"] = await signWebhookHmac(notifier.secret.trim(), body);
	}
	return { url: notifier.targetUrl, headers, body };
}

export async function dispatchUserNotifiers(
	db: DbClient,
	env: RuntimeEnv,
	userId: string,
	payload: NotifierAlertPayload,
): Promise<NotifierDispatchSummary> {
	const allowPrivate = shouldAllowPrivateNotifierUrls(env);
	const maxNotifiers = (await userLimits(db, env, userId)).maxNotifiersPerUser;
	const rows = await db
		.prepare(
			`SELECT id, user_id, kind, label, target_url, secret, enabled, created_at, updated_at
			FROM user_notifiers
			WHERE user_id = ? AND enabled = 1
			ORDER BY created_at ASC LIMIT ?`,
		)
		.bind(userId, maxNotifiers ?? -1)
		.all<UserNotifierRow>();

	const targets: Array<{
		id: string;
		kind: NotifierKind;
		label: string;
		targetUrl: string;
		secret: string;
	}> = (rows.results ?? []).map((r) => ({
		id: r.id,
		kind: r.kind,
		label: r.label || r.kind,
		targetUrl: r.target_url,
		secret: r.secret ?? "",
	}));

	const fallbackUrl = (env.NOTIFY_WEBHOOK_URL ?? "").trim();
	if (fallbackUrl && isSafeNotifierUrl(fallbackUrl, { allowPrivate }).ok) {
		targets.push({
			id: "env_webhook",
			kind: "webhook",
			label: "server-webhook",
			targetUrl: fallbackUrl,
			secret: (env.NOTIFY_WEBHOOK_SECRET ?? "").trim(),
		});
	}

	if (targets.length === 0) {
		return { attempted: 0, delivered: 0, failed: 0, results: [] };
	}

	const results = await Promise.all(
		targets.map(async (target): Promise<NotifierDeliveryResult> => {
			const safety = isSafeNotifierUrl(target.targetUrl, { allowPrivate });
			if (!safety.ok) {
				return {
					notifierId: target.id,
					kind: target.kind,
					label: target.label,
					ok: false,
					status: 0,
					reason: safety.reason,
				};
			}

			try {
				const req = await formatNotifierRequest(target, payload);
				const send = (!allowPrivate && env.notifierFetch) || fetch;
				const res = await send(req.url, {
					redirect: allowPrivate ? "follow" : "error",
					signal: AbortSignal.timeout(10000),
					method: "POST",
					headers: req.headers,
					body: req.body,
				});
				const ok = res.ok;
				logEvent(ok ? "info" : "warn", "notifier.delivery", {
					userId,
					notifierId: target.id,
					kind: target.kind,
					ok,
					status: res.status,
				});
				return {
					notifierId: target.id,
					kind: target.kind,
					label: target.label,
					ok,
					status: res.status,
					...(ok ? {} : { reason: `HTTP ${res.status}` }),
				};
			} catch {
				const reason = "Notifier delivery failed";
				logEvent("error", "notifier.delivery_exception", {
					userId,
					notifierId: target.id,
					kind: target.kind,
					message: reason,
				});
				return {
					notifierId: target.id,
					kind: target.kind,
					label: target.label,
					ok: false,
					status: 0,
					reason,
				};
			}
		}),
	);

	const delivered = results.filter((r) => r.ok).length;
	return {
		attempted: results.length,
		delivered,
		failed: results.length - delivered,
		results,
	};
}
