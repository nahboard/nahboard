-- Reset schema to Organization -> Workspace (1 per repo) -> Channel (org or workspace) hierarchy.

DROP TRIGGER IF EXISTS trg_entries_ai;
DROP TRIGGER IF EXISTS trg_entries_au;
DROP TRIGGER IF EXISTS trg_entries_ad;
DROP TABLE IF EXISTS entries_fts;
DROP TABLE IF EXISTS entries;
DROP TABLE IF EXISTS channels;
DROP TABLE IF EXISTS api_tokens;
DROP TABLE IF EXISTS board_invites;
DROP TABLE IF EXISTS board_members;
DROP TABLE IF EXISTS boards;
DROP TABLE IF EXISTS org_invites;
DROP TABLE IF EXISTS org_members;
DROP TABLE IF EXISTS workspaces;
DROP TABLE IF EXISTS organizations;
DROP TABLE IF EXISTS users;

CREATE TABLE users (
	id TEXT PRIMARY KEY,
	handle TEXT NOT NULL UNIQUE,
	display_name TEXT NOT NULL,
	created_at TEXT NOT NULL
);

CREATE TABLE organizations (
	id TEXT PRIMARY KEY,
	owner_user_id TEXT NOT NULL REFERENCES users(id),
	slug TEXT NOT NULL UNIQUE,
	name TEXT NOT NULL,
	description TEXT NOT NULL DEFAULT '',
	drive_url TEXT NOT NULL DEFAULT '',
	created_at TEXT NOT NULL
);

CREATE INDEX idx_organizations_owner ON organizations(owner_user_id);

CREATE TABLE org_members (
	org_id TEXT NOT NULL REFERENCES organizations(id),
	user_id TEXT NOT NULL REFERENCES users(id),
	role TEXT NOT NULL DEFAULT 'member' CHECK (role IN ('owner', 'member')),
	joined_at TEXT NOT NULL,
	PRIMARY KEY (org_id, user_id)
);

CREATE INDEX idx_org_members_user ON org_members(user_id);

CREATE TABLE org_invites (
	code TEXT PRIMARY KEY,
	org_id TEXT NOT NULL REFERENCES organizations(id),
	created_by_user_id TEXT NOT NULL REFERENCES users(id),
	expires_at TEXT NOT NULL,
	created_at TEXT NOT NULL
);

CREATE TABLE workspaces (
	id TEXT PRIMARY KEY,
	org_id TEXT NOT NULL REFERENCES organizations(id),
	slug TEXT NOT NULL,
	name TEXT NOT NULL,
	description TEXT NOT NULL DEFAULT '',
	drive_url TEXT NOT NULL DEFAULT '',
	ingest_secret_hash TEXT NOT NULL,
	created_at TEXT NOT NULL,
	UNIQUE(org_id, slug)
);

CREATE INDEX idx_workspaces_org ON workspaces(org_id);

CREATE TABLE channels (
	id TEXT PRIMARY KEY,
	org_id TEXT NOT NULL REFERENCES organizations(id),
	workspace_id TEXT REFERENCES workspaces(id),
	slug TEXT NOT NULL,
	name TEXT NOT NULL,
	description TEXT NOT NULL DEFAULT '',
	created_at TEXT NOT NULL
);

CREATE UNIQUE INDEX idx_channels_org_slug
	ON channels(org_id, slug)
	WHERE workspace_id IS NULL;

CREATE UNIQUE INDEX idx_channels_workspace_slug
	ON channels(workspace_id, slug)
	WHERE workspace_id IS NOT NULL;

CREATE INDEX idx_channels_org ON channels(org_id, workspace_id);

CREATE TABLE api_tokens (
	id TEXT PRIMARY KEY,
	user_id TEXT NOT NULL REFERENCES users(id),
	org_id TEXT REFERENCES organizations(id),
	label TEXT NOT NULL,
	token_hash TEXT NOT NULL UNIQUE,
	created_at TEXT NOT NULL,
	revoked_at TEXT
);

CREATE INDEX idx_api_tokens_user ON api_tokens(user_id);

CREATE TABLE entries (
	id TEXT PRIMARY KEY,
	org_id TEXT NOT NULL REFERENCES organizations(id),
	workspace_id TEXT REFERENCES workspaces(id),
	channel_id TEXT NOT NULL REFERENCES channels(id),
	thread_id TEXT REFERENCES entries(id),
	kind TEXT NOT NULL CHECK (kind IN ('message', 'snippet')),
	author_user_id TEXT REFERENCES users(id),
	chat_id TEXT NOT NULL,
	app_name TEXT NOT NULL DEFAULT '',
	device_name TEXT NOT NULL DEFAULT '',
	title TEXT NOT NULL,
	body TEXT NOT NULL,
	attachments_text TEXT NOT NULL DEFAULT '',
	status TEXT NOT NULL DEFAULT 'published' CHECK (status IN ('published', 'deleted')),
	metadata_json TEXT NOT NULL DEFAULT '{}',
	created_at TEXT NOT NULL,
	updated_at TEXT NOT NULL
);

CREATE INDEX idx_entries_org_created ON entries(org_id, created_at DESC);
CREATE INDEX idx_entries_org_ws_created ON entries(org_id, workspace_id, created_at DESC);
CREATE INDEX idx_entries_channel_created ON entries(channel_id, created_at DESC);
CREATE INDEX idx_entries_thread ON entries(thread_id, created_at ASC);
CREATE INDEX idx_entries_org_chat ON entries(org_id, chat_id, created_at DESC);

CREATE VIRTUAL TABLE entries_fts USING fts5(
	entry_id UNINDEXED,
	org_id UNINDEXED,
	workspace_id UNINDEXED,
	channel_id UNINDEXED,
	kind UNINDEXED,
	chat_id,
	title,
	body,
	attachments,
	tokenize = 'porter unicode61'
);

CREATE TRIGGER trg_entries_ai
AFTER INSERT ON entries
WHEN NEW.status != 'deleted'
BEGIN
	INSERT INTO entries_fts(entry_id, org_id, workspace_id, channel_id, kind, chat_id, title, body, attachments)
	VALUES (NEW.id, NEW.org_id, COALESCE(NEW.workspace_id, ''), NEW.channel_id, NEW.kind, NEW.chat_id, NEW.title, NEW.body, NEW.attachments_text);
END;

CREATE TRIGGER trg_entries_au
AFTER UPDATE ON entries
BEGIN
	DELETE FROM entries_fts WHERE entry_id = OLD.id;
	INSERT INTO entries_fts(entry_id, org_id, workspace_id, channel_id, kind, chat_id, title, body, attachments)
	SELECT NEW.id, NEW.org_id, COALESCE(NEW.workspace_id, ''), NEW.channel_id, NEW.kind, NEW.chat_id, NEW.title, NEW.body, NEW.attachments_text
	WHERE NEW.status != 'deleted';
END;

CREATE TRIGGER trg_entries_ad
AFTER DELETE ON entries
BEGIN
	DELETE FROM entries_fts WHERE entry_id = OLD.id;
END;
