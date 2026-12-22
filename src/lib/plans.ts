import type { PlanTier, RuntimeEnv } from "../types.ts";
import { newId } from "./crypto.ts";
import type { DbClient } from "./db.ts";

const KiB = 1024;
const MiB = 1024 * KiB;
const GiB = 1024 * MiB;

export interface PlanFeatures {
	slackBridge: boolean;
	apnsPush: boolean;
	githubOrgSync: boolean;
	auditLog: boolean;
}

export interface PlanLimits {
	tier: PlanTier;
	label: string;
	maxHumans: number | null;
	maxBlobBytes: number | null;
	maxBlobFileBytes: number;
	maxEntries: number | null;
	maxTextBytes: number | null;
	maxMessageBytes: number;
	maxSnippetBytes: number;
	retentionDays: number | null;
	minPollIntervalSec: number;
	maxNotifiersPerUser: number | null;
	maxOwnedFreeOrgs: number | null;
	features: PlanFeatures;
}

export interface OrgSubscriptionRow {
	org_id: string;
	plan_tier: Exclude<PlanTier, "self_hosted">;
	status: string;
	seat_limit: number | null;
	extra_blob_gb: number;
	stripe_customer_id: string;
	stripe_subscription_id: string;
	current_period_end: string | null;
	created_at: string;
	updated_at: string;
}

export interface OrgUsageSnapshot {
	memberCount: number;
	blobCount: number;
	blobBytes: number;
	entryCount: number;
	textBytes: number;
}

export interface ResolvedOrgPlan {
	tier: PlanTier;
	status: string;
	limits: PlanLimits;
	subscription: OrgSubscriptionRow | null;
}

export const RESERVED_ORG_SLUGS = new Set<string>([
	"admin",
	"api",
	"app",
	"auth",
	"billing",
	"blog",
	"cloud",
	"dashboard",
	"device",
	"docs",
	"download",
	"downloads",
	"health",
	"help",
	"install",
	"join",
	"login",
	"logout",
	"me",
	"nahboard",
	"orgs",
	"pricing",
	"privacy",
	"public",
	"root",
	"settings",
	"signup",
	"skills",
	"static",
	"status",
	"support",
	"system",
	"terms",
	"webhooks",
	"www",
]);

export const PLAN_DEFINITIONS: Record<PlanTier, PlanLimits> = {
	self_hosted: {
		tier: "self_hosted",
		label: "Self-Hosted (MIT)",
		maxHumans: null,
		maxBlobBytes: null,
		maxBlobFileBytes: 25 * MiB,
		maxEntries: null,
		maxTextBytes: null,
		maxMessageBytes: 5 * MiB,
		maxSnippetBytes: 5 * MiB,
		retentionDays: null,
		minPollIntervalSec: 5,
		maxNotifiersPerUser: null,
		maxOwnedFreeOrgs: null,
		features: {
			slackBridge: true,
			apnsPush: true,
			githubOrgSync: true,
			auditLog: true,
		},
	},
	free: {
		tier: "free",
		label: "Free",
		maxHumans: 3,
		maxBlobBytes: 5 * GiB,
		maxBlobFileBytes: 10 * MiB,
		maxEntries: 10_000,
		maxTextBytes: 50 * MiB,
		maxMessageBytes: 64 * KiB,
		maxSnippetBytes: 256 * KiB,
		retentionDays: 90,
		minPollIntervalSec: 60,
		maxNotifiersPerUser: 3,
		maxOwnedFreeOrgs: 2,
		features: {
			slackBridge: false,
			apnsPush: false,
			githubOrgSync: false,
			auditLog: false,
		},
	},
	pro: {
		tier: "pro",
		label: "Pro",
		maxHumans: 3,
		maxBlobBytes: 25 * GiB,
		maxBlobFileBytes: 50 * MiB,
		maxEntries: null,
		maxTextBytes: 10 * GiB,
		maxMessageBytes: 256 * KiB,
		maxSnippetBytes: 2 * MiB,
		retentionDays: null,
		minPollIntervalSec: 10,
		maxNotifiersPerUser: 20,
		maxOwnedFreeOrgs: null,
		features: {
			slackBridge: true,
			apnsPush: true,
			githubOrgSync: false,
			auditLog: false,
		},
	},
	team: {
		tier: "team",
		label: "Team",
		maxHumans: 5,
		maxBlobBytes: 100 * GiB,
		maxBlobFileBytes: 100 * MiB,
		maxEntries: null,
		maxTextBytes: 10 * GiB,
		maxMessageBytes: 512 * KiB,
		maxSnippetBytes: 4 * MiB,
		retentionDays: null,
		minPollIntervalSec: 5,
		maxNotifiersPerUser: 50,
		maxOwnedFreeOrgs: null,
		features: {
			slackBridge: true,
			apnsPush: true,
			githubOrgSync: true,
			auditLog: true,
		},
	},
	enterprise: {
		tier: "enterprise",
		label: "Enterprise",
		maxHumans: null,
		maxBlobBytes: null,
		maxBlobFileBytes: 250 * MiB,
		maxEntries: null,
		maxTextBytes: null,
		maxMessageBytes: 1 * MiB,
		maxSnippetBytes: 8 * MiB,
		retentionDays: null,
		minPollIntervalSec: 5,
		maxNotifiersPerUser: null,
		maxOwnedFreeOrgs: null,
		features: {
			slackBridge: true,
			apnsPush: true,
			githubOrgSync: true,
			auditLog: true,
		},
	},
};

