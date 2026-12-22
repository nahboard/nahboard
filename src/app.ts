import { Hono } from "hono";
import type { AppBindings, QuotaGuardFn, ResolveOrgDbFn, RuntimeEnv } from "./types.ts";
import { accountRoutes } from "./features/accounts/routes.ts";
import { authRoutes } from "./features/auth/routes.ts";
import { billingRoutes } from "./features/billing/routes.ts";
import { blobRoutes } from "./features/blobs/routes.ts";
import { channelRoutes } from "./features/channels/routes.ts";
import { entryRoutes } from "./features/entries/routes.ts";
import { ingestRoutes } from "./features/ingest/routes.ts";
import { createInstallRoutes } from "./features/install/routes.ts";
import { slackIntegrationRoutes } from "./features/integrations/slack.ts";
import { notificationRoutes } from "./features/notifications/routes.ts";
import { orgRoutes } from "./features/orgs/routes.ts";
import { pushRoutes } from "./features/push/routes.ts";
import { renderAppHtml } from "./features/ui/page.ts";
import { workspaceRoutes } from "./features/workspaces/routes.ts";
import type { DbClient } from "./lib/db.ts";
import { logEvent } from "./lib/log.ts";
import { extractCookieValue, sessionCookieName } from "./lib/auth.ts";
import { getAuthProviderFlags } from "./lib/oauth.ts";
import { isHostedMode, isHostedUploadsEnabled } from "./lib/plans.ts";
import { resolveBlobStore, type BlobStore } from "./lib/storage.ts";

export interface CreateAppOptions {
	db?: DbClient;
	blobStore?: BlobStore;
	env?: Partial<RuntimeEnv>;
	cliScript?: string;
	skillMd?: string;
	resolveOrgDb?: ResolveOrgDbFn;
	quotaGuard?: QuotaGuardFn;
}

const DEFAULT_CORS_ORIGINS = [
	"tauri://localhost",
	"http://tauri.localhost",
	"https://tauri.localhost",
	"http://localhost:8081",
	"http://127.0.0.1:8081",
	"http://localhost:19006",
	"http://127.0.0.1:19006",
	"http://localhost:1420",
	"http://127.0.0.1:1420",
];

function isCorsOriginAllowed(origin: string | undefined, extraOrigins?: string): boolean {
	if (!origin) return false;
	if (DEFAULT_CORS_ORIGINS.includes(origin)) return true;
	if (!extraOrigins) return false;
	const extras = extraOrigins
		.split(",")
		.map((s) => s.trim())
		.filter(Boolean);
	return extras.includes("*") || extras.includes(origin);
}

function applyCorsHeaders(
	origin: string | undefined,
	extraOrigins: string | undefined,
	setHeader: (k: string, v: string) => void,
) {
	if (!isCorsOriginAllowed(origin, extraOrigins) || !origin) return;
	setHeader("Access-Control-Allow-Origin", origin);
	setHeader("Access-Control-Allow-Methods", "GET, POST, PUT, PATCH, DELETE, OPTIONS");
	setHeader("Access-Control-Allow-Headers", "Authorization, Content-Type, Accept, X-File-Name");
	setHeader("Access-Control-Expose-Headers", "X-Poll-Interval, Retry-After");
	setHeader("Vary", "Origin");
}

