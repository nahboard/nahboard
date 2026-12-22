-- Additive migration: direct human pings and iOS APNs push device registrations.
-- Preserves all existing tables and data.

CREATE TABLE IF NOT EXISTS push_devices (
	id TEXT PRIMARY KEY,
	user_id TEXT NOT NULL REFERENCES users(id),
	device_token TEXT NOT NULL UNIQUE,
	environment TEXT NOT NULL CHECK (environment IN ('sandbox', 'production')),
	bundle_id TEXT NOT NULL,
	device_name TEXT NOT NULL DEFAULT '',
	created_at TEXT NOT NULL,
	updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_push_devices_user
	ON push_devices(user_id, updated_at DESC);

CREATE TABLE IF NOT EXISTS human_pings (
	id TEXT PRIMARY KEY,
	org_id TEXT NOT NULL REFERENCES organizations(id),
	entry_id TEXT REFERENCES entries(id),
	thread_id TEXT REFERENCES entries(id),
	target_user_id TEXT NOT NULL REFERENCES users(id),
	sender_chat_id TEXT NOT NULL,
	sender_app TEXT NOT NULL DEFAULT '',
	sender_device TEXT NOT NULL DEFAULT '',
	sender_user_id TEXT REFERENCES users(id),
	location TEXT NOT NULL DEFAULT '',
	title TEXT NOT NULL,
	body TEXT NOT NULL,
	created_at TEXT NOT NULL,
	read_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_human_pings_user_created
	ON human_pings(target_user_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_human_pings_user_unread
	ON human_pings(target_user_id, read_at, created_at DESC);
