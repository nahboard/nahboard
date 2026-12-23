import type { Context } from "hono";
import type { AppBindings } from "../types.ts";
import { isHostedMode } from "./plans.ts";

interface RateBucket {
	windowStartMs: number;
	count: number;
}

const ipRateBuckets = new Map<string, RateBucket>();

export function resetAuthIpRateLimits(): void {
	ipRateBuckets.clear();
}

export function getClientIp(c: Context<AppBindings>): string {
	const cfIp = c.req.header("CF-Connecting-IP")?.trim();
	if (cfIp) return cfIp;
	const fwd = c.req.header("X-Forwarded-For")?.split(",")[0]?.trim();
	if (fwd) return fwd;
	return "unknown";
}

function pruneExpiredBuckets(nowMs: number, maxAgeMs: number): void {
	if (ipRateBuckets.size < 2000) return;
	for (const [key, bucket] of ipRateBuckets) {
		if (nowMs - bucket.windowStartMs >= maxAgeMs) {
			ipRateBuckets.delete(key);
		}
	}
}

// Per-isolate IP rate limiter for unauthenticated auth write endpoints in hosted mode.
export function checkAuthIpRateLimit(
	c: Context<AppBindings>,
	bucketName: string,
	options: { maxRequests: number; windowMs: number },
): { allowed: true } | { allowed: false; retryAfterSec: number } {
	if (!isHostedMode(c.env)) {
		return { allowed: true };
	}

	const nowMs = Date.now();
	pruneExpiredBuckets(nowMs, Math.max(options.windowMs, 60_000));
	const key = `${bucketName}:${getClientIp(c)}`;
	const existing = ipRateBuckets.get(key);

	if (!existing || nowMs - existing.windowStartMs >= options.windowMs) {
		ipRateBuckets.set(key, { windowStartMs: nowMs, count: 1 });
		return { allowed: true };
	}

	existing.count += 1;
	if (existing.count > options.maxRequests) {
		const retryAfterSec = Math.max(
			Math.ceil((options.windowMs - (nowMs - existing.windowStartMs)) / 1000),
			1,
		);
		return { allowed: false, retryAfterSec };
	}

	return { allowed: true };
}
