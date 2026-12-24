-- AeroMail initial schema (Cloudflare D1 / SQLite)
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS roles (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  is_system INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS permissions (
  id TEXT PRIMARY KEY,
  description TEXT NOT NULL DEFAULT ''
);

CREATE TABLE IF NOT EXISTS role_permissions (
  role_id TEXT NOT NULL REFERENCES roles(id) ON DELETE CASCADE,
  permission_id TEXT NOT NULL REFERENCES permissions(id) ON DELETE CASCADE,
  PRIMARY KEY (role_id, permission_id)
);

CREATE TABLE IF NOT EXISTS domains (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'verified', 'failed', 'disabled')),
  is_primary INTEGER NOT NULL DEFAULT 0,
  catch_all INTEGER NOT NULL DEFAULT 0,
  catch_all_target TEXT,
  dkim_selector TEXT NOT NULL DEFAULT 'mail',
  dkim_public_key TEXT,
  dkim_private_key TEXT,
  spf_include TEXT,
  mx_host TEXT,
  dmarc_policy TEXT NOT NULL DEFAULT 'quarantine' CHECK (dmarc_policy IN ('none', 'quarantine', 'reject')),
  sending_policy TEXT NOT NULL DEFAULT 'allow' CHECK (sending_policy IN ('allow', 'authenticated_only', 'deny')),
  daily_send_limit INTEGER NOT NULL DEFAULT 5000,
  verified_at TEXT,
  last_checked_at TEXT,
  dns_checks TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  email TEXT NOT NULL UNIQUE,
  display_name TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  avatar_key TEXT,
  role_id TEXT NOT NULL REFERENCES roles(id) ON DELETE RESTRICT,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'suspended')),
  storage_quota_mb INTEGER NOT NULL DEFAULT 5120,
  daily_send_limit INTEGER NOT NULL DEFAULT 200,
  timezone TEXT NOT NULL DEFAULT 'UTC',
  language TEXT NOT NULL DEFAULT 'en',
  two_factor_enabled INTEGER NOT NULL DEFAULT 0,
  two_factor_secret TEXT,
  must_change_password INTEGER NOT NULL DEFAULT 0,
  preferences TEXT NOT NULL DEFAULT '{}',
  last_login_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_users_role ON users(role_id);
CREATE INDEX IF NOT EXISTS idx_users_status ON users(status);

CREATE TABLE IF NOT EXISTS admin_domain_assignments (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  domain_id TEXT NOT NULL REFERENCES domains(id) ON DELETE CASCADE,
  created_at TEXT NOT NULL,
  PRIMARY KEY (user_id, domain_id)
);

CREATE TABLE IF NOT EXISTS mailboxes (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  domain_id TEXT NOT NULL REFERENCES domains(id) ON DELETE RESTRICT,
  address TEXT NOT NULL UNIQUE,
  is_primary INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_mailboxes_user ON mailboxes(user_id);
CREATE INDEX IF NOT EXISTS idx_mailboxes_domain ON mailboxes(domain_id);

CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_hash TEXT NOT NULL UNIQUE,
  csrf_token TEXT NOT NULL,
  ip TEXT,
  user_agent TEXT,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  last_seen_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id);
CREATE INDEX IF NOT EXISTS idx_sessions_expires ON sessions(expires_at);

