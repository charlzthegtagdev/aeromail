-- D1 blob storage replaces R2. Attachments, avatars, and raw inbound mail are
-- split into base64 chunks that fit comfortably inside D1 row and row-size limits.
CREATE TABLE IF NOT EXISTS storage_blobs (
  key TEXT PRIMARY KEY,
  content_type TEXT NOT NULL DEFAULT 'application/octet-stream',
  size_bytes INTEGER NOT NULL DEFAULT 0,
  chunk_count INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS storage_chunks (
  blob_key TEXT NOT NULL,
  seq INTEGER NOT NULL,
  data TEXT NOT NULL,
  PRIMARY KEY (blob_key, seq)
);

ALTER TABLE attachments RENAME COLUMN r2_key TO storage_key;
DROP INDEX IF EXISTS idx_attachments_r2;
CREATE INDEX IF NOT EXISTS idx_attachments_storage_key ON attachments(storage_key);

-- One Cloudflare API token powers DNS, Email Routing, and Email Sending setup.
-- The token is stored encrypted with ENCRYPTION_KEY (AES-GCM).
CREATE TABLE IF NOT EXISTS cloudflare_integration (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  token_encrypted TEXT NOT NULL,
  token_hint TEXT NOT NULL DEFAULT '',
  account_id TEXT,
  account_name TEXT,
  worker_name TEXT NOT NULL DEFAULT 'aeromail',
  token_status TEXT NOT NULL DEFAULT 'active',
  connected_by TEXT,
  connected_at TEXT NOT NULL,
  last_checked_at TEXT,
  last_error TEXT
);

ALTER TABLE domains ADD COLUMN cf_zone_id TEXT;
ALTER TABLE domains ADD COLUMN cf_account_id TEXT;
ALTER TABLE domains ADD COLUMN cf_routing_enabled INTEGER NOT NULL DEFAULT 0;
ALTER TABLE domains ADD COLUMN cf_catch_all_worker INTEGER NOT NULL DEFAULT 0;
ALTER TABLE domains ADD COLUMN cf_sending_enabled INTEGER NOT NULL DEFAULT 0;
ALTER TABLE domains ADD COLUMN cf_return_path TEXT;
ALTER TABLE domains ADD COLUMN cf_last_setup_at TEXT;
ALTER TABLE domains ADD COLUMN cf_last_error TEXT;

-- The Cloudflare Email Service is now the built-in provider. Move any legacy
-- third-party provider choice to it; capture remains the sandbox provider.
UPDATE system_settings
SET value = '"cloudflare"'
WHERE key = 'email_provider' AND value IN ('"resend"', '"postmark"', '"smtp_bridge"');
