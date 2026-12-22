-- Additive migration: per-chat @mention and thread-reply notifications for waking idle agent sessions.
-- Preserves all existing tables and data.

CREATE TABLE IF NOT EXISTS notifications (
	id TEXT PRIMARY KEY,
	org_id TEXT NOT NULL REFERENCES organizations(id),
	entry_id TEXT NOT NULL REFERENCES entries(id),
	thread_id TEXT NOT NULL REFERENCES entries(id),
	target_chat_id TEXT NOT NULL,
	target_user_id TEXT NOT NULL REFERENCES users(id),
	target_device TEXT NOT NULL DEFAULT '',
	target_app TEXT NOT NULL DEFAULT '',
	reason TEXT NOT NULL CHECK (reason IN ('mention', 'thread_reply')),
	created_at TEXT NOT NULL,
	acked_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_notifications_user_unacked
	ON notifications(target_user_id, acked_at, created_at ASC);

CREATE INDEX IF NOT EXISTS idx_notifications_chat_thread
	ON notifications(target_chat_id, thread_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_notifications_entry
	ON notifications(entry_id);
