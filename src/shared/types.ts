// Shared contracts used by the Worker API and the React client.

export type RoleId = 'super_admin' | 'admin' | 'support_admin' | 'domain_admin' | 'read_only' | 'user';
export type ThemeMode = 'light' | 'dark' | 'system';
export type Density = 'default' | 'compact' | 'comfortable';
export type MailFolder = 'inbox' | 'archive' | 'sent' | 'draft' | 'scheduled' | 'spam' | 'trash';
export type MailboxView =
  | 'inbox'
  | 'starred'
  | 'snoozed'
  | 'sent'
  | 'drafts'
  | 'important'
  | 'scheduled'
  | 'all'
  | 'spam'
  | 'trash'
  | 'label'
  | 'search'
  | 'archive';
export type InboxCategory = 'primary' | 'promotions' | 'social' | 'updates' | 'forums';
export type RightApp = 'calendar' | 'contacts' | 'tasks' | 'notes';

export interface InboxCategoryMeta {
  id: InboxCategory;
  label: string;
  description: string;
  color: string;
}

export const INBOX_CATEGORIES: InboxCategoryMeta[] = [
  { id: 'primary', label: 'Primary', description: 'People and conversations that matter most', color: '#0b57d0' },
  { id: 'promotions', label: 'Promotions', description: 'Deals, offers, and marketing updates', color: '#188038' },
  { id: 'social', label: 'Social', description: 'Networks, communities, and social updates', color: '#1a73e8' },
  { id: 'updates', label: 'Updates', description: 'Security alerts, receipts, and notifications', color: '#e8710a' },
  { id: 'forums', label: 'Forums', description: 'Mailing lists and group discussions', color: '#7c4dff' },
];

export const RIGHT_APP_META: { id: RightApp; label: string; description: string }[] = [
  { id: 'calendar', label: 'Calendar', description: 'Schedule and view events' },
  { id: 'contacts', label: 'Contacts', description: 'People, groups, and address book' },
  { id: 'tasks', label: 'Tasks', description: 'Personal to-do list' },
  { id: 'notes', label: 'Notes', description: 'Quick private notes' },
];

export const LABEL_COLORS: string[] = [
  '#1a73e8', '#188038', '#e37400', '#d93025', '#a142f4', '#0b8043', '#00acc1', '#795548', '#5f6368',
];

export const ACCENT_COLORS: { id: string; label: string; value: string }[] = [
  { id: 'blue', label: 'Aero blue', value: '#0b57d0' },
  { id: 'teal', label: 'Teal', value: '#00796b' },
  { id: 'violet', label: 'Violet', value: '#6a3fc4' },
  { id: 'rose', label: 'Rose', value: '#c2185b' },
  { id: 'amber', label: 'Amber', value: '#b06000' },
  { id: 'green', label: 'Forest', value: '#1b6e3a' },
];

export const BACKGROUND_THEMES: { id: string; label: string; light: string; dark: string }[] = [
  { id: 'default', label: 'Default', light: '#f6f8fc', dark: '#131314' },
  { id: 'sky', label: 'Soft sky', light: '#eef5ff', dark: '#111a24' },
  { id: 'mint', label: 'Mint', light: '#eef8f3', dark: '#101c17' },
  { id: 'sand', label: 'Warm sand', light: '#faf5ec', dark: '#1c1812' },
  { id: 'lavender', label: 'Lavender', light: '#f4f0fb', dark: '#181422' },
];

export const LANGUAGE_OPTIONS: { id: string; label: string }[] = [
  { id: 'en', label: 'English' },
  { id: 'de', label: 'Deutsch' },
  { id: 'es', label: 'Español' },
  { id: 'fr', label: 'Français' },
  { id: 'hi', label: 'हिन्दी' },
  { id: 'pt', label: 'Português' },
];

