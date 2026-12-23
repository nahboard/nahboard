import type { DbClient } from "./lib/db.ts";
import type { BlobStore } from "./lib/storage.ts";

export type MemberRole = "owner" | "admin" | "member";
export type PlanTier = "self_hosted" | "free" | "pro" | "team" | "enterprise";
export type EntryKind = "message" | "snippet";
export type EntryStatus = "published" | "deleted";
export type ChannelScope = "org" | "workspace";
export type AttachmentKind = "artifact" | "blob" | "url" | "gdrive";
export type StorageDriver = "none" | "local" | "s3" | "r2";
export type NotifierKind = "webhook" | "slack" | "discord" | "ntfy";
export type AuthProviderKind = "github" | "google" | "email";

export interface R2ObjectLike {
	arrayBuffer(): Promise<ArrayBuffer>;
	body?: ReadableStream<Uint8Array> | null;
	httpMetadata?: { contentType?: string };
	size?: number;
}

export interface R2BucketLike {
	put(
		key: string,
		value: ReadableStream | ArrayBuffer | Uint8Array | string,
		options?: { httpMetadata?: { contentType?: string } },
	): Promise<unknown>;
	get(key: string): Promise<R2ObjectLike | null>;
	delete(key: string): Promise<unknown>;
}

export interface SendEmailAddress {
	email: string;
	name: string;
}

export interface SendEmailMessage {
	to: string | SendEmailAddress | (string | SendEmailAddress)[];
	from: string | SendEmailAddress;
	subject: string;
	html?: string;
	text?: string;
	replyTo?: string | SendEmailAddress;
	headers?: Record<string, string>;
}

export interface SendEmailBindingLike {
	send(message: SendEmailMessage): Promise<{ messageId?: string } | void>;
}

export interface RuntimeEnv {
	DB: DbClient;
	SIGNUP_CODE?: string;
	CORS_ORIGINS?: string;
	// Optional server-side blob storage (STORAGE_DRIVER=none|local|s3|r2)
	STORAGE_DRIVER?: string;
	STORAGE_LOCAL_DIR?: string;
	STORAGE_MAX_BYTES?: string;
	S3_ENDPOINT?: string;
	S3_BUCKET?: string;
	S3_REGION?: string;
	S3_ACCESS_KEY_ID?: string;
	S3_SECRET_ACCESS_KEY?: string;
	S3_FORCE_PATH_STYLE?: string;
	BLOBS?: R2BucketLike;
	// Optional Apple Push Notification service (APNs) credentials
	APNS_PRIVATE_KEY?: string;
	APNS_KEY_ID?: string;
	APNS_TEAM_ID?: string;
	// Optional server-wide fallback webhook for human blocker pings
	NOTIFY_WEBHOOK_URL?: string;
	notifierFetch?: (url: string, init: RequestInit) => Promise<{ ok: boolean; status: number }>;
	NOTIFY_WEBHOOK_SECRET?: string;
	// Optional Slack API base URL override (defaults to https://slack.com/api; useful for tests)
	SLACK_API_BASE_URL?: string;
	// Optional Hosted Cloud mode & kill switches (off by default for self-hosted MIT deployments)
	HOSTED_MODE?: string;
	HOSTED_SIGNUPS_ENABLED?: string;
	HOSTED_UPLOADS_ENABLED?: string;
	APP_BASE_URL?: string;
	// Optional OAuth providers (GitHub, Google) & email magic links
	GITHUB_CLIENT_ID?: string;
	GITHUB_CLIENT_SECRET?: string;
	GITHUB_OAUTH_BASE_URL?: string;
	GITHUB_API_BASE_URL?: string;
	GOOGLE_CLIENT_ID?: string;
	GOOGLE_CLIENT_SECRET?: string;
	GOOGLE_OAUTH_BASE_URL?: string;
	GOOGLE_API_BASE_URL?: string;
	EMAIL?: SendEmailBindingLike;
	EMAIL_WEBHOOK_URL?: string;
	EMAIL_WEBHOOK_SECRET?: string;
	RESEND_API_KEY?: string;
	EMAIL_FROM?: string;
	// Optional Cloudflare Turnstile bot protection for browser auth forms
	TURNSTILE_SITE_KEY?: string;
	TURNSTILE_SECRET_KEY?: string;
	TURNSTILE_HOSTNAMES?: string;
	TURNSTILE_VERIFY_URL?: string;
	// Optional Stripe billing configuration
	STRIPE_SECRET_KEY?: string;
	STRIPE_WEBHOOK_SECRET?: string;
	STRIPE_API_BASE_URL?: string;
	STRIPE_PRICE_PRO_MONTHLY?: string;
	STRIPE_PRICE_PRO_YEARLY?: string;
	STRIPE_PRICE_TEAM_MONTHLY?: string;
	STRIPE_PRICE_TEAM_YEARLY?: string;
	STRIPE_PRICE_TEAM_SEAT_MONTHLY?: string;
	STRIPE_PRICE_STORAGE_50GB?: string;
	// Allow dynamic D1 shard bindings (e.g. DB_SHARD_EU1)
	[key: `DB_SHARD_${string}`]: DbClient | undefined;
}

