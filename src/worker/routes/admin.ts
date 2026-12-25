import { Hono } from 'hono';
import { z } from 'zod';
import type { AppEnv, Bindings } from '../env';
import { APP_VERSION } from '../env';
import type {
  AdminAuditResponse,
  AdminDomainRow,
  AdminEmailLogRow,
  AdminEmailLogsResponse,
  AdminOverviewResponse,
  AdminQueueResponse,
  AdminRoleRow,
  AdminRolesResponse,
  AdminSecurityResponse,
  AdminSettingsResponse,
  AdminUserRow,
  AdminUsersResponse,
  AuditLogRow,
  CloudflareDomainSetupResponse,
  DnsRecord,
  HealthComponent,
  OverviewMetric,
  ProviderStatus,
  QueueJobRow,
  QueueStatus,
  RoleId,
  SystemSettings,
} from '../../shared/types';
import {
  assertDomainInScope,
  requireAdmin,
  type AdminScope,
} from '../lib/auth';
import { escapeLike, fail, parseBody, safeJsonParse, writeAudit } from '../lib/http';
import {
  bytesToBase64,
  encryptSecret,
  generateTemporaryPassword,
  hashPassword,
  newId,
  nowIso,
} from '../lib/crypto';
import { loadSettings, saveSettings } from '../lib/settings';
import { deleteBlobs, storageHealthy } from '../lib/storage';
import { getCloudflareAuth, getCloudflareIntegration, setupCloudflareDomain } from '../lib/cloudflare';
import { domainOf, isValidDomain, isValidEmail, localPartOf } from '../../shared/text';

// Local alias so we do not need to edit the shared contract file.
type AdminScopeResponse = AdminOverviewResponse['scope'];

const ROLE_IDS = ['super_admin', 'admin', 'support_admin', 'domain_admin', 'read_only', 'user'] as const;
const roleIdSchema = z.enum(ROLE_IDS);
const ALL_ROLES: RoleId[] = [...ROLE_IDS];
const ADMIN_ROLE_ORDER: RoleId[] = ['super_admin', 'admin', 'support_admin', 'domain_admin', 'read_only', 'user'];

const SYSTEM_STATE_KEYS = ['queue_last_processed_at', 'cron_last_run'];
const PROVIDER_NAMES = ['cloudflare', 'capture'] as const;

// ---------- Small general helpers ----------

function num(value: unknown): number {
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
}

function placeholders(count: number): string {
  return Array.from({ length: count }, () => '?').join(', ');
}

function hoursAgoIso(hours: number): string {
  return new Date(Date.now() - hours * 3_600_000).toISOString();
}

function daysAgoIso(days: number): string {
  return new Date(Date.now() - days * 86_400_000).toISOString();
}

function startOfTodayUtcIso(): string {
  return `${new Date().toISOString().slice(0, 10)}T00:00:00.000Z`;
}

function likeParam(value: string): string {
  return `%${escapeLike(value.toLowerCase())}%`;
}

function parsePagination(pageRaw: string | undefined, limitRaw: string | undefined, defaultLimit = 20, maxLimit = 100) {
  const page = Math.max(1, Math.floor(num(pageRaw) || 1));
  const limit = Math.min(maxLimit, Math.max(1, Math.floor(num(limitRaw) || defaultLimit)));
  return { page, limit, offset: (page - 1) * limit };
}

function totalPages(total: number, limit: number): number {
  return Math.max(1, Math.ceil(total / limit));
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function auditFromRow(row: AuditDbRow): AuditLogRow {
  return {
    id: row.id,
    actor_email: row.actor_email,
    action: row.action,
    target_type: row.target_type,
    target_id: row.target_id,
    metadata: safeJsonParse<Record<string, unknown>>(row.metadata, {}),
    ip: row.ip,
    created_at: row.created_at,
  };
}

interface AuditDbRow {
  id: string;
  actor_email: string;
  action: string;
  target_type: string;
  target_id: string | null;
  metadata: string;
  ip: string;
  created_at: string;
}

// ---------- Scope helpers ----------
// A Domain Administrator is limited to users/mailboxes/domains/logs tied to the
// domains in admin_domain_assignments. All other admin roles are global.

function userScopeSql(scope: AdminScope, alias = 'u'): { sql: string; args: string[] } {
  if (!scope.isDomainScoped) return { sql: '', args: [] };
  const ids = scope.domainIds || [];
  if (ids.length === 0) return { sql: ' AND 1 = 0', args: [] };
  return {
    sql: ` AND ${alias}.id IN (SELECT user_id FROM mailboxes WHERE domain_id IN (${placeholders(ids.length)}))`,
    args: [...ids],
  };
}

function emailScopeSql(scope: AdminScope, alias = 'e'): { sql: string; args: string[] } {
  if (!scope.isDomainScoped) return { sql: '', args: [] };
  const ids = scope.domainIds || [];
  if (ids.length === 0) return { sql: ' AND 1 = 0', args: [] };
  return {
    sql: ` AND ${alias}.user_id IN (SELECT user_id FROM mailboxes WHERE domain_id IN (${placeholders(ids.length)}))`,
    args: [...ids],
  };
}

function deliveryScopeSql(scope: AdminScope, alias = 'd'): { sql: string; args: string[] } {
  if (!scope.isDomainScoped) return { sql: '', args: [] };
  const ids = scope.domainIds || [];
  if (ids.length === 0) return { sql: ' AND 1 = 0', args: [] };
  return {
    sql: ` AND ${alias}.user_id IN (SELECT user_id FROM mailboxes WHERE domain_id IN (${placeholders(ids.length)}))`,
    args: [...ids],
  };
}

function attachmentScopeSql(scope: AdminScope, alias = 'a'): { sql: string; args: string[] } {
  if (!scope.isDomainScoped) return { sql: '', args: [] };
  const ids = scope.domainIds || [];
  if (ids.length === 0) return { sql: ' AND 1 = 0', args: [] };
  return {
    sql: ` AND ${alias}.uploader_id IN (SELECT user_id FROM mailboxes WHERE domain_id IN (${placeholders(ids.length)}))`,
    args: [...ids],
  };
}

function domainScopeSql(scope: AdminScope, alias = ''): { sql: string; args: string[] } {
  if (!scope.isDomainScoped) return { sql: '', args: [] };
  const ids = scope.domainIds || [];
  const col = alias ? `${alias}.id` : 'id';
  if (ids.length === 0) return { sql: ' AND 1 = 0', args: [] };
  return { sql: ` AND ${col} IN (${placeholders(ids.length)})`, args: [...ids] };
}

function logScopeSql(scope: AdminScope, alias = 'l'): { sql: string; args: string[] } {
  if (!scope.isDomainScoped) return { sql: '', args: [] };
  const ids = scope.domainIds || [];
  if (ids.length === 0) return { sql: ' AND 1 = 0', args: [] };
  const ph = placeholders(ids.length);
  return {
    sql: ` AND (${alias}.user_id IN (SELECT user_id FROM mailboxes WHERE domain_id IN (${ph}))
           OR lower(substr(${alias}.to_address, instr(${alias}.to_address, '@') + 1)) IN (${ph}))`,
    args: [...ids, ...ids],
  };
}

function auditScopeSql(scope: AdminScope, alias = 'a'): { sql: string; args: string[] } {
  if (!scope.isDomainScoped) return { sql: '', args: [] };
  return { sql: ` AND ${alias}.actor_user_id = ?`, args: [scope.user.id] };
}

async function userInScope(env: Bindings, scope: AdminScope, userId: string | null | undefined): Promise<boolean> {
  if (!scope.isDomainScoped) return true;
  if (!userId) return false;
  const ids = scope.domainIds || [];
  if (ids.length === 0) return false;
  const row = await env.DB.prepare(
    `SELECT 1 AS ok FROM mailboxes WHERE user_id = ? AND domain_id IN (${placeholders(ids.length)}) LIMIT 1`,
  )
    .bind(userId, ...ids)
    .first<{ ok: number }>();
  return Boolean(row);
}

async function targetInDomainScope(env: Bindings, scope: AdminScope, targetId: string): Promise<boolean> {
  return userInScope(env, scope, targetId);
}

// ---------- Provider status ----------

function providerConfigured(env: Bindings, name: string, cloudflareConnected = false): boolean {
  if (name === 'cloudflare') return cloudflareConnected;
  if (name === 'capture') return env.DEMO_MODE === 'true';
  return false;
}

function buildProviders(env: Bindings, cloudflareConnected: boolean): ProviderStatus[] {
  return [
    {
      name: 'cloudflare',
      configured: cloudflareConnected,
      detail: 'Cloudflare Email Service. Sends from domains onboarded with the API token saved under Admin → Cloudflare.',
      env_vars: [],
    },
    {
      name: 'capture',
      configured: env.DEMO_MODE === 'true',
      detail: 'Local sandbox delivery. External mail is captured and recorded as delivered. Use only for demos and tests.',
      env_vars: [],
    },
  ];
}

function selectedProviderName(env: Bindings, settings: SystemSettings): string {
  if (PROVIDER_NAMES.includes(settings.email_provider)) return settings.email_provider;
  const envProvider = env.EMAIL_PROVIDER || '';
  return PROVIDER_NAMES.includes(envProvider as (typeof PROVIDER_NAMES)[number]) ? envProvider : 'cloudflare';
}

function adminSettingsPayload(env: Bindings, settings: SystemSettings, cloudflareConnected: boolean): AdminSettingsResponse {
  return {
    settings,
    providers: buildProviders(env, cloudflareConnected),
    runtime: {
      demo_mode: env.DEMO_MODE === 'true',
      mail_hostname: env.MAIL_HOSTNAME || settings.mx_host,
      app_url: env.APP_URL || settings.api_base_url || '',
      version: APP_VERSION,
      turnstile_secret_set: Boolean(env.TURNSTILE_SECRET_KEY),
      inbound_webhook_secret_set: Boolean(env.INBOUND_WEBHOOK_SECRET || env.EMAIL_WEBHOOK_SECRET),
      malware_scan_configured: Boolean(env.MALWARE_SCAN_URL),
      cloudflare_access_configured: Boolean(env.ACCESS_TEAM_DOMAIN && env.ACCESS_AUD),
      queue_name: env.QUEUE_NAME || 'aeromail-email-jobs',
      bindings: {
        d1: Boolean(env.DB),
        kv: Boolean(env.KV),
        durable_objects: Boolean(env.MAILBOX_ROOM),
        queues: Boolean(env.EMAIL_QUEUE),
      },
    },
  };
}

// ---------- System state & queue status ----------

function stateValueToString(raw: string): string | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (typeof parsed === 'string') return parsed;
    if (isPlainObject(parsed)) {
      const candidate = parsed.at ?? parsed.time ?? parsed.value ?? parsed.lastProcessedAt ?? parsed.lastRun;
      if (typeof candidate === 'string') return candidate;
    }
    return raw;
  } catch {
    return raw;
  }
}

async function getSystemState(env: Bindings, keys: string[]): Promise<Record<string, string | null>> {
  const out: Record<string, string | null> = {};
  for (const key of keys) out[key] = null;
  if (keys.length === 0) return out;
  try {
    const rows = await env.DB.prepare(
      `SELECT key, value FROM system_state WHERE key IN (${placeholders(keys.length)})`,
    )
      .bind(...keys)
      .all<{ key: string; value: string }>();
    for (const row of rows.results) out[row.key] = stateValueToString(row.value);
  } catch (err) {
    console.error('system_state read failed', err);
  }
  return out;
}

async function getQueueStatus(env: Bindings, scope: AdminScope): Promise<QueueStatus> {
  const now = nowIso();
  const dayAgo = hoursAgoIso(24);
  const dScope = deliveryScopeSql(scope, 'd');
  const eScope = emailScopeSql(scope, 'e');

  const [deliveryRow, scheduledRow, state] = await Promise.all([
    env.DB.prepare(
      `SELECT
         COALESCE(SUM(CASE WHEN d.status = 'queued' THEN 1 ELSE 0 END), 0) AS queued,
         COALESCE(SUM(CASE WHEN d.status = 'deferred' THEN 1 ELSE 0 END), 0) AS deferred,
         COALESCE(SUM(CASE WHEN d.status = 'failed' THEN 1 ELSE 0 END), 0) AS failed,
         COALESCE(SUM(CASE WHEN d.status = 'delivered' AND d.delivered_at >= ? THEN 1 ELSE 0 END), 0) AS delivered_24h,
         COALESCE(SUM(CASE WHEN d.status = 'failed' AND COALESCE(d.failed_at, d.updated_at) >= ? THEN 1 ELSE 0 END), 0) AS failed_24h
       FROM email_delivery d WHERE 1 = 1 ${dScope.sql}`,
    )
      .bind(dayAgo, dayAgo, ...dScope.args)
      .first<{ queued: number; deferred: number; failed: number; delivered_24h: number; failed_24h: number }>(),
    env.DB.prepare(
      `SELECT
         COALESCE(SUM(CASE WHEN e.scheduled_at IS NOT NULL AND e.scheduled_at <= ? THEN 1 ELSE 0 END), 0) AS due,
         COUNT(*) AS pending
       FROM emails e WHERE e.folder = 'scheduled' ${eScope.sql}`,
    )
      .bind(now, ...eScope.args)
      .first<{ due: number; pending: number }>(),
    getSystemState(env, SYSTEM_STATE_KEYS),
  ]);

  return {
    queued: num(deliveryRow?.queued),
    deferred: num(deliveryRow?.deferred),
    failed: num(deliveryRow?.failed),
    delivered_24h: num(deliveryRow?.delivered_24h),
    failed_24h: num(deliveryRow?.failed_24h),
    scheduled_due: num(scheduledRow?.due),
    scheduled_pending: num(scheduledRow?.pending),
    last_processed_at: state.queue_last_processed_at,
    last_cron_at: state.cron_last_run,
    consumer: 'aeromail-email-jobs',
    dead_letter_queue: 'aeromail-email-jobs-dlq',
  };
}

