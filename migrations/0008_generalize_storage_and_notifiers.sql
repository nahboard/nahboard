-- Additive migration: generalize storage roots (storage_uri) and add pluggable human-pager notifiers.
-- Preserves existing drive_url columns and data for smooth upgrades.

ALTER TABLE organizations ADD COLUMN storage_uri TEXT NOT NULL DEFAULT '';
ALTER TABLE workspaces ADD COLUMN storage_uri TEXT NOT NULL DEFAULT '';

UPDATE organizations SET storage_uri = drive_url WHERE storage_uri = '' AND drive_url != '';
UPDATE workspaces SET storage_uri = drive_url WHERE storage_uri = '' AND drive_url != '';

CREATE TABLE IF NOT EXISTS user_notifiers (
	id TEXT PRIMARY KEY,
	user_id TEXT NOT NULL REFERENCES users(id),
	kind TEXT NOT NULL CHECK (kind IN ('webhook', 'slack', 'discord', 'ntfy')),
	label TEXT NOT NULL DEFAULT '',
	target_url TEXT NOT NULL,
	secret TEXT NOT NULL DEFAULT '',
	enabled INTEGER NOT NULL DEFAULT 1,
	created_at TEXT NOT NULL,
	updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_user_notifiers_user
	ON user_notifiers(user_id, enabled, created_at DESC);
