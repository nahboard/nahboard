import { bindings, defineConfig } from "cf/config";
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

const procEnv = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process
	?.env;
const configuredWorkerName = procEnv?.WORKER_NAME?.trim() || "nahboard";
const configuredD1Name = procEnv?.D1_DATABASE_NAME?.trim() || "nahboard-db";
const configuredD1Id = procEnv?.D1_DATABASE_ID?.trim();

export default defineConfig({
	worker: {
		name: configuredWorkerName,
		compatibilityDate: "2026-12-08",
		entrypoint,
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
		},
	},
});