// ---------- Health checks ----------

async function getHealth(
  env: Bindings,
  settings: SystemSettings,
  queueLastProcessed: string | null,
  cloudflareConnected: boolean,
): Promise<HealthComponent[]> {
  const components: HealthComponent[] = [];

  try {
    await env.DB.prepare('SELECT 1 AS ok').first();
    components.push({ name: 'Database (D1)', status: 'operational', detail: 'Queries are responding normally.' });
  } catch (err) {
    console.error('health: D1 failed', err);
    components.push({ name: 'Database (D1)', status: 'down', detail: 'Database query failed. Check the D1 binding.' });
  }

  try {
    if (!env.DB) throw new Error('D1 binding missing');
    await storageHealthy(env);
    components.push({ name: 'Attachment storage (D1)', status: 'operational', detail: 'Attachments, avatars, and inbound mail are stored in D1. No R2 bucket is needed.' });
  } catch (err) {
    console.error('health: D1 storage failed', err);
    components.push({ name: 'Attachment storage (D1)', status: 'down', detail: 'D1 blob storage is not reachable.' });
  }

  try {
    if (!env.KV) throw new Error('KV binding missing');
    const key = `health:kv:${newId()}`;
    await env.KV.put(key, 'ok', { expirationTtl: 60 });
    const value = await env.KV.get(key);
    await env.KV.delete(key);
    if (value !== 'ok') throw new Error('KV read-back mismatch');
    components.push({ name: 'Cache & rate limits (KV)', status: 'operational', detail: 'Cache read and write succeeded.' });
  } catch (err) {
    console.error('health: KV failed', err);
    components.push({ name: 'Cache & rate limits (KV)', status: 'degraded', detail: 'KV health check failed. Rate limits may be relaxed.' });
  }

  components.push({
    name: 'Realtime (Durable Objects)',
    status: env.MAILBOX_ROOM ? 'operational' : 'down',
    detail: env.MAILBOX_ROOM ? 'Mailbox room binding is configured for live updates.' : 'Mailbox room binding is missing.',
  });

  components.push({
    name: 'Email queue (Cloudflare Queues)',
    status: env.EMAIL_QUEUE ? 'operational' : 'down',
    detail: env.EMAIL_QUEUE
      ? queueLastProcessed
        ? `Consumer is configured. Last job processed at ${queueLastProcessed}.`
        : 'Consumer is configured. No jobs have been processed yet.'
      : 'Email queue binding is missing.',
  });

  const activeProvider = selectedProviderName(env, settings);
  const configured = providerConfigured(env, activeProvider, cloudflareConnected);
  const providerDetail =
    activeProvider === 'capture'
      ? 'Active transport: capture sandbox. External mail is recorded locally, not delivered to the internet.'
      : configured
        ? 'Active transport: Cloudflare Email Service. The API token is connected.'
        : 'Active transport: Cloudflare Email Service, but no API token is connected. Open Admin → Cloudflare to connect one.';
  components.push({
    name: 'Email transport',
    status: configured ? (activeProvider === 'capture' && env.DEMO_MODE !== 'true' ? 'degraded' : 'operational') : 'degraded',
    detail: providerDetail,
  });

  return components;
}

// ---------- Admin routes ----------

export const adminRoutes = new Hono<AppEnv>();

// ============================================================================
// Overview
// ============================================================================

adminRoutes.get('/overview', async (c) => {
  const scope = await requireAdmin(c, 'dashboard.view');
  const env = c.env;
  const us = userScopeSql(scope, 'u');
  const ls = logScopeSql(scope, 'l');
  const as = attachmentScopeSql(scope, 'a');
  const ds = deliveryScopeSql(scope, 'd');
  const es = emailScopeSql(scope, 'e');
  const doms = domainScopeSql(scope);
  const dayAgo = hoursAgoIso(24);
  const now = nowIso();

  const settings = await loadSettings(env);
  const cloudflareConnected = Boolean(await getCloudflareIntegration(env));
  const scopedIds = scope.domainIds || [];

  const [usersRow, logRows, attachRow, deliveryRows, spamRow, domainRow, rateRow, queue, recentRows] = await Promise.all([
    env.DB.prepare(
      `SELECT
         COUNT(*) AS total_users,
         COALESCE(SUM(CASE WHEN u.status = 'active' THEN 1 ELSE 0 END), 0) AS active_users,
         COALESCE(SUM(CASE WHEN u.status = 'suspended' THEN 1 ELSE 0 END), 0) AS suspended_users,
         COALESCE(SUM(CASE WHEN u.role_id <> 'user' THEN 1 ELSE 0 END), 0) AS admin_users
       FROM users u WHERE 1 = 1 ${us.sql}`,
    )
      .bind(...us.args)
      .first<{ total_users: number; active_users: number; suspended_users: number; admin_users: number }>(),
    env.DB.prepare(
      `SELECT l.direction, COUNT(*) AS n FROM email_logs l WHERE 1 = 1 ${ls.sql} GROUP BY l.direction`,
    )
      .bind(...ls.args)
      .all<{ direction: string; n: number }>(),
    env.DB.prepare(
      `SELECT
         COALESCE(SUM(a.size_bytes), 0) AS storage,
         COALESCE(SUM(CASE WHEN a.is_inline = 0 THEN a.size_bytes ELSE 0 END), 0) AS attachment_bytes,
         COALESCE(SUM(CASE WHEN a.is_inline = 0 THEN 1 ELSE 0 END), 0) AS attachment_count
       FROM attachments a WHERE 1 = 1 ${as.sql}`,
    )
      .bind(...as.args)
      .first<{ storage: number; attachment_bytes: number; attachment_count: number }>(),
    env.DB.prepare(
      `SELECT d.status, COUNT(*) AS n FROM email_delivery d WHERE 1 = 1 ${ds.sql} GROUP BY d.status`,
    )
      .bind(...ds.args)
      .all<{ status: string; n: number }>(),
    env.DB.prepare(
      `SELECT COUNT(*) AS n FROM emails e WHERE e.folder = 'spam' AND e.is_draft = 0 ${es.sql}`,
    )
      .bind(...es.args)
      .first<{ n: number }>(),
    scope.isDomainScoped
      ? scopedIds.length > 0
        ? env.DB.prepare(
            `SELECT COUNT(*) AS total, COALESCE(SUM(CASE WHEN status = 'verified' THEN 1 ELSE 0 END), 0) AS verified
             FROM domains WHERE id IN (${placeholders(scopedIds.length)})`,
          )
            .bind(...scopedIds)
            .first<{ total: number; verified: number }>()
        : Promise.resolve({ total: 0, verified: 0 })
      : env.DB.prepare(
          `SELECT COUNT(*) AS total, COALESCE(SUM(CASE WHEN status = 'verified' THEN 1 ELSE 0 END), 0) AS verified FROM domains`,
        ).first<{ total: number; verified: number }>(),
    scope.isDomainScoped
      ? Promise.resolve({ n: 0 })
      : env.DB.prepare(`SELECT COUNT(*) AS n FROM rate_limit_hits WHERE created_at >= ?`)
          .bind(dayAgo)
          .first<{ n: number }>(),
    getQueueStatus(env, scope),
    scope.isDomainScoped
      ? env.DB.prepare(
          `SELECT id, actor_email, action, target_type, target_id, metadata, ip, created_at
           FROM audit_logs a WHERE a.actor_user_id = ? ORDER BY a.created_at DESC LIMIT 8`,
        )
          .bind(scope.user.id)
          .all<AuditDbRow>()
      : env.DB.prepare(
          `SELECT id, actor_email, action, target_type, target_id, metadata, ip, created_at
           FROM audit_logs a ORDER BY a.created_at DESC LIMIT 8`,
        ).all<AuditDbRow>(),
  ]);

  const deliveryStats: Record<string, number> = { queued: 0, delivered: 0, deferred: 0, failed: 0, bounced: 0 };
  for (const row of deliveryRows.results) deliveryStats[row.status] = num(row.n);

  let incoming = 0;
  let outgoing = 0;
  for (const row of logRows.results) {
    if (row.direction === 'inbound') incoming = num(row.n);
    if (row.direction === 'outbound') outgoing = num(row.n);
  }
  const spamMessages = num(spamRow?.n);
  const queueLast = queue.last_processed_at;

  const metrics: OverviewMetric = {
    total_users: num(usersRow?.total_users),
    active_users: num(usersRow?.active_users),
    suspended_users: num(usersRow?.suspended_users),
    admin_users: num(usersRow?.admin_users),
    total_emails: incoming + outgoing,
    incoming_emails: incoming,
    outgoing_emails: outgoing,
    storage_used_bytes: num(attachRow?.storage),
    attachment_used_bytes: num(attachRow?.attachment_bytes),
    attachment_count: num(attachRow?.attachment_count),
    queued_jobs: num(queue.queued) + num(queue.deferred),
    failed_deliveries: num(deliveryStats.failed),
    delivered_deliveries: num(deliveryStats.delivered),
    bounced_deliveries: num(deliveryStats.bounced),
    spam_messages: spamMessages,
    spam_ratio: incoming > 0 ? Math.round((spamMessages / incoming) * 10000) / 10000 : 0,
    domains_total: num(domainRow?.total),
    domains_verified: num(domainRow?.verified),
    rate_limit_hits_24h: num(rateRow?.n),
  };

  const health = await getHealth(env, settings, queueLast, cloudflareConnected);

  const body: AdminOverviewResponse = {
    metrics,
    delivery_stats: deliveryStats,
    health,
    queue,
    recent_activity: recentRows.results.map(auditFromRow),
    scope: { domain_admin: scope.isDomainScoped, domain_ids: scopedIds },
  };
  return c.json(body);
});

// ============================================================================
// Users — helpers
// ============================================================================

interface UserDbRow {
  id: string;
  email: string;
  display_name: string;
  avatar_key: string | null;
  role_id: RoleId;
  role_name: string;
  status: 'active' | 'suspended';
  storage_quota_mb: number;
  daily_send_limit: number;
  two_factor_enabled: number;
  must_change_password: number;
  last_login_at: string | null;
  created_at: string;
  storage_used_bytes: number;
  sent_today: number;
}

interface TargetUserRow {
  id: string;
  email: string;
  display_name: string;
  role_id: RoleId;
  status: 'active' | 'suspended';
  avatar_key: string | null;
}

const ADMIN_USER_SELECT = `SELECT u.id, u.email, u.display_name, u.avatar_key, u.role_id, r.name AS role_name, u.status,
    u.storage_quota_mb, u.daily_send_limit, u.two_factor_enabled, u.must_change_password, u.last_login_at, u.created_at,
    (SELECT COALESCE(SUM(a.size_bytes), 0) FROM attachments a
      WHERE a.uploader_id = u.id OR a.email_id IN (SELECT e.id FROM emails e WHERE e.user_id = u.id)) AS storage_used_bytes,
    (SELECT COUNT(*) FROM emails e WHERE e.user_id = u.id AND e.direction = 'outbound' AND e.is_draft = 0 AND e.sent_at >= ?) AS sent_today
  FROM users u JOIN roles r ON r.id = u.role_id`;

async function buildAdminUserRows(env: Bindings, rows: UserDbRow[]): Promise<AdminUserRow[]> {
  if (rows.length === 0) return [];
  const ids = rows.map((r) => r.id);
  const ph = placeholders(ids.length);
  const [mailboxRows, assignmentRows] = await Promise.all([
    env.DB.prepare(
      `SELECT m.user_id, m.domain_id, d.name AS domain_name, m.is_primary
       FROM mailboxes m JOIN domains d ON d.id = m.domain_id
       WHERE m.user_id IN (${ph}) ORDER BY m.is_primary DESC, m.created_at ASC`,
    )
      .bind(...ids)
      .all<{ user_id: string; domain_id: string; domain_name: string; is_primary: number }>(),
    env.DB.prepare(`SELECT user_id, domain_id FROM admin_domain_assignments WHERE user_id IN (${ph})`)
      .bind(...ids)
      .all<{ user_id: string; domain_id: string }>(),
  ]);
  const mailboxMap = new Map<string, { id: string; name: string; is_primary: boolean }[]>();
  for (const m of mailboxRows.results) {
    const list = mailboxMap.get(m.user_id) || [];
    list.push({ id: m.domain_id, name: m.domain_name, is_primary: Boolean(m.is_primary) });
    mailboxMap.set(m.user_id, list);
  }
  const assignedMap = new Map<string, string[]>();
  for (const a of assignmentRows.results) {
    const list = assignedMap.get(a.user_id) || [];
    list.push(a.domain_id);
    assignedMap.set(a.user_id, list);
  }
  return rows.map((row) => ({
    id: row.id,
    email: row.email,
    display_name: row.display_name,
    avatar_url: row.avatar_key ? `/api/media/avatar/${row.id}` : null,
    role: row.role_id,
    role_name: row.role_name,
    status: row.status,
    storage_quota_mb: num(row.storage_quota_mb),
    storage_used_bytes: num(row.storage_used_bytes),
    daily_send_limit: num(row.daily_send_limit),
    two_factor_enabled: Boolean(row.two_factor_enabled),
    must_change_password: Boolean(row.must_change_password),
    last_login_at: row.last_login_at,
    created_at: row.created_at,
    domains: mailboxMap.get(row.id) || [],
    assigned_domain_ids: assignedMap.get(row.id) || [],
    sent_today: num(row.sent_today),
  }));
}

