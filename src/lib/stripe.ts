import type { PlanTier, RuntimeEnv } from "../types.ts";
import { isHostedMode } from "./plans.ts";
import { timingSafeEqual } from "./crypto.ts";

export interface StripePriceCatalogItem {
	tier: Exclude<PlanTier, "self_hosted">;
	label: string;
	monthlyUsd: number;
	yearlyUsd: number | null;
	extraSeatMonthlyUsd?: number;
	storage50GbMonthlyUsd?: number;
	highlights: string[];
}

export const PRICING_CATALOG: StripePriceCatalogItem[] = [
	{
		tier: "free",
		label: "Free",
		monthlyUsd: 0,
		yearlyUsd: 0,
		highlights: [
			"Up to 3 humans",
			"Unlimited agents & repos",
			"5 GB artifact storage (10 MB/file)",
			"50 MB / 10k searchable entries (90-day retention)",
			"1-click full JSON export",
		],
	},
	{
		tier: "pro",
		label: "Pro",
		monthlyUsd: 9,
		yearlyUsd: 90,
		highlights: [
			"Up to 3 humans",
			"25 GB artifact storage (50 MB/file)",
			"Unlimited searchable history",
			"Managed two-way Slack App + APNs push",
			"Faster 10s watch polling",
		],
	},
	{
		tier: "team",
		label: "Team",
		monthlyUsd: 29,
		yearlyUsd: 290,
		extraSeatMonthlyUsd: 6,
		storage50GbMonthlyUsd: 5,
		highlights: [
			"5 humans included (+$6/extra seat)",
			"100 GB artifact storage (+$5 per 50 GB)",
			"GitHub Org & email domain auto-join",
			"Admin roles & audit logs",
			"Dedicated D1 shard ready",
		],
	},
];

export function isStripeConfigured(env: Partial<RuntimeEnv> | undefined): boolean {
	return Boolean(
		isHostedMode(env) &&
		(env?.STRIPE_SECRET_KEY ?? "").trim() &&
		(env?.STRIPE_WEBHOOK_SECRET ?? "").trim(),
	);
}

async function hmacSha256Hex(secret: string, data: string): Promise<string> {
	const enc = new TextEncoder();
	const key = await crypto.subtle.importKey(
		"raw",
		enc.encode(secret),
		{ name: "HMAC", hash: "SHA-256" },
		false,
		["sign"],
	);
	const sig = await crypto.subtle.sign("HMAC", key, enc.encode(data));
	return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export async function verifyStripeSignature(
	secret: string,
	headerValue: string | undefined,
	rawBody: string,
	toleranceSec = 300,
): Promise<boolean> {
	if (!secret || !headerValue) return false;
	const parts = headerValue.split(",").map((p) => p.trim());
	let timestamp = "";
	const signatures: string[] = [];
	for (const part of parts) {
		const idx = part.indexOf("=");
		if (idx === -1) continue;
		const k = part.slice(0, idx);
		const v = part.slice(idx + 1);
		if (k === "t") {
			if (timestamp || !/^\d+$/.test(v)) return false;
			timestamp = v;
		} else if (k === "v1" && /^[0-9a-f]{64}$/.test(v)) signatures.push(v);
	}
	if (!timestamp || signatures.length === 0) return false;
	const tsNum = Number(timestamp);
	if (!Number.isFinite(tsNum)) return false;
	if (Math.abs(Math.floor(Date.now() / 1000) - tsNum) > toleranceSec) return false;

	const expected = await hmacSha256Hex(secret, `${timestamp}.${rawBody}`);
	for (const sig of signatures) {
		if (await timingSafeEqual(sig, expected)) return true;
	}
	return false;
}

export async function stripeRequest<T = Record<string, unknown>>(
	env: Partial<RuntimeEnv>,
	method: "GET" | "POST",
	path: string,
	formParams?: Record<string, string>,
): Promise<{ ok: boolean; status: number; data: T }> {
	const secretKey = (env.STRIPE_SECRET_KEY ?? "").trim();
	const apiBase =
		(env.STRIPE_API_BASE_URL ?? "").trim().replace(/\/+$/, "") || "https://api.stripe.com";
	const headers: Record<string, string> = {
		Authorization: `Bearer ${secretKey}`,
	};
	const init: RequestInit = { method, headers, redirect: "error" };
	if (path === "/checkout/sessions")
		headers["Idempotency-Key"] =
			"checkout-" + formParams?.client_reference_id + "-" + Math.floor(Date.now() / 60000);
	if (method === "POST" && formParams) {
		headers["Content-Type"] = "application/x-www-form-urlencoded";
		init.body = new URLSearchParams(formParams).toString();
	}
	const res = await fetch(`${apiBase}/v1${path}`, init);
	const data = (await res.json().catch(() => ({}))) as T;
	return { ok: res.ok, status: res.status, data };
}

export interface SubscriptionItemSummary {
	priceId: string;
	quantity: number;
}

export function mapStripeItemsToPlan(
	env: Partial<RuntimeEnv>,
	items: SubscriptionItemSummary[],
): {
	planTier: Exclude<PlanTier, "self_hosted">;
	seatLimit: number | null;
	extraBlobGb: number;
} {
	const proIds = new Set(
		[env.STRIPE_PRICE_PRO_MONTHLY, env.STRIPE_PRICE_PRO_YEARLY]
			.map((v) => (v ?? "").trim())
			.filter(Boolean),
	);
	const teamIds = new Set(
		[env.STRIPE_PRICE_TEAM_MONTHLY, env.STRIPE_PRICE_TEAM_YEARLY]
			.map((v) => (v ?? "").trim())
			.filter(Boolean),
	);
	const seatId = (env.STRIPE_PRICE_TEAM_SEAT_MONTHLY ?? "").trim();
	const storage50GbId = (env.STRIPE_PRICE_STORAGE_50GB ?? "").trim();

	let planTier: Exclude<PlanTier, "self_hosted"> = "free";
	let extraSeats = 0;
	let extraBlobGb = 0;

	for (const item of items) {
		if (!item.priceId || !Number.isSafeInteger(item.quantity) || item.quantity <= 0) continue;
		if (teamIds.has(item.priceId)) {
			planTier = "team";
		} else if (proIds.has(item.priceId) && planTier !== "team") {
			planTier = "pro";
		} else if (seatId && item.priceId === seatId) {
			extraSeats += Math.max(0, item.quantity);
		} else if (storage50GbId && item.priceId === storage50GbId) {
			extraBlobGb += Math.max(0, item.quantity) * 50;
		}
	}

	const seatLimit = planTier === "team" ? 5 + extraSeats : null;
	return { planTier, seatLimit, extraBlobGb: planTier === "team" ? extraBlobGb : 0 };
}
