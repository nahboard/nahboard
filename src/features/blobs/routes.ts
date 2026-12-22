import type { Context } from "hono";
import type { DbClient } from "../../lib/db.ts";
import type { BlobStore } from "../../lib/storage.ts";
import { Hono } from "hono";
import type { AppBindings } from "../../types.ts";
import { requireAuth, resolveOrgAccess } from "../../lib/auth.ts";
import { newId } from "../../lib/crypto.ts";

import {
	formatBytes,
	getOrgPlan,
	getOrgUsage,
	isHostedMode,
	isHostedUploadsEnabled,
} from "../../lib/plans.ts";
import { sanitizeBlobKey, sanitizeFileName } from "../../lib/storage.ts";

export const blobRoutes = new Hono<AppBindings>();

interface BlobRow {
	id: string;
	key: string;
	file_name: string;
	content_type: string;
	size_bytes: number;
	sha256: string;
	uploaded_by_user_id: string | null;
	created_at: string;
}

blobRoutes.get("/api/storage/capabilities", (c) => {
	const store = c.get("blobStore");
	return c.json({
		driver: store.driver,
		uploadsEnabled: store.enabled && (!isHostedMode(c.env) || isHostedUploadsEnabled(c.env)),
		presignEnabled: Boolean(store.supportsPresign),
		maxBytes: store.maxBytes,
	});
});

blobRoutes.get("/api/orgs/:orgRef/blobs", requireAuth, async (c) => {
	const auth = c.get("auth");
	const db = c.get("db");
	const resolved = await resolveOrgAccess(db, auth, c.req.param("orgRef"));
	if ("error" in resolved) {
		return c.json({ error: resolved.error }, resolved.status);
	}

	const [rows, plan, usage] = await Promise.all([
		db
			.prepare(
				`SELECT id, key, file_name, content_type, size_bytes, sha256, uploaded_by_user_id, created_at
				FROM blobs
				WHERE org_id = ? AND deleted_at IS NULL
				ORDER BY created_at DESC
				LIMIT 200`,
			)
			.bind(resolved.access.orgId)
			.all<BlobRow>(),
		getOrgPlan(db, c.env, resolved.access.orgId),
		getOrgUsage(db, resolved.access.orgId),
	]);

	return c.json({
		orgSlug: resolved.access.orgSlug,
		blobs: (rows.results ?? []).map((r) => ({
			id: r.id,
			key: r.key,
			name: r.file_name,
			uri: `blob://${resolved.access.orgSlug}/${r.key}`,
			contentType: r.content_type,
			sizeBytes: r.size_bytes,
			sha256: r.sha256,
			uploadedByUserId: r.uploaded_by_user_id,
			createdAt: r.created_at,
		})),
		totalBytes: usage.blobBytes,
		blobCount: usage.blobCount,
		maxBlobBytes: plan.limits.maxBlobBytes,
		maxBlobFileBytes: isHostedMode(c.env)
			? Math.min(plan.limits.maxBlobFileBytes, c.get("blobStore").maxBytes)
			: c.get("blobStore").maxBytes,
	});
});

interface Upload {
	org_id: string;
	key: string;
	object_key: string;
	user_id: string;
	size_bytes: number;
	name: string;
	content_type: string;
	signed_until: number;
	expires_ms: number;
}

// Never delete an object referenced by a confirmed row. Reap abandoned reservations
// and retry failed deletes on the next write, even across isolates and restarts.
async function collect(db: DbClient, store: BlobStore, orgId: string) {
	const now = Date.now();
	await db.batch([
		db
			.prepare(
				"INSERT OR IGNORE INTO blob_gc SELECT object_key,org_id,0 FROM blob_uploads WHERE org_id=? AND expires_ms<=?",
			)
			.bind(orgId, now),
		db.prepare("DELETE FROM blob_uploads WHERE org_id=? AND expires_ms<=?").bind(orgId, now),
	]);
	const rows = await db
		.prepare("SELECT object_key FROM blob_gc WHERE org_id=? AND after_ms<=? LIMIT 10")
		.bind(orgId, now)
		.all<{ object_key: string }>();
	for (const row of rows.results ?? []) {
		try {
			await store.delete(row.object_key);
			await db.prepare("DELETE FROM blob_gc WHERE object_key=?").bind(row.object_key).run();
		} catch {
			/* Keep the durable retry record. */
		}
	}
}