export interface UserPreferences {
  theme: ThemeMode;
  accent: string;
  background: string;
  density: Density;
  language: string;
  inbox_categories: InboxCategory[];
  right_sidebar_apps: RightApp[];
  notifications: {
    desktop: boolean;
    new_mail: boolean;
  };
  signature_id: string | null;
  show_images: 'ask' | 'always';
  conversation_view: boolean;
}

export const DEFAULT_PREFERENCES: UserPreferences = {
  theme: 'light',
  accent: 'blue',
  background: 'default',
  density: 'default',
  language: 'en',
  inbox_categories: ['primary', 'promotions', 'social', 'updates'],
  right_sidebar_apps: ['calendar', 'contacts', 'tasks', 'notes'],
  notifications: { desktop: true, new_mail: true },
  signature_id: null,
  show_images: 'ask',
  conversation_view: true,
};

export interface DemoAccount {
  label: string;
  email: string;
  password: string;
  role: RoleId;
}

export interface PublicConfig {
  platform_name: string;
  tagline: string;
  logo_url: string | null;
  default_theme: ThemeMode;
  default_accent: string;
  allow_registration: boolean;
  needs_setup: boolean;
  maintenance_mode: boolean;
  maintenance_message: string;
  turnstile_enabled: boolean;
  turnstile_site_key: string | null;
  max_attachment_mb: number;
  max_recipients: number;
  demo_mode: boolean;
  demo_accounts: DemoAccount[];
  version: string;
}

export interface Mailbox {
  id: string;
  address: string;
  domain_id: string;
  domain_name: string;
  is_primary: boolean;
}

export interface AuthUser {
  id: string;
  email: string;
  display_name: string;
  avatar_url: string | null;
  role: RoleId;
  role_name: string;
  permissions: string[];
  status: 'active' | 'suspended';
  two_factor_enabled: boolean;
  must_change_password: boolean;
  storage_quota_mb: number;
  daily_send_limit: number;
  timezone: string;
  language: string;
  preferences: UserPreferences;
  mailboxes: Mailbox[];
  created_at: string;
}

export interface ApiErrorBody {
  error: string;
  code?: string;
  details?: unknown;
}

export interface Address {
  name: string;
  email: string;
}

export interface AttachmentInfo {
  id: string;
  email_id: string | null;
  filename: string;
  content_type: string;
  size_bytes: number;
  is_inline: boolean;
  content_id: string | null;
  scan_status: string;
}

export interface Label {
  id: string;
  name: string;
  color: string | null;
  unread_count?: number;
  total_count?: number;
}

export interface MailCounts {
  inbox: number;
  spam: number;
  starred: number;
  snoozed: number;
  sent: number;
  drafts: number;
  important: number;
  scheduled: number;
  all: number;
  trash: number;
  categories: Record<string, number>;
  labels: Record<string, number>;
  folder_totals: {
    inbox: number;
    spam: number;
    starred: number;
    snoozed: number;
    sent: number;
    drafts: number;
    important: number;
    scheduled: number;
    all: number;
    trash: number;
  };
}

export interface ThreadRow {
  id: string;
  thread_id: string;
  email_id: string;
  subject: string;
  snippet: string;
  category: InboxCategory | string;
  from_name: string;
  from_email: string;
  to: Address[];
  cc: Address[];
  date: string;
  is_read: boolean;
  is_starred: boolean;
  is_important: boolean;
  is_snoozed: boolean;
  snooze_until: string | null;
  has_attachments: boolean;
  attachment_count: number;
  message_count: number;
  unread_count: number;
  label_ids: string[];
  folder: MailFolder;
  is_draft: boolean;
  is_outbound: boolean;
  scheduled_at: string | null;
}

export interface ThreadListResponse {
  rows: ThreadRow[];
  total: number;
  page: number;
  limit: number;
  total_pages: number;
  view: string;
  category?: string;
  label_id?: string;
  q?: string;
}

