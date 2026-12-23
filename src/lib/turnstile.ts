import type { RuntimeEnv } from "../types.ts";

export interface TurnstileVerifyResult {
	ok: boolean;
	skipped?: boolean;
	errorCodes?: string[];
}

export function isTurnstileConfigured(env: Partial<RuntimeEnv> | undefined): boolean {
	return Boolean(
		(env?.TURNSTILE_SITE_KEY ?? "").trim() && (env?.TURNSTILE_SECRET_KEY ?? "").trim(),
	);
}

export function getTurnstileSiteKey(env: Partial<RuntimeEnv> | undefined): string | null {
	if (!isTurnstileConfigured(env)) return null;
	return (env?.TURNSTILE_SITE_KEY ?? "").trim() || null;
}

export function getAllowedTurnstileHostnames(env: Partial<RuntimeEnv> | undefined): Set<string> {
	const raw = (env?.TURNSTILE_HOSTNAMES ?? "").trim();
	const out = new Set<string>();
	if (raw) {
		for (const part of raw.split(",")) {
			const cleaned = part.trim().toLowerCase();
			if (cleaned) out.add(cleaned);
		}
		return out;
	}
	const base = (env?.APP_BASE_URL ?? "").trim();
	if (base) {
		try {
			out.add(new URL(base).hostname.toLowerCase());
		} catch {
			// Invalid APP_BASE_URL yields empty allowlist (fails closed).
		}
	}
	return out;
}

// Canonical server-side Cloudflare Turnstile Siteverify check (fails closed on errors).
export async function verifyTurnstileToken(
	env: Partial<RuntimeEnv> | undefined,
	params: {
		token: unknown;
		expectedAction: string;
		remoteIp?: string | null;
	},
): Promise<TurnstileVerifyResult> {
	if (!isTurnstileConfigured(env)) {
		return { ok: true, skipped: true };
	}

	const secret = (env?.TURNSTILE_SECRET_KEY ?? "").trim();
	const expectedHostnames = getAllowedTurnstileHostnames(env);
	const token = typeof params.token === "string" ? params.token.trim() : "";

	if (!token || token.length > 2048 || expectedHostnames.size === 0) {
		return { ok: false, errorCodes: ["missing-or-invalid-input"] };
	}

	const verifyUrl =
		(env?.TURNSTILE_VERIFY_URL ?? "").trim() ||
		"https://challenges.cloudflare.com/turnstile/v0/siteverify";
	const form = new URLSearchParams({ secret, response: token });
	if (params.remoteIp?.trim()) {
		form.set("remoteip", params.remoteIp.trim());
	}

	try {
		const res = await fetch(verifyUrl, {
			method: "POST",
			headers: { "Content-Type": "application/x-www-form-urlencoded" },
			body: form.toString(),
			signal: AbortSignal.timeout(10_000),
		});
		if (!res.ok) {
			return { ok: false, errorCodes: [`http-${res.status}`] };
		}
		const result = (await res.json()) as {
			success?: boolean;
			action?: string;
			hostname?: string;
			"error-codes"?: string[];
		};
		const hostname = typeof result.hostname === "string" ? result.hostname.toLowerCase() : "";
		if (
			result.success !== true ||
			result.action !== params.expectedAction ||
			!expectedHostnames.has(hostname)
		) {
			return {
				ok: false,
				errorCodes: result["error-codes"] ?? ["verification-mismatch"],
			};
		}
		return { ok: true };
	} catch {
		return { ok: false, errorCodes: ["siteverify-error"] };
	}
}
