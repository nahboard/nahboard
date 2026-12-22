import type { R2BucketLike, RuntimeEnv, StorageDriver } from "../types.ts";

export const DEFAULT_MAX_BLOB_BYTES = 25 * 1024 * 1024; // 25 MiB

export interface StoredBlob {
	key: string;
	body: Uint8Array;
	stream?: ReadableStream<Uint8Array> | null;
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
	readonly supportsPresign?: boolean;
	put(key: string, data: Uint8Array, contentType: string): Promise<BlobPutResult>;
	putStream?(
		key: string,
		stream: ReadableStream<Uint8Array>,
		contentType: string,
		sizeBytes: number,
	): Promise<BlobPutResult>;
	get(key: string): Promise<StoredBlob | null>;
	delete(key: string): Promise<boolean>;
	presignPut?(
		key: string,
		contentType: string,
		expiresSec: number,
		sizeBytes: number,
	): Promise<string>;
	presignGet?(key: string, expiresSec?: number): Promise<string>;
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

function buildS3Target(
	config: S3Config,
	key: string,
): { host: string; canonicalUri: string; protocol: string } {
	const endpointUrl = new URL(config.endpoint);
	const normalizedBasePath = endpointUrl.pathname.replace(/\/+$/, "");
	if (config.forcePathStyle) {
		return {
			protocol: endpointUrl.protocol,
			host: endpointUrl.host,
			canonicalUri: `/${`${normalizedBasePath}/${encodeRfc3986(config.bucket)}/${encodeS3Path(key)}`.replace(/^\/+/, "")}`,
		};
	}
	return {
		protocol: endpointUrl.protocol,
		host: `${config.bucket}.${endpointUrl.host}`,
		canonicalUri: `/${`${normalizedBasePath}/${encodeS3Path(key)}`.replace(/^\/+/, "")}`,
	};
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
	const { protocol, host, canonicalUri } = buildS3Target(params.config, params.key);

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

	const url = `${protocol}//${host}${canonicalUri}`;
	return { url, headers: outHeaders };
}

// Pure Web Crypto AWS SigV4 query-string presigner (works for R2 S3 API, AWS S3, MinIO, B2, Tigris).
export async function presignS3Url(params: {
	method: "GET" | "PUT";
	config: S3Config;
	key: string;
	contentType?: string;
	sizeBytes?: number;
	expiresSec?: number;
	now?: Date;
}): Promise<string> {
	const now = params.now ?? new Date();
	const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, "");
	const dateStamp = amzDate.slice(0, 8);
	const expires = Math.min(Math.max(Math.floor(params.expiresSec ?? 300), 30), 3600);
	const { protocol, host, canonicalUri } = buildS3Target(params.config, params.key);
	const credentialScope = `${dateStamp}/${params.config.region}/s3/aws4_request`;

	const headersToSign: Record<string, string> = { host };
	if (params.method === "PUT" && params.contentType) {
		headersToSign["content-type"] = params.contentType;
	}
	if (params.method === "PUT") {
		if (!Number.isSafeInteger(params.sizeBytes) || !params.sizeBytes || params.sizeBytes < 0)
			throw new Error("Presigned uploads require a positive size");
		headersToSign["content-length"] = String(params.sizeBytes);
		headersToSign["if-none-match"] = "*";
	}
	const sortedHeaderKeys = Object.keys(headersToSign).sort();
	const signedHeaders = sortedHeaderKeys.join(";");
	const canonicalHeaders = sortedHeaderKeys
		.map((k) => `${k}:${headersToSign[k].trim()}\n`)
		.join("");

	const queryParams: Record<string, string> = {
		"X-Amz-Algorithm": "AWS4-HMAC-SHA256",
		"X-Amz-Credential": `${params.config.accessKeyId}/${credentialScope}`,
		"X-Amz-Date": amzDate,
		"X-Amz-Expires": String(expires),
		"X-Amz-SignedHeaders": signedHeaders,
	};
	const canonicalQuery = Object.keys(queryParams)
		.sort()
		.map((k) => `${encodeRfc3986(k)}=${encodeRfc3986(queryParams[k])}`)
		.join("&");

	const canonicalRequest = [
		params.method,
		canonicalUri,
		canonicalQuery,
		canonicalHeaders,
		signedHeaders,
		"UNSIGNED-PAYLOAD",
	].join("\n");

	const canonicalRequestHash = await sha256BytesHex(new TextEncoder().encode(canonicalRequest));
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