export interface EmailFull {
  id: string;
  thread_id: string;
  folder: MailFolder;
  direction: 'inbound' | 'outbound';
  from_name: string;
  from_email: string;
  to: Address[];
  cc: Address[];
  bcc: Address[];
  reply_to: Address[];
  subject: string;
  body_html: string;
  body_text: string;
  snippet: string;
  category: string;
  is_read: boolean;
  is_starred: boolean;
  is_important: boolean;
  is_snoozed: boolean;
  snooze_until: string | null;
  scheduled_at: string | null;
  sent_at: string | null;
  received_at: string | null;
  created_at: string;
  updated_at: string;
  size_bytes: number;
  has_attachments: boolean;
  message_id: string | null;
  in_reply_to: string | null;
  references: string[];
  is_draft: boolean;
  attachments: AttachmentInfo[];
}

export interface ThreadDetail {
  id: string;
  subject: string;
  normalized_subject: string;
  snippet: string;
  category: string;
  created_at: string;
  updated_at: string;
  messages: EmailFull[];
  label_ids: string[];
  labels: Label[];
  is_starred: boolean;
  is_important: boolean;
  is_snoozed: boolean;
  snooze_until: string | null;
  is_read: boolean;
  has_attachments: boolean;
  folder: MailFolder;
  participant_names: string[];
}

export interface NewsItem {
  id: string;
  title: string;
  date: string;
  body: string;
  tag: string;
}

export const NEWS_FEED: NewsItem[] = [
  {
    id: 'n1',
    title: 'Welcome to AeroMail 1.0',
    date: '2026-12-18',
    body: 'A complete, self-hosted email workspace with labels, filters, contacts, and administrative controls.',
    tag: 'Release',
  },
  {
    id: 'n2',
    title: 'Privacy-first admin logs',
    date: '2026-12-18',
    body: 'Administrators see delivery metadata only. Message content requires the Super Administrator role, a written reason, and an audit record.',
    tag: 'Security',
  },
  {
    id: 'n3',
    title: 'DKIM, SPF, and DMARC checks',
    date: '2026-12-18',
    body: 'Connect a Cloudflare API token and AeroMail sets MX, SPF, DKIM, DMARC, Email Routing, and Email Sending for each domain.',
    tag: 'Deliverability',
  },
  {
    id: 'n4',
    title: 'Free on Cloudflare',
    date: '2026-12-18',
    body: 'Attachments, avatars, and inbound mail are stored in D1. No R2 bucket is needed, and mailboxes and domains are unlimited.',
    tag: 'Platform',
  },
];

// ---------- User settings ----------

export interface Signature {
  id: string;
  name: string;
  body_html: string;
  is_default: boolean;
  created_at: string;
  updated_at: string;
}

export type FilterField = 'from' | 'to' | 'subject' | 'body' | 'any' | 'has_attachment';
export type FilterOperator = 'contains' | 'equals' | 'not_contains';
export interface FilterActions {
  label_ids?: string[];
  archive?: boolean;
  mark_read?: boolean;
  star?: boolean;
  important?: boolean;
  trash?: boolean;
  spam?: boolean;
  forward?: string | null;
}
export interface MailFilter {
  id: string;
  name: string;
  enabled: boolean;
  match_field: FilterField;
  operator: FilterOperator;
  value: string;
  actions: FilterActions;
  sort_order: number;
  created_at: string;
  updated_at: string;
}

export interface BlockedSender {
  id: string;
  email: string;
  created_at: string;
}

export interface StorageInfo {
  used_bytes: number;
  quota_bytes: number;
  attachment_count: number;
  percent: number;
}

export interface UserSettingsResponse {
  preferences: UserPreferences;
  signatures: Signature[];
  blocked_senders: BlockedSender[];
  filters: MailFilter[];
  forwarding: { enabled: boolean; email: string; keep_copy: boolean };
  storage: StorageInfo;
  labels: Label[];
  mailboxes: Mailbox[];
}

export interface SessionInfo {
  id: string;
  ip: string;
  user_agent: string;
  created_at: string;
  last_seen_at: string;
  expires_at: string;
  current: boolean;
}

// ---------- Contacts ----------

