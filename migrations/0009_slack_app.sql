-- Two-way org Slack App bridge for human blocker pings (group DM or channel threads).

CREATE TABLE IF NOT EXISTS org_slack_apps (
  org_id TEXT PRIMARY KEY REFERENCES organizations(id) ON DELETE CASCADE,
  enabled INTEGER NOT NULL DEFAULT 1,
  bot_token TEXT NOT NULL,
  signing_secret TEXT NOT NULL,
  team_id TEXT NOT NULL DEFAULT '',
  bot_user_id TEXT NOT NULL DEFAULT '',
  channel_id TEXT NOT NULL DEFAULT '',
  group_dm_user_ids TEXT NOT NULL DEFAULT '[]',
  user_map_json TEXT NOT NULL DEFAULT '{}',
  ignore_prefix TEXT NOT NULL DEFAULT '//',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS ping_slack_threads (
  ping_id TEXT PRIMARY KEY REFERENCES human_pings(id) ON DELETE CASCADE,
  org_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  slack_channel_id TEXT NOT NULL,
  slack_thread_ts TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_ping_slack_threads_channel_ts
  ON ping_slack_threads (slack_channel_id, slack_thread_ts);

CREATE INDEX IF NOT EXISTS idx_org_slack_apps_team
  ON org_slack_apps (team_id, enabled);
