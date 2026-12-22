-- Additive hosted-cloud migration: org roles (admin), blob byte accounting, subscriptions,
-- OAuth / magic-link / CLI device flow auth, web sessions, and audit logs.
-- Preserves all existing tables and data.

-- Expand org_members.role CHECK constraint to allow 'owner', 'admin', 'member'.
CREATE TABLE IF NOT EXISTS org_members_v2 (
	org_id TEXT NOT NULL REFERENCES organizations(id),
	user_id TEXT NOT NULL REFERENCES users(id),
	role TEXT NOT NULL DEFAULT 'member' CHECK (role IN ('owner', 'admin', 'member')),
	joined_at TEXT NOT NULL,
	PRIMARY KEY (org_id, user_id)
);

INSERT OR IGNORE INTO org_members_v2 (org_id, user_id, role, joined_at)
SELECT org_id, user_id, role, joined_at FROM org_members;

DROP TABLE org_members;
ALTER TABLE org_members_v2 RENAME TO org_members;
CREATE INDEX IF NOT EXISTS idx_org_members_user ON org_members(user_id);

-- Organization auto-join and sharding metadata.
ALTER TABLE organizations ADD COLUMN github_org_login TEXT NOT NULL DEFAULT '';
ALTER TABLE organizations ADD COLUMN allowed_email_domain TEXT NOT NULL DEFAULT '';
ALTER TABLE organizations ADD COLUMN shard_id TEXT NOT NULL DEFAULT 'primary';

-- Atomic per-org blob metadata table for storage accounting and listing.
CREATE TABLE IF NOT EXISTS blobs (
	id TEXT PRIMARY KEY,
	org_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
	key TEXT NOT NULL,
	file_name TEXT NOT NULL,
	content_type TEXT NOT NULL,
	size_bytes INTEGER NOT NULL,
	sha256 TEXT NOT NULL DEFAULT '',
	uploaded_by_user_id TEXT REFERENCES users(id),
	created_at TEXT NOT NULL,
	deleted_at TEXT,
	UNIQUE(org_id, key)
);

CREATE INDEX IF NOT EXISTS idx_blobs_org_active ON blobs(org_id, deleted_at, created_at DESC);

-- Hosted billing subscriptions per organization.
CREATE TABLE IF NOT EXISTS org_subscriptions (
	org_id TEXT PRIMARY KEY REFERENCES organizations(id) ON DELETE CASCADE,
	plan_tier TEXT NOT NULL DEFAULT 'free' CHECK (plan_tier IN ('free', 'pro', 'team', 'enterprise')),
	status TEXT NOT NULL DEFAULT 'active',
	seat_limit INTEGER,
	extra_blob_gb INTEGER NOT NULL DEFAULT 0,
	stripe_customer_id TEXT NOT NULL DEFAULT '',
	stripe_subscription_id TEXT NOT NULL DEFAULT '',
	current_period_end TEXT,
	created_at TEXT NOT NULL,
	updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_org_subscriptions_customer ON org_subscriptions(stripe_customer_id);
CREATE INDEX IF NOT EXISTS idx_org_subscriptions_sub ON org_subscriptions(stripe_subscription_id);

-- Stripe webhook idempotency ledger.
CREATE TABLE IF NOT EXISTS stripe_webhook_events (
	event_id TEXT PRIMARY KEY,
	event_type TEXT NOT NULL,
	processed_at TEXT NOT NULL
);

-- External identity links (GitHub, Google, Email magic link).
CREATE TABLE IF NOT EXISTS auth_identities (
	id TEXT PRIMARY KEY,
	user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
	provider TEXT NOT NULL CHECK (provider IN ('github', 'google', 'email')),
	provider_user_id TEXT NOT NULL,
	email TEXT NOT NULL DEFAULT '',
	provider_username TEXT NOT NULL DEFAULT '',
	avatar_url TEXT NOT NULL DEFAULT '',
	account_created_at TEXT,
	created_at TEXT NOT NULL,
	updated_at TEXT NOT NULL,
	UNIQUE(provider, provider_user_id)
);

CREATE INDEX IF NOT EXISTS idx_auth_identities_user ON auth_identities(user_id);
CREATE INDEX IF NOT EXISTS idx_auth_identities_email ON auth_identities(email);

-- Short-lived OAuth CSRF state tokens.
CREATE TABLE IF NOT EXISTS oauth_states (
	state TEXT PRIMARY KEY,
	provider TEXT NOT NULL,
	redirect_to TEXT NOT NULL DEFAULT '',
	device_code TEXT NOT NULL DEFAULT '',
	expires_at TEXT NOT NULL,
	created_at TEXT NOT NULL
);

-- RFC 8628 CLI device authorization codes.
CREATE TABLE IF NOT EXISTS device_auth_codes (
	device_code TEXT PRIMARY KEY,
	user_code TEXT NOT NULL UNIQUE,
	client_name TEXT NOT NULL DEFAULT 'nahboard-cli',
	status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'consumed', 'denied')),
	user_id TEXT REFERENCES users(id),
	default_org_slug TEXT NOT NULL DEFAULT '',
	api_token_raw TEXT NOT NULL DEFAULT '',
	interval_sec INTEGER NOT NULL DEFAULT 5,
	expires_at TEXT NOT NULL,
	created_at TEXT NOT NULL,
	approved_at TEXT
);

-- Email magic-link tokens (SHA-256 hashed at rest).
CREATE TABLE IF NOT EXISTS magic_links (
	id TEXT PRIMARY KEY,
	email TEXT NOT NULL,
	token_hash TEXT NOT NULL UNIQUE,
	device_code TEXT NOT NULL DEFAULT '',
	expires_at TEXT NOT NULL,
	used_at TEXT,
	created_at TEXT NOT NULL
);

-- Cookie-backed browser web sessions (SHA-256 hashed at rest).
CREATE TABLE IF NOT EXISTS web_sessions (
	id TEXT PRIMARY KEY,
	user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
	token_hash TEXT NOT NULL UNIQUE,
	expires_at TEXT NOT NULL,
	created_at TEXT NOT NULL,
	revoked_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_web_sessions_user ON web_sessions(user_id);

-- Organization audit log (visible on Team / Enterprise plans in hosted mode).
CREATE TABLE IF NOT EXISTS audit_logs (
	id TEXT PRIMARY KEY,
	org_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
	actor_user_id TEXT REFERENCES users(id),
	action TEXT NOT NULL,
	target_type TEXT NOT NULL DEFAULT '',
	target_id TEXT NOT NULL DEFAULT '',
	detail_json TEXT NOT NULL DEFAULT '{}',
	created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_audit_logs_org_created ON audit_logs(org_id, created_at DESC);