async function getAdminUserRow(env: Bindings, userId: string): Promise<AdminUserRow | null> {
  const row = await env.DB.prepare(`${ADMIN_USER_SELECT} WHERE u.id = ?`)
    .bind(startOfTodayUtcIso(), userId)
    .first<UserDbRow>();
  if (!row) return null;
  const [mapped] = await buildAdminUserRows(env, [row]);
  return mapped || null;
}

async function getTargetUser(env: Bindings, userId: string): Promise<TargetUserRow | null> {
  return env.DB.prepare(`SELECT id, email, display_name, role_id, status, avatar_key FROM users WHERE id = ?`)
    .bind(userId)
    .first<TargetUserRow>();
}

async function countSuperAdmins(env: Bindings): Promise<number> {
  const row = await env.DB.prepare(`SELECT COUNT(*) AS n FROM users WHERE role_id = 'super_admin'`).first<{ n: number }>();
  return num(row?.n);
}

async function getAvailableRoles(env: Bindings, scope: AdminScope): Promise<{ id: RoleId; name: string }[]> {
  const rows = await env.DB.prepare(
    `SELECT id, name FROM roles ORDER BY CASE id
       WHEN 'super_admin' THEN 0 WHEN 'admin' THEN 1 WHEN 'support_admin' THEN 2
       WHEN 'domain_admin' THEN 3 WHEN 'read_only' THEN 4 ELSE 5 END`,
  ).all<{ id: RoleId; name: string }>();
  const actor = scope.user.role;
  return rows.results.filter((r) => {
    if (actor === 'super_admin') return true;
    if (actor === 'admin') return r.id !== 'super_admin';
    return r.id === 'user';
  });
}

function assertCanAssignRole(scope: AdminScope, roleId: RoleId): void {
  if (!ALL_ROLES.includes(roleId)) fail(400, 'Unknown role.', 'invalid_role');
  const actor = scope.user.role;
  if (actor === 'super_admin') return;
  if (actor === 'admin') {
    if (roleId === 'super_admin') fail(403, 'Only a Super Administrator can assign the Super Administrator role.', 'forbidden');
    return;
  }
  if (roleId !== 'user') fail(403, 'You can only assign the standard User role.', 'forbidden');
}

async function assertCanManageTarget(env: Bindings, scope: AdminScope, target: TargetUserRow): Promise<void> {
  const actor = scope.user.role;
  if (actor === 'super_admin') return;
  if (actor === 'admin') {
    if (target.role_id === 'super_admin') {
      fail(403, 'Only a Super Administrator can modify another Super Administrator.', 'forbidden');
    }
    return;
  }
  if (target.role_id !== 'user') {
    fail(403, 'Support and Domain Administrators can manage standard user accounts only.', 'forbidden');
  }
  if (scope.isDomainScoped && !(await targetInDomainScope(env, scope, target.id))) {
    fail(403, 'This user is outside your assigned domains.', 'domain_scope');
  }
}

function assertPasswordPolicy(password: string, settings: SystemSettings): void {
  const min = Math.max(8, num(settings.password_min_length) || 10);
  if (password.length < min) fail(400, `Password must be at least ${min} characters long.`, 'weak_password');
  if (!/[A-Za-z]/.test(password) || !/[0-9]/.test(password)) {
    fail(400, 'Password must include at least one letter and one number.', 'weak_password');
  }
}

async function validateDomainIds(env: Bindings, ids: string[]): Promise<void> {
  const unique = [...new Set(ids)];
  if (unique.length === 0) return;
  const rows = await env.DB.prepare(`SELECT id FROM domains WHERE id IN (${placeholders(unique.length)})`)
    .bind(...unique)
    .all<{ id: string }>();
  if (rows.results.length !== unique.length) fail(400, 'One or more selected domains do not exist.', 'invalid_domain');
}

// ============================================================================
// Users — list & create
// ============================================================================

adminRoutes.get('/users', async (c) => {
  const scope = await requireAdmin(c, 'users.view');
  const env = c.env;
  const { page, limit, offset } = parsePagination(c.req.query('page'), c.req.query('limit'), 20, 100);
  const q = (c.req.query('q') || '').trim();
  const roleFilter = (c.req.query('role') || '').trim();
  const statusFilter = (c.req.query('status') || '').trim();

  const where: string[] = [];
  const args: (string | number)[] = [];
  if (q) {
    where.push(`(lower(u.email) LIKE ? ESCAPE '\\' OR lower(u.display_name) LIKE ? ESCAPE '\\')`);
    args.push(likeParam(q), likeParam(q));
  }
  if (roleFilter && ALL_ROLES.includes(roleFilter as RoleId)) {
    where.push('u.role_id = ?');
    args.push(roleFilter);
  }
  if (statusFilter === 'active' || statusFilter === 'suspended') {
    where.push('u.status = ?');
    args.push(statusFilter);
  }
  const us = userScopeSql(scope, 'u');
  const whereSql = `${where.length ? ` AND ${where.join(' AND ')}` : ''}${us.sql}`;
  const whereArgs = [...args, ...us.args];

  const [countRow, rows, availableRoles, domainRows] = await Promise.all([
    env.DB.prepare(`SELECT COUNT(*) AS n FROM users u WHERE 1 = 1 ${whereSql}`)
      .bind(...whereArgs)
      .first<{ n: number }>(),
    env.DB.prepare(`${ADMIN_USER_SELECT} WHERE 1 = 1 ${whereSql} ORDER BY u.created_at DESC LIMIT ? OFFSET ?`)
      .bind(startOfTodayUtcIso(), ...whereArgs, limit, offset)
      .all<UserDbRow>(),
    getAvailableRoles(env, scope),
    env.DB.prepare(
      `SELECT id, name, status FROM domains d WHERE 1 = 1 ${domainScopeSql(scope, 'd').sql} ORDER BY is_primary DESC, name ASC`,
    )
      .bind(...domainScopeSql(scope, 'd').args)
      .all<{ id: string; name: string; status: string }>(),
  ]);

  const total = num(countRow?.n);
  const body: AdminUsersResponse = {
    users: await buildAdminUserRows(env, rows.results),
    total,
    page,
    limit,
    total_pages: totalPages(total, limit),
    available_roles: availableRoles,
    all_domains: domainRows.results,
  };
  return c.json(body);
});

const createUserSchema = z.object({
  display_name: z.string().trim().min(1, 'Display name is required').max(80),
  email: z.string().trim().min(3).max(254),
  password: z.string().max(200).optional(),
  role_id: roleIdSchema.default('user'),
  storage_quota_mb: z.coerce.number().int().min(0).max(1048576).optional(),
  daily_send_limit: z.coerce.number().int().min(0).max(100000).optional(),
  domain_ids: z.array(z.string().min(1).max(100)).max(100).optional(),
});

adminRoutes.post('/users', async (c) => {
  const scope = await requireAdmin(c, 'users.manage');
  const env = c.env;
  const body = await parseBody(c, createUserSchema);
  const email = body.email.toLowerCase();
  if (!isValidEmail(email)) fail(400, 'Enter a valid email address.', 'invalid_email');
  assertCanAssignRole(scope, body.role_id);
  if ((scope.user.role === 'support_admin' || scope.user.role === 'domain_admin') && body.role_id !== 'user') {
    fail(403, 'You can only create standard user accounts.', 'forbidden');
  }

  const domainName = domainOf(email);
  const domain = await env.DB.prepare(`SELECT id, name, status FROM domains WHERE lower(name) = ?`)
    .bind(domainName)
    .first<{ id: string; name: string; status: string }>();
  if (!domain) fail(400, `The domain ${domainName || '(missing)'} is not configured on this platform.`, 'unknown_domain');
  if (domain.status !== 'verified') fail(400, 'The domain must be verified before accounts can be created on it.', 'domain_unverified');
  assertDomainInScope(scope, domain.id);

  const globalActor = scope.user.role === 'super_admin' || scope.user.role === 'admin';
  if (body.domain_ids !== undefined && body.domain_ids.length > 0 && !globalActor) {
    fail(403, 'Only global administrators can assign domain scopes.', 'forbidden');
  }
  const roleRow = await env.DB.prepare(`SELECT id FROM roles WHERE id = ?`).bind(body.role_id).first<{ id: string }>();
  if (!roleRow) fail(400, 'Unknown role.', 'invalid_role');

  const existing = await env.DB.prepare(`SELECT id FROM users WHERE email = ? COLLATE NOCASE`).bind(email).first<{ id: string }>();
  if (existing) fail(409, 'An account with this email address already exists.', 'email_exists');
  const existingMailbox = await env.DB.prepare(`SELECT id FROM mailboxes WHERE address = ? COLLATE NOCASE`).bind(email).first<{ id: string }>();
  if (existingMailbox) fail(409, 'A mailbox with this address already exists.', 'mailbox_exists');

  const settings = await loadSettings(env);
  const rawPassword = body.password ?? '';
  let tempPassword: string | null = null;
  let mustChange = 0;
  let passwordToHash = rawPassword;
  if (!rawPassword) {
    tempPassword = generateTemporaryPassword();
    passwordToHash = tempPassword;
    mustChange = 1;
  } else {
    assertPasswordPolicy(rawPassword, settings);
  }
  const passwordHash = await hashPassword(passwordToHash);
  const now = nowIso();
  const userId = newId('usr');
  const mailboxId = newId('mbx');
  // 0 means unlimited for both storage and daily sending.
  const quota = body.storage_quota_mb ?? Math.min(1048576, Math.max(0, Number(settings.default_storage_quota_mb) || 0));
  const sendLimit = body.daily_send_limit ?? Math.min(100000, Math.max(0, Number(settings.default_daily_send_limit) || 0));

  let assigned: string[] = [];
  if (body.role_id === 'domain_admin' && globalActor) {
    assigned = [...new Set(body.domain_ids && body.domain_ids.length > 0 ? body.domain_ids : [domain.id])];
    await validateDomainIds(env, assigned);
  }

  const stmts: D1PreparedStatement[] = [
    env.DB.prepare(
      `INSERT INTO users (id, email, display_name, password_hash, role_id, status, storage_quota_mb, daily_send_limit,
        timezone, language, two_factor_enabled, must_change_password, preferences, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, 'active', ?, ?, 'UTC', 'en', 0, ?, '{}', ?, ?)`,
    ).bind(userId, email, body.display_name, passwordHash, body.role_id, quota, sendLimit, mustChange, now, now),
    env.DB.prepare(
      `INSERT INTO mailboxes (id, user_id, domain_id, address, is_primary, created_at) VALUES (?, ?, ?, ?, 1, ?)`,
    ).bind(mailboxId, userId, domain.id, email, now),
  ];
  for (const domainId of assigned) {
    stmts.push(
      env.DB.prepare(`INSERT INTO admin_domain_assignments (user_id, domain_id, created_at) VALUES (?, ?, ?)`).bind(
        userId,
        domainId,
        now,
      ),
    );
  }
  await env.DB.batch(stmts);
  await writeAudit(env, {
    actorUserId: scope.user.id,
    actorEmail: scope.user.email,
    action: 'admin.user.create',
    targetType: 'user',
    targetId: userId,
    metadata: { email, role_id: body.role_id, domain: domain.name, assigned_domain_ids: assigned },
    ip: scope.ip,
  });
  return c.json({ id: userId, email, temporary_password: tempPassword }, 201);
});

const updateUserSchema = z.object({
  display_name: z.string().trim().min(1).max(80).optional(),
  role_id: roleIdSchema.optional(),
  status: z.enum(['active', 'suspended']).optional(),
  storage_quota_mb: z.coerce.number().int().min(0).max(1048576).optional(),
  daily_send_limit: z.coerce.number().int().min(0).max(100000).optional(),
  domain_id: z.string().min(1).max(100).optional(),
  assigned_domain_ids: z.array(z.string().min(1).max(100)).max(100).optional(),
});

