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
	maxMessageBytes: number | null;
	maxSnippetBytes: number | null;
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
		maxMessageBytes: null,
		maxSnippetBytes: null,
		retentionDays: null,
		minPollIntervalSec: 0,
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

// BLOB length counts UTF-8 bytes, including text after an embedded NUL.
const textBytesSql =
	"length(CAST(title AS BLOB))+length(CAST(body AS BLOB))+length(CAST(attachments_text AS BLOB))+length(CAST(metadata_json AS BLOB))";

export function entryQuota(limits: PlanLimits, orgId: string, fields: string[]) {
	const sizeBytes = fields.reduce((sum, field) => sum + new TextEncoder().encode(field).length, 0);
	if (limits.maxEntries === null && limits.maxTextBytes === null)
		return { where: "", binds: [], sizeBytes };
	return {
		where: ` WHERE (SELECT (? IS NULL OR COUNT(*) < ?) AND (? IS NULL OR COALESCE(SUM(${textBytesSql}),0)+? <= ?)
            FROM entries WHERE org_id=? AND status!='deleted')`,
		binds: [
			limits.maxEntries,
			limits.maxEntries,
			limits.maxTextBytes,
			sizeBytes,
			limits.maxTextBytes,
			orgId,
		],
		sizeBytes,
	};
}

export function retentionCutoff(limits: PlanLimits) {
	return limits.retentionDays === null
		? ""
		: new Date(Date.now() - limits.retentionDays * 86400000).toISOString();
}

export const ownedFreeSql = `SELECT COUNT(*) FROM org_members m LEFT JOIN org_subscriptions s ON s.org_id=m.org_id
    WHERE m.user_id=? AND m.role='owner' AND (s.plan_tier IS NULL OR s.plan_tier='free' OR s.status NOT IN ('active','trialing'))`;

export async function insertMember(
	db: DbClient,
	orgId: string,
	userId: string,
	now: string,
	limit: number | null,
	inviteCode?: string,
) {
	const result = await db
		.prepare(`INSERT OR IGNORE INTO org_members (org_id,user_id,role,joined_at)
        SELECT ?,?,'member',? WHERE (? IS NULL OR (SELECT COUNT(*) FROM org_members WHERE org_id=?) < ?)
        AND NOT EXISTS (SELECT 1 FROM org_departures d WHERE d.org_id=? AND d.user_id=? AND NOT EXISTS
            (SELECT 1 FROM org_invites i WHERE i.code=? AND i.org_id=d.org_id AND i.created_at>d.removed_at))`)
		.bind(orgId, userId, now, limit, orgId, limit, orgId, userId, inviteCode ?? null)
		.run();
	return result.meta.changes === 1;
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
				`SELECT COUNT(*) AS cnt, COALESCE(SUM(${textBytesSql}), 0) AS total_bytes FROM entries WHERE org_id = ? AND status != 'deleted'`,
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

export async function userLimits(
	db: DbClient,
	env: Partial<RuntimeEnv> | undefined,
	userId: string,
): Promise<PlanLimits> {
	if (!isHostedMode(env)) return PLAN_DEFINITIONS.self_hosted;
	const best = await db
		.prepare(`SELECT s.plan_tier FROM org_members m JOIN org_subscriptions s ON s.org_id=m.org_id
        WHERE m.user_id=? AND s.status IN ('active','trialing')
        ORDER BY CASE s.plan_tier WHEN 'enterprise' THEN 3 WHEN 'team' THEN 2 WHEN 'pro' THEN 1 ELSE 0 END DESC LIMIT 1`)
		.bind(userId)
		.first<{ plan_tier: PlanTier }>();
	return PLAN_DEFINITIONS[best?.plan_tier ?? "free"];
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
