-- Migration: Add Discord message tracking columns to access_codes
ALTER TABLE access_codes ADD COLUMN discord_channel_id TEXT;
ALTER TABLE access_codes ADD COLUMN discord_message_id TEXT;
ALTER TABLE access_codes ADD COLUMN discord_deleted_at INTEGER;

CREATE INDEX IF NOT EXISTS idx_access_codes_discord_pending
  ON access_codes (discord_deleted_at, expires_at)
  WHERE discord_message_id IS NOT NULL AND discord_deleted_at IS NULL;