export function isHostedMode(env: Partial<RuntimeEnv> | undefined): boolean {
	return (env?.HOSTED_MODE ?? "").trim().toLowerCase() === "true";
}

export function isHostedSignupsEnabled(env: Partial<RuntimeEnv> | undefined): boolean {
	const raw = (env?.HOSTED_SIGNUPS_ENABLED ?? "").trim().toLowerCase();
	return raw !== "false" && raw !== "0";
}

export function isHostedUploadsEnabled(env: Partial<RuntimeEnv> | undefined): boolean {
	const raw = (env?.HOSTED_UPLOADS_ENABLED ?? "").trim().toLowerCase();
	return raw !== "false" && raw !== "0";
}

export function isReservedOrgSlug(slug: string): boolean {
	return RESERVED_ORG_SLUGS.has(slug.trim().toLowerCase());
}

export async function getOrgPlan(
	db: DbClient,
	env: Partial<RuntimeEnv> | undefined,
	orgId: string,
): Promise<ResolvedOrgPlan> {
	if (!isHostedMode(env)) {
		return {
			tier: "self_hosted",
			status: "active",
			limits: PLAN_DEFINITIONS.self_hosted,
			subscription: null,
		};
	}

	const sub = await db
		.prepare(
			`SELECT org_id, plan_tier, status, seat_limit, extra_blob_gb,
				stripe_customer_id, stripe_subscription_id, current_period_end, created_at, updated_at
			FROM org_subscriptions
			WHERE org_id = ?
			LIMIT 1`,
		)
		.bind(orgId)
		.first<OrgSubscriptionRow>();

	if (!sub) {
		return {
			tier: "free",
			status: "active",
			limits: PLAN_DEFINITIONS.free,
			subscription: null,
		};
	}

	// Only active or trialing paid subscriptions receive elevated entitlements.
	const activePaid =
		sub.plan_tier !== "free" && (sub.status === "active" || sub.status === "trialing");
	const effectiveTier: Exclude<PlanTier, "self_hosted"> = activePaid ? sub.plan_tier : "free";
	const base = PLAN_DEFINITIONS[effectiveTier];

	let maxHumans = base.maxHumans;
	if (effectiveTier === "team" && sub.seat_limit !== null && sub.seat_limit !== undefined) {
		maxHumans = Math.max(5, sub.seat_limit);
	}

	let maxBlobBytes = base.maxBlobBytes;
	if (maxBlobBytes !== null && sub.extra_blob_gb > 0 && effectiveTier === "team") {
		maxBlobBytes += sub.extra_blob_gb * GiB;
	}

	return {
		tier: effectiveTier,
		status: sub.status,
		limits: {
			...base,
			maxHumans,
			maxBlobBytes,
		},
		subscription: sub,
	};
}

