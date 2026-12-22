import { userLimits } from "./plans.ts";
import type { RuntimeEnv } from "../types.ts";
import type { DbClient } from "./db.ts";
import { logEvent } from "./log.ts";

export type ApnsEnvironment = "sandbox" | "production";

export interface PushDeviceRow {
	id: string;
	user_id: string;
	device_token: string;
	environment: ApnsEnvironment;
	bundle_id: string;
	device_name: string;
}

export interface ApnsAlertPayload {
	title: string;
	subtitle?: string;
	body: string;
	badge?: number;
	pingId?: string;
	orgSlug?: string;
	entryId?: string | null;
	threadId?: string | null;
	senderChatId?: string;
	location?: string;
}

export interface ApnsDeliveryResult {
	deviceId: string;
	deviceName: string;
	environment: ApnsEnvironment;
	ok: boolean;
	status: number;
	apnsId?: string;
	reason?: string;
	tokenDeleted?: boolean;
}

export interface PushDispatchSummary {
	apnsConfigured: boolean;
	attempted: number;
	delivered: number;
	failed: number;
	results: ApnsDeliveryResult[];
}

interface CachedJwt {
	cacheKey: string;
	token: string;
	issuedAtSec: number;
}

let cachedJwt: CachedJwt | null = null;

export function isApnsConfigured(env: RuntimeEnv): boolean {
	return Boolean(
		(env.APNS_PRIVATE_KEY ?? "").trim() &&
		(env.APNS_KEY_ID ?? "").trim() &&
		(env.APNS_TEAM_ID ?? "").trim(),
	);
}

