import { bindings, defineConfig } from "cf/config";
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

const procEnv = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process
	?.env;
const configuredWorkerName = procEnv?.WORKER_NAME?.trim() || "nahboard";
const configuredD1Name = procEnv?.D1_DATABASE_NAME?.trim() || "nahboard-db";
const configuredD1Id = procEnv?.D1_DATABASE_ID?.trim();
const configuredR2Bucket = procEnv?.R2_BUCKET_NAME?.trim();
const configuredDomains = (procEnv?.WORKER_DOMAINS ?? "")
	.split(",")
	.map((d) => d.trim())
	.filter(Boolean);
const hostedMode = procEnv?.HOSTED_MODE?.trim().toLowerCase() === "true";
const cfEmailSending = procEnv?.CF_EMAIL_SENDING?.trim().toLowerCase() === "true";

export default defineConfig({
	worker: {
		name: configuredWorkerName,
		compatibilityDate: "2026-12-08",
		entrypoint,
		...(configuredDomains.length > 0 ? { domains: configuredDomains } : {}),
		observability: {
			enabled: true,
			traces: {
				enabled: true,
			},
		},
		env: {
			DB: bindings.d1({
				name: configuredD1Name,
				id: configuredD1Id ?? "00000000-0000-0000-0000-000000000000",
			}),
			SIGNUP_CODE: bindings.secret(),
			STORAGE_DRIVER: bindings.secret(),
			...(procEnv?.STORAGE_MAX_BYTES
				? { STORAGE_MAX_BYTES: bindings.text(procEnv.STORAGE_MAX_BYTES) }
				: {}),
			...(procEnv?.S3_FORCE_PATH_STYLE
				? { S3_FORCE_PATH_STYLE: bindings.text(procEnv.S3_FORCE_PATH_STYLE) }
				: {}),
			S3_ENDPOINT: bindings.secret(),
			S3_BUCKET: bindings.secret(),
			S3_REGION: bindings.secret(),
			S3_ACCESS_KEY_ID: bindings.secret(),
			S3_SECRET_ACCESS_KEY: bindings.secret(),
			NOTIFY_WEBHOOK_URL: bindings.secret(),
			NOTIFY_WEBHOOK_SECRET: bindings.secret(),
			APNS_PRIVATE_KEY: bindings.secret(),
			APNS_KEY_ID: bindings.secret(),
			APNS_TEAM_ID: bindings.secret(),
			...(configuredR2Bucket ? { BLOBS: bindings.r2({ name: configuredR2Bucket }) } : {}),
			...(hostedMode && cfEmailSending ? { EMAIL: bindings.sendEmail() } : {}),
			...(hostedMode
				? {
						HOSTED_MODE: bindings.text("true"),
						HOSTED_SIGNUPS_ENABLED: bindings.secret(),
						HOSTED_UPLOADS_ENABLED: bindings.secret(),
						APP_BASE_URL: bindings.secret(),
						GITHUB_CLIENT_ID: bindings.secret(),
						GITHUB_CLIENT_SECRET: bindings.secret(),
						GOOGLE_CLIENT_ID: bindings.secret(),
						GOOGLE_CLIENT_SECRET: bindings.secret(),
						RESEND_API_KEY: bindings.secret(),
						EMAIL_FROM: bindings.secret(),
						EMAIL_WEBHOOK_URL: bindings.secret(),
						EMAIL_WEBHOOK_SECRET: bindings.secret(),
						TURNSTILE_SITE_KEY: bindings.secret(),
						TURNSTILE_SECRET_KEY: bindings.secret(),
						TURNSTILE_HOSTNAMES: bindings.secret(),
						STRIPE_SECRET_KEY: bindings.secret(),
						STRIPE_WEBHOOK_SECRET: bindings.secret(),
						STRIPE_PRICE_PRO_MONTHLY: bindings.secret(),
						STRIPE_PRICE_PRO_YEARLY: bindings.secret(),
						STRIPE_PRICE_TEAM_MONTHLY: bindings.secret(),
						STRIPE_PRICE_TEAM_YEARLY: bindings.secret(),
						STRIPE_PRICE_TEAM_SEAT_MONTHLY: bindings.secret(),
						STRIPE_PRICE_STORAGE_50GB: bindings.secret(),
					}
				: {}),
		},
	},
});
