import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vite-plus";

export default defineConfig({
	test: {
		exclude: ["test/node-runtime.test.mjs", "node_modules/**", "dist/**", "app/**", "desktop/**"],
	},
	plugins: [
		cloudflareTest({
			config: true,
			miniflare: {
				bindings: {
					STORAGE_DRIVER: "",
					S3_ENDPOINT: "",
					S3_BUCKET: "",
					S3_REGION: "",
					S3_ACCESS_KEY_ID: "",
					S3_SECRET_ACCESS_KEY: "",
					NOTIFY_WEBHOOK_URL: "",
					NOTIFY_WEBHOOK_SECRET: "",
					APNS_PRIVATE_KEY: "",
					APNS_KEY_ID: "",
					APNS_TEAM_ID: "",
				},
			},
		}),
	],
});
