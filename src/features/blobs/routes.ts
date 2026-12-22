import { Hono } from "hono";
import type { AppBindings } from "../../types.ts";
import { requireAuth, resolveOrgAccess } from "../../lib/auth.ts";
import { newId } from "../../lib/crypto.ts";
import { logEvent } from "../../lib/log.ts";
import { sanitizeBlobKey, sanitizeFileName } from "../../lib/storage.ts";

export const blobRoutes = new Hono<AppBindings>();

blobRoutes.get("/api/storage/capabilities", (c) => {
	const store = c.get("blobStore");
	return c.json({
		driver: store.driver,
		uploadsEnabled: store.enabled,
		maxBytes: store.maxBytes,
	});
});

blobRoutes.post("/api/orgs/:orgRef/blobs", requireAuth, async (c) => {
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

	const buffer = new Uint8Array(await c.req.arrayBuffer());
	if (buffer.byteLength === 0) {
		return c.json({ error: "Upload body cannot be empty" }, 400);
	}
	if (buffer.byteLength > store.maxBytes) {
		return c.json(
			{
				error: `Blob exceeds max size of ${store.maxBytes} bytes`,
				maxBytes: store.maxBytes,
			},
			413,
		);
	}

	const storageKey = `${resolved.access.orgId}/${relativeKey}`;
	const stored = await store.put(storageKey, buffer, contentType);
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
		item.body.buffer.slice(
			item.body.byteOffset,
			item.body.byteOffset + item.body.byteLength,
		) as ArrayBuffer,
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
	return c.json({ ok: true, key: relativeKey, deleted });
});
