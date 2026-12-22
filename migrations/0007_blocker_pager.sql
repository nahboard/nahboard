-- Additive migration: blocker-only human pager with isolated reply threads, resolve lifecycle, and agent wakeups.
-- Preserves all existing tables and data.

ALTER TABLE human_pings ADD COLUMN status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'resolved'));
ALTER TABLE human_pings ADD COLUMN resolved_at TEXT;
ALTER TABLE human_pings ADD COLUMN ref_entry_id TEXT REFERENCES entries(id);
ALTER TABLE human_pings ADD COLUMN ref_chat_id TEXT NOT NULL DEFAULT '';

CREATE INDEX IF NOT EXISTS idx_human_pings_target_status
	ON human_pings(target_user_id, status, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_human_pings_sender_status
	ON human_pings(sender_user_id, status, created_at DESC);

CREATE TABLE IF NOT EXISTS human_ping_messages (
	id TEXT PRIMARY KEY,
	ping_id TEXT NOT NULL REFERENCES human_pings(id),
	author_user_id TEXT REFERENCES users(id),
	sender_chat_id TEXT NOT NULL,
	sender_app TEXT NOT NULL DEFAULT '',
	sender_device TEXT NOT NULL DEFAULT '',
	body TEXT NOT NULL,
	created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_human_ping_messages_ping
	ON human_ping_messages(ping_id, created_at ASC);

CREATE TABLE IF NOT EXISTS ping_wakeups (
	id TEXT PRIMARY KEY,
	org_id TEXT NOT NULL REFERENCES organizations(id),
	ping_id TEXT NOT NULL REFERENCES human_pings(id),
	message_id TEXT NOT NULL REFERENCES human_ping_messages(id),
	target_chat_id TEXT NOT NULL,
	target_user_id TEXT NOT NULL REFERENCES users(id),
	target_device TEXT NOT NULL DEFAULT '',
	target_app TEXT NOT NULL DEFAULT '',
	created_at TEXT NOT NULL,
	acked_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_ping_wakeups_user_unacked
	ON ping_wakeups(target_user_id, acked_at, created_at ASC);
