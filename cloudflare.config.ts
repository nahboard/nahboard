import { bindings, defineConfig } from "cf/config";
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

const configuredD1Id = (globalThis as { process?: { env?: Record<string, string | undefined> } })
	.process?.env?.D1_DATABASE_ID;

export default defineConfig({
	worker: {
		name: "nahboard",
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
				name: "nahboard-db",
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