adminRoutes.patch('/users/:id', async (c) => {
  const scope = await requireAdmin(c, 'users.manage');
  const env = c.env;
  const targetId = c.req.param('id');
  const body = await parseBody(c, updateUserSchema);
  const target = await getTargetUser(env, targetId);
  if (!target) fail(404, 'User not found.', 'not_found');
  await assertCanManageTarget(env, scope, target);

  const isSelf = target.id === scope.user.id;
  const newRole: RoleId = body.role_id ?? target.role_id;
  const roleChanged = newRole !== target.role_id;
  const newStatus = body.status ?? target.status;
  const statusChanged = newStatus !== target.status;
  const actorIsGlobalAdmin = scope.user.role === 'super_admin' || scope.user.role === 'admin';

  if (isSelf && (roleChanged || statusChanged)) {
    fail(400, 'You cannot change your own role or account status.', 'self_change');
  }
  if (roleChanged) {
    if (!actorIsGlobalAdmin) fail(403, 'Only global administrators can change roles.', 'forbidden');
    const roleRow = await env.DB.prepare(`SELECT id FROM roles WHERE id = ?`).bind(newRole).first<{ id: string }>();
    if (!roleRow) fail(400, 'Unknown role.', 'invalid_role');
    assertCanAssignRole(scope, newRole);
  }
  if (statusChanged && newStatus === 'suspended' && target.role_id === 'super_admin') {
    if ((await countSuperAdmins(env)) <= 1) fail(400, 'At least one active Super Administrator is required.', 'last_super_admin');
  }
  if (roleChanged && target.role_id === 'super_admin' && newRole !== 'super_admin') {
    if ((await countSuperAdmins(env)) <= 1) fail(400, 'At least one Super Administrator is required.', 'last_super_admin');
  }

  if (body.assigned_domain_ids !== undefined && !actorIsGlobalAdmin) {
    fail(403, 'Only global administrators can assign domain scopes.', 'forbidden');
  }
  let assignedToSet: string[] | null = null;
  if (body.assigned_domain_ids !== undefined) {
    assignedToSet = [...new Set(body.assigned_domain_ids)];
    await validateDomainIds(env, assignedToSet);
  }

  const now = nowIso();
  const setClauses: string[] = [];
  const setArgs: (string | number)[] = [];
  if (body.display_name !== undefined) {
    setClauses.push('display_name = ?');
    setArgs.push(body.display_name);
  }
  if (roleChanged) {
    setClauses.push('role_id = ?');
    setArgs.push(newRole);
  }
  if (statusChanged) {
    setClauses.push('status = ?');
    setArgs.push(newStatus);
  }
  if (body.storage_quota_mb !== undefined) {
    setClauses.push('storage_quota_mb = ?');
    setArgs.push(body.storage_quota_mb);
  }
  if (body.daily_send_limit !== undefined) {
    setClauses.push('daily_send_limit = ?');
    setArgs.push(body.daily_send_limit);
  }
  setClauses.push('updated_at = ?');
  setArgs.push(now);

  const statements: D1PreparedStatement[] = [
    env.DB.prepare(`UPDATE users SET ${setClauses.join(', ')} WHERE id = ?`).bind(...setArgs, target.id),
  ];

  let domainChange: { from: string; to: string; new_email: string } | null = null;
  if (body.domain_id) {
    const primary = await env.DB.prepare(
      `SELECT m.id, m.domain_id, m.address, d.name AS domain_name
       FROM mailboxes m JOIN domains d ON d.id = m.domain_id
       WHERE m.user_id = ? ORDER BY m.is_primary DESC, m.created_at ASC LIMIT 1`,
    )
      .bind(target.id)
      .first<{ id: string; domain_id: string; address: string; domain_name: string }>();
    if (!primary) fail(400, 'This user has no mailbox that can be moved.', 'no_mailbox');
    if (body.domain_id !== primary.domain_id) {
      if (isSelf) fail(400, 'You cannot change your own account domain here.', 'self_change');
      const newDomain = await env.DB.prepare(`SELECT id, name, status FROM domains WHERE id = ?`)
        .bind(body.domain_id)
        .first<{ id: string; name: string; status: string }>();
      if (!newDomain) fail(400, 'The selected domain does not exist.', 'invalid_domain');
      if (newDomain.status !== 'verified') {
        fail(400, 'The selected domain must be verified before users can move to it.', 'domain_unverified');
      }
      assertDomainInScope(scope, newDomain.id);
      const local = localPartOf(target.email) || localPartOf(primary.address);
      const newEmail = `${local}@${newDomain.name}`.toLowerCase();
      const dupeUser = await env.DB.prepare(`SELECT id FROM users WHERE email = ? COLLATE NOCASE AND id <> ?`)
        .bind(newEmail, target.id)
        .first<{ id: string }>();
      if (dupeUser) fail(409, 'An account with that address already exists.', 'email_exists');
      const dupeMailbox = await env.DB.prepare(`SELECT user_id FROM mailboxes WHERE address = ? COLLATE NOCASE AND user_id <> ?`)
        .bind(newEmail, target.id)
        .first<{ user_id: string }>();
      if (dupeMailbox) fail(409, 'That mailbox address is already in use.', 'mailbox_exists');
      statements.push(env.DB.prepare(`UPDATE users SET email = ? WHERE id = ?`).bind(newEmail, target.id));
      statements.push(env.DB.prepare(`UPDATE mailboxes SET address = ?, domain_id = ? WHERE id = ?`).bind(newEmail, newDomain.id, primary.id));
      statements.push(env.DB.prepare(`DELETE FROM sessions WHERE user_id = ?`).bind(target.id));
      domainChange = { from: primary.domain_name, to: newDomain.name, new_email: newEmail };
    }
  }

  if (statusChanged && newStatus === 'suspended') {
    statements.push(env.DB.prepare(`DELETE FROM sessions WHERE user_id = ?`).bind(target.id));
  }
  await env.DB.batch(statements);

  // Role scope assignments (Domain Administrator only).
  if (newRole !== 'domain_admin' && (roleChanged || assignedToSet !== null)) {
    await env.DB.prepare(`DELETE FROM admin_domain_assignments WHERE user_id = ?`).bind(target.id).run();
  } else if (newRole === 'domain_admin') {
    if (assignedToSet !== null) {
      const assignStmts: D1PreparedStatement[] = [
        env.DB.prepare(`DELETE FROM admin_domain_assignments WHERE user_id = ?`).bind(target.id),
        ...assignedToSet.map((domainId) =>
          env.DB.prepare(`INSERT INTO admin_domain_assignments (user_id, domain_id, created_at) VALUES (?, ?, ?)`).bind(
            target.id,
            domainId,
            now,
          ),
        ),
      ];
      await env.DB.batch(assignStmts);
    } else if (roleChanged) {
      const existingAssignments = await env.DB.prepare(`SELECT COUNT(*) AS n FROM admin_domain_assignments WHERE user_id = ?`)
        .bind(target.id)
        .first<{ n: number }>();
      if (num(existingAssignments?.n) === 0) {
        const primary = await env.DB.prepare(`SELECT domain_id FROM mailboxes WHERE user_id = ? ORDER BY is_primary DESC LIMIT 1`)
          .bind(target.id)
          .first<{ domain_id: string }>();
        if (primary) {
          await env.DB.prepare(
            `INSERT OR IGNORE INTO admin_domain_assignments (user_id, domain_id, created_at) VALUES (?, ?, ?)`,
          )
            .bind(target.id, primary.domain_id, now)
            .run();
        }
      }
    }
  }

  const audits: Promise<void>[] = [];
  const auditBase = {
    actorUserId: scope.user.id,
    actorEmail: scope.user.email,
    ip: scope.ip,
  };
  if (roleChanged) {
    audits.push(
      writeAudit(env, {
        ...auditBase,
        action: 'admin.user.role_change',
        targetType: 'user',
        targetId: target.id,
        metadata: { email: target.email, from: target.role_id, to: newRole },
      }),
    );
  }
  if (domainChange) {
    audits.push(
      writeAudit(env, {
        ...auditBase,
        action: 'admin.user.domain_change',
        targetType: 'user',
        targetId: target.id,
        metadata: { email: target.email, ...domainChange },
      }),
    );
  }
  if (statusChanged) {
    audits.push(
      writeAudit(env, {
        ...auditBase,
        action: newStatus === 'suspended' ? 'admin.user.suspend' : 'admin.user.reactivate',
        targetType: 'user',
        targetId: target.id,
        metadata: { email: target.email },
      }),
    );
  }
  const changedKeys: string[] = [];
  if (body.display_name !== undefined && body.display_name !== target.display_name) changedKeys.push('display_name');
  if (body.storage_quota_mb !== undefined) changedKeys.push('storage_quota_mb');
  if (body.daily_send_limit !== undefined) changedKeys.push('daily_send_limit');
  if (assignedToSet !== null) changedKeys.push('assigned_domain_ids');
  if (changedKeys.length > 0) {
    audits.push(
      writeAudit(env, {
        ...auditBase,
        action: 'admin.user.update',
        targetType: 'user',
        targetId: target.id,
        metadata: { email: target.email, changed_keys: changedKeys },
      }),
    );
  }
  await Promise.all(audits);

  const updated = await getAdminUserRow(env, target.id);
  if (!updated) fail(404, 'User not found after update.', 'not_found');
  return c.json({ ok: true, user: updated });
});

adminRoutes.post('/users/:id/reset-password', async (c) => {
  const scope = await requireAdmin(c, 'users.manage');
  const env = c.env;
  const targetId = c.req.param('id');
  const target = await getTargetUser(env, targetId);
  if (!target) fail(404, 'User not found.', 'not_found');
  if (target.id === scope.user.id) fail(400, 'Use your own settings page to change your password.', 'self_change');
  await assertCanManageTarget(env, scope, target);

  const temporaryPassword = generateTemporaryPassword();
  const passwordHash = await hashPassword(temporaryPassword);
  const now = nowIso();
  await env.DB.batch([
    env.DB.prepare(`UPDATE users SET password_hash = ?, must_change_password = 1, updated_at = ? WHERE id = ?`).bind(
      passwordHash,
      now,
      target.id,
    ),
    env.DB.prepare(`DELETE FROM sessions WHERE user_id = ?`).bind(target.id),
  ]);
  await writeAudit(env, {
    actorUserId: scope.user.id,
    actorEmail: scope.user.email,
    action: 'admin.user.reset_password',
    targetType: 'user',
    targetId: target.id,
    metadata: { email: target.email, sessions_revoked: true },
    ip: scope.ip,
  });
  return c.json({ email: target.email, temporary_password: temporaryPassword });
});

adminRoutes.delete('/users/:id', async (c) => {
  const scope = await requireAdmin(c, 'users.delete');
  const env = c.env;
  const targetId = c.req.param('id');
  const target = await getTargetUser(env, targetId);
  if (!target) fail(404, 'User not found.', 'not_found');
  if (target.id === scope.user.id) fail(400, 'You cannot delete your own account.', 'self_delete');
  if (target.role_id === 'super_admin') {
    if (scope.user.role !== 'super_admin') fail(403, 'Only a Super Administrator can delete another Super Administrator.', 'forbidden');
    if ((await countSuperAdmins(env)) <= 1) fail(400, 'At least one Super Administrator is required.', 'last_super_admin');
  }

  const keyRows = await env.DB.prepare(
    `SELECT DISTINCT storage_key FROM attachments WHERE uploader_id = ? OR email_id IN (SELECT id FROM emails WHERE user_id = ?)`,
  )
    .bind(target.id, target.id)
    .all<{ storage_key: string }>();
  const keys = new Set<string>(keyRows.results.map((r) => r.storage_key));
  if (target.avatar_key) keys.add(target.avatar_key);
  const keyList = [...keys].filter(Boolean);
  try {
    await deleteBlobs(env, keyList);
  } catch (err) {
    console.error('admin user delete: storage cleanup failed', err);
  }

  await env.DB.prepare(`DELETE FROM users WHERE id = ?`).bind(target.id).run();
  await writeAudit(env, {
    actorUserId: scope.user.id,
    actorEmail: scope.user.email,
    action: 'admin.user.delete',
    targetType: 'user',
    targetId: target.id,
    metadata: { email: target.email, role_id: target.role_id, objects_deleted: keyList.length },
    ip: scope.ip,
  });
  return c.json({ ok: true });
});

// ============================================================================
// Domains — helpers
// ============================================================================

interface DomainDbRow {
  id: string;
  name: string;
  status: 'pending' | 'verified' | 'failed' | 'disabled';
  is_primary: number;
  catch_all: number;
  catch_all_target: string | null;
  dkim_selector: string;
  dkim_public_key: string | null;
  dkim_private_key: string | null;
  spf_include: string | null;
  mx_host: string | null;
  dmarc_policy: 'none' | 'quarantine' | 'reject';
  sending_policy: 'allow' | 'authenticated_only' | 'deny';
  daily_send_limit: number;
  verified_at: string | null;
  last_checked_at: string | null;
  dns_checks: string;
  cf_zone_id: string | null;
  cf_account_id: string | null;
  cf_routing_enabled: number;
  cf_catch_all_worker: number;
  cf_sending_enabled: number;
  cf_return_path: string | null;
  cf_last_setup_at: string | null;
  cf_last_error: string | null;
  created_at: string;
  updated_at: string;
  mailbox_count: number;
}

interface DnsCheckState {
  status: 'pass' | 'fail' | 'pending';
  found?: string;
  detail?: string;
}

type DnsCheckMap = Record<string, DnsCheckState>;

const DOMAIN_SELECT = `SELECT d.id, d.name, d.status, d.is_primary, d.catch_all, d.catch_all_target, d.dkim_selector,
    d.dkim_public_key, d.dkim_private_key, d.spf_include, d.mx_host, d.dmarc_policy, d.sending_policy, d.daily_send_limit,
    d.verified_at, d.last_checked_at, d.dns_checks, d.cf_zone_id, d.cf_account_id, d.cf_routing_enabled,
    d.cf_catch_all_worker, d.cf_sending_enabled, d.cf_return_path, d.cf_last_setup_at, d.cf_last_error,
    d.created_at, d.updated_at,
    (SELECT COUNT(*) FROM mailboxes m WHERE m.domain_id = d.id) AS mailbox_count
  FROM domains d`;

function normalizeDnsChecks(raw: string | null | undefined): DnsCheckMap {
  const parsed = safeJsonParse<unknown>(raw, {});
  if (!isPlainObject(parsed)) return {};
  const out: DnsCheckMap = {};
  for (const key of ['mx', 'spf', 'dkim', 'dmarc']) {
    const entry = parsed[key];
    if (isPlainObject(entry)) {
      const status = entry.status === 'pass' || entry.status === 'fail' || entry.status === 'pending' ? entry.status : 'pending';
      out[key] = {
        status,
        ...(typeof entry.found === 'string' ? { found: entry.found } : {}),
        ...(typeof entry.detail === 'string' ? { detail: entry.detail } : {}),
      };
    }
  }
  return out;
}