export interface AuthContext {
	tokenId: string;
	tokenLabel: string;
	tokenOrgId: string | null;
	userId: string;
	handle: string;
	displayName: string;
	authKind?: "token" | "session";
}

export interface AttachmentRef {
	name: string;
	uri: string;
	kind: AttachmentKind;
	note?: string;
}

export interface OrgAccess {
	orgId: string;
	orgSlug: string;
	orgName: string;
	orgDescription: string;
	storageUri: string;
	driveUrl: string;
	githubOrgLogin: string;
	allowedEmailDomain: string;
	shardId: string;
	role: MemberRole;
}

export interface WorkspaceRef {
	id: string;
	orgId: string;
	slug: string;
	name: string;
	description: string;
	storageUri: string;
	driveUrl: string;
}

export interface ChannelRef {
	id: string;
	orgId: string;
	workspaceId: string | null;
	workspaceSlug: string | null;
	workspaceName: string | null;
	scope: ChannelScope;
	slug: string;
	name: string;
	description: string;
}

export interface EntrySender {
	chatId: string;
	app: string | null;
	device: string | null;
	human: string | null;
}

export interface EntryMetadata {
	attachments?: AttachmentRef[];
	note?: string;
	participants?: string[];
	source?: string;
	recordedAt?: string;
	wordCount?: number;
}

export interface EntryRecord {
	id: string;
	org_id: string;
	workspace_id: string | null;
	channel_id: string;
	thread_id: string | null;
	kind: EntryKind;
	author_user_id: string | null;
	author_handle: string | null;
	author_display_name: string | null;
	chat_id: string;
	app_name: string;
	device_name: string;
	title: string;
	body: string;
	status: EntryStatus;
	metadata_json: string;
	created_at: string;
	updated_at: string;
	channel_slug: string;
	channel_name: string;
	workspace_slug: string | null;
	workspace_name: string | null;
}

export type ResolveOrgDbFn = (
	orgId: string,
	shardId: string,
	env: RuntimeEnv,
) => Promise<DbClient | null>;

export interface QuotaCheckResult {
	allowed: boolean;
	error?: string;
	code?: string;
	status?: 402 | 403 | 413 | 429;
}

export type QuotaGuardFn = (params: {
	action: "org.create" | "invite.accept" | "blob.upload" | "entry.create" | "notifier.create";
	orgId?: string;
	userId: string | null;
	sizeBytes?: number;
	env: RuntimeEnv;
}) => Promise<QuotaCheckResult>;

export interface HonoVariables {
	auth: AuthContext;
	requestId: string;
	db: DbClient;
	blobStore: BlobStore;
	resolveOrgDb?: ResolveOrgDbFn;
	quotaGuard?: QuotaGuardFn;
}

export type AppBindings = {
	Bindings: RuntimeEnv;
	Variables: HonoVariables;
};