function base64UrlEncode(bytes: Uint8Array): string {
	let binary = "";
	for (const b of bytes) {
		binary += String.fromCharCode(b);
	}
	return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function base64UrlEncodeJson(obj: Record<string, unknown>): string {
	return base64UrlEncode(new TextEncoder().encode(JSON.stringify(obj)));
}

function decodeBase64ToBytes(b64: string): Uint8Array {
	const cleaned = b64.replace(/\s+/g, "");
	const binary = atob(cleaned);
	const bytes = new Uint8Array(binary.length);
	for (let i = 0; i < binary.length; i++) {
		bytes[i] = binary.charCodeAt(i);
	}
	return bytes;
}

// Accepts raw PEM, single-line \n-escaped PEM, or base64-encoded PEM/DER.
function parsePkcs8KeyBytes(raw: string): Uint8Array {
	const normalized = raw.trim().replace(/\\n/g, "\n");
	if (normalized.includes("BEGIN PRIVATE KEY")) {
		const body = normalized
			.replace(/-----BEGIN PRIVATE KEY-----/g, "")
			.replace(/-----END PRIVATE KEY-----/g, "");
		return decodeBase64ToBytes(body);
	}
	const decoded = decodeBase64ToBytes(normalized);
	const asText = new TextDecoder().decode(decoded);
	if (asText.includes("BEGIN PRIVATE KEY")) {
		const body = asText
			.replace(/-----BEGIN PRIVATE KEY-----/g, "")
			.replace(/-----END PRIVATE KEY-----/g, "");
		return decodeBase64ToBytes(body);
	}
	return decoded;
}

async function getProviderJwt(env: RuntimeEnv): Promise<string> {
	const keyId = (env.APNS_KEY_ID ?? "").trim();
	const teamId = (env.APNS_TEAM_ID ?? "").trim();
	const rawKey = (env.APNS_PRIVATE_KEY ?? "").trim();
	const nowSec = Math.floor(Date.now() / 1000);
	const cacheKey = `${teamId}:${keyId}`;

	// Apple allows tokens up to 60 min; refresh after 50 min.
	if (cachedJwt && cachedJwt.cacheKey === cacheKey && nowSec - cachedJwt.issuedAtSec < 3000) {
		return cachedJwt.token;
	}

	const keyBytes = parsePkcs8KeyBytes(rawKey);
	const cryptoKey = await crypto.subtle.importKey(
		"pkcs8",
		keyBytes,
		{ name: "ECDSA", namedCurve: "P-256" },
		false,
		["sign"],
	);

	const header = base64UrlEncodeJson({ alg: "ES256", kid: keyId });
	const claims = base64UrlEncodeJson({ iss: teamId, iat: nowSec });
	const signingInput = `${header}.${claims}`;

	// WebCrypto ECDSA returns raw IEEE P1363 (r || s), which is the exact JWT ES256 format.
	const signature = await crypto.subtle.sign(
		{ name: "ECDSA", hash: "SHA-256" },
		cryptoKey,
		new TextEncoder().encode(signingInput),
	);
	const token = `${signingInput}.${base64UrlEncode(new Uint8Array(signature))}`;
	cachedJwt = { cacheKey, token, issuedAtSec: nowSec };
	return token;
}

function apnsBaseUrl(environment: ApnsEnvironment): string {
	return environment === "production"
		? "https://api.push.apple.com"
		: "https://api.sandbox.push.apple.com";
}

function truncateText(text: string, maxLen: number): string {
	const cleaned = text.trim();
	if (cleaned.length <= maxLen) return cleaned;
	return `${cleaned.slice(0, maxLen - 1).trimEnd()}…`;
}

export async function sendApnsPush(
	env: RuntimeEnv,
	device: PushDeviceRow,
	payload: ApnsAlertPayload,
): Promise<{
	ok: boolean;
	status: number;
	apnsId?: string;
	reason?: string;
	shouldDeleteToken: boolean;
}> {
	const jwt = await getProviderJwt(env);
	const url = `${apnsBaseUrl(device.environment)}/3/device/${device.device_token}`;

	const alert: Record<string, string> = {
		title: truncateText(payload.title, 120),
		body: truncateText(payload.body, 320),
	};
	if (payload.subtitle?.trim()) {
		alert.subtitle = truncateText(payload.subtitle, 100);
	}

	const aps: Record<string, unknown> = {
		alert,
		sound: "default",
	};
	if (typeof payload.badge === "number") {
		aps.badge = payload.badge;
	}

	const body: Record<string, unknown> = { aps };
	if (payload.pingId) body.pingId = payload.pingId;
	if (payload.orgSlug) body.orgSlug = payload.orgSlug;
	if (payload.entryId) body.entryId = payload.entryId;
	if (payload.threadId) body.threadId = payload.threadId;
	if (payload.senderChatId) body.senderChatId = payload.senderChatId;
	if (payload.location) body.location = payload.location;

	const res = await fetch(url, {
		method: "POST",
		headers: {
			authorization: `bearer ${jwt}`,
			"apns-topic": device.bundle_id,
			"apns-push-type": "alert",
			"apns-priority": "10",
			"content-type": "application/json",
		},
		body: JSON.stringify(body),
	});

	const apnsId = res.headers.get("apns-id") ?? undefined;
	if (res.status === 200) {
		return { ok: true, status: 200, apnsId, shouldDeleteToken: false };
	}

	let reason = `HTTP ${res.status}`;
	try {
		const errJson = (await res.json()) as { reason?: string };
		if (errJson.reason) reason = errJson.reason;
	} catch {
		// Ignore non-JSON APNs error body.
	}

	const shouldDeleteToken =
		res.status === 410 ||
		reason === "Unregistered" ||
		reason === "BadDeviceToken" ||
		reason === "DeviceTokenNotForTopic";

	return { ok: false, status: res.status, apnsId, reason, shouldDeleteToken };
}

export async function pushToUserDevices(
	db: DbClient,
	env: RuntimeEnv,
	userId: string,
	payload: ApnsAlertPayload,
): Promise<PushDispatchSummary> {
	const configured = isApnsConfigured(env) && (await userLimits(db, env, userId)).features.apnsPush;
	const devicesRes = await db
		.prepare(
			`SELECT id, user_id, device_token, environment, bundle_id, device_name
			FROM push_devices
			WHERE user_id = ?
			ORDER BY updated_at DESC`,
		)
		.bind(userId)
		.all<PushDeviceRow>();

	const devices = devicesRes.results ?? [];
	if (!configured || devices.length === 0) {
		return {
			apnsConfigured: configured,
			attempted: 0,
			delivered: 0,
			failed: 0,
			results: [],
		};
	}

	let badge = payload.badge;
	if (badge === undefined) {
		const unreadRow = await db
			.prepare(
				"SELECT COUNT(*) AS cnt FROM human_pings WHERE target_user_id = ? AND status = 'open' AND read_at IS NULL",
			)
			.bind(userId)
			.first<{ cnt: number }>();
		badge = unreadRow?.cnt ?? 0;
	}

	const results = await Promise.all(
		devices.map(async (device): Promise<ApnsDeliveryResult> => {
			try {
				const outcome = await sendApnsPush(env, device, { ...payload, badge });
				let tokenDeleted = false;
				if (outcome.shouldDeleteToken) {
					await db.prepare("DELETE FROM push_devices WHERE id = ?").bind(device.id).run();
					tokenDeleted = true;
				}
				logEvent(outcome.ok ? "info" : "warn", "apns.delivery", {
					userId,
					deviceId: device.id,
					environment: device.environment,
					bundleId: device.bundle_id,
					ok: outcome.ok,
					status: outcome.status,
					reason: outcome.reason ?? null,
					tokenDeleted,
				});
				return {
					deviceId: device.id,
					deviceName: device.device_name,
					environment: device.environment,
					ok: outcome.ok,
					status: outcome.status,
					apnsId: outcome.apnsId,
					reason: outcome.reason,
					tokenDeleted,
				};
			} catch (err) {
				const message = err instanceof Error ? err.message : String(err);
				logEvent("error", "apns.delivery_exception", {
					userId,
					deviceId: device.id,
					environment: device.environment,
					message,
				});
				return {
					deviceId: device.id,
					deviceName: device.device_name,
					environment: device.environment,
					ok: false,
					status: 0,
					reason: message,
				};
			}
		}),
	);

	const delivered = results.filter((r) => r.ok).length;
	return {
		apnsConfigured: configured,
		attempted: results.length,
		delivered,
		failed: results.length - delivered,
		results,
	};
}
