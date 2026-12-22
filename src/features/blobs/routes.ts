import { Hono } from "hono";
import type { AppBindings } from "../../types.ts";
import { requireAuth, resolveOrgAccess } from "../../lib/auth.ts";
import { newId } from "../../lib/crypto.ts";
import { logEvent } from "../../lib/log.ts";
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
		maxBlobFileBytes: plan.limits.maxBlobFileBytes,
	});
});

interface PresignBody {
	name?: string;
	key?: string;
	contentType?: string;
	sizeBytes?: number;
}

blobRoutes.post("/api/orgs/:orgRef/blobs/presign", requireAuth, async (c) => {
	if (isHostedMode(c.env) && !isHostedUploadsEnabled(c.env)) {
		return c.json({ error: "Blob uploads are temporarily paused on this server" }, 503);
	}
	const store = c.get("blobStore");
	if (!store.enabled || !store.presignPut) {
		return c.json({ error: "Presigned uploads are not configured on this instance" }, 501);
	}

	const auth = c.get("auth");
	const db = c.get("db");
	const resolved = await resolveOrgAccess(db, auth, c.req.param("orgRef"));
	if ("error" in resolved) {
		return c.json({ error: resolved.error }, resolved.status);
	}

	const body = await c.req.json<PresignBody>().catch(() => ({}) as PresignBody);
	const sizeBytes = Number(body.sizeBytes ?? 0);
	if (!Number.isFinite(sizeBytes) || sizeBytes <= 0) {
		return c.json({ error: "sizeBytes must be a positive number" }, 400);
	}

	const safeName = sanitizeFileName(body.name ?? "artifact.bin");
	const relativeKey = body.key?.trim()
		? sanitizeBlobKey(body.key.trim())
		: `${new Date().toISOString().slice(0, 10)}/${newId("blb")}-${safeName}`;
	if (!relativeKey) {
		return c.json(
			{ error: "Invalid blob key; use alphanumeric, dot, dash, underscore, or slash" },
			400,
		);
	}

	const plan = await getOrgPlan(db, c.env, resolved.access.orgId);
	const effectiveMaxFileBytes = Math.min(store.maxBytes, plan.limits.maxBlobFileBytes);
	if (sizeBytes > effectiveMaxFileBytes) {
		return c.json(
			{
				error: `Blob exceeds max file size of ${formatBytes(effectiveMaxFileBytes)} on the ${plan.limits.label} plan`,
				maxBytes: effectiveMaxFileBytes,
			},
			413,
		);
	}

	if (plan.limits.maxBlobBytes !== null) {
		const usage = await getOrgUsage(db, resolved.access.orgId);
		if (usage.blobBytes + sizeBytes > plan.limits.maxBlobBytes) {
			return c.json(
				{
					error: `Organization storage limit (${formatBytes(plan.limits.maxBlobBytes)}) exceeded. Upgrade your plan or delete unused artifacts.`,
					code: "QUOTA_EXCEEDED",
					usage: { blobBytes: usage.blobBytes, requestedBytes: sizeBytes },
					limits: { maxBlobBytes: plan.limits.maxBlobBytes },
				},
				402,
			);
		}
	}

	const contentType =
		(body.contentType ?? "application/octet-stream").trim() || "application/octet-stream";
	const expiresIn = 300;
	const storageKey = `${resolved.access.orgId}/${relativeKey}`;
	const uploadUrl = await store.presignPut(storageKey, contentType, expiresIn);

	return c.json({
		uploadUrl,
		method: "PUT",
		headers: { "Content-Type": contentType },
		key: relativeKey,
		name: safeName,
		uri: `blob://${resolved.access.orgSlug}/${relativeKey}`,
		expiresIn,
	});
});

interface ConfirmBlobBody {
	key?: string;
	name?: string;
	contentType?: string;
	sizeBytes?: number;
	sha256?: string;
}

