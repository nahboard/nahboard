import type { R2BucketLike, RuntimeEnv, StorageDriver } from "../types.ts";

export const DEFAULT_MAX_BLOB_BYTES = 25 * 1024 * 1024; // 25 MiB

export interface StoredBlob {
	key: string;
	body: Uint8Array;
	contentType: string;
	sizeBytes: number;
}

export interface BlobPutResult {
	key: string;
	sizeBytes: number;
	contentType: string;
	sha256: string;
}

export interface BlobStore {
	readonly driver: StorageDriver;
	readonly enabled: boolean;
	readonly maxBytes: number;
	put(key: string, data: Uint8Array, contentType: string): Promise<BlobPutResult>;
	get(key: string): Promise<StoredBlob | null>;
	delete(key: string): Promise<boolean>;
}

export function parseMaxBlobBytes(raw: string | undefined): number {
	const parsed = Number((raw ?? "").trim());
	if (!Number.isFinite(parsed) || parsed < 1024) return DEFAULT_MAX_BLOB_BYTES;
	return Math.min(Math.floor(parsed), 250 * 1024 * 1024);
}

// Restrict blob keys to safe relative path segments (blocks path traversal and control chars).
export function sanitizeBlobKey(raw: string): string | null {
	const normalized = raw.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
	if (!normalized || normalized.length > 512) return null;
	const parts = normalized.split("/").filter(Boolean);
	if (parts.length === 0) return null;
	for (const part of parts) {
		if (part === "." || part === "..") return null;
		if (!/^[A-Za-z0-9._-]+$/.test(part)) return null;
	}
	return parts.join("/");
}

export function sanitizeFileName(raw: string): string {
	const base = raw.replace(/\\/g, "/").split("/").pop() ?? "file.bin";
	const cleaned = base
		.trim()
		.replace(/[^A-Za-z0-9._-]+/g, "-")
		.replace(/^-+|-+$/g, "")
		.slice(0, 120);
	return cleaned && cleaned !== "." && cleaned !== ".." ? cleaned : "file.bin";
}

