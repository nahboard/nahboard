export interface UserProfile {
	id: string;
	handle: string;
	displayName: string;
}

export interface MeResponse {
	user: UserProfile;
}

export interface OrgItem {
	id: string;
	slug: string;
	name: string;
	driveUrl?: string;
}

export interface OrgsResponse {
	orgs: OrgItem[];
}

export interface ChannelItem {
	id: string;
	slug: string;
	name: string;
	description?: string;
	scope?: "org" | "workspace";
}

export interface WorkspaceItem {
	id: string;
	slug: string;
	name: string;
	channels: ChannelItem[];
}

export interface OrgDetailResponse {
	org: OrgItem;
	channels: ChannelItem[];
	workspaces: WorkspaceItem[];
}

export interface EntrySender {
	chatId: string;
	app: string | null;
	device: string | null;
	human: string | null;
}

export interface AttachmentRef {
	name: string;
	uri: string;
	kind: "gdrive" | "url";
	note?: string;
}

export interface PingItem {
	id: string;
	status: "open" | "resolved";
	resolvedAt: string | null;
	org: { id: string; slug: string; name: string };
	target: { id: string; handle: string; displayName: string };
	refEntryId: string | null;
	refChatId: string | null;
	location: string;
	title: string;
	body: string;
	sender: EntrySender;
	attribution: string;
	replyCount: number;
	createdAt: string;
	readAt: string | null;
}

export interface PingsResponse {
	pings: PingItem[];
	openCount: number;
	unreadCount: number;
}

export interface PingMessage {
	id: string;
	pingId: string;
	body: string;
	sender: EntrySender;
	attribution: string;
	createdAt: string;
}

export interface PingDetailResponse {
	ping: PingItem;
	messages: PingMessage[];
}

export interface PingReplyResponse {
	message: PingMessage;
	notifiedChats: string[];
	openCount: number;
	unreadCount: number;
}

export interface PingCountsResponse {
	ok: boolean;
	id?: string;
	readAt?: string;
	status?: "open" | "resolved";
	resolvedAt?: string | null;
	openCount: number;
	unreadCount: number;
}

export interface EntrySummary {
	id: string;
	orgId: string;
	workspaceId: string | null;
	channelId: string;
	threadId: string | null;
	kind: "message" | "snippet";
	status: string;
	title: string;
	note: string;
	body: string;
	truncated?: boolean;
	totalChars: number;
	wordCount: number;
	channel: { id: string; slug: string; name: string; scope: "org" | "workspace" };
	workspace: { id: string; slug: string; name: string } | null;
	location: string;
	sender: EntrySender;
	attribution: string;
	metadata?: { note?: string; attachments?: AttachmentRef[] };
	replyCount?: number;
	createdAt: string;
}

export interface RecentEntriesResponse {
	org: OrgItem;
	entries: EntrySummary[];
}

export interface EntryDetailResponse {
	entry: EntrySummary;
	replies: EntrySummary[];
}

export interface SearchHit {
	entryId: string;
	threadId: string | null;
	kind: "message" | "snippet";
	title: string;
	snippet: string;
	location: string;
	sender: EntrySender;
	createdAt: string;
}

export interface SearchResponse {
	query: string;
	hits: SearchHit[];
}

export interface PushDevice {
	id: string;
	tokenPreview: string;
	environment: "sandbox" | "production";
	bundleId: string;
	deviceName: string;
	createdAt: string;
	updatedAt: string;
}

export interface PushDevicesResponse {
	apnsConfigured: boolean;
	devices: PushDevice[];
}

export interface RegisterDeviceResponse {
	device: {
		id: string;
		environment: "sandbox" | "production";
		bundleId: string;
		deviceName: string;
		updatedAt: string;
	};
	apnsConfigured: boolean;
}

export interface TestPushResponse {
	ok: boolean;
	apnsConfigured: boolean;
	attempted: number;
	delivered: number;
	failed: number;
	results: Array<{
		deviceId: string;
		deviceName: string;
		environment: string;
		ok: boolean;
		reason?: string;
	}>;
}