CREATE TABLE IF NOT EXISTS signatures (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  body_html TEXT NOT NULL DEFAULT '',
  is_default INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_signatures_user ON signatures(user_id);

CREATE TABLE IF NOT EXISTS email_threads (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  subject TEXT NOT NULL DEFAULT '',
  normalized_subject TEXT NOT NULL DEFAULT '',
  snippet TEXT NOT NULL DEFAULT '',
  last_message_at TEXT NOT NULL,
  message_count INTEGER NOT NULL DEFAULT 0,
  category TEXT NOT NULL DEFAULT 'primary',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_threads_user_last ON email_threads(user_id, last_message_at DESC);
CREATE INDEX IF NOT EXISTS idx_threads_user_subject ON email_threads(user_id, normalized_subject);

CREATE TABLE IF NOT EXISTS emails (
  id TEXT PRIMARY KEY,
  thread_id TEXT NOT NULL REFERENCES email_threads(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  mailbox_id TEXT REFERENCES mailboxes(id) ON DELETE SET NULL,
  direction TEXT NOT NULL DEFAULT 'inbound' CHECK (direction IN ('inbound', 'outbound')),
  folder TEXT NOT NULL DEFAULT 'inbox' CHECK (folder IN ('inbox', 'archive', 'sent', 'draft', 'scheduled', 'spam', 'trash')),
  from_name TEXT NOT NULL DEFAULT '',
  from_email TEXT NOT NULL DEFAULT '',
  to_json TEXT NOT NULL DEFAULT '[]',
  cc_json TEXT NOT NULL DEFAULT '[]',
  bcc_json TEXT NOT NULL DEFAULT '[]',
  reply_to_json TEXT NOT NULL DEFAULT '[]',
  subject TEXT NOT NULL DEFAULT '',
  body_html TEXT NOT NULL DEFAULT '',
  body_text TEXT NOT NULL DEFAULT '',
  snippet TEXT NOT NULL DEFAULT '',
  category TEXT NOT NULL DEFAULT 'primary',
  is_read INTEGER NOT NULL DEFAULT 0,
  is_starred INTEGER NOT NULL DEFAULT 0,
  is_important INTEGER NOT NULL DEFAULT 0,
  is_snoozed INTEGER NOT NULL DEFAULT 0,
  snooze_until TEXT,
  previous_folder TEXT,
  scheduled_at TEXT,
  sent_at TEXT,
  received_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  size_bytes INTEGER NOT NULL DEFAULT 0,
  has_attachments INTEGER NOT NULL DEFAULT 0,
  message_id TEXT,
  in_reply_to TEXT,
  references_json TEXT NOT NULL DEFAULT '[]',
  is_draft INTEGER NOT NULL DEFAULT 0,
  spam_score REAL NOT NULL DEFAULT 0,
  auth_results TEXT NOT NULL DEFAULT '',
  trashed_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_emails_user_folder ON emails(user_id, folder, category, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_emails_thread ON emails(thread_id, created_at);
CREATE INDEX IF NOT EXISTS idx_emails_user_thread ON emails(user_id, thread_id);
CREATE INDEX IF NOT EXISTS idx_emails_message_id ON emails(message_id);
CREATE INDEX IF NOT EXISTS idx_emails_scheduled ON emails(folder, scheduled_at);
CREATE INDEX IF NOT EXISTS idx_emails_snooze ON emails(is_snoozed, snooze_until);
CREATE INDEX IF NOT EXISTS idx_emails_in_reply_to ON emails(user_id, in_reply_to);

CREATE TABLE IF NOT EXISTS email_recipients (
  id TEXT PRIMARY KEY,
  email_id TEXT NOT NULL REFERENCES emails(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('to', 'cc', 'bcc')),
  name TEXT NOT NULL DEFAULT '',
  address TEXT NOT NULL,
  user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  delivery_status TEXT NOT NULL DEFAULT 'pending',
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_recipients_email ON email_recipients(email_id);
CREATE INDEX IF NOT EXISTS idx_recipients_address ON email_recipients(address);

CREATE TABLE IF NOT EXISTS attachments (
  id TEXT PRIMARY KEY,
  email_id TEXT REFERENCES emails(id) ON DELETE CASCADE,
  uploader_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  r2_key TEXT NOT NULL,
  filename TEXT NOT NULL,
  content_type TEXT NOT NULL DEFAULT 'application/octet-stream',
  size_bytes INTEGER NOT NULL DEFAULT 0,
  is_inline INTEGER NOT NULL DEFAULT 0,
  content_id TEXT,
  scan_status TEXT NOT NULL DEFAULT 'not_scanned',
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_attachments_email ON attachments(email_id);
CREATE INDEX IF NOT EXISTS idx_attachments_uploader ON attachments(uploader_id);
CREATE INDEX IF NOT EXISTS idx_attachments_r2 ON attachments(r2_key);

CREATE TABLE IF NOT EXISTS drafts (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  email_id TEXT NOT NULL UNIQUE REFERENCES emails(id) ON DELETE CASCADE,
  thread_id TEXT,
  to_json TEXT NOT NULL DEFAULT '[]',
  cc_json TEXT NOT NULL DEFAULT '[]',
  bcc_json TEXT NOT NULL DEFAULT '[]',
  subject TEXT NOT NULL DEFAULT '',
  body_html TEXT NOT NULL DEFAULT '',
  body_text TEXT NOT NULL DEFAULT '',
  attachment_ids TEXT NOT NULL DEFAULT '[]',
  in_reply_to TEXT,
  references_json TEXT NOT NULL DEFAULT '[]',
  reply_mode TEXT NOT NULL DEFAULT 'new',
  scheduled_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_drafts_user ON drafts(user_id, updated_at DESC);

CREATE TABLE IF NOT EXISTS labels (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  color TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_labels_user_name ON labels(user_id, name COLLATE NOCASE);

CREATE TABLE IF NOT EXISTS email_labels (
  email_id TEXT NOT NULL REFERENCES emails(id) ON DELETE CASCADE,
  label_id TEXT NOT NULL REFERENCES labels(id) ON DELETE CASCADE,
  PRIMARY KEY (email_id, label_id)
);

CREATE INDEX IF NOT EXISTS idx_email_labels_label ON email_labels(label_id);

CREATE TABLE IF NOT EXISTS contacts (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  display_name TEXT NOT NULL,
  email TEXT NOT NULL,
  phone TEXT NOT NULL DEFAULT '',
  company TEXT NOT NULL DEFAULT '',
  job_title TEXT NOT NULL DEFAULT '',
  notes TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_contacts_user_email ON contacts(user_id, email COLLATE NOCASE);

CREATE TABLE IF NOT EXISTS contact_groups (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  color TEXT NOT NULL DEFAULT '#1a73e8',
  created_at TEXT NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_contact_groups_user_name ON contact_groups(user_id, name COLLATE NOCASE);

CREATE TABLE IF NOT EXISTS contact_group_members (
  contact_id TEXT NOT NULL REFERENCES contacts(id) ON DELETE CASCADE,
  group_id TEXT NOT NULL REFERENCES contact_groups(id) ON DELETE CASCADE,
  PRIMARY KEY (contact_id, group_id)
);

CREATE TABLE IF NOT EXISTS filters (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name TEXT NOT NULL DEFAULT '',
  enabled INTEGER NOT NULL DEFAULT 1,
  match_field TEXT NOT NULL DEFAULT 'from' CHECK (match_field IN ('from', 'to', 'subject', 'body', 'any', 'has_attachment')),
  operator TEXT NOT NULL DEFAULT 'contains' CHECK (operator IN ('contains', 'equals', 'not_contains')),
  value TEXT NOT NULL DEFAULT '',
  actions_json TEXT NOT NULL DEFAULT '{}',
  sort_order INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_filters_user ON filters(user_id, sort_order);

CREATE TABLE IF NOT EXISTS blocked_senders (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  email TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_blocked_user_email ON blocked_senders(user_id, email COLLATE NOCASE);

CREATE TABLE IF NOT EXISTS notifications (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  type TEXT NOT NULL DEFAULT 'system',
  title TEXT NOT NULL,
  body TEXT NOT NULL DEFAULT '',
  link TEXT,
  is_read INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_notifications_user ON notifications(user_id, created_at DESC);

CREATE TABLE IF NOT EXISTS email_delivery (
  id TEXT PRIMARY KEY,
  email_id TEXT NOT NULL REFERENCES emails(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  recipient_kind TEXT NOT NULL DEFAULT 'to',
  recipient_address TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'delivered', 'deferred', 'failed', 'bounced')),
  provider TEXT NOT NULL DEFAULT 'capture',
  provider_message_id TEXT,
  attempts INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  bounce_type TEXT,
  queued_at TEXT NOT NULL,
  sent_at TEXT,
  delivered_at TEXT,
  failed_at TEXT,
  next_attempt_at TEXT,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_delivery_email ON email_delivery(email_id);
CREATE INDEX IF NOT EXISTS idx_delivery_status ON email_delivery(status, next_attempt_at);
CREATE INDEX IF NOT EXISTS idx_delivery_user ON email_delivery(user_id);

CREATE TABLE IF NOT EXISTS email_logs (
  id TEXT PRIMARY KEY,
  delivery_id TEXT REFERENCES email_delivery(id) ON DELETE SET NULL,
  email_id TEXT,
  user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  direction TEXT NOT NULL CHECK (direction IN ('inbound', 'outbound')),
  from_address TEXT NOT NULL DEFAULT '',
  to_address TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'queued',
  detail TEXT NOT NULL DEFAULT '',
  size_bytes INTEGER NOT NULL DEFAULT 0,
  provider TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_email_logs_created ON email_logs(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_email_logs_direction ON email_logs(direction, status);
CREATE INDEX IF NOT EXISTS idx_email_logs_user ON email_logs(user_id);

CREATE TABLE IF NOT EXISTS audit_logs (
  id TEXT PRIMARY KEY,
  actor_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  actor_email TEXT NOT NULL DEFAULT '',
  action TEXT NOT NULL,
  target_type TEXT NOT NULL DEFAULT '',
  target_id TEXT,
  metadata TEXT NOT NULL DEFAULT '{}',
  ip TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_audit_created ON audit_logs(created_at DESC);

CREATE TABLE IF NOT EXISTS admin_content_access (
  id TEXT PRIMARY KEY,
  admin_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  admin_email TEXT NOT NULL DEFAULT '',
  email_id TEXT NOT NULL,
  reason TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_content_access_created ON admin_content_access(created_at DESC);

CREATE TABLE IF NOT EXISTS calendar_events (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  start_at TEXT NOT NULL,
  end_at TEXT NOT NULL,
  all_day INTEGER NOT NULL DEFAULT 0,
  location TEXT NOT NULL DEFAULT '',
  color TEXT NOT NULL DEFAULT '#1a73e8',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_events_user_start ON calendar_events(user_id, start_at);

CREATE TABLE IF NOT EXISTS tasks (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  notes TEXT NOT NULL DEFAULT '',
  due_at TEXT,
  completed INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_tasks_user ON tasks(user_id, completed, created_at);

CREATE TABLE IF NOT EXISTS notes (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  title TEXT NOT NULL DEFAULT '',
  content TEXT NOT NULL DEFAULT '',
  color TEXT NOT NULL DEFAULT '#fff8c5',
  pinned INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_notes_user ON notes(user_id, pinned DESC, updated_at DESC);

CREATE TABLE IF NOT EXISTS system_settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  updated_by TEXT
);

CREATE TABLE IF NOT EXISTS system_state (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS rate_limit_hits (
  id TEXT PRIMARY KEY,
  bucket_key TEXT NOT NULL,
  route TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_rate_limit_created ON rate_limit_hits(created_at DESC);

-- Seed RBAC. Platform users have the "user" role; the other five roles are administrative.
INSERT OR IGNORE INTO roles (id, name, description, is_system, created_at) VALUES
  ('super_admin', 'Super Administrator', 'Full control of the platform, including roles and audited content access.', 1, '2026-01-01T00:00:00.000Z'),
  ('admin', 'Administrator', 'Manages users, domains, email operations, security, and system settings.', 1, '2026-01-01T00:00:00.000Z'),
  ('support_admin', 'Support Administrator', 'Helps users with account support tasks and views operational metadata.', 1, '2026-01-01T00:00:00.000Z'),
  ('domain_admin', 'Domain Administrator', 'Manages users, domains, and logs for assigned domains only.', 1, '2026-01-01T00:00:00.000Z'),
  ('read_only', 'Read-only Administrator', 'Views the admin dashboard, directory, domains, settings, and logs without changes.', 1, '2026-01-01T00:00:00.000Z'),
  ('user', 'User', 'Standard mailbox user.', 1, '2026-01-01T00:00:00.000Z');

INSERT OR IGNORE INTO permissions (id, description) VALUES
  ('dashboard.view', 'View the admin overview and system health'),
  ('users.view', 'View user directory and account metadata'),
  ('users.manage', 'Create, edit, suspend, reactivate, and reset user accounts'),
  ('users.delete', 'Permanently delete user accounts'),
  ('roles.manage', 'Manage roles and permissions'),
  ('domains.view', 'View domains and DNS configuration'),
  ('domains.manage', 'Add, verify, configure, and remove domains'),
  ('email.logs.view', 'View privacy-respecting email delivery metadata and logs'),
  ('email.content.access', 'Access message content with a mandatory audit reason'),
  ('queue.manage', 'Inspect queues and retry failed deliveries'),
  ('settings.view', 'View system settings'),
  ('settings.manage', 'Change system settings'),
  ('security.manage', 'Manage security policies and view security monitoring'),
  ('audit.view', 'View the administrative audit log');

INSERT OR IGNORE INTO role_permissions (role_id, permission_id)
  SELECT 'super_admin', id FROM permissions;

INSERT OR IGNORE INTO role_permissions (role_id, permission_id) VALUES
  ('admin', 'dashboard.view'), ('admin', 'users.view'), ('admin', 'users.manage'), ('admin', 'users.delete'),
  ('admin', 'domains.view'), ('admin', 'domains.manage'), ('admin', 'email.logs.view'), ('admin', 'queue.manage'),
  ('admin', 'settings.view'), ('admin', 'settings.manage'), ('admin', 'security.manage'), ('admin', 'audit.view'),
  ('support_admin', 'dashboard.view'), ('support_admin', 'users.view'), ('support_admin', 'users.manage'),
  ('support_admin', 'domains.view'), ('support_admin', 'email.logs.view'), ('support_admin', 'queue.manage'), ('support_admin', 'audit.view'),
  ('domain_admin', 'dashboard.view'), ('domain_admin', 'users.view'), ('domain_admin', 'users.manage'),
  ('domain_admin', 'domains.view'), ('domain_admin', 'domains.manage'), ('domain_admin', 'email.logs.view'), ('domain_admin', 'audit.view'),
  ('read_only', 'dashboard.view'), ('read_only', 'users.view'), ('read_only', 'domains.view'),
  ('read_only', 'email.logs.view'), ('read_only', 'settings.view'), ('read_only', 'audit.view');