export interface ContactGroup {
  id: string;
  name: string;
  color: string;
  created_at: string;
  member_count?: number;
}

export interface Contact {
  id: string;
  display_name: string;
  email: string;
  phone: string;
  company: string;
  job_title: string;
  notes: string;
  group_ids: string[];
  groups?: ContactGroup[];
  created_at: string;
  updated_at: string;
}

// ---------- Side apps ----------

export interface CalendarEvent {
  id: string;
  title: string;
  description: string;
  start_at: string;
  end_at: string;
  all_day: boolean;
  location: string;
  color: string;
  created_at: string;
  updated_at: string;
}

export interface TaskItem {
  id: string;
  title: string;
  notes: string;
  due_at: string | null;
  completed: boolean;
  created_at: string;
  updated_at: string;
}

export interface NoteItem {
  id: string;
  title: string;
  content: string;
  color: string;
  pinned: boolean;
  created_at: string;
  updated_at: string;
}

// ---------- Admin ----------

export type AdminSection =
  | 'home'
  | 'users'
  | 'domains'
  | 'email'
  | 'security'
  | 'roles'
  | 'settings'
  | 'audit';

export interface HealthComponent {
  name: string;
  status: 'operational' | 'degraded' | 'down';
  detail: string;
}

export interface OverviewMetric {
  total_users: number;
  active_users: number;
  suspended_users: number;
  admin_users: number;
  total_emails: number;
  incoming_emails: number;
  outgoing_emails: number;
  storage_used_bytes: number;
  attachment_used_bytes: number;
  attachment_count: number;
  queued_jobs: number;
  failed_deliveries: number;
  delivered_deliveries: number;
  bounced_deliveries: number;
  spam_messages: number;
  spam_ratio: number;
  domains_total: number;
  domains_verified: number;
  rate_limit_hits_24h: number;
}

export interface AdminOverviewResponse {
  metrics: OverviewMetric;
  delivery_stats: Record<string, number>;
  health: HealthComponent[];
  queue: QueueStatus;
  recent_activity: AuditLogRow[];
  scope: { domain_admin: boolean; domain_ids: string[] };
}

export interface QueueStatus {
  queued: number;
  deferred: number;
  failed: number;
  delivered_24h: number;
  failed_24h: number;
  scheduled_due: number;
  scheduled_pending: number;
  last_processed_at: string | null;
  last_cron_at: string | null;
  consumer: string;
  dead_letter_queue: string | null;
}

export interface AdminUserRow {
  id: string;
  email: string;
  display_name: string;
  avatar_url: string | null;
  role: RoleId;
  role_name: string;
  status: 'active' | 'suspended';
  storage_quota_mb: number;
  storage_used_bytes: number;
  daily_send_limit: number;
  two_factor_enabled: boolean;
  must_change_password: boolean;
  last_login_at: string | null;
  created_at: string;
  domains: { id: string; name: string; is_primary: boolean }[];
  assigned_domain_ids: string[];
  sent_today: number;
}

export interface AdminUsersResponse {
  users: AdminUserRow[];
  total: number;
  page: number;
  limit: number;
  total_pages: number;
  available_roles: { id: RoleId; name: string }[];
  all_domains: { id: string; name: string; status: string }[];
}

export interface DnsCheck {
  key: 'mx' | 'spf' | 'dkim' | 'dmarc';
  label: string;
  status: 'pass' | 'fail' | 'pending';
  found: string;
  expected: string;
  detail?: string;
}

export interface DnsRecord {
  key: 'mx' | 'spf' | 'dkim' | 'dmarc';
  type: 'MX' | 'TXT';
  host: string;
  name: string;
  value: string;
  ttl: string;
  priority?: number;
  status: 'pass' | 'fail' | 'pending';
  found?: string;
}

