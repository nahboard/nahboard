import fs from "node:fs";
import path from "node:path";
import { DEFAULT_MAX_BLOB_BYTES, sha256BytesHex } from "../src/lib/storage.ts";

// Local filesystem BlobStore for single-node Docker / VPS / local self-hosting.
export function createLocalBlobStore(rootDir, maxBytes = DEFAULT_MAX_BLOB_BYTES) {
	const resolvedRoot = path.resolve(rootDir);
	fs.mkdirSync(resolvedRoot, { recursive: true });

	function resolveKeyPath(key) {
		const target = path.resolve(resolvedRoot, key);
		if (target !== resolvedRoot && !target.startsWith(`${resolvedRoot}${path.sep}`)) {
			throw new Error("Invalid storage path");
		}
		return target;
	}

	return {
		driver: "local",
		enabled: true,
		maxBytes,
		async put(key, data, contentType) {
			const filePath = resolveKeyPath(key);
			fs.mkdirSync(path.dirname(filePath), { recursive: true });
			fs.writeFileSync(filePath, data);
			fs.writeFileSync(
				`${filePath}.meta.json`,
				JSON.stringify({ contentType, sizeBytes: data.byteLength }),
			);
			const sha256 = await sha256BytesHex(data);
			return { key, sizeBytes: data.byteLength, contentType, sha256 };
		},
		async get(key) {
			const filePath = resolveKeyPath(key);
			if (!fs.existsSync(filePath)) return null;
			const buf = new Uint8Array(fs.readFileSync(filePath));
			let contentType = "application/octet-stream";
			const metaPath = `${filePath}.meta.json`;
			if (fs.existsSync(metaPath)) {
				try {
					const parsed = JSON.parse(fs.readFileSync(metaPath, "utf8"));
					if (parsed.contentType) contentType = parsed.contentType;
				} catch {
					// Fallback to octet-stream if metadata sidecar is unreadable.
				}
			}
			return { key, body: buf, contentType, sizeBytes: buf.byteLength };
		},
		async delete(key) {
			const filePath = resolveKeyPath(key);
			if (!fs.existsSync(filePath)) return false;
			fs.unlinkSync(filePath);
			const metaPath = `${filePath}.meta.json`;
			if (fs.existsSync(metaPath)) fs.unlinkSync(metaPath);
			return true;
		},
	};
}
