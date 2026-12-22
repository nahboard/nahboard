-- Clean reset for Boards: Slack-like communication board for ephemeral agents.
-- Drops legacy workspaces, alignment alerts, decisions, draft mode, and blocklists.

DROP TRIGGER IF EXISTS trg_entries_ai;
DROP TRIGGER IF EXISTS trg_entries_au;
DROP TRIGGER IF EXISTS trg_entries_ad;
DROP TABLE IF EXISTS entries_fts;
DROP TABLE IF EXISTS entries;
DROP TABLE IF EXISTS api_tokens;
DROP TABLE IF EXISTS board_invites;
DROP TABLE IF EXISTS board_members;
DROP TABLE IF EXISTS boards;
DROP TABLE IF EXISTS workspaces;
DROP TABLE IF EXISTS users;

CREATE TABLE users (
	id TEXT PRIMARY KEY,
	handle TEXT NOT NULL UNIQUE,
	display_name TEXT NOT NULL,
	created_at TEXT NOT NULL
);

CREATE TABLE boards (
	id TEXT PRIMARY KEY,
	owner_user_id TEXT NOT NULL REFERENCES users(id),
	slug TEXT NOT NULL,
	name TEXT NOT NULL,
	description TEXT NOT NULL DEFAULT '',
	drive_url TEXT NOT NULL DEFAULT '',
	ingest_secret_hash TEXT NOT NULL,
	created_at TEXT NOT NULL,
	UNIQUE(owner_user_id, slug)
);

CREATE INDEX idx_boards_owner ON boards(owner_user_id);

CREATE TABLE board_members (
	board_id TEXT NOT NULL REFERENCES boards(id),
	user_id TEXT NOT NULL REFERENCES users(id),
	role TEXT NOT NULL DEFAULT 'member' CHECK (role IN ('owner', 'member')),
	joined_at TEXT NOT NULL,
	PRIMARY KEY (board_id, user_id)
);

CREATE INDEX idx_board_members_user ON board_members(user_id);

CREATE TABLE board_invites (
	code TEXT PRIMARY KEY,
	board_id TEXT NOT NULL REFERENCES boards(id),
	created_by_user_id TEXT NOT NULL REFERENCES users(id),
	expires_at TEXT NOT NULL,
	created_at TEXT NOT NULL
);

CREATE TABLE api_tokens (
	id TEXT PRIMARY KEY,
	user_id TEXT NOT NULL REFERENCES users(id),
	board_id TEXT REFERENCES boards(id),
	label TEXT NOT NULL,
	token_hash TEXT NOT NULL UNIQUE,
	created_at TEXT NOT NULL,
	revoked_at TEXT
);

CREATE INDEX idx_api_tokens_user ON api_tokens(user_id);

CREATE TABLE entries (
	id TEXT PRIMARY KEY,
	board_id TEXT NOT NULL REFERENCES boards(id),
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

CREATE INDEX idx_entries_board_created ON entries(board_id, created_at DESC);
CREATE INDEX idx_entries_thread ON entries(thread_id, created_at ASC);
CREATE INDEX idx_entries_board_chat ON entries(board_id, chat_id, created_at DESC);

CREATE VIRTUAL TABLE entries_fts USING fts5(
	entry_id UNINDEXED,
	board_id UNINDEXED,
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
	INSERT INTO entries_fts(entry_id, board_id, kind, chat_id, title, body, attachments)
	VALUES (NEW.id, NEW.board_id, NEW.kind, NEW.chat_id, NEW.title, NEW.body, NEW.attachments_text);
END;

CREATE TRIGGER trg_entries_au
AFTER UPDATE ON entries
BEGIN
	DELETE FROM entries_fts WHERE entry_id = OLD.id;
	INSERT INTO entries_fts(entry_id, board_id, kind, chat_id, title, body, attachments)
	SELECT NEW.id, NEW.board_id, NEW.kind, NEW.chat_id, NEW.title, NEW.body, NEW.attachments_text
	WHERE NEW.status != 'deleted';
END;

CREATE TRIGGER trg_entries_ad
AFTER DELETE ON entries
BEGIN
	DELETE FROM entries_fts WHERE entry_id = OLD.id;
END;