blobRoutes.post("/api/orgs/:orgRef/blobs/confirm", requireAuth, async (c) => {
	const store = c.get("blobStore");
	if (!store.enabled) {
		return c.json({ error: "Server blob storage is not enabled on this instance" }, 501);
	}
	const auth = c.get("auth");
	const db = c.get("db");
	const resolved = await resolveOrgAccess(db, auth, c.req.param("orgRef"));
	if ("error" in resolved) {
		return c.json({ error: resolved.error }, resolved.status);
	}

	const body = await c.req.json<ConfirmBlobBody>().catch(() => ({}) as ConfirmBlobBody);
	const relativeKey = sanitizeBlobKey(body.key ?? "");
	if (!relativeKey) {
		return c.json({ error: "Invalid blob key" }, 400);
	}
	const sizeBytes = Number(body.sizeBytes ?? 0);
	if (!Number.isFinite(sizeBytes) || sizeBytes <= 0) {
		return c.json({ error: "sizeBytes must be a positive number" }, 400);
	}

	const plan = await getOrgPlan(db, c.env, resolved.access.orgId);
	const effectiveMaxFileBytes = Math.min(store.maxBytes, plan.limits.maxBlobFileBytes);
	if (sizeBytes > effectiveMaxFileBytes) {
		return c.json(
			{
				error: `Blob exceeds max file size of ${formatBytes(effectiveMaxFileBytes)}`,
				maxBytes: effectiveMaxFileBytes,
			},
			413,
		);
	}
	if (plan.limits.maxBlobBytes !== null) {
		const usage = await getOrgUsage(db, resolved.access.orgId);
		if (usage.blobBytes + sizeBytes > plan.limits.maxBlobBytes) {
			return c.json(
				{
					error: `Organization storage limit (${formatBytes(plan.limits.maxBlobBytes)}) exceeded.`,
					code: "QUOTA_EXCEEDED",
				},
				402,
			);
		}
	}

	const safeName = sanitizeFileName(body.name ?? relativeKey.split("/").pop() ?? "artifact.bin");
	const contentType =
		(body.contentType ?? "application/octet-stream").trim() || "application/octet-stream";
	const sha256 = (body.sha256 ?? "").trim();
	const now = new Date().toISOString();
	const blobId = newId("blb");

	await db
		.prepare(
			`INSERT INTO blobs (id, org_id, key, file_name, content_type, size_bytes, sha256, uploaded_by_user_id, created_at, deleted_at)
			VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)
			ON CONFLICT(org_id, key) DO UPDATE SET
				file_name = excluded.file_name,
				content_type = excluded.content_type,
				size_bytes = excluded.size_bytes,
				sha256 = excluded.sha256,
				uploaded_by_user_id = excluded.uploaded_by_user_id,
				deleted_at = NULL`,
		)
		.bind(
			blobId,
			resolved.access.orgId,
			relativeKey,
			safeName,
			contentType,
			Math.floor(sizeBytes),
			sha256,
			auth.userId,
			now,
		)
		.run();

	return c.json(
		{
			blob: {
				id: blobId,
				key: relativeKey,
				name: safeName,
				uri: `blob://${resolved.access.orgSlug}/${relativeKey}`,
				downloadPath: `/api/orgs/${encodeURIComponent(resolved.access.orgSlug)}/blobs/${relativeKey}`,
				driver: store.driver,
				contentType,
				sizeBytes: Math.floor(sizeBytes),
				sha256,
			},
		},
		201,
	);
});

blobRoutes.get("/api/orgs/:orgRef/blobs/presign-get/:key{.+}", requireAuth, async (c) => {
	const store = c.get("blobStore");
	if (!store.enabled || !store.presignGet) {
		return c.json({ error: "Presigned downloads are not configured on this instance" }, 501);
	}
	const auth = c.get("auth");
	const db = c.get("db");
	const resolved = await resolveOrgAccess(db, auth, c.req.param("orgRef"));
	if ("error" in resolved) {
		return c.json({ error: resolved.error }, resolved.status);
	}
	const relativeKey = sanitizeBlobKey(c.req.param("key"));
	if (!relativeKey) {
		return c.json({ error: "Invalid blob key" }, 400);
	}
	const expiresIn = 300;
	const downloadUrl = await store.presignGet(`${resolved.access.orgId}/${relativeKey}`, expiresIn);
	return c.json({ downloadUrl, key: relativeKey, expiresIn });
});