export interface AdminDomainRow {
  id: string;
  name: string;
  status: 'pending' | 'verified' | 'failed' | 'disabled';
  is_primary: boolean;
  catch_all: boolean;
  catch_all_target: string | null;
  dkim_selector: string;
  dmarc_policy: 'none' | 'quarantine' | 'reject';
  sending_policy: 'allow' | 'authenticated_only' | 'deny';
  daily_send_limit: number;
  spf_include: string;
  mx_host: string;
  verified_at: string | null;
  last_checked_at: string | null;
  created_at: string;
  mailbox_count: number;
  dkim_public_key: string | null;
  dns_checks: Record<string, { status: 'pass' | 'fail' | 'pending'; found?: string; detail?: string }>;
  dns_records: DnsRecord[];
  cloudflare: CloudflareDomainInfo | null;
}

export interface CloudflareDomainInfo {
  zone_id: string | null;
  account_id: string | null;
  routing_enabled: boolean;
  catch_all_worker: boolean;
  sending_enabled: boolean;
  return_path: string | null;
  last_setup_at: string | null;
  last_error: string | null;
}

export interface CloudflareZoneInfo {
  id: string;
  name: string;
  status: string;
  account_id: string;
  account_name: string;
}

export interface CloudflareStep {
  key: string;
  label: string;
  ok: boolean;
  detail: string;
}

export interface CloudflareDomainStatus {
  id: string;
  name: string;
  status: 'pending' | 'verified' | 'failed' | 'disabled';
  cf_zone_id: string | null;
  cf_account_id: string | null;
  cf_routing_enabled: boolean;
  cf_catch_all_worker: boolean;
  cf_sending_enabled: boolean;
  cf_return_path: string | null;
  cf_last_setup_at: string | null;
  cf_last_error: string | null;
  dns_checks: Record<string, { status: 'pass' | 'fail' | 'pending'; found?: string; detail?: string }>;
  mailbox_count: number;
}

export interface CloudflareStatusResponse {
  configured: boolean;
  token_hint: string;
  account_id: string | null;
  account_name: string | null;
  worker_name: string;
  worker_default: string;
  token_status: string;
  connected_at: string | null;
  connected_by: string | null;
  last_checked_at: string | null;
  last_error: string | null;
  zones: CloudflareZoneInfo[];
  zones_error: string | null;
  domains: CloudflareDomainStatus[];
}

export interface CloudflareDomainSetupResponse {
  domain: AdminDomainRow;
  created?: boolean;
  steps: CloudflareStep[];
  verified: boolean;
  worker_name: string;
}

export interface AdminEmailLogRow {
  id: string;
  delivery_id: string | null;
  email_id: string | null;
  direction: 'inbound' | 'outbound';
  from_address: string;
  to_address: string;
  status: string;
  detail: string;
  size_bytes: number;
  provider: string;
  created_at: string;
  updated_at: string;
  attempts?: number;
  bounce_type?: string | null;
  recipient_kind?: string | null;
}

export interface AdminEmailLogsResponse {
  logs: AdminEmailLogRow[];
  total: number;
  page: number;
  limit: number;
  total_pages: number;
  stats: {
    incoming: number;
    outgoing: number;
    delivered: number;
    failed: number;
    bounced: number;
    queued: number;
    spam: number;
    by_status: Record<string, number>;
    by_day: { day: string; incoming: number; outgoing: number }[];
  };
}

export interface QueueJobRow {
  id: string;
  email_id: string;
  recipient_address: string;
  recipient_kind: string;
  status: string;
  provider: string;
  attempts: number;
  last_error: string | null;
  bounce_type: string | null;
  queued_at: string;
  next_attempt_at: string | null;
  updated_at: string;
  from_address: string;
  owner_email: string;
}

export interface AdminQueueResponse {
  queue: QueueStatus;
  jobs: QueueJobRow[];
  recent_events: AuditLogRow[];
}

export interface AuditLogRow {
  id: string;
  actor_email: string;
  action: string;
  target_type: string;
  target_id: string | null;
  metadata: Record<string, unknown>;
  ip: string;
  created_at: string;
}