export async function getOrgUsage(db: DbClient, orgId: string): Promise<OrgUsageSnapshot> {
	const [memberRow, blobRow, entryRow] = await Promise.all([
		db
			.prepare("SELECT COUNT(*) AS cnt FROM org_members WHERE org_id = ?")
			.bind(orgId)
			.first<{ cnt: number }>(),
		db
			.prepare(
				"SELECT COUNT(*) AS cnt, COALESCE(SUM(size_bytes), 0) AS total_bytes FROM blobs WHERE org_id = ? AND deleted_at IS NULL",
			)
			.bind(orgId)
			.first<{ cnt: number; total_bytes: number }>(),
		db
			.prepare(
				"SELECT COUNT(*) AS cnt, COALESCE(SUM(LENGTH(title) + LENGTH(body)), 0) AS total_bytes FROM entries WHERE org_id = ? AND status != 'deleted'",
			)
			.bind(orgId)
			.first<{ cnt: number; total_bytes: number }>(),
	]);

	return {
		memberCount: Number(memberRow?.cnt ?? 0),
		blobCount: Number(blobRow?.cnt ?? 0),
		blobBytes: Number(blobRow?.total_bytes ?? 0),
		entryCount: Number(entryRow?.cnt ?? 0),
		textBytes: Number(entryRow?.total_bytes ?? 0),
	};
}

export async function getUserEffectivePollInterval(
	db: DbClient,
	env: Partial<RuntimeEnv> | undefined,
	userId: string,
): Promise<number> {
	if (!isHostedMode(env)) {
		return PLAN_DEFINITIONS.self_hosted.minPollIntervalSec;
	}

	const rows = await db
		.prepare(
			`SELECT s.plan_tier, s.status
			FROM org_members om
			LEFT JOIN org_subscriptions s ON s.org_id = om.org_id
			WHERE om.user_id = ?`,
		)
		.bind(userId)
		.all<{ plan_tier: string | null; status: string | null }>();

	let best = PLAN_DEFINITIONS.free.minPollIntervalSec;
	for (const row of rows.results ?? []) {
		const isActive = row.status === "active" || row.status === "trialing";
		if (!isActive) continue;
		if (row.plan_tier === "team" || row.plan_tier === "enterprise") {
			best = Math.min(best, PLAN_DEFINITIONS.team.minPollIntervalSec);
		} else if (row.plan_tier === "pro") {
			best = Math.min(best, PLAN_DEFINITIONS.pro.minPollIntervalSec);
		}
	}
	return best;
}

export async function userHasFeatureInAnyOrg(
	db: DbClient,
	env: Partial<RuntimeEnv> | undefined,
	userId: string,
	feature: keyof PlanFeatures,
): Promise<boolean> {
	if (!isHostedMode(env)) return true;

	const rows = await db
		.prepare(
			`SELECT s.plan_tier, s.status
			FROM org_members om
			LEFT JOIN org_subscriptions s ON s.org_id = om.org_id
			WHERE om.user_id = ?`,
		)
		.bind(userId)
		.all<{ plan_tier: string | null; status: string | null }>();

	for (const row of rows.results ?? []) {
		const isActive = row.status === "active" || row.status === "trialing";
		if (!isActive || !row.plan_tier) continue;
		const tier = row.plan_tier as PlanTier;
		if (PLAN_DEFINITIONS[tier]?.features[feature]) {
			return true;
		}
	}
	return false;
}

export async function recordAuditLog(
	db: DbClient,
	params: {
		orgId: string;
		actorUserId: string | null;
		action: string;
		targetType?: string;
		targetId?: string;
		detail?: Record<string, unknown>;
	},
): Promise<void> {
	const now = new Date().toISOString();
	await db
		.prepare(
			`INSERT INTO audit_logs (id, org_id, actor_user_id, action, target_type, target_id, detail_json, created_at)
			VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
		)
		.bind(
			newId("aud"),
			params.orgId,
			params.actorUserId,
			params.action,
			params.targetType ?? "",
			params.targetId ?? "",
			JSON.stringify(params.detail ?? {}),
			now,
		)
		.run();
}

export function formatBytes(bytes: number): string {
	if (bytes >= GiB) return `${(bytes / GiB).toFixed(2)} GB`;
	if (bytes >= MiB) return `${(bytes / MiB).toFixed(1)} MB`;
	if (bytes >= KiB) return `${(bytes / KiB).toFixed(1)} KB`;
	return `${bytes} B`;
}
