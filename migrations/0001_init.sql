-- Boards: raw shared context & alignment platform (Cloudflare D1 + FTS5)

CREATE TABLE IF NOT EXISTS users (
	id TEXT PRIMARY KEY,
	handle TEXT NOT NULL UNIQUE,
	display_name TEXT NOT NULL,
	created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS workspaces (
	id TEXT PRIMARY KEY,
	owner_user_id TEXT NOT NULL REFERENCES users(id),
	name TEXT NOT NULL,
	kind TEXT NOT NULL CHECK (kind IN ('personal', 'work')),
	blocklist_json TEXT NOT NULL DEFAULT '[]',
	created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_workspaces_owner ON workspaces(owner_user_id);

CREATE TABLE IF NOT EXISTS boards (
	id TEXT PRIMARY KEY,
	workspace_id TEXT NOT NULL REFERENCES workspaces(id),
	slug TEXT NOT NULL,
	name TEXT NOT NULL,
	description TEXT NOT NULL DEFAULT '',
	post_mode TEXT NOT NULL DEFAULT 'auto' CHECK (post_mode IN ('auto', 'draft')),
	ingest_secret_hash TEXT NOT NULL,
	created_at TEXT NOT NULL,
	UNIQUE(workspace_id, slug)
);

CREATE INDEX IF NOT EXISTS idx_boards_workspace ON boards(workspace_id);

CREATE TABLE IF NOT EXISTS board_members (
	board_id TEXT NOT NULL REFERENCES boards(id),
	user_id TEXT NOT NULL REFERENCES users(id),
	role TEXT NOT NULL DEFAULT 'member' CHECK (role IN ('owner', 'member')),
	joined_at TEXT NOT NULL,
	PRIMARY KEY (board_id, user_id)
);

CREATE INDEX IF NOT EXISTS idx_board_members_user ON board_members(user_id);

CREATE TABLE IF NOT EXISTS board_invites (
	code TEXT PRIMARY KEY,
	board_id TEXT NOT NULL REFERENCES boards(id),
	created_by_user_id TEXT NOT NULL REFERENCES users(id),
	expires_at TEXT NOT NULL,
	created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS api_tokens (
	id TEXT PRIMARY KEY,
	user_id TEXT NOT NULL REFERENCES users(id),
	workspace_id TEXT NOT NULL REFERENCES workspaces(id),
	board_id TEXT REFERENCES boards(id),
	label TEXT NOT NULL,
	token_hash TEXT NOT NULL UNIQUE,
	created_at TEXT NOT NULL,
	revoked_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_api_tokens_user ON api_tokens(user_id);

CREATE TABLE IF NOT EXISTS entries (
	id TEXT PRIMARY KEY,
	board_id TEXT NOT NULL REFERENCES boards(id),
	thread_id TEXT REFERENCES entries(id),
	kind TEXT NOT NULL CHECK (kind IN ('message', 'update', 'decision', 'transcript', 'alignment_alert')),
	author_user_id TEXT REFERENCES users(id),
	agent_name TEXT,
	title TEXT NOT NULL,
	body TEXT NOT NULL,
	status TEXT NOT NULL DEFAULT 'published' CHECK (status IN ('published', 'draft', 'open', 'resolved', 'deleted')),
	metadata_json TEXT NOT NULL DEFAULT '{}',
	created_at TEXT NOT NULL,
	updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_entries_board_created ON entries(board_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_entries_thread ON entries(thread_id, created_at ASC);
CREATE INDEX IF NOT EXISTS idx_entries_board_status ON entries(board_id, status, kind);

-- Standalone FTS5 index kept in sync via triggers; drafts and deleted entries are excluded.
CREATE VIRTUAL TABLE IF NOT EXISTS entries_fts USING fts5(
	entry_id UNINDEXED,
	board_id UNINDEXED,
	kind UNINDEXED,
	title,
	body,
	tokenize = 'porter unicode61'
);

CREATE TRIGGER IF NOT EXISTS trg_entries_ai
AFTER INSERT ON entries
WHEN NEW.status NOT IN ('draft', 'deleted')
BEGIN
	INSERT INTO entries_fts(entry_id, board_id, kind, title, body)
	VALUES (NEW.id, NEW.board_id, NEW.kind, NEW.title, NEW.body);
END;

CREATE TRIGGER IF NOT EXISTS trg_entries_au
AFTER UPDATE ON entries
BEGIN
	DELETE FROM entries_fts WHERE entry_id = OLD.id;
	INSERT INTO entries_fts(entry_id, board_id, kind, title, body)
	SELECT NEW.id, NEW.board_id, NEW.kind, NEW.title, NEW.body
	WHERE NEW.status NOT IN ('draft', 'deleted');
END;

CREATE TRIGGER IF NOT EXISTS trg_entries_ad
AFTER DELETE ON entries
BEGIN
	DELETE FROM entries_fts WHERE entry_id = OLD.id;
END;