function toHex(bytes: Uint8Array): string {
	return [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
	return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
}

export async function sha256BytesHex(bytes: Uint8Array): Promise<string> {
	const digest = await crypto.subtle.digest("SHA-256", toArrayBuffer(bytes));
	return toHex(new Uint8Array(digest));
}

async function hmacSha256(key: Uint8Array, data: string): Promise<Uint8Array> {
	const cryptoKey = await crypto.subtle.importKey(
		"raw",
		toArrayBuffer(key),
		{ name: "HMAC", hash: "SHA-256" },
		false,
		["sign"],
	);
	const sig = await crypto.subtle.sign("HMAC", cryptoKey, new TextEncoder().encode(data));
	return new Uint8Array(sig);
}

function encodeRfc3986(input: string): string {
	return encodeURIComponent(input).replace(
		/[!'()*]/g,
		(ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`,
	);
}

function encodeS3Path(path: string): string {
	return path
		.split("/")
		.map((seg) => encodeRfc3986(seg))
		.join("/");
}

export interface S3Config {
	endpoint: string;
	bucket: string;
	region: string;
	accessKeyId: string;
	secretAccessKey: string;
	forcePathStyle: boolean;
	maxBytes: number;
}

export interface SignedS3Request {
	url: string;
	headers: Record<string, string>;
}

// Pure Web Crypto AWS SigV4 signer — works identically in Cloudflare Workers and Node 22+.
export async function signS3Request(params: {
	method: "GET" | "PUT" | "DELETE";
	config: S3Config;
	key: string;
	payloadSha256: string;
	contentType?: string;
	now?: Date;
}): Promise<SignedS3Request> {
	const now = params.now ?? new Date();
	const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, "");
	const dateStamp = amzDate.slice(0, 8);
	const endpointUrl = new URL(params.config.endpoint);
	const normalizedBasePath = endpointUrl.pathname.replace(/\/+$/, "");

	let host = endpointUrl.host;
	let canonicalUri: string;
	if (params.config.forcePathStyle) {
		canonicalUri = `${normalizedBasePath}/${encodeRfc3986(params.config.bucket)}/${encodeS3Path(params.key)}`;
	} else {
		host = `${params.config.bucket}.${endpointUrl.host}`;
		canonicalUri = `${normalizedBasePath}/${encodeS3Path(params.key)}`;
	}
	if (!canonicalUri.startsWith("/")) canonicalUri = `/${canonicalUri}`;

	const headersToSign: Record<string, string> = {
		host,
		"x-amz-content-sha256": params.payloadSha256,
		"x-amz-date": amzDate,
	};
	if (params.contentType) {
		headersToSign["content-type"] = params.contentType;
	}

	const sortedKeys = Object.keys(headersToSign).sort();
	const canonicalHeaders = sortedKeys.map((k) => `${k}:${headersToSign[k].trim()}\n`).join("");
	const signedHeaders = sortedKeys.join(";");
	const canonicalRequest = [
		params.method,
		canonicalUri,
		"",
		canonicalHeaders,
		signedHeaders,
		params.payloadSha256,
	].join("\n");

	const canonicalRequestHash = await sha256BytesHex(new TextEncoder().encode(canonicalRequest));
	const credentialScope = `${dateStamp}/${params.config.region}/s3/aws4_request`;
	const stringToSign = ["AWS4-HMAC-SHA256", amzDate, credentialScope, canonicalRequestHash].join(
		"\n",
	);

	const kDate = await hmacSha256(
		new TextEncoder().encode(`AWS4${params.config.secretAccessKey}`),
		dateStamp,
	);
	const kRegion = await hmacSha256(kDate, params.config.region);
	const kService = await hmacSha256(kRegion, "s3");
	const kSigning = await hmacSha256(kService, "aws4_request");
	const signature = toHex(await hmacSha256(kSigning, stringToSign));

	const authorization = `AWS4-HMAC-SHA256 Credential=${params.config.accessKeyId}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;
	const outHeaders: Record<string, string> = {
		Authorization: authorization,
		"x-amz-content-sha256": params.payloadSha256,
		"x-amz-date": amzDate,
	};
	if (params.contentType) {
		outHeaders["content-type"] = params.contentType;
	}

	const url = `${endpointUrl.protocol}//${host}${canonicalUri}`;
	return { url, headers: outHeaders };
}

export function createNoopBlobStore(maxBytes = DEFAULT_MAX_BLOB_BYTES): BlobStore {
	return {
		driver: "none",
		enabled: false,
		maxBytes,
		async put() {
			throw new Error("Server blob storage is disabled (STORAGE_DRIVER=none)");
		},
		async get() {
			return null;
		},
		async delete() {
			return false;
		},
	};
}

export function createR2BlobStore(
	bucket: R2BucketLike,
	maxBytes = DEFAULT_MAX_BLOB_BYTES,
): BlobStore {
	return {
		driver: "r2",
		enabled: true,
		maxBytes,
		async put(key, data, contentType) {
			const sha256 = await sha256BytesHex(data);
			await bucket.put(key, data, { httpMetadata: { contentType } });
			return { key, sizeBytes: data.byteLength, contentType, sha256 };
		},
		async get(key) {
			const obj = await bucket.get(key);
			if (!obj) return null;
			const buf = new Uint8Array(await obj.arrayBuffer());
			return {
				key,
				body: buf,
				contentType: obj.httpMetadata?.contentType ?? "application/octet-stream",
				sizeBytes: obj.size ?? buf.byteLength,
			};
		},
		async delete(key) {
			await bucket.delete(key);
			return true;
		},
	};
}

const EMPTY_SHA256 = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";

export function createS3BlobStore(config: S3Config): BlobStore {
	return {
		driver: "s3",
		enabled: true,
		maxBytes: config.maxBytes,
		async put(key, data, contentType) {
			const sha256 = await sha256BytesHex(data);
			const signed = await signS3Request({
				method: "PUT",
				config,
				key,
				payloadSha256: sha256,
				contentType,
			});
			const res = await fetch(signed.url, {
				method: "PUT",
				headers: signed.headers,
				body: toArrayBuffer(data),
			});
			if (!res.ok) {
				const errText = (await res.text().catch(() => "")).slice(0, 240);
				throw new Error(`S3 PUT failed (${res.status}): ${errText}`);
			}
			return { key, sizeBytes: data.byteLength, contentType, sha256 };
		},
		async get(key) {
			const signed = await signS3Request({
				method: "GET",
				config,
				key,
				payloadSha256: EMPTY_SHA256,
			});
			const res = await fetch(signed.url, {
				method: "GET",
				headers: signed.headers,
			});
			if (res.status === 404) return null;
			if (!res.ok) {
				const errText = (await res.text().catch(() => "")).slice(0, 240);
				throw new Error(`S3 GET failed (${res.status}): ${errText}`);
			}
			const body = new Uint8Array(await res.arrayBuffer());
			return {
				key,
				body,
				contentType: res.headers.get("Content-Type") ?? "application/octet-stream",
				sizeBytes: body.byteLength,
			};
		},
		async delete(key) {
			const signed = await signS3Request({
				method: "DELETE",
				config,
				key,
				payloadSha256: EMPTY_SHA256,
			});
			const res = await fetch(signed.url, {
				method: "DELETE",
				headers: signed.headers,
			});
			if (res.status === 404) return false;
			if (!res.ok) {
				const errText = (await res.text().catch(() => "")).slice(0, 240);
				throw new Error(`S3 DELETE failed (${res.status}): ${errText}`);
			}
			return true;
		},
	};
}

export function resolveBlobStore(env: RuntimeEnv, injected?: BlobStore): BlobStore {
	if (injected) return injected;
	const maxBytes = parseMaxBlobBytes(env.STORAGE_MAX_BYTES);
	const rawDriver = (env.STORAGE_DRIVER ?? "").trim().toLowerCase();

	if (rawDriver === "s3") {
		const endpoint = (env.S3_ENDPOINT ?? "").trim();
		const bucket = (env.S3_BUCKET ?? "").trim();
		const accessKeyId = (env.S3_ACCESS_KEY_ID ?? "").trim();
		const secretAccessKey = (env.S3_SECRET_ACCESS_KEY ?? "").trim();
		if (endpoint && bucket && accessKeyId && secretAccessKey) {
			return createS3BlobStore({
				endpoint,
				bucket,
				region: (env.S3_REGION ?? "auto").trim() || "auto",
				accessKeyId,
				secretAccessKey,
				forcePathStyle: (env.S3_FORCE_PATH_STYLE ?? "true").trim().toLowerCase() !== "false",
				maxBytes,
			});
		}
	}

	if ((rawDriver === "r2" || !rawDriver) && env.BLOBS) {
		return createR2BlobStore(env.BLOBS, maxBytes);
	}

	return createNoopBlobStore(maxBytes);
}
