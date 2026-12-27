-- Cloudflare D1 schema for SimpleRecorder Web one-time access codes
CREATE TABLE IF NOT EXISTS access_codes (
  id TEXT PRIMARY KEY,
  code_hash TEXT NOT NULL UNIQUE,
  code_hint TEXT NOT NULL,
  label TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  expires_at INTEGER,
  used_at INTEGER,
  revoked_at INTEGER,
  session_token_id TEXT,
  session_expires_at INTEGER,
  drive_session_uri TEXT,
  drive_filename TEXT,
  drive_mime_type TEXT,
  drive_file_size INTEGER,
  upload_completed_at INTEGER,
  drive_file_id TEXT,
  drive_web_view_link TEXT,
  used_ip_hash TEXT,
  discord_channel_id TEXT,
  discord_message_id TEXT,
  discord_deleted_at INTEGER
);

CREATE INDEX IF NOT EXISTS idx_access_codes_created_at
  ON access_codes (created_at DESC);

CREATE INDEX IF NOT EXISTS idx_access_codes_code_hash
  ON access_codes (code_hash);

CREATE INDEX IF NOT EXISTS idx_access_codes_discord_pending
  ON access_codes (discord_deleted_at, expires_at)
  WHERE discord_message_id IS NOT NULL AND discord_deleted_at IS NULL;