// Count live bytes plus positive deltas for every outstanding upload. A smaller
// replacement cannot release space until its new object has actually been published.
const pendingBytes = `SELECT COALESCE(SUM(MAX(0,u.size_bytes-COALESCE(b.size_bytes,0))),0)
 FROM blob_uploads u LEFT JOIN blobs b ON b.org_id=u.org_id AND b.key=u.key AND b.deleted_at IS NULL WHERE u.org_id=?`;
const liveBytes =
	"SELECT COALESCE(SUM(size_bytes),0) FROM blobs WHERE org_id=? AND deleted_at IS NULL";
async function reserve(db: DbClient, u: Upload, max: number | null) {
	const result = await db
		.prepare(`INSERT OR IGNORE INTO blob_uploads(org_id,key,object_key,user_id,size_bytes,name,content_type,signed_until,expires_ms)
        SELECT ?,?,?,?,?,?,?,?,? WHERE ? IS NULL OR
        (${liveBytes})+(${pendingBytes})+?-COALESCE((SELECT size_bytes FROM blobs WHERE org_id=? AND key=? AND deleted_at IS NULL),0)<=?`)
		.bind(
			u.org_id,
			u.key,
			u.object_key,
			u.user_id,
			u.size_bytes,
			u.name,
			u.content_type,
			u.signed_until,
			u.expires_ms,
			max,
			u.org_id,
			u.org_id,
			u.size_bytes,
			u.org_id,
			u.key,
			max,
		)
		.run();
	return !!result.meta.changes;
}

async function publish(
	c: Context<AppBindings>,
	u: Upload,
	sha: string,
	slug: string,
	max: number | null,
) {
	const db = c.get("db");
	const now = Date.now();
	const org = u.org_id;
	const id = newId("blb");
	const fits = `? IS NULL OR (${liveBytes})+(${pendingBytes})-COALESCE(
        (SELECT MAX(0,size_bytes-?) FROM blobs WHERE org_id=? AND key=? AND deleted_at IS NULL),0)<=?`;
	const limits = [max, org, org, u.size_bytes, org, u.key, max];
	// Queue the predecessor and atomically switch the logical key to the new object.
	const [, , released] = await db.batch([
		db
			.prepare(`INSERT OR IGNORE INTO blob_gc(object_key,org_id,after_ms)
            SELECT COALESCE(b.object_key,b.org_id||'/'||b.key),b.org_id,b.signed_until FROM blobs b
            JOIN blob_uploads u ON u.org_id=b.org_id AND u.key=b.key
            WHERE u.object_key=? AND b.deleted_at IS NULL AND u.expires_ms>? AND (${fits})`)
			.bind(u.object_key, now, ...limits),
		db
			.prepare(`INSERT INTO blobs(id,org_id,key,file_name,content_type,size_bytes,sha256,uploaded_by_user_id,created_at,object_key,signed_until)
            SELECT ?,org_id,key,name,content_type,size_bytes,?,user_id,?,object_key,signed_until FROM blob_uploads
            WHERE object_key=? AND expires_ms>? AND (${fits})
            ON CONFLICT(org_id,key) DO UPDATE SET file_name=excluded.file_name,content_type=excluded.content_type,
                size_bytes=excluded.size_bytes,sha256=excluded.sha256,uploaded_by_user_id=excluded.uploaded_by_user_id,
                created_at=excluded.created_at,deleted_at=NULL,object_key=excluded.object_key,signed_until=excluded.signed_until`)
			.bind(id, sha, new Date(now).toISOString(), u.object_key, now, ...limits),
		db
			.prepare(
				"DELETE FROM blob_uploads WHERE object_key=? AND EXISTS (SELECT 1 FROM blobs WHERE org_id=? AND key=? AND object_key=?)",
			)
			.bind(u.object_key, org, u.key, u.object_key),
	]);
	if (!released.meta.changes) {
		if (!u.signed_until) {
			await db
				.prepare("UPDATE blob_uploads SET expires_ms=0 WHERE object_key=?")
				.bind(u.object_key)
				.run();
			await collect(db, c.get("blobStore"), org);
		}
		return c.json({ error: "Upload expired, already confirmed or over quota" }, 409);
	}
	const row = await db
		.prepare("SELECT id FROM blobs WHERE org_id=? AND key=?")
		.bind(org, u.key)
		.first<{ id: string }>();
	const store = c.get("blobStore");
	await collect(db, store, org);
	return c.json(
		{
			blob: {
				id: row?.id ?? id,
				key: u.key,
				name: u.name,
				uri: `blob://${slug}/${u.key}`,
				downloadPath: `/api/orgs/${encodeURIComponent(slug)}/blobs/${u.key}`,
				driver: store.driver,
				contentType: u.content_type,
				sizeBytes: u.size_bytes,
				sha256: sha,
			},
		},
		201,
	);
}