export function mapDomainRow(row: DomainDbRow, settings: SystemSettings): AdminDomainRow {
  const mxHost = row.mx_host || settings.mx_host;
  const spfInclude = row.spf_include || settings.spf_include;
  const checks = normalizeDnsChecks(row.dns_checks);
  const selector = row.dkim_selector || 'mail';
  const isCloudflare = Boolean(row.cf_zone_id);
  const statusOf = (key: string): 'pass' | 'fail' | 'pending' => checks[key]?.status || 'pending';
  const dmarcRecord: DnsRecord = {
    key: 'dmarc',
    type: 'TXT',
    host: '_dmarc',
    name: `_dmarc.${row.name}`,
    value: `v=DMARC1; p=${row.dmarc_policy}; rua=mailto:dmarc@${row.name}; pct=100`,
    ttl: 'Auto',
    status: statusOf('dmarc'),
    ...(checks.dmarc?.found ? { found: checks.dmarc.found } : {}),
  };
  const records: DnsRecord[] = isCloudflare
    ? [
        {
          key: 'mx',
          type: 'MX',
          host: '@',
          name: row.name,
          value: 'route1.mx.cloudflare.net; route2.mx.cloudflare.net; route3.mx.cloudflare.net',
          priority: 10,
          ttl: 'Auto',
          status: statusOf('mx'),
          ...(checks.mx?.found ? { found: checks.mx.found } : {}),
        },
        {
          key: 'spf',
          type: 'TXT',
          host: '@',
          name: row.name,
          value: 'v=spf1 include:_spf.mx.cloudflare.net ~all',
          ttl: 'Auto',
          status: statusOf('spf'),
          ...(checks.spf?.found ? { found: checks.spf.found } : {}),
        },
        {
          key: 'dkim',
          type: 'TXT',
          host: 'cf-bounce._domainkey',
          name: `cf-bounce._domainkey.${row.name}`,
          value: 'Managed by Cloudflare Email Sending',
          ttl: 'Auto',
          status: statusOf('dkim'),
          ...(checks.dkim?.found ? { found: checks.dkim.found } : {}),
        },
        dmarcRecord,
      ]
    : [
        {
          key: 'mx',
          type: 'MX',
          host: '@',
          name: row.name,
          value: `10 ${mxHost}`,
          priority: 10,
          ttl: 'Auto',
          status: statusOf('mx'),
          ...(checks.mx?.found ? { found: checks.mx.found } : {}),
        },
        {
          key: 'spf',
          type: 'TXT',
          host: '@',
          name: row.name,
          value: `v=spf1 include:${spfInclude} ~all`,
          ttl: 'Auto',
          status: statusOf('spf'),
          ...(checks.spf?.found ? { found: checks.spf.found } : {}),
        },
        {
          key: 'dkim',
          type: 'TXT',
          host: `${selector}._domainkey`,
          name: `${selector}._domainkey.${row.name}`,
          value: `v=DKIM1; k=rsa; p=${row.dkim_public_key || ''}`,
          ttl: 'Auto',
          status: statusOf('dkim'),
          ...(checks.dkim?.found ? { found: checks.dkim.found } : {}),
        },
        dmarcRecord,
      ];
  return {
    id: row.id,
    name: row.name,
    status: row.status,
    is_primary: Boolean(row.is_primary),
    catch_all: Boolean(row.catch_all),
    catch_all_target: row.catch_all_target,
    dkim_selector: selector,
    dmarc_policy: row.dmarc_policy,
    sending_policy: row.sending_policy,
    daily_send_limit: num(row.daily_send_limit),
    spf_include: spfInclude,
    mx_host: mxHost,
    verified_at: row.verified_at,
    last_checked_at: row.last_checked_at,
    created_at: row.created_at,
    mailbox_count: num(row.mailbox_count),
    dkim_public_key: row.dkim_public_key,
    dns_checks: checks,
    dns_records: records,
    cloudflare: isCloudflare
      ? {
          zone_id: row.cf_zone_id,
          account_id: row.cf_account_id,
          routing_enabled: Boolean(row.cf_routing_enabled),
          catch_all_worker: Boolean(row.cf_catch_all_worker),
          sending_enabled: Boolean(row.cf_sending_enabled),
          return_path: row.cf_return_path,
          last_setup_at: row.cf_last_setup_at,
          last_error: row.cf_last_error,
        }
      : null,
  };
}