export interface AdminAuditResponse {
  logs: AuditLogRow[];
  total: number;
  page: number;
  limit: number;
  total_pages: number;
  actions: string[];
}

export interface AdminSecurityResponse {
  spam: {
    total_spam: number;
    reported_last_30d: number;
    inbound_last_30d: number;
    spam_ratio: number;
    top_sender_domains: { domain: string; count: number }[];
  };
  rate_limits: {
    hits_24h: number;
    hits_7d: number;
    recent: { id: string; bucket_key: string; route: string; created_at: string }[];
  };
  content_access: {
    id: string;
    admin_email: string;
    email_id: string;
    reason: string;
    created_at: string;
  }[];
  recent_audit: AuditLogRow[];
}

export interface AdminRoleRow {
  id: RoleId;
  name: string;
  description: string;
  is_system: boolean;
  permissions: string[];
  user_count: number;
  editable: boolean;
}

export interface AdminRolesResponse {
  roles: AdminRoleRow[];
  permissions: { id: string; description: string }[];
}

export interface ProviderStatus {
  name: string;
  configured: boolean;
  detail: string;
  env_vars: string[];
}

export interface AdminSettingsResponse {
  settings: SystemSettings;
  providers: ProviderStatus[];
  runtime: {
    demo_mode: boolean;
    mail_hostname: string;
    app_url: string;
    version: string;
    turnstile_secret_set: boolean;
    inbound_webhook_secret_set: boolean;
    malware_scan_configured: boolean;
    cloudflare_access_configured: boolean;
    queue_name: string;
    bindings: { d1: boolean; kv: boolean; durable_objects: boolean; queues: boolean };
  };
}

export interface SystemSettings {
  platform_name: string;
  tagline: string;
  logo_url: string;
  default_theme: ThemeMode;
  default_accent: string;
  allow_registration: boolean;
  default_role: RoleId;
  max_attachment_mb: number;
  max_recipients: number;
  default_storage_quota_mb: number;
  default_daily_send_limit: number;
  maintenance_mode: boolean;
  maintenance_message: string;
  session_ttl_hours: number;
  password_min_length: number;
  max_login_attempts: number;
  turnstile_enabled: boolean;
  email_provider: 'cloudflare' | 'capture';
  provider_from_name: string;
  mx_host: string;
  spf_include: string;
  spam_threshold: number;
  api_base_url: string;
  footer_text: string;
}

export interface AdminUserCreateInput {
  display_name: string;
  email: string;
  password?: string;
  role_id: RoleId;
  storage_quota_mb: number;
  daily_send_limit: number;
  domain_ids?: string[];
}

export interface AdminUserUpdateInput {
  display_name?: string;
  role_id?: RoleId;
  status?: 'active' | 'suspended';
  storage_quota_mb?: number;
  daily_send_limit?: number;
  domain_id?: string;
  assigned_domain_ids?: string[];
}

export interface ComposePayload {
  draft_id?: string | null;
  from_mailbox_id?: string;
  to: Address[];
  cc: Address[];
  bcc: Address[];
  subject: string;
  body_html: string;
  body_text?: string;
  attachment_ids?: string[];
  thread_id?: string | null;
  in_reply_to?: string | null;
  references?: string[];
  reply_mode?: 'new' | 'reply' | 'reply_all' | 'forward';
  scheduled_at?: string | null;
}

export interface BulkActionPayload {
  thread_ids?: string[];
  email_ids?: string[];
  action:
    | 'archive'
    | 'trash'
    | 'spam'
    | 'not_spam'
    | 'delete_forever'
    | 'read'
    | 'unread'
    | 'star'
    | 'unstar'
    | 'important'
    | 'not_important'
    | 'snooze'
    | 'unsnooze'
    | 'label'
    | 'move';
  label_ids?: string[];
  label_mode?: 'add' | 'remove';
  until?: string | null;
  folder?: 'inbox' | 'archive' | 'spam' | 'trash';
}

export interface BulkActionResponse {
  ok: true;
  affected: number;
  deleted: number;
}