export function createApp(options: CreateAppOptions = {}) {
	const app = new Hono<AppBindings>();

	app.use("*", async (c, next) => {
		// Merge injected Node/test env with per-request Workers env bindings.
		if (options.env || !c.env) {
			const targetEnv = (c.env ??
				((c as unknown as { env: Partial<RuntimeEnv> }).env = {})) as Partial<RuntimeEnv>;
			for (const [k, v] of Object.entries(options.env ?? {})) {
				if (targetEnv[k as keyof RuntimeEnv] === undefined && v !== undefined) {
					(targetEnv as Record<string, unknown>)[k] = v;
				}
			}
		}

		const db = options.db ?? c.env?.DB;
		if (db) {
			c.set("db", db);
		}
		if (options.resolveOrgDb) {
			c.set("resolveOrgDb", options.resolveOrgDb);
		}
		if (isHostedMode(c.env) && options.quotaGuard) {
			c.set("quotaGuard", options.quotaGuard);
		}
		const blobStore = resolveBlobStore((c.env ?? {}) as RuntimeEnv, options.blobStore);
		c.set("blobStore", blobStore);

		const requestId = crypto.randomUUID().slice(0, 12);
		c.set("requestId", requestId);
		const extraCors = c.env?.CORS_ORIGINS ?? options.env?.CORS_ORIGINS;

		if (c.req.method === "OPTIONS" && c.req.path.startsWith("/api/")) {
			applyCorsHeaders(c.req.header("Origin"), extraCors, (k, v) => c.header(k, v));
			c.header("X-Request-Id", requestId);
			return c.body(null, 204);
		}
		c.header("Referrer-Policy", "no-referrer");
		c.header("X-Frame-Options", "DENY");
		c.header("X-Content-Type-Options", "nosniff");
		c.header("Cache-Control", "no-store");
		const origin = new URL(c.env.APP_BASE_URL?.trim() || c.req.url).origin;
		if (
			!["GET", "HEAD", "OPTIONS"].includes(c.req.method) &&
			extractCookieValue(c.req.header("Cookie"), sessionCookieName(origin)) &&
			(!c.req.header("Authorization") ||
				c.req.path === "/device/approve" ||
				c.req.path === "/api/auth/logout") &&
			c.req.header("Origin") !== origin
		) {
			return c.json({ error: "Same-origin request required" }, 403);
		}
		const start = Date.now();
		await next();
		if (c.req.path.startsWith("/api/")) {
			applyCorsHeaders(c.req.header("Origin"), extraCors, (k, v) => c.header(k, v));
		}
		c.header("X-Request-Id", requestId);
		if (c.req.path.startsWith("/api/")) {
			logEvent("info", "http.request", {
				requestId,
				method: c.req.method,
				path: c.req.path.replace(/(\/invites\/|\/join\/|\/push\/devices\/)[^/]+/g, "$1[redacted]"),
				status: c.res.status,
				durationMs: Date.now() - start,
			});
		}
	});

	app.onError((err, c) => {
		logEvent("error", "http.unhandled_error", {
			requestId: c.get("requestId"),
			path: c.req.path.replace(/(\/invites\/|\/join\/|\/push\/devices\/)[^/]+/g, "$1[redacted]"),
			message: isHostedMode(c.env) ? err.name : err.message,
		});
		return c.json({ error: "Internal server error", requestId: c.get("requestId") }, 500);
	});

	app.get("/api/health", (c) => {
		const store = c.get("blobStore");
		const mergedEnv = (c.env ?? options.env ?? {}) as Partial<RuntimeEnv>;
		return c.json({
			ok: true,
			service: "nahboard",
			hostedMode: isHostedMode(mergedEnv),
			authProviders: getAuthProviderFlags(mergedEnv),
			signupCodeRequired: Boolean((mergedEnv.SIGNUP_CODE ?? "").trim()),
			storage: {
				driver: store.driver,
				uploadsEnabled:
					store.enabled && (!isHostedMode(mergedEnv) || isHostedUploadsEnabled(mergedEnv)),
				presignEnabled: Boolean(store.supportsPresign),
				maxBytes: store.maxBytes,
			},
		});
	});

	app.route("/", accountRoutes);
	app.route("/", authRoutes);
	app.route("/", billingRoutes);
	app.route("/", orgRoutes);
	app.route("/", workspaceRoutes);
	app.route("/", channelRoutes);
	app.route("/", entryRoutes);
	app.route("/", blobRoutes);
	app.route("/", notificationRoutes);
	app.route("/", pushRoutes);
	app.route("/", slackIntegrationRoutes);
	app.route("/", ingestRoutes);
	app.route(
		"/",
		createInstallRoutes({
			cliScript: options.cliScript ?? "",
			skillMd: options.skillMd ?? "",
		}),
	);

	app.get("/", (c) => c.html(renderAppHtml()));

	return app;
}
