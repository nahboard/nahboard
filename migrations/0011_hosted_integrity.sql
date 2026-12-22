-- Keep upgrade paths from 0010 intact. Older OAuth rows did not record verification.
ALTER TABLE auth_identities ADD COLUMN email_verified INTEGER NOT NULL DEFAULT 0;
UPDATE auth_identities SET email_verified = 1 WHERE provider = 'email';
CREATE INDEX idx_org_github_login ON organizations(LOWER(github_org_login));
CREATE INDEX idx_org_email_domain ON organizations(LOWER(allowed_email_domain));
CREATE INDEX idx_org_members_owners ON org_members(user_id, role, org_id);
CREATE INDEX idx_magic_links_email_time ON magic_links(email, created_at);
ALTER TABLE device_auth_codes ADD COLUMN last_poll_ms INTEGER NOT NULL DEFAULT 0;
CREATE INDEX idx_device_expiry ON device_auth_codes(expires_at);
CREATE INDEX idx_oauth_expiry ON oauth_states(expires_at);
CREATE INDEX idx_magic_expiry ON magic_links(expires_at);

-- An approved code in the old flow could hold an unclaimed plaintext credential.
UPDATE device_auth_codes SET status = 'denied', api_token_raw = '' WHERE status IN ('pending', 'approved');

CREATE TABLE notification_polls (
    user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    last_ms INTEGER NOT NULL,
    interval_sec INTEGER NOT NULL
);

ALTER TABLE org_subscriptions ADD COLUMN stripe_event_created INTEGER NOT NULL DEFAULT 0;
CREATE UNIQUE INDEX idx_stripe_subscription_owner ON org_subscriptions(stripe_subscription_id) WHERE stripe_subscription_id != '';
CREATE UNIQUE INDEX idx_stripe_customer_owner ON org_subscriptions(stripe_customer_id) WHERE stripe_customer_id != '';

-- Keep the original owner reference valid when a co-owner takes over.
CREATE TRIGGER org_owner_after_demote AFTER UPDATE OF role ON org_members
WHEN OLD.role = 'owner' AND NEW.role != 'owner'
BEGIN
    UPDATE organizations SET owner_user_id = (SELECT user_id FROM org_members WHERE org_id = OLD.org_id AND role = 'owner' ORDER BY joined_at LIMIT 1)
    WHERE id = OLD.org_id AND owner_user_id = OLD.user_id;
END;
CREATE TRIGGER org_owner_after_remove AFTER DELETE ON org_members
WHEN OLD.role = 'owner'
BEGIN
    UPDATE organizations SET owner_user_id = (SELECT user_id FROM org_members WHERE org_id = OLD.org_id AND role = 'owner' ORDER BY joined_at LIMIT 1)
    WHERE id = OLD.org_id AND owner_user_id = OLD.user_id;
END;

-- Publish immutable object versions only after storage has acknowledged the write.
ALTER TABLE blobs ADD COLUMN object_key TEXT;
ALTER TABLE blobs ADD COLUMN signed_until INTEGER NOT NULL DEFAULT 0;
CREATE TABLE blob_uploads (
    org_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    key TEXT NOT NULL,
    object_key TEXT NOT NULL UNIQUE,
    user_id TEXT NOT NULL REFERENCES users(id),
    size_bytes INTEGER NOT NULL CHECK(size_bytes >= 0),
    name TEXT NOT NULL,
    content_type TEXT NOT NULL,
    signed_until INTEGER NOT NULL,
    expires_ms INTEGER NOT NULL,
    PRIMARY KEY(org_id,key)
);
CREATE INDEX idx_blob_expiry ON blob_uploads(org_id,expires_ms);
CREATE TABLE blob_gc (
    object_key TEXT PRIMARY KEY,
    org_id TEXT NOT NULL,
    after_ms INTEGER NOT NULL
);
CREATE INDEX idx_blob_gc ON blob_gc(org_id,after_ms);

ALTER TABLE org_subscriptions ADD COLUMN checkout_ref TEXT NOT NULL DEFAULT '';

-- Removal invalidates old scoped credentials and stops subsequent automatic re-enrollment.
CREATE TABLE org_departures (
    org_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    removed_at TEXT NOT NULL,
    PRIMARY KEY(org_id,user_id)
);
CREATE TRIGGER org_member_departure AFTER DELETE ON org_members
BEGIN
    UPDATE api_tokens SET revoked_at=strftime('%Y-%m-%dT%H:%M:%fZ','now')
    WHERE org_id=OLD.org_id AND user_id=OLD.user_id AND revoked_at IS NULL;
    INSERT OR REPLACE INTO org_departures(org_id,user_id,removed_at)
    VALUES(OLD.org_id,OLD.user_id,strftime('%Y-%m-%dT%H:%M:%fZ','now'));
END;
CREATE TRIGGER org_member_return AFTER INSERT ON org_members
BEGIN
    DELETE FROM org_departures WHERE org_id=NEW.org_id AND user_id=NEW.user_id;
END;