async function generateDkimKeys(env: Bindings): Promise<{ publicKey: string | null; encryptedPrivateKey: string | null }> {
  try {
    const pair = (await crypto.subtle.generateKey(
      { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' },
      true,
      ['sign', 'verify'],
    )) as CryptoKeyPair;
    const spki = await crypto.subtle.exportKey('spki', pair.publicKey);
    const pkcs8 = await crypto.subtle.exportKey('pkcs8', pair.privateKey);
    const secret = env.ENCRYPTION_KEY || env.SESSION_SECRET || 'aeromail-development-secret';
    return {
      publicKey: bytesToBase64(new Uint8Array(spki)),
      encryptedPrivateKey: await encryptSecret(bytesToBase64(new Uint8Array(pkcs8)), secret),
    };
  } catch (err) {
    console.error('DKIM key generation failed', err);
    return { publicKey: null, encryptedPrivateKey: null };
  }
}

export async function loadDomainRow(env: Bindings, id: string): Promise<DomainDbRow | null> {
  return env.DB.prepare(`${DOMAIN_SELECT} WHERE d.id = ?`).bind(id).first<DomainDbRow>();
}

function normalizeDomainName(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//, '')
    .replace(/^\/\//, '')
    .replace(/\/+$/, '')
    .replace(/\.$/, '');
}

// ============================================================================
// Domains — list, add, update
// ============================================================================

adminRoutes.get('/domains', async (c) => {
  const scope = await requireAdmin(c, 'domains.view');
  const env = c.env;
  const settings = await loadSettings(env);
  const ds = domainScopeSql(scope, 'd');
  const rows = await env.DB.prepare(`${DOMAIN_SELECT} WHERE 1 = 1 ${ds.sql} ORDER BY d.is_primary DESC, d.name ASC`)
    .bind(...ds.args)
    .all<DomainDbRow>();
  return c.json({ domains: rows.results.map((row) => mapDomainRow(row, settings)) });
});

const createDomainSchema = z.object({
  name: z.string().trim().min(1, 'Domain name is required').max(300),
});

adminRoutes.post('/domains', async (c) => {
  const scope = await requireAdmin(c, 'domains.manage');
  const env = c.env;
  if (scope.user.role !== 'super_admin' && scope.user.role !== 'admin') {
    fail(403, 'Only a Super Administrator or Administrator can add domains.', 'forbidden');
  }
  const body = await parseBody(c, createDomainSchema);
  const name = normalizeDomainName(body.name);
  if (!isValidDomain(name)) fail(400, 'Enter a valid domain name, for example example.com.', 'invalid_domain');
  const existing = await env.DB.prepare(`SELECT id FROM domains WHERE lower(name) = ?`).bind(name).first<{ id: string }>();
  if (existing) fail(409, 'That domain is already configured.', 'domain_exists');

  const settings = await loadSettings(env);

  // Cloudflare is the default path: the connected API token sets up MX, SPF,
  // DMARC, Email Routing (catch-all to this Worker), and Email Sending.
  const cfAuth = await getCloudflareAuth(env);
  if (cfAuth) {
    const setup = await setupCloudflareDomain(env, { name, actor: { id: scope.user.id, email: scope.user.email } });
    await writeAudit(env, {
      actorUserId: scope.user.id,
      actorEmail: scope.user.email,
      action: 'admin.domain.cloudflare_setup',
      targetType: 'domain',
      targetId: setup.domainId,
      metadata: { name, zone_id: setup.zone.id, steps: setup.result.steps.map((s) => ({ key: s.key, ok: s.ok })) },
      ip: scope.ip,
    });
    const row = await loadDomainRow(env, setup.domainId);
    if (!row) fail(500, 'Domain could not be loaded after setup.', 'internal_error');
    const payload: CloudflareDomainSetupResponse = {
      domain: mapDomainRow(row, settings),
      created: setup.created,
      steps: setup.result.steps,
      verified: setup.result.verified,
      worker_name: setup.result.workerName,
    };
    return c.json(payload, 201);
  }
  if (env.DEMO_MODE !== 'true') {
    fail(400, 'Connect your Cloudflare API token first. Open Admin → Cloudflare to add it.', 'cloudflare_not_connected');
  }

  // Demo-mode fallback without a Cloudflare token: manual DNS records.
  const { publicKey, encryptedPrivateKey } = await generateDkimKeys(env);
  const now = nowIso();
  const id = newId('dom');
  await env.DB.prepare(
    `INSERT INTO domains (id, name, status, is_primary, catch_all, catch_all_target, dkim_selector, dkim_public_key,
       dkim_private_key, spf_include, mx_host, dmarc_policy, sending_policy, daily_send_limit, dns_checks, created_at, updated_at)
     VALUES (?, ?, 'pending', 0, 0, NULL, 'mail', ?, ?, ?, ?, 'quarantine', 'allow', 0, '{}', ?, ?)`,
  )
    .bind(id, name, publicKey, encryptedPrivateKey, settings.spf_include, settings.mx_host, now, now)
    .run();
  await writeAudit(env, {
    actorUserId: scope.user.id,
    actorEmail: scope.user.email,
    action: 'admin.domain.create',
    targetType: 'domain',
    targetId: id,
    metadata: { name, dkim_generated: Boolean(publicKey) },
    ip: scope.ip,
  });
  const row = await loadDomainRow(env, id);
  if (!row) fail(500, 'Domain could not be loaded after creation.', 'internal_error');
  return c.json({ domain: mapDomainRow(row, settings), steps: [], verified: false, worker_name: '' }, 201);
});

const updateDomainSchema = z.object({
  catch_all: z.boolean().optional(),
  catch_all_target: z.string().trim().max(254).nullable().optional(),
  sending_policy: z.enum(['allow', 'authenticated_only', 'deny']).optional(),
  dmarc_policy: z.enum(['none', 'quarantine', 'reject']).optional(),
  daily_send_limit: z.coerce.number().int().min(0).max(10_000_000).optional(),
  spf_include: z.string().trim().min(1).max(255).optional(),
  mx_host: z.string().trim().min(1).max(255).optional(),
});

adminRoutes.patch('/domains/:id', async (c) => {
  const scope = await requireAdmin(c, 'domains.manage');
  const env = c.env;
  const id = c.req.param('id');
  const domain = await loadDomainRow(env, id);
  if (!domain) fail(404, 'Domain not found.', 'not_found');
  assertDomainInScope(scope, domain.id);
  const body = await parseBody(c, updateDomainSchema);

  const nextCatchAll = body.catch_all ?? Boolean(domain.catch_all);
  let nextCatchTarget = body.catch_all_target === undefined ? domain.catch_all_target : body.catch_all_target;
  if (nextCatchTarget === '') nextCatchTarget = null;
  if (nextCatchTarget && !isValidEmail(nextCatchTarget)) {
    fail(400, 'Catch-all target must be a valid email address.', 'invalid_email');
  }
  if (nextCatchAll && !nextCatchTarget) {
    fail(400, 'A catch-all target email address is required when catch-all is enabled.', 'catch_all_target');
  }

  const nextDmarc = body.dmarc_policy ?? domain.dmarc_policy;
  const nextSpf = body.spf_include ?? domain.spf_include ?? '';
  const nextMx = body.mx_host ?? domain.mx_host ?? '';
  const spfOrMxChanged = (body.spf_include !== undefined && body.spf_include !== domain.spf_include) ||
    (body.mx_host !== undefined && body.mx_host !== domain.mx_host);
  const dmarcChanged = body.dmarc_policy !== undefined && body.dmarc_policy !== domain.dmarc_policy;

  const checks = normalizeDnsChecks(domain.dns_checks);
  if (spfOrMxChanged || dmarcChanged) {
    if (body.spf_include !== undefined && body.spf_include !== domain.spf_include) {
      checks.spf = { status: 'pending', detail: 'SPF include changed; verify DNS again.' };
    }
    if (body.mx_host !== undefined && body.mx_host !== domain.mx_host) {
      checks.mx = { status: 'pending', detail: 'MX host changed; verify DNS again.' };
    }
    if (dmarcChanged) {
      checks.dmarc = { status: 'pending', detail: 'DMARC policy changed; verify DNS again.' };
    }
  }
  const nextStatus = spfOrMxChanged || dmarcChanged ? 'pending' : domain.status;
  const nextVerifiedAt = spfOrMxChanged || dmarcChanged ? null : domain.verified_at;
  const now = nowIso();

  await env.DB.prepare(
    `UPDATE domains SET catch_all = ?, catch_all_target = ?, sending_policy = ?, dmarc_policy = ?, daily_send_limit = ?,
       spf_include = ?, mx_host = ?, dns_checks = ?, status = ?, verified_at = ?, updated_at = ? WHERE id = ?`,
  )
    .bind(
      nextCatchAll ? 1 : 0,
      nextCatchTarget,
      body.sending_policy ?? domain.sending_policy,
      nextDmarc,
      body.daily_send_limit ?? domain.daily_send_limit,
      nextSpf,
      nextMx,
      JSON.stringify(checks),
      nextStatus,
      nextVerifiedAt,
      now,
      domain.id,
    )
    .run();

  await writeAudit(env, {
    actorUserId: scope.user.id,
    actorEmail: scope.user.email,
    action: 'admin.domain.update',
    targetType: 'domain',
    targetId: domain.id,
    metadata: {
      name: domain.name,
      changed_keys: Object.keys(body),
      ...(spfOrMxChanged || dmarcChanged ? { verification_reset: true } : {}),
    },
    ip: scope.ip,
  });
  const settings = await loadSettings(env);
  const updated = await loadDomainRow(env, domain.id);
  if (!updated) fail(404, 'Domain not found after update.', 'not_found');
  return c.json({ domain: mapDomainRow(updated, settings) });
});

// ============================================================================
// Domains — DNS verification, DKIM rotation, removal
// ============================================================================

function cleanTxtValue(raw: string): string {
  return raw
    .trim()
    .replace(/^"|"$/g, '')
    .replace(/"\s+"/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

async function dohLookup(name: string, type: 'MX' | 'TXT'): Promise<{ data: string[]; error?: string }> {
  const url = `https://cloudflare-dns.com/dns-query?name=${encodeURIComponent(name)}&type=${type}`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 6000);
  try {
    const res = await fetch(url, { headers: { accept: 'application/dns-json' }, signal: controller.signal });
    if (!res.ok) return { data: [], error: `DNS lookup failed with HTTP ${res.status}.` };
    const json = (await res.json()) as { Answer?: { data?: unknown }[] };
    const data = Array.isArray(json.Answer)
      ? json.Answer.map((a) => String(a.data ?? '').trim()).filter(Boolean)
      : [];
    return { data };
  } catch (err) {
    console.error('DoH lookup failed', name, type, err);
    return { data: [], error: 'DNS lookup failed or timed out. Publish the records and try again.' };
  } finally {
    clearTimeout(timer);
  }
}

adminRoutes.post('/domains/:id/verify', async (c) => {
  const scope = await requireAdmin(c, 'domains.manage');
  const env = c.env;
  const id = c.req.param('id');
  const domain = await loadDomainRow(env, id);
  if (!domain) fail(404, 'Domain not found.', 'not_found');
  assertDomainInScope(scope, domain.id);

  let simulate = false;
  const rawText = await c.req.text();
  if (rawText.trim()) {
    try {
      const parsed = JSON.parse(rawText) as unknown;
      if (!isPlainObject(parsed)) fail(400, 'Request body must be a JSON object.', 'invalid_json');
      simulate = parsed.simulate === true;
    } catch (err) {
      if (err instanceof Error && err.name === 'HttpError') throw err;
      fail(400, 'Request body must be valid JSON.', 'invalid_json');
    }
  }

  const settings = await loadSettings(env);
  const mxHost = (domain.mx_host || settings.mx_host || '').replace(/\.$/, '');
  const spfInclude = (domain.spf_include || settings.spf_include || '').trim();
  const selector = domain.dkim_selector || 'mail';
  const publicKey = domain.dkim_public_key || '';
  const dmarcPolicy = domain.dmarc_policy;
  const cfManaged = Boolean(domain.cf_zone_id);
  const simulated = simulate && env.DEMO_MODE === 'true';
  let checks: DnsCheckMap;

  if (simulated) {
    checks = {
      mx: {
        status: 'pass',
        found: cfManaged ? 'route1.mx.cloudflare.net; route2.mx.cloudflare.net; route3.mx.cloudflare.net' : `10 ${mxHost}`,
        detail: 'Simulated in demo mode.',
      },
      spf: {
        status: 'pass',
        found: cfManaged ? 'v=spf1 include:_spf.mx.cloudflare.net ~all' : `v=spf1 include:${spfInclude} ~all`,
        detail: 'Simulated in demo mode.',
      },
      dkim: {
        status: 'pass',
        found: cfManaged ? 'v=DKIM1; k=rsa; p=… (Cloudflare Email Sending)' : `v=DKIM1; k=rsa; p=${publicKey.slice(0, 48)}${publicKey ? '…' : ''}`,
        detail: 'Simulated in demo mode.',
      },
      dmarc: {
        status: 'pass',
        found: `v=DMARC1; p=${dmarcPolicy}; rua=mailto:dmarc@${domain.name}; pct=100`,
        detail: 'Simulated in demo mode.',
      },
    };
  } else {
    const [mxRes, spfRes, dkimRes, dmarcRes, cfDkimRes] = await Promise.all([
      dohLookup(domain.name, 'MX'),
      dohLookup(domain.name, 'TXT'),
      dohLookup(`${selector}._domainkey.${domain.name}`, 'TXT'),
      dohLookup(`_dmarc.${domain.name}`, 'TXT'),
      cfManaged ? dohLookup(`cf-bounce._domainkey.${domain.name}`, 'TXT') : Promise.resolve({ data: [] as string[], error: undefined as string | undefined }),
    ]);

    const mxFound = mxRes.data.join('; ').slice(0, 300);
    const mxTarget = mxHost.toLowerCase().replace(/\.$/, '');
    const mxPass = mxRes.data.some((record) =>
      record
        .toLowerCase()
        .split(/\s+/)
        .some((part) => {
          const host = part.replace(/\.$/, '');
          return (cfManaged && host.endsWith('.mx.cloudflare.net')) || (!cfManaged && Boolean(mxTarget) && host === mxTarget);
        }),
    );
    const mxCheck: DnsCheckState = {
      status: mxPass ? 'pass' : 'fail',
      found: mxFound || mxRes.error || '',
      ...(mxPass
        ? {}
        : {
            detail:
              mxRes.error ||
              (cfManaged
                ? 'Expected Cloudflare Email Routing MX records (route1.mx.cloudflare.net, route2.mx.cloudflare.net, route3.mx.cloudflare.net).'
                : `Expected an MX record pointing to ${mxHost}.`),
          }),
    };

    const spfRecords = spfRes.data.map(cleanTxtValue);
    const spfFound = spfRecords.join('; ').slice(0, 300);
    const spfNeedle = cfManaged ? '_spf.mx.cloudflare.net' : spfInclude.toLowerCase();
    const spfPass = spfRecords.some((record) => {
      const lower = record.toLowerCase();
      return lower.startsWith('v=spf1') && (!spfNeedle || lower.includes(spfNeedle));
    });
    const spfCheck: DnsCheckState = {
      status: spfPass ? 'pass' : 'fail',
      found: spfFound || spfRes.error || '',
      ...(spfPass
        ? {}
        : {
            detail:
              spfRes.error ||
              (cfManaged
                ? 'Expected a TXT record starting with v=spf1 and including _spf.mx.cloudflare.net.'
                : `Expected a TXT record starting with v=spf1 and including ${spfInclude}.`),
          }),
    };

    const cfDkimRecords = cfDkimRes.data.map(cleanTxtValue);
    const dkimRecords = dkimRes.data.map(cleanTxtValue);
    const useCfDkim = cfManaged;
    const dkimFound = (useCfDkim ? cfDkimRecords : dkimRecords).join('; ').slice(0, 300);
    const dkimPass = useCfDkim
      ? cfDkimRecords.some((record) => record.toLowerCase().startsWith('v=dkim1'))
      : Boolean(publicKey) &&
        dkimRecords.some((record) => {
          const lower = record.toLowerCase();
          if (!lower.startsWith('v=dkim1')) return false;
          const pk = publicKey.toLowerCase();
          return lower.includes(`p=${pk}`) || lower.includes(`p=${pk.slice(0, 80)}`);
        });
    const dkimCheck: DnsCheckState = {
      status: dkimPass ? 'pass' : 'fail',
      found: dkimFound || (useCfDkim ? cfDkimRes.error : dkimRes.error) || '',
      ...(dkimPass
        ? {}
        : {
            detail:
              (useCfDkim ? cfDkimRes.error : dkimRes.error) ||
              (useCfDkim
                ? `Expected a Cloudflare Email Sending DKIM record at cf-bounce._domainkey.${domain.name}.`
                : publicKey
                  ? `Expected a TXT record at ${selector}._domainkey.${domain.name} with the generated public key.`
                  : 'No DKIM key exists for this domain. Rotate DKIM first.'),
          }),
    };

    const dmarcRecords = dmarcRes.data.map(cleanTxtValue);
    const dmarcFound = dmarcRecords.join('; ').slice(0, 300);
    const dmarcPass = dmarcRecords.some((record) => {
      const lower = record.toLowerCase();
      if (!lower.startsWith('v=dmarc1')) return false;
      if (cfManaged) return true; // Cloudflare setup leaves an existing DMARC record unchanged.
      return new RegExp(`(?:^|;)\\s*p\\s*=\\s*${dmarcPolicy}(?:\\s|;|$)`).test(lower);
    });
    const dmarcCheck: DnsCheckState = {
      status: dmarcPass ? 'pass' : 'fail',
      found: dmarcFound || dmarcRes.error || '',
      ...(dmarcPass
        ? {}
        : {
            detail:
              dmarcRes.error ||
              (cfManaged
                ? `Expected a DMARC TXT record at _dmarc.${domain.name}.`
                : `Expected a TXT record at _dmarc.${domain.name} with v=DMARC1 and p=${dmarcPolicy}.`),
          }),
    };

    checks = { mx: mxCheck, spf: spfCheck, dkim: dkimCheck, dmarc: dmarcCheck };
  }

  // For Cloudflare-managed domains, MX + SPF mean inbound routing works. DKIM and
  // DMARC stay visible as checks without blocking mailbox creation.
  const allPass = cfManaged
    ? checks.mx?.status === 'pass' && checks.spf?.status === 'pass'
    : checks.mx?.status === 'pass' && checks.spf?.status === 'pass' && checks.dkim?.status === 'pass' && checks.dmarc?.status === 'pass';
  const now = nowIso();
  const nextStatus = domain.status === 'disabled' ? 'disabled' : allPass ? 'verified' : 'pending';
  const nextVerifiedAt = allPass ? now : null;
  await env.DB.prepare(
    `UPDATE domains SET status = ?, dns_checks = ?, last_checked_at = ?, verified_at = ?, updated_at = ? WHERE id = ?`,
  )
    .bind(nextStatus, JSON.stringify(checks), now, nextVerifiedAt, now, domain.id)
    .run();
  await writeAudit(env, {
    actorUserId: scope.user.id,
    actorEmail: scope.user.email,
    action: 'admin.domain.verify',
    targetType: 'domain',
    targetId: domain.id,
    metadata: { domain: domain.name, status: nextStatus, simulated },
    ip: scope.ip,
  });
  const updated = await loadDomainRow(env, domain.id);
  if (!updated) fail(404, 'Domain not found after verification.', 'not_found');
  return c.json({ domain: mapDomainRow(updated, settings) });
});

adminRoutes.post('/domains/:id/dkim/rotate', async (c) => {
  const scope = await requireAdmin(c, 'domains.manage');
  const env = c.env;
  const id = c.req.param('id');
  const domain = await loadDomainRow(env, id);
  if (!domain) fail(404, 'Domain not found.', 'not_found');
  assertDomainInScope(scope, domain.id);
  if (domain.cf_zone_id) {
    fail(400, 'This domain uses Cloudflare Email Sending DKIM. Cloudflare manages and rotates the DKIM key for you.', 'cloudflare_dkim_managed');
  }
  const { publicKey, encryptedPrivateKey } = await generateDkimKeys(env);
  if (!publicKey) fail(500, 'DKIM key generation failed. Try again.', 'dkim_failed');
  const checks = normalizeDnsChecks(domain.dns_checks);
  checks.dkim = { status: 'pending', detail: 'DKIM key rotated. Publish the new TXT record and verify DNS.' };
  const now = nowIso();
  await env.DB.prepare(
    `UPDATE domains SET dkim_public_key = ?, dkim_private_key = ?, dns_checks = ?, status = 'pending', verified_at = NULL,
       last_checked_at = NULL, updated_at = ? WHERE id = ?`,
  )
    .bind(publicKey, encryptedPrivateKey, JSON.stringify(checks), now, domain.id)
    .run();
  await writeAudit(env, {
    actorUserId: scope.user.id,
    actorEmail: scope.user.email,
    action: 'admin.domain.dkim_rotate',
    targetType: 'domain',
    targetId: domain.id,
    metadata: { domain: domain.name },
    ip: scope.ip,
  });
  const settings = await loadSettings(env);
  const updated = await loadDomainRow(env, domain.id);
  if (!updated) fail(404, 'Domain not found after DKIM rotation.', 'not_found');
  return c.json({ domain: mapDomainRow(updated, settings) });
});

adminRoutes.delete('/domains/:id', async (c) => {
  const scope = await requireAdmin(c, 'domains.manage');
  const env = c.env;
  if (scope.user.role !== 'super_admin' && scope.user.role !== 'admin') {
    fail(403, 'Only a Super Administrator or Administrator can remove domains.', 'forbidden');
  }
  const id = c.req.param('id');
  const domain = await loadDomainRow(env, id);
  if (!domain) fail(404, 'Domain not found.', 'not_found');
  if (domain.is_primary) fail(409, 'The primary domain cannot be removed.', 'primary_domain');
  if (num(domain.mailbox_count) > 0) {
    fail(409, 'This domain still has mailboxes. Move or delete those accounts first.', 'domain_in_use');
  }
  await env.DB.prepare(`DELETE FROM domains WHERE id = ?`).bind(domain.id).run();
  await writeAudit(env, {
    actorUserId: scope.user.id,
    actorEmail: scope.user.email,
    action: 'admin.domain.delete',
    targetType: 'domain',
    targetId: domain.id,
    metadata: { name: domain.name },
    ip: scope.ip,
  });
  return c.json({ ok: true });
});

// ============================================================================
// Email operations — privacy-respecting metadata logs
// ============================================================================

adminRoutes.get('/email-logs', async (c) => {
  const scope = await requireAdmin(c, 'email.logs.view');
  const env = c.env;
  const { page, limit, offset } = parsePagination(c.req.query('page'), c.req.query('limit'), 50, 100);
  const directionRaw = (c.req.query('direction') || '').trim().toLowerCase();
  if (directionRaw && directionRaw !== 'inbound' && directionRaw !== 'outbound') {
    fail(400, 'Direction must be inbound or outbound.', 'invalid_direction');
  }
  const statusRaw = (c.req.query('status') || '').trim().toLowerCase();
  const q = (c.req.query('q') || '').trim();
  const domainRaw = (c.req.query('domain') || '').trim().toLowerCase();
  const ls = logScopeSql(scope, 'l');

  const where: string[] = [];
  const whereArgs: string[] = [];
  if (directionRaw) {
    where.push('l.direction = ?');
    whereArgs.push(directionRaw);
  }
  if (statusRaw) {
    where.push('lower(l.status) = ?');
    whereArgs.push(statusRaw);
  }
  if (q) {
    where.push(`(lower(l.from_address) LIKE ? ESCAPE '\\' OR lower(l.to_address) LIKE ? ESCAPE '\\')`);
    whereArgs.push(likeParam(q), likeParam(q));
  }
  if (domainRaw) {
    where.push(
      `(lower(substr(l.from_address, instr(l.from_address, '@') + 1)) = ?
        OR lower(substr(l.to_address, instr(l.to_address, '@') + 1)) = ?)`,
    );
    whereArgs.push(domainRaw, domainRaw);
  }
  const filterSql = where.length ? ` AND ${where.join(' AND ')}` : '';
  const filteredSql = ` AND 1 = 1 ${filterSql} ${ls.sql}`;
  const filteredArgs = [...whereArgs, ...ls.args];
  const scopeOnlySql = ` AND 1 = 1 ${ls.sql}`;

  // Last 7 UTC days including today.
  const days: string[] = [];
  const nowDate = new Date();
  const midnightUtc = Date.UTC(nowDate.getUTCFullYear(), nowDate.getUTCMonth(), nowDate.getUTCDate());
  for (let i = 6; i >= 0; i -= 1) days.push(new Date(midnightUtc - i * 86_400_000).toISOString().slice(0, 10));
  const sevenDayStart = `${days[0]}T00:00:00.000Z`;

  const [countRow, logRows, dirRows, statusRows, spamRow, dayRows] = await Promise.all([
    env.DB.prepare(`SELECT COUNT(*) AS n FROM email_logs l WHERE 1 = 1 ${filteredSql}`)
      .bind(...filteredArgs)
      .first<{ n: number }>(),
    env.DB.prepare(
      `SELECT l.id, l.delivery_id, l.email_id, l.direction, l.from_address, l.to_address, l.status, l.detail,
              l.size_bytes, l.provider, l.created_at, l.updated_at, d.attempts, d.bounce_type, d.recipient_kind
       FROM email_logs l LEFT JOIN email_delivery d ON d.id = l.delivery_id
       WHERE 1 = 1 ${filteredSql}
       ORDER BY l.created_at DESC LIMIT ? OFFSET ?`,
    )
      .bind(...filteredArgs, limit, offset)
      .all<{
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
        attempts: number | null;
        bounce_type: string | null;
        recipient_kind: string | null;
      }>(),
    env.DB.prepare(`SELECT l.direction, COUNT(*) AS n FROM email_logs l WHERE 1 = 1 ${scopeOnlySql} GROUP BY l.direction`)
      .bind(...ls.args)
      .all<{ direction: string; n: number }>(),
    env.DB.prepare(`SELECT l.status, COUNT(*) AS n FROM email_logs l WHERE 1 = 1 ${scopeOnlySql} GROUP BY l.status`)
      .bind(...ls.args)
      .all<{ status: string; n: number }>(),
    env.DB.prepare(
      `SELECT COUNT(*) AS n FROM email_logs l WHERE 1 = 1 ${scopeOnlySql} AND l.direction = 'inbound' AND l.status = 'spam'`,
    )
      .bind(...ls.args)
      .first<{ n: number }>(),
    env.DB.prepare(
      `SELECT substr(l.created_at, 1, 10) AS day, l.direction, COUNT(*) AS n
       FROM email_logs l WHERE l.created_at >= ? ${ls.sql}
       GROUP BY day, l.direction`,
    )
      .bind(sevenDayStart, ...ls.args)
      .all<{ day: string; direction: string; n: number }>(),
  ]);

  const byStatus: Record<string, number> = {};
  for (const row of statusRows.results) byStatus[row.status] = num(row.n);
  let incoming = 0;
  let outgoing = 0;
  for (const row of dirRows.results) {
    if (row.direction === 'inbound') incoming = num(row.n);
    if (row.direction === 'outbound') outgoing = num(row.n);
  }
  const dayMap = new Map<string, { day: string; incoming: number; outgoing: number }>();
  for (const day of days) dayMap.set(day, { day, incoming: 0, outgoing: 0 });
  for (const row of dayRows.results) {
    const entry = dayMap.get(row.day);
    if (!entry) continue;
    if (row.direction === 'inbound') entry.incoming += num(row.n);
    if (row.direction === 'outbound') entry.outgoing += num(row.n);
  }

  const logs: AdminEmailLogRow[] = logRows.results.map((r) => ({
    id: r.id,
    delivery_id: r.delivery_id,
    email_id: r.email_id,
    direction: r.direction,
    from_address: r.from_address,
    to_address: r.to_address,
    status: r.status,
    detail: r.detail,
    size_bytes: num(r.size_bytes),
    provider: r.provider,
    created_at: r.created_at,
    updated_at: r.updated_at,
    attempts: num(r.attempts),
    bounce_type: r.bounce_type,
    recipient_kind: r.recipient_kind,
  }));
  const total = num(countRow?.n);
  const body: AdminEmailLogsResponse = {
    logs,
    total,
    page,
    limit,
    total_pages: totalPages(total, limit),
    stats: {
      incoming,
      outgoing,
      delivered: num(byStatus.delivered),
      failed: num(byStatus.failed),
      bounced: num(byStatus.bounced),
      queued: num(byStatus.queued) + num(byStatus.deferred) + num(byStatus.scheduled),
      spam: num(spamRow?.n),
      by_status: byStatus,
      by_day: days.map((day) => dayMap.get(day)!),
    },
  };
  return c.json(body);
});

// ============================================================================
// Narrowly controlled, audited message content access (Super Administrator only)
// ============================================================================

const contentAccessSchema = z.object({
  email_id: z.string().trim().min(1, 'Message ID is required').max(120),
  reason: z.string().trim().min(10, 'Give a specific reason of at least 10 characters').max(500),
});

adminRoutes.post('/content-access', async (c) => {
  const scope = await requireAdmin(c, 'email.content.access');
  if (scope.user.role !== 'super_admin') {
    fail(403, 'Only a Super Administrator can access message content.', 'forbidden');
  }
  const env = c.env;
  const body = await parseBody(c, contentAccessSchema);
  const email = await env.DB.prepare(
    `SELECT e.id, e.thread_id, e.user_id, e.from_name, e.from_email, e.to_json, e.cc_json, e.subject, e.body_html,
            e.body_text, e.created_at, e.folder, u.email AS owner_email
     FROM emails e LEFT JOIN users u ON u.id = e.user_id WHERE e.id = ?`,
  )
    .bind(body.email_id)
    .first<{
      id: string;
      thread_id: string;
      user_id: string;
      from_name: string;
      from_email: string;
      to_json: string;
      cc_json: string;
      subject: string;
      body_html: string;
      body_text: string;
      created_at: string;
      folder: string;
      owner_email: string | null;
    }>();
  if (!email) fail(404, 'Message not found. It may have been deleted.', 'not_found');

  const now = nowIso();
  const accessId = newId('ca');
  await env.DB.prepare(
    `INSERT INTO admin_content_access (id, admin_user_id, admin_email, email_id, reason, created_at) VALUES (?, ?, ?, ?, ?, ?)`,
  )
    .bind(accessId, scope.user.id, scope.user.email, email.id, body.reason, now)
    .run();
  await writeAudit(env, {
    actorUserId: scope.user.id,
    actorEmail: scope.user.email,
    action: 'admin.email.content_access',
    targetType: 'email',
    targetId: email.id,
    metadata: { email_id: email.id, reason: body.reason, owner_user_id: email.user_id, owner_email: email.owner_email || '' },
    ip: scope.ip,
  });

  const to = safeJsonParse<unknown>(email.to_json, []);
  const cc = safeJsonParse<unknown>(email.cc_json, []);
  return c.json({
    access_id: accessId,
    accessed_at: now,
    reason: body.reason,
    email: {
      id: email.id,
      thread_id: email.thread_id,
      from_name: email.from_name,
      from_email: email.from_email,
      to_json: email.to_json,
      cc_json: email.cc_json,
      to,
      cc,
      subject: email.subject,
      body_html: email.body_html,
      body_text: email.body_text,
      created_at: email.created_at,
      folder: email.folder,
    },
  });
});

// ============================================================================
// Queue monitoring & retry
// ============================================================================

async function requeueDelivery(env: Bindings, deliveryId: string, scope: AdminScope): Promise<void> {
  const row = await env.DB.prepare(`SELECT id, user_id, status FROM email_delivery WHERE id = ?`)
    .bind(deliveryId)
    .first<{ id: string; user_id: string; status: string }>();
  if (!row) fail(404, 'Delivery not found.', 'not_found');
  if (!(await userInScope(env, scope, row.user_id))) {
    fail(403, 'This delivery is outside your assigned domains.', 'domain_scope');
  }
  if (row.status !== 'failed' && row.status !== 'deferred') {
    fail(400, 'Only failed or deferred deliveries can be retried.', 'invalid_status');
  }
  const now = nowIso();
  await env.DB.prepare(
    `UPDATE email_delivery SET status = 'queued', attempts = 0, last_error = NULL, next_attempt_at = NULL, updated_at = ? WHERE id = ?`,
  )
    .bind(now, row.id)
    .run();
  await env.DB.prepare(
    `UPDATE email_logs SET status = 'queued', detail = 'Requeued by administrator', updated_at = ? WHERE delivery_id = ?`,
  )
    .bind(now, row.id)
    .run();
  try {
    await env.EMAIL_QUEUE.send({ type: 'outbound', deliveryId: row.id });
  } catch (err) {
    console.error('queue retry send failed', err);
    const rollbackAt = nowIso();
    await env.DB.prepare(`UPDATE email_delivery SET status = ?, updated_at = ? WHERE id = ?`).bind(row.status, rollbackAt, row.id).run();
    await env.DB.prepare(`UPDATE email_logs SET status = ?, detail = 'Requeue failed: queue unavailable', updated_at = ? WHERE delivery_id = ?`)
      .bind(row.status, rollbackAt, row.id)
      .run();
    fail(503, 'Could not enqueue the delivery. Check the queue binding and try again.', 'queue_unavailable');
  }
}

adminRoutes.get('/queue', async (c) => {
  const scope = await requireAdmin(c, 'queue.manage');
  const env = c.env;
  const ds = deliveryScopeSql(scope, 'd');
  const [queue, jobRows, eventRows] = await Promise.all([
    getQueueStatus(env, scope),
    env.DB.prepare(
      `SELECT d.id, d.email_id, d.recipient_address, d.recipient_kind, d.status, d.provider, d.attempts, d.last_error,
              d.bounce_type, d.queued_at, d.next_attempt_at, d.updated_at,
              COALESCE(e.from_email, '') AS from_address, COALESCE(u.email, '') AS owner_email
       FROM email_delivery d
       LEFT JOIN emails e ON e.id = d.email_id
       LEFT JOIN users u ON u.id = d.user_id
       WHERE 1 = 1 ${ds.sql}
       ORDER BY d.updated_at DESC LIMIT 100`,
    )
      .bind(...ds.args)
      .all<QueueJobRow>(),
    scope.isDomainScoped
      ? env.DB.prepare(
          `SELECT id, actor_email, action, target_type, target_id, metadata, ip, created_at FROM audit_logs a
           WHERE a.actor_user_id = ? AND (a.action LIKE 'admin.queue.%' OR a.action LIKE 'queue.%')
           ORDER BY a.created_at DESC LIMIT 10`,
        )
          .bind(scope.user.id)
          .all<AuditDbRow>()
      : env.DB.prepare(
          `SELECT id, actor_email, action, target_type, target_id, metadata, ip, created_at FROM audit_logs a
           WHERE a.action LIKE 'admin.queue.%' OR a.action LIKE 'queue.%'
           ORDER BY a.created_at DESC LIMIT 10`,
        ).all<AuditDbRow>(),
  ]);

  const jobs: QueueJobRow[] = jobRows.results.map((j) => ({
    id: j.id,
    email_id: j.email_id,
    recipient_address: j.recipient_address,
    recipient_kind: j.recipient_kind,
    status: j.status,
    provider: j.provider,
    attempts: num(j.attempts),
    last_error: j.last_error,
    bounce_type: j.bounce_type,
    queued_at: j.queued_at,
    next_attempt_at: j.next_attempt_at,
    updated_at: j.updated_at,
    from_address: j.from_address || '',
    owner_email: j.owner_email || '',
  }));
  const body: AdminQueueResponse = {
    queue,
    jobs,
    recent_events: eventRows.results.map(auditFromRow),
  };
  return c.json(body);
});

const retryQueueSchema = z.object({
  delivery_id: z.string().trim().min(1).max(120).optional(),
  all_failed: z.boolean().optional(),
});

adminRoutes.post('/queue/retry', async (c) => {
  const scope = await requireAdmin(c, 'queue.manage');
  const env = c.env;
  const body = await parseBody(c, retryQueueSchema);
  const auditBase = { actorUserId: scope.user.id, actorEmail: scope.user.email, ip: scope.ip };

  if (body.delivery_id) {
    await requeueDelivery(env, body.delivery_id, scope);
    await writeAudit(env, {
      ...auditBase,
      action: 'admin.queue.retry',
      targetType: 'delivery',
      targetId: body.delivery_id,
      metadata: { delivery_id: body.delivery_id, all_failed: false },
    });
    return c.json({ ok: true, requeued: 1 });
  }

  if (body.all_failed) {
    const ds = deliveryScopeSql(scope, 'd');
    const rows = await env.DB.prepare(
      `SELECT d.id FROM email_delivery d WHERE d.status IN ('failed', 'deferred') ${ds.sql} ORDER BY d.updated_at ASC LIMIT 50`,
    )
      .bind(...ds.args)
      .all<{ id: string }>();
    let requeued = 0;
    for (const row of rows.results) {
      try {
        await requeueDelivery(env, row.id, scope);
        requeued += 1;
      } catch (err) {
        if (err instanceof Error && err.message.includes('Queue unavailable')) throw err;
        console.error('batch requeue skipped', row.id, err);
      }
    }
    await writeAudit(env, {
      ...auditBase,
      action: 'admin.queue.retry',
      targetType: 'queue',
      targetId: null,
      metadata: { all_failed: true, requested: rows.results.length, requeued },
    });
    return c.json({ ok: true, requeued });
  }

  fail(400, 'Provide a delivery_id or set all_failed to true.', 'invalid_request');
});

// ============================================================================
// Security monitoring
// ============================================================================

adminRoutes.get('/security', async (c) => {
  const scope = await requireAdmin(c, 'security.manage');
  const env = c.env;
  const dayAgo = hoursAgoIso(24);
  const weekAgo = daysAgoIso(7);
  const monthAgo = daysAgoIso(30);

  const [totalSpamRow, reportedRow, inboundRow, topDomainRows, hits24Row, hits7Row, recentHits, contentRows, auditRows] =
    await Promise.all([
      env.DB.prepare(`SELECT COUNT(*) AS n FROM emails WHERE folder = 'spam' AND is_draft = 0`).first<{ n: number }>(),
      env.DB.prepare(`SELECT COUNT(*) AS n FROM emails WHERE folder = 'spam' AND is_draft = 0 AND updated_at >= ?`)
        .bind(monthAgo)
        .first<{ n: number }>(),
      env.DB.prepare(`SELECT COUNT(*) AS n FROM email_logs WHERE direction = 'inbound' AND created_at >= ?`)
        .bind(monthAgo)
        .first<{ n: number }>(),
      env.DB.prepare(
        `SELECT lower(substr(from_email, instr(from_email, '@') + 1)) AS domain, COUNT(*) AS count
         FROM emails WHERE folder = 'spam' AND is_draft = 0 AND instr(from_email, '@') > 0
         GROUP BY domain ORDER BY count DESC LIMIT 6`,
      ).all<{ domain: string; count: number }>(),
      env.DB.prepare(`SELECT COUNT(*) AS n FROM rate_limit_hits WHERE created_at >= ?`).bind(dayAgo).first<{ n: number }>(),
      env.DB.prepare(`SELECT COUNT(*) AS n FROM rate_limit_hits WHERE created_at >= ?`).bind(weekAgo).first<{ n: number }>(),
      env.DB.prepare(`SELECT id, bucket_key, route, created_at FROM rate_limit_hits ORDER BY created_at DESC LIMIT 50`).all<{
        id: string;
        bucket_key: string;
        route: string;
        created_at: string;
      }>(),
      env.DB.prepare(`SELECT id, admin_email, email_id, reason, created_at FROM admin_content_access ORDER BY created_at DESC LIMIT 50`).all<{
        id: string;
        admin_email: string;
        email_id: string;
        reason: string;
        created_at: string;
      }>(),
      env.DB.prepare(
        `SELECT id, actor_email, action, target_type, target_id, metadata, ip, created_at FROM audit_logs a
         ORDER BY a.created_at DESC LIMIT 30`,
      ).all<AuditDbRow>(),
    ]);

  const totalSpam = num(totalSpamRow?.n);
  const inbound30 = num(inboundRow?.n);
  const body: AdminSecurityResponse = {
    spam: {
      total_spam: totalSpam,
      reported_last_30d: num(reportedRow?.n),
      inbound_last_30d: inbound30,
      spam_ratio: Math.round((totalSpam / Math.max(1, inbound30 + totalSpam)) * 10000) / 10000,
      top_sender_domains: topDomainRows.results.map((r) => ({ domain: r.domain || '(unknown)', count: num(r.count) })),
    },
    rate_limits: {
      hits_24h: num(hits24Row?.n),
      hits_7d: num(hits7Row?.n),
      recent: recentHits.results.map((r) => ({
        id: r.id,
        bucket_key: r.bucket_key,
        route: r.route,
        created_at: r.created_at,
      })),
    },
    content_access: contentRows.results.map((r) => ({
      id: r.id,
      admin_email: r.admin_email,
      email_id: r.email_id,
      reason: r.reason,
      created_at: r.created_at,
    })),
    recent_audit: auditRows.results.map(auditFromRow),
  };
  // `scope` is validated by requireAdmin; keep the variable referenced for clarity.
  void scope;
  return c.json(body);
});

// ============================================================================
// Audit log
// ============================================================================

adminRoutes.get('/audit', async (c) => {
  const scope = await requireAdmin(c, 'audit.view');
  const env = c.env;
  const { page, limit, offset } = parsePagination(c.req.query('page'), c.req.query('limit'), 50, 100);
  const q = (c.req.query('q') || '').trim();
  const action = (c.req.query('action') || '').trim();
  const as = auditScopeSql(scope, 'a');

  const where: string[] = [];
  const whereArgs: string[] = [];
  if (q) {
    where.push(
      `(lower(a.action) LIKE ? ESCAPE '\\' OR lower(a.actor_email) LIKE ? ESCAPE '\\' OR lower(COALESCE(a.target_id, '')) LIKE ? ESCAPE '\\')`,
    );
    whereArgs.push(likeParam(q), likeParam(q), likeParam(q));
  }
  if (action) {
    where.push('a.action = ?');
    whereArgs.push(action);
  }
  const whereSql = `${where.length ? ` AND ${where.join(' AND ')}` : ''}${as.sql}`;
  const args = [...whereArgs, ...as.args];

  const [countRow, rows, actionRows] = await Promise.all([
    env.DB.prepare(`SELECT COUNT(*) AS n FROM audit_logs a WHERE 1 = 1 ${whereSql}`)
      .bind(...args)
      .first<{ n: number }>(),
    env.DB.prepare(
      `SELECT a.id, a.actor_email, a.action, a.target_type, a.target_id, a.metadata, a.ip, a.created_at
       FROM audit_logs a WHERE 1 = 1 ${whereSql} ORDER BY a.created_at DESC LIMIT ? OFFSET ?`,
    )
      .bind(...args, limit, offset)
      .all<AuditDbRow>(),
    env.DB.prepare(`SELECT DISTINCT a.action FROM audit_logs a WHERE 1 = 1 ${as.sql} ORDER BY a.action ASC`)
      .bind(...as.args)
      .all<{ action: string }>(),
  ]);
  const total = num(countRow?.n);
  const body: AdminAuditResponse = {
    logs: rows.results.map(auditFromRow),
    total,
    page,
    limit,
    total_pages: totalPages(total, limit),
    actions: actionRows.results.map((r) => r.action),
  };
  return c.json(body);
});

// ============================================================================
// Roles & permissions (Super Administrator only)
// ============================================================================

interface RoleDbRow {
  id: RoleId;
  name: string;
  description: string;
  is_system: number;
  user_count: number;
}

async function requireSuperScope(c: Parameters<typeof requireAdmin>[0], permission: string): Promise<AdminScope> {
  const scope = await requireAdmin(c, permission);
  if (scope.user.role !== 'super_admin') {
    fail(403, 'Only a Super Administrator can manage roles and permissions.', 'forbidden');
  }
  return scope;
}

async function loadRoleRow(env: Bindings, roleId: string, allPermissions?: string[]): Promise<AdminRoleRow | null> {
  const role = await env.DB.prepare(
    `SELECT r.id, r.name, r.description, r.is_system,
            (SELECT COUNT(*) FROM users u WHERE u.role_id = r.id) AS user_count
     FROM roles r WHERE r.id = ?`,
  )
    .bind(roleId)
    .first<RoleDbRow>();
  if (!role) return null;
  let permissions: string[];
  if (role.id === 'super_admin') {
    permissions = allPermissions || (await env.DB.prepare(`SELECT id FROM permissions ORDER BY id`).all<{ id: string }>()).results.map((r) => r.id);
  } else if (role.id === 'user') {
    permissions = [];
  } else {
    const rows = await env.DB.prepare(`SELECT permission_id FROM role_permissions WHERE role_id = ? ORDER BY permission_id`)
      .bind(role.id)
      .all<{ permission_id: string }>();
    permissions = rows.results.map((r) => r.permission_id);
  }
  return {
    id: role.id,
    name: role.name,
    description: role.description,
    is_system: Boolean(role.is_system),
    permissions,
    user_count: num(role.user_count),
    editable: role.id !== 'super_admin' && role.id !== 'user',
  };
}

adminRoutes.get('/roles', async (c) => {
  const scope = await requireSuperScope(c, 'roles.manage');
  const env = c.env;
  void scope;
  const [permRows, roleRows, rpRows] = await Promise.all([
    env.DB.prepare(`SELECT id, description FROM permissions ORDER BY id`).all<{ id: string; description: string }>(),
    env.DB.prepare(
      `SELECT r.id, r.name, r.description, r.is_system,
              (SELECT COUNT(*) FROM users u WHERE u.role_id = r.id) AS user_count
       FROM roles r`,
    ).all<RoleDbRow>(),
    env.DB.prepare(`SELECT role_id, permission_id FROM role_permissions ORDER BY permission_id`).all<{
      role_id: string;
      permission_id: string;
    }>(),
  ]);
  const allPermIds = permRows.results.map((p) => p.id);
  const permMap = new Map<string, string[]>();
  for (const row of rpRows.results) {
    const list = permMap.get(row.role_id) || [];
    list.push(row.permission_id);
    permMap.set(row.role_id, list);
  }
  const roles: AdminRoleRow[] = roleRows.results
    .map((role) => {
      const permissions = role.id === 'super_admin' ? allPermIds : role.id === 'user' ? [] : permMap.get(role.id) || [];
      return {
        id: role.id,
        name: role.name,
        description: role.description,
        is_system: Boolean(role.is_system),
        permissions,
        user_count: num(role.user_count),
        editable: role.id !== 'super_admin' && role.id !== 'user',
      };
    })
    .sort((a, b) => ADMIN_ROLE_ORDER.indexOf(a.id) - ADMIN_ROLE_ORDER.indexOf(b.id));
  const body: AdminRolesResponse = { roles, permissions: permRows.results };
  return c.json(body);
});

const rolePermissionsSchema = z.object({
  permissions: z.array(z.string().trim().min(1).max(80)).max(100),
});

adminRoutes.patch('/roles/:roleId/permissions', async (c) => {
  const scope = await requireSuperScope(c, 'roles.manage');
  const env = c.env;
  const roleId = c.req.param('roleId');
  if (roleId === 'super_admin' || roleId === 'user') {
    fail(400, 'The Super Administrator and User roles cannot be edited.', 'role_locked');
  }
  const role = await env.DB.prepare(`SELECT id FROM roles WHERE id = ?`).bind(roleId).first<{ id: string }>();
  if (!role) fail(404, 'Role not found.', 'not_found');
  const body = await parseBody(c, rolePermissionsSchema);
  const permissions = [...new Set(body.permissions)];
  const permRows = await env.DB.prepare(`SELECT id FROM permissions`).all<{ id: string }>();
  const valid = new Set(permRows.results.map((r) => r.id));
  const unknown = permissions.filter((p) => !valid.has(p));
  if (unknown.length > 0) fail(400, `Unknown permissions: ${unknown.join(', ')}`, 'invalid_permission');

  const stmts: D1PreparedStatement[] = [
    env.DB.prepare(`DELETE FROM role_permissions WHERE role_id = ?`).bind(roleId),
    ...permissions.map((permission) =>
      env.DB.prepare(`INSERT INTO role_permissions (role_id, permission_id) VALUES (?, ?)`).bind(roleId, permission),
    ),
  ];
  await env.DB.batch(stmts);
  await writeAudit(env, {
    actorUserId: scope.user.id,
    actorEmail: scope.user.email,
    action: 'admin.role.update',
    targetType: 'role',
    targetId: roleId,
    metadata: { permissions },
    ip: scope.ip,
  });
  const updated = await loadRoleRow(env, roleId);
  if (!updated) fail(404, 'Role not found after update.', 'not_found');
  return c.json({ role: updated });
});

// ============================================================================
// System settings
// ============================================================================

adminRoutes.get('/settings', async (c) => {
  const scope = await requireAdmin(c, 'settings.view');
  void scope;
  const settings = await loadSettings(c.env, true);
  const cloudflareConnected = Boolean(await getCloudflareIntegration(c.env));
  return c.json(adminSettingsPayload(c.env, settings, cloudflareConnected));
});

adminRoutes.patch('/settings', async (c) => {
  const scope = await requireAdmin(c, 'settings.manage');
  const env = c.env;
  const raw = await c.req.text();
  if (!raw.trim()) fail(400, 'Request body must be a JSON object.', 'invalid_json');
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch {
    fail(400, 'Request body must be valid JSON.', 'invalid_json');
  }
  if (!isPlainObject(parsed)) fail(400, 'Request body must be a JSON object.', 'invalid_json');

  const current = await loadSettings(env, true);
  const merged = { ...current, ...(parsed as Partial<SystemSettings>) } as SystemSettings;
  const saved = await saveSettings(env, merged, scope.user.id);
  const changedKeys: string[] = [];
  for (const key of Object.keys(current) as (keyof SystemSettings)[]) {
    if (JSON.stringify(current[key]) !== JSON.stringify(saved[key])) changedKeys.push(key);
  }
  await writeAudit(env, {
    actorUserId: scope.user.id,
    actorEmail: scope.user.email,
    action: 'admin.settings.update',
    targetType: 'settings',
    targetId: null,
    metadata: { changed_keys: changedKeys },
    ip: scope.ip,
  });
  const cloudflareConnected = Boolean(await getCloudflareIntegration(env));
  return c.json(adminSettingsPayload(env, saved, cloudflareConnected));
});

export default adminRoutes;