	return `${protocol}//${host}${canonicalUri}?${canonicalQuery}&X-Amz-Signature=${signature}`;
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

function resolveS3ConfigFromEnv(env: RuntimeEnv, maxBytes: number): S3Config | null {
	const endpoint = (env.S3_ENDPOINT ?? "").trim();
	const bucket = (env.S3_BUCKET ?? "").trim();
	const accessKeyId = (env.S3_ACCESS_KEY_ID ?? "").trim();
	const secretAccessKey = (env.S3_SECRET_ACCESS_KEY ?? "").trim();
	if (!endpoint || !bucket || !accessKeyId || !secretAccessKey) return null;
	return {
		endpoint,
		bucket,
		region: (env.S3_REGION ?? "auto").trim() || "auto",
		accessKeyId,
		secretAccessKey,
		forcePathStyle: (env.S3_FORCE_PATH_STYLE ?? "true").trim().toLowerCase() !== "false",
		maxBytes,
	};
}

export function createR2BlobStore(
	bucket: R2BucketLike,
	maxBytes = DEFAULT_MAX_BLOB_BYTES,
	s3PresignConfig?: S3Config | null,
): BlobStore {
	return {
		driver: "r2",
		enabled: true,
		maxBytes,
		supportsPresign: Boolean(s3PresignConfig),
		async put(key, data, contentType) {
			const sha256 = await sha256BytesHex(data);
			await bucket.put(key, data, { httpMetadata: { contentType } });
			return { key, sizeBytes: data.byteLength, contentType, sha256 };
		},
		async putStream(key, stream, contentType, sizeBytes) {
			await bucket.put(key, stream, { httpMetadata: { contentType } });
			return { key, sizeBytes, contentType, sha256: "" };
		},
		async get(key) {
			const obj = await bucket.get(key);
			if (!obj) return null;
			if (obj.body && typeof obj.size === "number")
				return {
					key,
					body: new Uint8Array(),
					stream: obj.body,
					contentType: obj.httpMetadata?.contentType ?? "application/octet-stream",
					sizeBytes: obj.size,
				};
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
		...(s3PresignConfig
			? {
					presignPut: (key: string, contentType: string, expiresSec: number, sizeBytes: number) =>
						presignS3Url({
							method: "PUT",
							config: s3PresignConfig,
							key,
							contentType,
							expiresSec,
							sizeBytes,
						}),
					presignGet: (key: string, expiresSec = 300) =>
						presignS3Url({ method: "GET", config: s3PresignConfig, key, expiresSec }),
				}
			: {}),
	};
}

const EMPTY_SHA256 = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";

export function createS3BlobStore(config: S3Config): BlobStore {
	return {
		driver: "s3",
		enabled: true,
		maxBytes: config.maxBytes,
		supportsPresign: true,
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
				redirect: "error",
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
				redirect: "error",
			});
			if (res.status === 404) return null;
			if (!res.ok) {
				const errText = (await res.text().catch(() => "")).slice(0, 240);
				throw new Error(`S3 GET failed (${res.status}): ${errText}`);
			}
			const length = res.headers.get("Content-Length");
			if (res.body && length && /^\d+$/.test(length) && !res.headers.has("Content-Encoding"))
				return {
					key,
					body: new Uint8Array(),
					stream: res.body,
					contentType: res.headers.get("Content-Type") ?? "application/octet-stream",
					sizeBytes: Number(length),
				};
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
				redirect: "error",
			});
			if (res.status === 404) return false;
			if (!res.ok) {
				const errText = (await res.text().catch(() => "")).slice(0, 240);
				throw new Error(`S3 DELETE failed (${res.status}): ${errText}`);
			}
			return true;
		},
		presignPut: (key: string, contentType: string, expiresSec: number, sizeBytes: number) =>
			presignS3Url({ method: "PUT", config, key, contentType, expiresSec, sizeBytes }),
		presignGet: (key: string, expiresSec = 300) =>
			presignS3Url({ method: "GET", config, key, expiresSec }),
	};
}

export function resolveBlobStore(env: RuntimeEnv, injected?: BlobStore): BlobStore {
	if (injected) return injected;
	const maxBytes = parseMaxBlobBytes(env.STORAGE_MAX_BYTES);
	const rawDriver = (env.STORAGE_DRIVER ?? "").trim().toLowerCase();
	const s3Config = resolveS3ConfigFromEnv(env, maxBytes);

	if (rawDriver === "s3" && s3Config) {
		return createS3BlobStore(s3Config);
	}

	if ((rawDriver === "r2" || !rawDriver) && env.BLOBS) {
		return createR2BlobStore(env.BLOBS, maxBytes, s3Config);
	}

	return createNoopBlobStore(maxBytes);
}