blobRoutes.post("/api/orgs/:orgRef/blobs", requireAuth, async (c) => {
	if (isHostedMode(c.env) && !isHostedUploadsEnabled(c.env)) {
		return c.json({ error: "Blob uploads are temporarily paused on this server" }, 503);
	}

	const store = c.get("blobStore");
	if (!store.enabled) {
		return c.json(
			{
				error:
					"Server blob storage is not enabled on this instance (STORAGE_DRIVER=none). Configure STORAGE_DRIVER=local|s3|r2 on the server, or use an rclone remote / local storage dir via the CLI.",
			},
			501,
		);
	}

	const auth = c.get("auth");
	const db = c.get("db");
	const resolved = await resolveOrgAccess(db, auth, c.req.param("orgRef"));
	if ("error" in resolved) {
		return c.json({ error: resolved.error }, resolved.status);
	}

	const rawName = c.req.query("name") ?? c.req.header("X-File-Name") ?? "artifact.bin";
	const safeName = sanitizeFileName(rawName);
	const rawCustomKey = (c.req.query("key") ?? "").trim();
	const relativeKey = rawCustomKey
		? sanitizeBlobKey(rawCustomKey)
		: `${new Date().toISOString().slice(0, 10)}/${newId("blb")}-${safeName}`;

	if (!relativeKey) {
		return c.json(
			{ error: "Invalid blob key; use alphanumeric, dot, dash, underscore, or slash" },
			400,
		);
	}

	const contentType =
		(c.req.header("Content-Type") ?? "application/octet-stream").split(";")[0]?.trim() ||
		"application/octet-stream";

	const [plan, usage] = await Promise.all([
		getOrgPlan(db, c.env, resolved.access.orgId),
		getOrgUsage(db, resolved.access.orgId),
	]);
	const effectiveMaxFileBytes = Math.min(store.maxBytes, plan.limits.maxBlobFileBytes);

	// Fail fast on declared Content-Length before buffering or streaming to storage.
	const declaredLengthRaw = c.req.header("Content-Length");
	const declaredLength = declaredLengthRaw ? Number(declaredLengthRaw) : NaN;
	if (Number.isFinite(declaredLength) && declaredLength > 0) {
		if (declaredLength > effectiveMaxFileBytes) {
			return c.json(
				{
					error: `Blob exceeds max size of ${effectiveMaxFileBytes} bytes`,
					maxBytes: effectiveMaxFileBytes,
				},
				413,
			);
		}
		if (
			plan.limits.maxBlobBytes !== null &&
			usage.blobBytes + declaredLength > plan.limits.maxBlobBytes
		) {
			return c.json(
				{
					error: `Organization storage limit (${formatBytes(plan.limits.maxBlobBytes)}) exceeded. Upgrade your plan or delete unused artifacts.`,
					code: "QUOTA_EXCEEDED",
					usage: { blobBytes: usage.blobBytes, requestedBytes: declaredLength },
					limits: { maxBlobBytes: plan.limits.maxBlobBytes },
				},
				402,
			);
		}
	}

	const quotaGuard = c.get("quotaGuard");
	const storageKey = `${resolved.access.orgId}/${relativeKey}`;

	let stored;
	if (store.putStream && c.req.raw.body && Number.isFinite(declaredLength) && declaredLength > 0) {
		if (quotaGuard) {
			const guard = await quotaGuard({
				action: "blob.upload",
				orgId: resolved.access.orgId,
				userId: auth.userId,
				sizeBytes: declaredLength,
				env: c.env,
			});
			if (!guard.allowed) {
				return c.json(
					{ error: guard.error ?? "Quota exceeded", code: guard.code },
					guard.status ?? 402,
				);
			}
		}
		stored = await store.putStream(storageKey, c.req.raw.body, contentType, declaredLength);
	} else {
		const buffer = new Uint8Array(await c.req.arrayBuffer());
		if (buffer.byteLength === 0) {
			return c.json({ error: "Upload body cannot be empty" }, 400);
		}
		if (buffer.byteLength > effectiveMaxFileBytes) {
			return c.json(
				{
					error: `Blob exceeds max size of ${effectiveMaxFileBytes} bytes`,
					maxBytes: effectiveMaxFileBytes,
				},
				413,
			);
		}
		if (
			plan.limits.maxBlobBytes !== null &&
			usage.blobBytes + buffer.byteLength > plan.limits.maxBlobBytes
		) {
			return c.json(
				{
					error: `Organization storage limit (${formatBytes(plan.limits.maxBlobBytes)}) exceeded. Upgrade your plan or delete unused artifacts.`,
					code: "QUOTA_EXCEEDED",
					usage: { blobBytes: usage.blobBytes, requestedBytes: buffer.byteLength },
					limits: { maxBlobBytes: plan.limits.maxBlobBytes },
				},
				402,
			);
		}
		if (quotaGuard) {
			const guard = await quotaGuard({
				action: "blob.upload",
				orgId: resolved.access.orgId,
				userId: auth.userId,
				sizeBytes: buffer.byteLength,
				env: c.env,
			});
			if (!guard.allowed) {
				return c.json(
					{ error: guard.error ?? "Quota exceeded", code: guard.code },
					guard.status ?? 402,
				);
			}
		}
		stored = await store.put(storageKey, buffer, contentType);
	}

	const now = new Date().toISOString();
	const blobId = newId("blb");
	await db
		.prepare(
			`INSERT INTO blobs (id, org_id, key, file_name, content_type, size_bytes, sha256, uploaded_by_user_id, created_at, deleted_at)
			VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)
			ON CONFLICT(org_id, key) DO UPDATE SET
				file_name = excluded.file_name,
				content_type = excluded.content_type,
				size_bytes = excluded.size_bytes,
				sha256 = excluded.sha256,
				uploaded_by_user_id = excluded.uploaded_by_user_id,
				deleted_at = NULL`,
		)
		.bind(
			blobId,
			resolved.access.orgId,
			relativeKey,
			safeName,
			stored.contentType,
			stored.sizeBytes,
			stored.sha256,
			auth.userId,
			now,
		)
		.run();

	const uri = `blob://${resolved.access.orgSlug}/${relativeKey}`;
	const downloadPath = `/api/orgs/${encodeURIComponent(resolved.access.orgSlug)}/blobs/${relativeKey}`;

	logEvent("info", "blob.uploaded", {
		orgId: resolved.access.orgId,
		driver: store.driver,
		key: relativeKey,
		sizeBytes: stored.sizeBytes,
		userId: auth.userId,
	});

	return c.json(
		{
			blob: {
				id: blobId,
				key: relativeKey,
				name: safeName,
				uri,
				downloadPath,
				driver: store.driver,
				contentType: stored.contentType,
				sizeBytes: stored.sizeBytes,
				sha256: stored.sha256,
			},
		},
		201,
	);
});

