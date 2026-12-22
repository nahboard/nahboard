import type { DbClient } from "./lib/db.ts";
import type { BlobStore } from "./lib/storage.ts";

export type MemberRole = "owner" | "member";
export type EntryKind = "message" | "snippet";
export type EntryStatus = "published" | "deleted";
export type ChannelScope = "org" | "workspace";
export type AttachmentKind = "artifact" | "blob" | "url" | "gdrive";
export type StorageDriver = "none" | "local" | "s3" | "r2";
export type NotifierKind = "webhook" | "slack" | "discord" | "ntfy";

export interface R2ObjectLike {
	arrayBuffer(): Promise<ArrayBuffer>;
	httpMetadata?: { contentType?: string };
	size?: number;
}

export interface R2BucketLike {
	put(
		key: string,
		value: ArrayBuffer | Uint8Array | string,
		options?: { httpMetadata?: { contentType?: string } },
	): Promise<unknown>;
	get(key: string): Promise<R2ObjectLike | null>;
	delete(key: string): Promise<unknown>;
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
	// Optional server-wide fallback webhook notifier for human blocker pings
	NOTIFY_WEBHOOK_URL?: string;
	NOTIFY_WEBHOOK_SECRET?: string;
	// Optional Slack API base URL override (defaults to https://slack.com/api; useful for tests)
	SLACK_API_BASE_URL?: string;
}

export interface AuthContext {
	tokenId: string;
	tokenLabel: string;
	tokenOrgId: string | null;
	userId: string;
	handle: string;
	displayName: string;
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

export interface HonoVariables {
	auth: AuthContext;
	requestId: string;
	db: DbClient;
	blobStore: BlobStore;
}

export type AppBindings = {
	Bindings: RuntimeEnv;
	Variables: HonoVariables;
};