async function readBounded(stream: ReadableStream<Uint8Array>, max: number) {
	const reader = stream.getReader();
	const chunks: Uint8Array[] = [];
	let length = 0;
	while (true) {
		const chunk = await reader.read();
		if (chunk.done) break;
		length += chunk.value.byteLength;
		if (length > max) {
			await reader.cancel();
			return null;
		}
		chunks.push(chunk.value);
	}
	if (chunks.length === 1) return chunks[0];
	const out = new Uint8Array(length);
	let offset = 0;
	for (const chunk of chunks) {
		out.set(chunk, offset);
		offset += chunk.length;
	}
	return out;
}

async function upload(c: Context<AppBindings>, mode: "direct" | "presign" | "confirm") {
	const db = c.get("db");
	const auth = c.get("auth");
	const resolved = await resolveOrgAccess(db, auth, c.req.param("orgRef") ?? "");
	if ("error" in resolved) return c.json({ error: resolved.error }, resolved.status);
	const { orgId, orgSlug } = resolved.access;
	const hosted = isHostedMode(c.env);
	if (hosted && !isHostedUploadsEnabled(c.env)) return c.json({ error: "Uploads paused" }, 503);
	const store = c.get("blobStore");
	if (!store.enabled || (mode !== "direct" && !store.presignPut))
		return c.json({ error: "Storage operation unavailable" }, 501);
	const plan = await getOrgPlan(db, c.env, orgId);
	const max = plan.limits.maxBlobBytes;
	const fileLimit = hosted
		? Math.min(store.maxBytes, plan.limits.maxBlobFileBytes)
		: store.maxBytes;
	const body =
		mode === "direct"
			? null
			: await c.req
					.json<{ name?: string; key?: string; sizeBytes?: number; contentType?: string }>()
					.catch(() => null);
	if (
		[body?.key, body?.name, body?.contentType].some((v) => v !== undefined && typeof v !== "string")
	)
		return c.json({ error: "Invalid blob metadata" }, 400);
	const name = sanitizeFileName(
		body?.name ?? c.req.query("name") ?? c.req.header("X-File-Name") ?? "artifact.bin",
	);
	const rawKey = mode === "direct" ? c.req.query("key") : body?.key;
	const key = rawKey
		? sanitizeBlobKey(rawKey)
		: mode === "confirm"
			? null
			: `${new Date().toISOString().slice(0, 10)}/${newId("blb")}-${name}`;
	if (!key || key.startsWith("presign-get/")) return c.json({ error: "Invalid blob key" }, 400);
	const contentType =
		(mode === "direct" ? (c.req.header("Content-Type") ?? "") : (body?.contentType ?? ""))
			.split(";")[0]
			.trim() || "application/octet-stream";
	if (!/^[\w!#$&^.+-]+\/[\w!#$&^.+-]+$/.test(contentType))
		return c.json({ error: "Invalid content type" }, 400);
	const declared = c.req.header("Content-Length");
	let size = mode === "direct" ? (declared === undefined ? 0 : Number(declared)) : body?.sizeBytes;
	if (
		typeof size !== "number" ||
		!Number.isSafeInteger(size) ||
		(size <= 0 && !(mode === "direct" && declared === undefined))
	)
		return c.json({ error: "Expected positive integer size" }, 400);
	if (declared !== undefined && mode === "direct" && !/^\d+$/.test(declared))
		return c.json({ error: "Invalid Content-Length" }, 400);
	if (size > fileLimit)
		return c.json({ error: `Blob exceeds ${formatBytes(fileLimit)}`, maxBytes: fileLimit }, 413);

	const stream = c.req.raw.body;
	let buffer: Uint8Array | null = null;
	if (mode === "direct") {
		if (!stream) return c.json({ error: "Empty upload" }, 400);
		if (!store.putStream || !size) {
			buffer = await readBounded(stream, fileLimit);
			if (!buffer) return c.json({ error: "Blob too large" }, 413);
			if (!buffer.length || (size && size !== buffer.length))
				return c.json({ error: "Invalid upload length" }, 400);
			size = buffer.length;
		}
	}
	const guard = c.get("quotaGuard");
	if (guard) {
		const check = await guard({
			action: "blob.upload",
			userId: auth.userId,
			orgId,
			sizeBytes: size,
			env: c.env,
		});
		if (!check.allowed)
			return c.json(
				{ error: check.error ?? "Quota exceeded", code: check.code },
				check.status ?? 402,
			);
	}
	if (mode === "confirm") {
		const pending = await db
			.prepare(
				"SELECT * FROM blob_uploads WHERE org_id=? AND key=? AND user_id=? AND signed_until>0 AND expires_ms>?",
			)
			.bind(orgId, key, auth.userId, Date.now())
			.first<Upload>();
		if (!pending) return c.json({ error: "No pending upload" }, 409);
		if (size !== pending.size_bytes) return c.json({ error: "Size differs from reservation" }, 400);
		const item = await store.get(pending.object_key);
		if (!item) return c.json({ error: "Object not found" }, 404);
		await item.stream?.cancel();
		if (item.sizeBytes !== size || item.contentType !== pending.content_type)
			return c.json({ error: "Stored object differs from reservation" }, 400);
		return publish(c, pending, "", orgSlug, max);
	}
	await collect(db, store, orgId);
	const expiresIn = 300;
	const u: Upload = {
		org_id: orgId,
		key,
		object_key: `versions/${orgId}/${newId("obj")}`,
		user_id: auth.userId,
		name,
		content_type: contentType,
		size_bytes: size,
		signed_until: mode === "presign" ? Date.now() + (expiresIn + 5) * 1000 : 0,
		expires_ms: Date.now() + 900000,
	};
	if (!(await reserve(db, u, max))) {
		if (
			await db
				.prepare("SELECT 1 FROM blob_uploads WHERE org_id=? AND key=?")
				.bind(orgId, key)
				.first()
		)
			return c.json({ error: "An upload is in progress" }, 409);
		return c.json({ error: "Organization storage limit exceeded", code: "QUOTA_EXCEEDED" }, 402);
	}
	let mismatch = false;
	try {
		if (mode === "presign" && store.presignPut) {
			const uploadUrl = await store.presignPut(u.object_key, contentType, expiresIn, size);
			return c.json({
				uploadUrl,
				method: "PUT",
				headers: {
					"Content-Type": contentType,
					"Content-Length": String(size),
					"If-None-Match": "*",
				},
				key,
				name,
				uri: `blob://${orgSlug}/${key}`,
				expiresIn,
			});
		}
		let stored;
		if (buffer) stored = await store.put(u.object_key, buffer, contentType);
		else if (stream && store.putStream) {
			// Enforce both short and long writes. Workers R2 requires a known-length stream.
			let actual = 0;
			const checked = stream.pipeThrough(
				new TransformStream<Uint8Array, Uint8Array>({
					transform(chunk, controller) {
						actual += chunk.byteLength;
						if (actual > size) {
							mismatch = true;
							throw new Error("Long upload");
						}
						controller.enqueue(chunk);
					},
					flush() {
						if (actual !== size) {
							mismatch = true;
							throw new Error("Short upload");
						}
					},
				}),
			);
			if (typeof FixedLengthStream !== "undefined") {
				const fixed = new FixedLengthStream(size);
				[stored] = await Promise.all([
					store.putStream(u.object_key, fixed.readable, contentType, size),
					checked.pipeTo(fixed.writable),
				]);
			} else stored = await store.putStream(u.object_key, checked, contentType, size);
			if (actual !== size) mismatch = true;
		} else throw new Error("Missing upload stream");
		if (mismatch || stored.sizeBytes !== size) {
			mismatch = true;
			throw new Error("Invalid stored size");
		}
		return await publish(c, u, stored.sha256, orgSlug, max);
	} catch (err) {
		// Only abandon a still-pending version. A committed version must survive a lost response.
		await db
			.prepare("UPDATE blob_uploads SET expires_ms=0 WHERE object_key=?")
			.bind(u.object_key)
			.run();
		await collect(db, store, orgId);
		if (mismatch) return c.json({ error: "Content-Length mismatch" }, 400);
		throw err;
	}
}

blobRoutes.post("/api/orgs/:orgRef/blobs", requireAuth, (c) => upload(c, "direct"));
blobRoutes.post("/api/orgs/:orgRef/blobs/presign", requireAuth, (c) => upload(c, "presign"));
blobRoutes.post("/api/orgs/:orgRef/blobs/confirm", requireAuth, (c) => upload(c, "confirm"));

async function download(c: Context<AppBindings>, presign: boolean) {
	const db = c.get("db");
	const resolved = await resolveOrgAccess(db, c.get("auth"), c.req.param("orgRef") ?? "");
	if ("error" in resolved) return c.json({ error: resolved.error }, resolved.status);
	const { orgId } = resolved.access;
	const key = sanitizeBlobKey(c.req.param("key") ?? "");
	if (!key) return c.json({ error: "Invalid blob key" }, 400);
	const store = c.get("blobStore");
	if (!store.enabled) return c.json({ error: "Storage disabled" }, 501);
	const row = await db
		.prepare("SELECT object_key,deleted_at FROM blobs WHERE org_id=? AND key=?")
		.bind(orgId, key)
		.first<{ object_key: string | null; deleted_at: string | null }>();
	// Only legacy self-hosted objects can predate the metadata table.
	if (row?.deleted_at || (!row && isHostedMode(c.env)))
		return c.json({ error: "Blob not found" }, 404);
	const physical = row?.object_key ?? `${orgId}/${key}`;
	if (presign) {
		if (!store.presignGet) return c.json({ error: "Presigned downloads unavailable" }, 501);
		return c.json({ downloadUrl: await store.presignGet(physical, 300), key, expiresIn: 300 });
	}
	const item = await store.get(physical);
	if (!item) return c.json({ error: "Blob not found" }, 404);
	return new Response(item.stream ?? (item.body as BodyInit), {
		headers: {
			"Content-Type": item.contentType,
			"Content-Length": String(item.sizeBytes),
			"Content-Disposition": `attachment; filename="${key.split("/").pop()}"`,
			"Content-Security-Policy": "default-src 'none'; sandbox",
			"X-Content-Type-Options": "nosniff",
			"Cache-Control": "private, no-store",
		},
	});
}

blobRoutes.get("/api/orgs/:orgRef/blobs/presign-get/:key{.+}", requireAuth, (c) =>
	download(c, true),
);
blobRoutes.get("/api/orgs/:orgRef/blobs/:key{.+}", requireAuth, (c) => download(c, false));

blobRoutes.delete("/api/orgs/:orgRef/blobs/:key{.+}", requireAuth, async (c) => {
	const db = c.get("db");
	const resolved = await resolveOrgAccess(db, c.get("auth"), c.req.param("orgRef"));
	if ("error" in resolved) return c.json({ error: resolved.error }, resolved.status);
	const store = c.get("blobStore");
	if (!store.enabled) return c.json({ error: "Storage disabled" }, 501);
	const { orgId } = resolved.access;
	const key = sanitizeBlobKey(c.req.param("key"));
	if (!key) return c.json({ error: "Invalid blob key" }, 400);
	await collect(db, store, orgId);
	const [queued] = await db.batch([
		db
			.prepare(`INSERT OR IGNORE INTO blob_gc SELECT COALESCE(object_key,org_id||'/'||key),org_id,signed_until FROM blobs
            WHERE org_id=? AND key=? AND deleted_at IS NULL AND NOT EXISTS (SELECT 1 FROM blob_uploads WHERE org_id=? AND key=?)`)
			.bind(orgId, key, orgId, key),
		db
			.prepare(
				`UPDATE blobs SET deleted_at=? WHERE org_id=? AND key=? AND deleted_at IS NULL AND NOT EXISTS (SELECT 1 FROM blob_uploads WHERE org_id=? AND key=?)`,
			)
			.bind(new Date().toISOString(), orgId, key, orgId, key),
	]);
	if (!queued.meta.changes) {
		if (
			await db
				.prepare("SELECT 1 FROM blob_uploads WHERE org_id=? AND key=?")
				.bind(orgId, key)
				.first()
		)
			return c.json({ error: "An upload is in progress" }, 409);
		if (!isHostedMode(c.env))
			return c.json({ ok: true, key, deleted: await store.delete(`${orgId}/${key}`) });
		return c.json({ ok: true, key, deleted: false });
	}
	await collect(db, store, orgId);
	return c.json({ ok: true, key, deleted: true });
});
