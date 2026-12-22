import type { ResolveOrgDbFn, RuntimeEnv } from "../types.ts";
import type { DbClient } from "./db.ts";

// Routes an org to a dedicated D1 shard binding (DB_SHARD_<ID>) or custom resolver when scaling past primary DB limits.
export async function resolveTenantDb(
	controlDb: DbClient,
	env: RuntimeEnv,
	orgId: string,
	customResolver?: ResolveOrgDbFn,
): Promise<DbClient> {
	const row = await controlDb
		.prepare("SELECT shard_id FROM organizations WHERE id = ? LIMIT 1")
		.bind(orgId)
		.first<{ shard_id: string }>();

	const shardId = (row?.shard_id ?? "primary").trim() || "primary";
	if (shardId === "primary") {
		return controlDb;
	}

	if (customResolver) {
		const resolved = await customResolver(orgId, shardId, env);
		if (resolved) return resolved;
	}

	const bindingKey = `DB_SHARD_${shardId.toUpperCase().replace(/[^A-Z0-9_]/g, "_")}` as const;
	const bound = env[bindingKey];
	if (bound) {
		return bound;
	}

	return controlDb;
}