blobRoutes.get("/api/orgs/:orgRef/blobs/:key{.+}", requireAuth, async (c) => {
	const store = c.get("blobStore");
	if (!store.enabled) {
		return c.json({ error: "Server blob storage is not enabled on this instance" }, 501);
	}

	const auth = c.get("auth");
	const db = c.get("db");
	const resolved = await resolveOrgAccess(db, auth, c.req.param("orgRef"));
	if ("error" in resolved) {
		return c.json({ error: resolved.error }, resolved.status);
	}

	const relativeKey = sanitizeBlobKey(c.req.param("key"));
	if (!relativeKey) {
		return c.json({ error: "Invalid blob key" }, 400);
	}

	const item = await store.get(`${resolved.access.orgId}/${relativeKey}`);
	if (!item) {
		return c.json({ error: "Blob not found" }, 404);
	}

	const fileName = relativeKey.split("/").pop() ?? "artifact.bin";
	return new Response(
		item.stream ??
			(item.body.buffer.slice(
				item.body.byteOffset,
				item.body.byteOffset + item.body.byteLength,
			) as ArrayBuffer),
		{
			status: 200,
			headers: {
				"Content-Type": item.contentType,
				"Content-Length": String(item.sizeBytes),
				"Content-Disposition": `inline; filename="${fileName}"`,
				"Cache-Control": "private, max-age=300",
			},
		},
	);
});

blobRoutes.delete("/api/orgs/:orgRef/blobs/:key{.+}", requireAuth, async (c) => {
	const store = c.get("blobStore");
	if (!store.enabled) {
		return c.json({ error: "Server blob storage is not enabled on this instance" }, 501);
	}

	const auth = c.get("auth");
	const db = c.get("db");
	const resolved = await resolveOrgAccess(db, auth, c.req.param("orgRef"));
	if ("error" in resolved) {
		return c.json({ error: resolved.error }, resolved.status);
	}

	const relativeKey = sanitizeBlobKey(c.req.param("key"));
	if (!relativeKey) {
		return c.json({ error: "Invalid blob key" }, 400);
	}

	const deleted = await store.delete(`${resolved.access.orgId}/${relativeKey}`);
	const now = new Date().toISOString();
	await db
		.prepare("UPDATE blobs SET deleted_at = ? WHERE org_id = ? AND key = ? AND deleted_at IS NULL")
		.bind(now, resolved.access.orgId, relativeKey)
		.run();

	return c.json({ ok: true, key: relativeKey, deleted });
});
