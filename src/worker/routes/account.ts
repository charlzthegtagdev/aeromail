import { Hono, type Context } from 'hono';
import { deleteCookie } from 'hono/cookie';
import { z } from 'zod';
import type { AppEnv, Bindings } from '../env';
import { CSRF_COOKIE, SESSION_COOKIE } from '../env';
import {
  LANGUAGE_OPTIONS,
  type AuthUser,
  type BlockedSender,
  type CalendarEvent,
  type Contact,
  type ContactGroup,
  type FilterActions,
  type FilterField,
  type FilterOperator,
  type Label,
  type MailFilter,
  type NoteItem,
  type SessionInfo,
  type Signature,
  type StorageInfo,
  type TaskItem,
  type UserPreferences,
  type UserSettingsResponse,
} from '../../shared/types';
import { escapeLike, isValidEmail } from '../../shared/text';
import { buildAuthUser } from '../lib/auth';
import {
  decryptSecret,
  encryptSecret,
  generateTotpSecret,
  hashPassword,
  newId,
  nowIso,
  verifyPassword,
  verifyTotp,
} from '../lib/crypto';
import { fail, getClientIp, parseBody, safeJsonParse, writeAudit } from '../lib/http';
import { loadSettings, normalizePreferences } from '../lib/settings';
import { sanitizeRichHtml } from '../lib/sanitize';

export const accountRoutes = new Hono<AppEnv>();

const SECRET_FALLBACK = 'aeromail-development-secret';
const MAX_AVATAR_BYTES = 2 * 1024 * 1024;
const ALLOWED_AVATAR_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);

function encryptionKey(env: Bindings): string {
  return env.ENCRYPTION_KEY || env.SESSION_SECRET || SECRET_FALLBACK;
}

function isHexColor(value: unknown): value is string {
  return typeof value === 'string' && /^#[0-9a-fA-F]{6}$/.test(value);
}

function passwordPolicyError(password: string, configuredMinLength: number): string | null {
  const minLength = Math.max(8, configuredMinLength || 8);
  if (password.length < minLength) return `Password must be at least ${minLength} characters long.`;
  if (password.length > 256) return 'Password must be 256 characters or fewer.';
  if (!/[A-Za-z]/.test(password) || !/\d/.test(password)) {
    return 'Password must include at least one letter and one number.';
  }
  return null;
}

function parseIsoDate(value: string): string | null {
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? null : parsed.toISOString();
}

function likePattern(value: string): string {
  return `%${escapeLike(value)}%`;
}

function placeholders(count: number): string {
  return Array.from({ length: count }, () => '?').join(', ');
}

function changesOf(result: D1Result<unknown> | undefined): number {
  return Number((result as { meta?: { changes?: number } } | undefined)?.meta?.changes || 0);
}

// ============================================================================
// Profile
// ============================================================================

const PatchMeSchema = z.object({
  display_name: z.string().max(100).optional(),
  timezone: z.string().max(64).optional(),
  language: z.string().max(16).optional(),
  preferences: z.unknown().optional(),
});

async function savePreferences(
  env: Bindings,
  user: AuthUser,
  incomingRaw: Record<string, unknown>,
  languageOverride?: string,
): Promise<UserPreferences> {
  const input: Record<string, unknown> = { ...incomingRaw };
  if (languageOverride !== undefined) {
    input.language = languageOverride;
  }
  if (input.language !== undefined) {
    if (typeof input.language !== 'string' || !LANGUAGE_OPTIONS.some((l) => l.id === input.language)) {
      fail(400, 'Unsupported language.', 'invalid_language');
    }
  }
  const incomingNotifications =
    input.notifications && typeof input.notifications === 'object' && !Array.isArray(input.notifications)
      ? (input.notifications as Record<string, unknown>)
      : {};
  const merged: Record<string, unknown> = {
    ...user.preferences,
    ...input,
    notifications: { ...user.preferences.notifications, ...incomingNotifications },
  };
  const languageFallback = typeof input.language === 'string' ? input.language : user.language;
  let prefs = normalizePreferences(merged, languageFallback);
  if (prefs.signature_id) {
    const owned = await env.DB.prepare(`SELECT id FROM signatures WHERE id = ? AND user_id = ?`)
      .bind(prefs.signature_id, user.id)
      .first<{ id: string }>();
    if (!owned) prefs = { ...prefs, signature_id: null };
  }
  await env.DB.prepare(`UPDATE users SET preferences = ?, language = ?, updated_at = ? WHERE id = ?`)
    .bind(JSON.stringify(prefs), prefs.language, nowIso(), user.id)
    .run();
  return prefs;
}

accountRoutes.patch('/me', async (c) => {
  const user = c.get('user');
  const body = await parseBody(c, PatchMeSchema);
  const updates: string[] = [];
  const args: unknown[] = [];

  if (body.display_name !== undefined) {
    const displayName = body.display_name.trim();
    if (!displayName) fail(400, 'Display name cannot be empty.', 'invalid_display_name');
    if (displayName.length > 80) fail(400, 'Display name must be 80 characters or fewer.', 'invalid_display_name');
    updates.push('display_name = ?');
    args.push(displayName);
  }
  if (body.timezone !== undefined) {
    const timezone = body.timezone.trim();
    if (!timezone || timezone.length > 64) fail(400, 'Please choose a valid time zone.', 'invalid_timezone');
    updates.push('timezone = ?');
    args.push(timezone);
  }

  let incomingPrefs: Record<string, unknown> = {};
  if (body.preferences !== undefined) {
    if (!body.preferences || typeof body.preferences !== 'object' || Array.isArray(body.preferences)) {
      fail(400, 'preferences must be an object.', 'invalid_preferences');
    }
    incomingPrefs = body.preferences as Record<string, unknown>;
  }

  let validatedLanguage: string | undefined;
  if (body.language !== undefined) {
    if (!LANGUAGE_OPTIONS.some((l) => l.id === body.language)) {
      fail(400, 'Unsupported language.', 'invalid_language');
    }
    validatedLanguage = body.language;
  }

  if (updates.length > 0) {
    updates.push('updated_at = ?');
    args.push(nowIso(), user.id);
    await c.env.DB.prepare(`UPDATE users SET ${updates.join(', ')} WHERE id = ?`).bind(...args).run();
  }

  if (validatedLanguage !== undefined || body.preferences !== undefined) {
    await savePreferences(c.env, user, incomingPrefs, validatedLanguage);
  }

  const fresh = await buildAuthUser(c.env, user.id);
  if (!fresh) fail(404, 'Account not found.', 'not_found');
  return c.json({ user: fresh });
});

function sniffImageType(bytes: Uint8Array): string | null {
  if (
    bytes.length >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    return 'image/png';
  }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
  if (
    bytes.length >= 6 &&
    bytes[0] === 0x47 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x38 &&
    (bytes[4] === 0x37 || bytes[4] === 0x39) &&
    bytes[5] === 0x61
  ) {
    return 'image/gif';
  }
  if (
    bytes.length >= 12 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return 'image/webp';
  }
  return null;
}

async function storeAvatar(c: Context<AppEnv>, bytes: Uint8Array, contentType: string): Promise<Response> {
  const user = c.get('user');
  const detected = sniffImageType(bytes);
  if (!detected || !ALLOWED_AVATAR_TYPES.has(detected)) {
    fail(400, 'Upload a valid PNG, JPEG, WebP, or GIF image.', 'invalid_image');
  }
  const safeType = ALLOWED_AVATAR_TYPES.has(contentType) && contentType === detected ? contentType : detected;
  const newKey = `avatars/${user.id}/${newId('av')}`;
  const oldRow = await c.env.DB.prepare(`SELECT avatar_key FROM users WHERE id = ?`).bind(user.id).first<{ avatar_key: string | null }>();
  await c.env.BUCKET.put(newKey, bytes as unknown as ArrayBuffer | ArrayBufferView, {
    httpMetadata: { contentType: safeType, cacheControl: 'private, max-age=300' },
  });
  try {
    await c.env.DB.prepare(`UPDATE users SET avatar_key = ?, updated_at = ? WHERE id = ?`).bind(newKey, nowIso(), user.id).run();
  } catch (err) {
    await c.env.BUCKET.delete(newKey).catch(() => undefined);
    throw err;
  }
  if (oldRow?.avatar_key && oldRow.avatar_key !== newKey) {
    await c.env.BUCKET.delete(oldRow.avatar_key).catch(() => undefined);
  }
  const fresh = await buildAuthUser(c.env, user.id);
  if (!fresh) fail(404, 'Account not found.', 'not_found');
  return c.json({ user: fresh });
}

accountRoutes.post('/me/avatar', async (c) => {
  const contentTypeHeader = (c.req.header('content-type') || '').toLowerCase();
  if (contentTypeHeader.includes('multipart/form-data')) {
    let form: FormData;
    try {
      form = await c.req.formData();
    } catch {
      fail(400, 'Could not read the uploaded file.', 'invalid_form');
    }
    const file = form.get('avatar');
    if (!file || typeof file === 'string' || typeof (file as Blob).arrayBuffer !== 'function') {
      fail(400, 'Choose an image file to upload.', 'missing_file');
    }
    const blob = file as Blob;
    const declaredType = ((blob as File).type || '').toLowerCase();
    if (blob.size <= 0) fail(400, 'The selected image is empty.', 'empty_file');
    if (blob.size > MAX_AVATAR_BYTES) fail(400, 'Profile pictures must be 2 MB or smaller.', 'file_too_large');
    if (declaredType && !ALLOWED_AVATAR_TYPES.has(declaredType)) {
      fail(400, 'Only PNG, JPEG, WebP, and GIF images are allowed.', 'invalid_image_type');
    }
    const bytes = new Uint8Array(await blob.arrayBuffer());
    return storeAvatar(c, bytes, declaredType);
  }

  const body = await parseBody(c, z.object({ data_url: z.string().max(4_000_000) }));
  const match = body.data_url.match(/^data:(image\/(?:png|jpeg|webp|gif));base64,([A-Za-z0-9+/=\s]+)$/i);
  if (!match) fail(400, 'Upload a valid PNG, JPEG, WebP, or GIF image.', 'invalid_image');
  const declared = match[1].toLowerCase();
  let binary: string;
  try {
    binary = atob(match[2].replace(/\s+/g, ''));
  } catch {
    fail(400, 'The image data is not valid base64.', 'invalid_image');
  }
  if (binary.length > MAX_AVATAR_BYTES) fail(400, 'Profile pictures must be 2 MB or smaller.', 'file_too_large');
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return storeAvatar(c, bytes, declared);
});

accountRoutes.delete('/me/avatar', async (c) => {
  const user = c.get('user');
  const row = await c.env.DB.prepare(`SELECT avatar_key FROM users WHERE id = ?`).bind(user.id).first<{ avatar_key: string | null }>();
  if (row?.avatar_key) {
    await c.env.BUCKET.delete(row.avatar_key).catch((err) => console.error('avatar delete failed', err));
  }
  await c.env.DB.prepare(`UPDATE users SET avatar_key = NULL, updated_at = ? WHERE id = ?`).bind(nowIso(), user.id).run();
  const fresh = await buildAuthUser(c.env, user.id);
  if (!fresh) fail(404, 'Account not found.', 'not_found');
  return c.json({ user: fresh });
});

// ============================================================================
// Password, sessions, two-factor authentication
// ============================================================================

accountRoutes.post('/me/password', async (c) => {
  const user = c.get('user');
  const session = c.get('session');
  const body = await parseBody(
    c,
    z.object({ current_password: z.string().min(1).max(256), new_password: z.string().min(1).max(256) }),
  );
  const row = await c.env.DB.prepare(`SELECT password_hash FROM users WHERE id = ?`).bind(user.id).first<{ password_hash: string }>();
  if (!row) fail(404, 'Account not found.', 'not_found');
  const valid = await verifyPassword(body.current_password, row.password_hash);
  if (!valid) fail(400, 'Your current password is incorrect.', 'invalid_password');
  const settings = await loadSettings(c.env);
  const policyError = passwordPolicyError(body.new_password, settings.password_min_length);
  if (policyError) fail(400, policyError, 'weak_password');
  if (body.new_password === body.current_password) fail(400, 'Choose a password that is different from your current one.', 'same_password');

  const newHash = await hashPassword(body.new_password);
  const now = nowIso();
  await c.env.DB.batch([
    c.env.DB.prepare(`UPDATE users SET password_hash = ?, must_change_password = 0, updated_at = ? WHERE id = ?`).bind(newHash, now, user.id),
    c.env.DB.prepare(`DELETE FROM sessions WHERE user_id = ? AND id != ?`).bind(user.id, session.id),
  ]);
  await writeAudit(c.env, {
    actorUserId: user.id,
    actorEmail: user.email,
    action: 'user.password_change',
    targetType: 'user',
    targetId: user.id,
    ip: getClientIp(c),
  });
  return c.json({ ok: true });
});

accountRoutes.get('/me/sessions', async (c) => {
  const user = c.get('user');
  const currentId = c.get('session').id;
  const rows = await c.env.DB.prepare(
    `SELECT id, ip, user_agent, created_at, last_seen_at, expires_at FROM sessions WHERE user_id = ? ORDER BY last_seen_at DESC`,
  )
    .bind(user.id)
    .all<Omit<SessionInfo, 'current'>>();
  const sessions: SessionInfo[] = rows.results.map((row) => ({
    id: row.id,
    ip: row.ip || '',
    user_agent: row.user_agent || '',
    created_at: row.created_at,
    last_seen_at: row.last_seen_at,
    expires_at: row.expires_at,
    current: row.id === currentId,
  }));
  return c.json({ sessions });
});

accountRoutes.delete('/me/sessions/:id', async (c) => {
  const user = c.get('user');
  const currentId = c.get('session').id;
  const id = c.req.param('id');
  const existing = await c.env.DB.prepare(`SELECT id FROM sessions WHERE id = ? AND user_id = ?`).bind(id, user.id).first<{ id: string }>();
  if (!existing) fail(404, 'Session not found.', 'not_found');
  await c.env.DB.prepare(`DELETE FROM sessions WHERE id = ? AND user_id = ?`).bind(id, user.id).run();
  if (id === currentId) {
    deleteCookie(c, SESSION_COOKIE, { path: '/' });
    deleteCookie(c, CSRF_COOKIE, { path: '/' });
  }
  return c.json({ ok: true });
});

accountRoutes.post('/me/sessions/revoke-others', async (c) => {
  const user = c.get('user');
  const currentId = c.get('session').id;
  const result = await c.env.DB.prepare(`DELETE FROM sessions WHERE user_id = ? AND id != ?`).bind(user.id, currentId).run();
  return c.json({ revoked: changesOf(result) });
});

accountRoutes.get('/me/2fa', async (c) => {
  const user = c.get('user');
  return c.json({ enabled: Boolean(user.two_factor_enabled) });
});

accountRoutes.post('/me/2fa/setup', async (c) => {
  const user = c.get('user');
  if (user.two_factor_enabled) fail(409, 'Two-factor authentication is already enabled. Disable it before setting up again.', 'already_enabled');
  const settings = await loadSettings(c.env);
  const secret = generateTotpSecret();
  const encrypted = await encryptSecret(secret, encryptionKey(c.env));
  await c.env.KV.put(`2fa:setup:${user.id}`, encrypted, { expirationTtl: 600 });
  const issuer = settings.platform_name || 'AeroMail';
  const otpauth = `otpauth://totp/${encodeURIComponent(issuer)}:${encodeURIComponent(user.email)}?secret=${secret}&issuer=${encodeURIComponent(issuer)}&algorithm=SHA1&digits=6&period=30`;
  return c.json({ secret, otpauth_url: otpauth });
});

accountRoutes.post('/me/2fa/enable', async (c) => {
  const user = c.get('user');
  if (user.two_factor_enabled) fail(409, 'Two-factor authentication is already enabled.', 'already_enabled');
  const body = await parseBody(c, z.object({ code: z.string().min(4).max(12) }));
  const stored = await c.env.KV.get(`2fa:setup:${user.id}`);
  if (!stored) fail(400, 'Your two-factor setup has expired. Start the setup again.', 'setup_expired');
  let secret: string;
  try {
    secret = await decryptSecret(stored, encryptionKey(c.env));
  } catch (err) {
    console.error('2FA setup decrypt failed', err);
    fail(400, 'Your two-factor setup is invalid. Start the setup again.', 'setup_invalid');
  }
  const valid = await verifyTotp(secret, body.code);
  if (!valid) fail(400, 'That verification code is not valid. Check your authenticator app and try again.', 'invalid_code');
  const encrypted = await encryptSecret(secret, encryptionKey(c.env));
  await c.env.DB.prepare(
    `UPDATE users SET two_factor_secret = ?, two_factor_enabled = 1, updated_at = ? WHERE id = ?`,
  )
    .bind(encrypted, nowIso(), user.id)
    .run();
  await c.env.KV.delete(`2fa:setup:${user.id}`);
  await writeAudit(c.env, {
    actorUserId: user.id,
    actorEmail: user.email,
    action: 'user.2fa_enable',
    targetType: 'user',
    targetId: user.id,
    ip: getClientIp(c),
  });
  return c.json({ enabled: true });
});

accountRoutes.post('/me/2fa/disable', async (c) => {
  const user = c.get('user');
  const body = await parseBody(c, z.object({ password: z.string().min(1).max(256) }));
  const row = await c.env.DB.prepare(`SELECT password_hash FROM users WHERE id = ?`).bind(user.id).first<{ password_hash: string }>();
  if (!row) fail(404, 'Account not found.', 'not_found');
  const valid = await verifyPassword(body.password, row.password_hash);
  if (!valid) fail(400, 'Your password is incorrect.', 'invalid_password');
  await c.env.DB.prepare(
    `UPDATE users SET two_factor_secret = NULL, two_factor_enabled = 0, updated_at = ? WHERE id = ?`,
  )
    .bind(nowIso(), user.id)
    .run();
  await c.env.KV.delete(`2fa:setup:${user.id}`);
  await writeAudit(c.env, {
    actorUserId: user.id,
    actorEmail: user.email,
    action: 'user.2fa_disable',
    targetType: 'user',
    targetId: user.id,
    ip: getClientIp(c),
  });
  return c.json({ enabled: false });
});

// ============================================================================
// Settings aggregate + preferences, signatures, blocked senders, filters, forwarding
// ============================================================================

interface SignatureRow {
  id: string;
  name: string;
  body_html: string;
  is_default: number;
  created_at: string;
  updated_at: string;
}

function mapSignature(row: SignatureRow): Signature {
  return {
    id: row.id,
    name: row.name,
    body_html: row.body_html,
    is_default: Boolean(row.is_default),
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

async function fetchSignatures(env: Bindings, userId: string): Promise<Signature[]> {
  const rows = await env.DB.prepare(
    `SELECT id, name, body_html, is_default, created_at, updated_at FROM signatures WHERE user_id = ? ORDER BY is_default DESC, name COLLATE NOCASE ASC`,
  )
    .bind(userId)
    .all<SignatureRow>();
  return rows.results.map(mapSignature);
}

interface FilterRow {
  id: string;
  name: string;
  enabled: number;
  match_field: FilterField;
  operator: FilterOperator;
  value: string;
  actions_json: string;
  sort_order: number;
  created_at: string;
  updated_at: string;
}

function mapFilter(row: FilterRow): MailFilter {
  const parsed = safeJsonParse<FilterActions>(row.actions_json, {});
  return {
    id: row.id,
    name: row.name,
    enabled: Boolean(row.enabled),
    match_field: row.match_field,
    operator: row.operator,
    value: row.value,
    actions: parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {},
    sort_order: Number(row.sort_order || 0),
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

async function fetchFilters(env: Bindings, userId: string): Promise<MailFilter[]> {
  const rows = await env.DB.prepare(
    `SELECT id, name, enabled, match_field, operator, value, actions_json, sort_order, created_at, updated_at
     FROM filters WHERE user_id = ? ORDER BY sort_order ASC, created_at ASC`,
  )
    .bind(userId)
    .all<FilterRow>();
  return rows.results.map(mapFilter);
}

async function fetchBlockedSenders(env: Bindings, userId: string): Promise<BlockedSender[]> {
  const rows = await env.DB.prepare(`SELECT id, email, created_at FROM blocked_senders WHERE user_id = ? ORDER BY created_at DESC`)
    .bind(userId)
    .all<BlockedSender>();
  return rows.results;
}

interface ForwardingSettings {
  enabled: boolean;
  email: string;
  keep_copy: boolean;
}

async function loadForwarding(env: Bindings, userId: string): Promise<ForwardingSettings> {
  const row = await env.DB.prepare(`SELECT value FROM user_settings WHERE user_id = ? AND key = 'forwarding'`)
    .bind(userId)
    .first<{ value: string }>();
  const parsed = safeJsonParse<Partial<ForwardingSettings>>(row?.value, {});
  return {
    enabled: Boolean(parsed.enabled),
    email: typeof parsed.email === 'string' ? parsed.email : '',
    keep_copy: parsed.keep_copy === undefined ? true : Boolean(parsed.keep_copy),
  };
}

interface LabelCountRow {
  id: string;
  name: string;
  color: string | null;
  unread_count: number | string;
  total_count: number | string;
}

async function fetchLabelsWithCounts(env: Bindings, userId: string): Promise<Label[]> {
  const rows = await env.DB.prepare(
    `SELECT l.id, l.name, l.color,
            COALESCE(SUM(CASE WHEN e.id IS NOT NULL AND e.is_read = 0 THEN 1 ELSE 0 END), 0) AS unread_count,
            COALESCE(SUM(CASE WHEN e.id IS NOT NULL THEN 1 ELSE 0 END), 0) AS total_count
     FROM labels l
     LEFT JOIN email_labels el ON el.label_id = l.id
     LEFT JOIN emails e ON e.id = el.email_id AND e.user_id = l.user_id AND e.folder NOT IN ('trash', 'spam', 'draft')
     WHERE l.user_id = ?
     GROUP BY l.id, l.name, l.color
     ORDER BY l.name COLLATE NOCASE ASC`,
  )
    .bind(userId)
    .all<LabelCountRow>();
  return rows.results.map((row) => ({
    id: row.id,
    name: row.name,
    color: row.color,
    unread_count: Number(row.unread_count || 0),
    total_count: Number(row.total_count || 0),
  }));
}

async function computeStorage(env: Bindings, user: AuthUser): Promise<StorageInfo> {
  const row = await env.DB.prepare(
    `SELECT COALESCE(SUM(size_bytes), 0) AS used, COUNT(*) AS cnt
     FROM attachments
     WHERE uploader_id = ? OR email_id IN (SELECT id FROM emails WHERE user_id = ?)`,
  )
    .bind(user.id, user.id)
    .first<{ used: number | string; cnt: number | string }>();
  const used = Number(row?.used || 0);
  const count = Number(row?.cnt || 0);
  const quota = Math.max(0, Number(user.storage_quota_mb || 0) * 1024 * 1024);
  const percent = quota > 0 ? Math.min(100, Math.round((used / quota) * 100)) : 0;
  return { used_bytes: used, quota_bytes: quota, attachment_count: count, percent };
}

accountRoutes.get('/settings', async (c) => {
  const user = c.get('user');
  const [signatures, blockedSenders, filters, forwarding, storage, labels, mailboxes] = await Promise.all([
    fetchSignatures(c.env, user.id),
    fetchBlockedSenders(c.env, user.id),
    fetchFilters(c.env, user.id),
    loadForwarding(c.env, user.id),
    computeStorage(c.env, user),
    fetchLabelsWithCounts(c.env, user.id),
    c.env.DB.prepare(
      `SELECT m.id, m.address, m.domain_id, d.name AS domain_name, m.is_primary
       FROM mailboxes m JOIN domains d ON d.id = m.domain_id
       WHERE m.user_id = ? ORDER BY m.is_primary DESC, m.created_at ASC`,
    )
      .bind(user.id)
      .all<{ id: string; address: string; domain_id: string; domain_name: string; is_primary: number }>(),
  ]);

  const response: UserSettingsResponse = {
    preferences: user.preferences,
    signatures,
    blocked_senders: blockedSenders,
    filters,
    forwarding,
    storage,
    labels,
    mailboxes: mailboxes.results.map((m) => ({
      id: m.id,
      address: m.address,
      domain_id: m.domain_id,
      domain_name: m.domain_name,
      is_primary: Boolean(m.is_primary),
    })),
  };
  return c.json(response);
});

accountRoutes.get('/settings/storage', async (c) => {
  const user = c.get('user');
  return c.json(await computeStorage(c.env, user));
});

accountRoutes.patch('/settings/preferences', async (c) => {
  const user = c.get('user');
  const body = await parseBody(c, z.unknown());
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    fail(400, 'Preferences must be an object.', 'invalid_preferences');
  }
  const preferences = await savePreferences(c.env, user, body as Record<string, unknown>);
  return c.json({ preferences });
});

const SignatureCreateSchema = z.object({
  name: z.string().max(100),
  body_html: z.string().max(200_000).optional(),
  is_default: z.boolean().optional(),
});

const SignatureUpdateSchema = z.object({
  name: z.string().max(100).optional(),
  body_html: z.string().max(200_000).optional(),
  is_default: z.boolean().optional(),
});

accountRoutes.get('/settings/signatures', async (c) => {
  const user = c.get('user');
  return c.json({ signatures: await fetchSignatures(c.env, user.id) });
});

accountRoutes.post('/settings/signatures', async (c) => {
  const user = c.get('user');
  const body = await parseBody(c, SignatureCreateSchema);
  const name = body.name.trim();
  if (!name) fail(400, 'Give this signature a name.', 'invalid_name');
  const now = nowIso();
  const id = newId('sig');
  const bodyHtml = sanitizeRichHtml(body.body_html || '');
  const isDefault = Boolean(body.is_default);
  const statements: D1PreparedStatement[] = [];
  if (isDefault) {
    statements.push(c.env.DB.prepare(`UPDATE signatures SET is_default = 0, updated_at = ? WHERE user_id = ?`).bind(now, user.id));
  }
  statements.push(
    c.env.DB.prepare(
      `INSERT INTO signatures (id, user_id, name, body_html, is_default, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).bind(id, user.id, name, bodyHtml, isDefault ? 1 : 0, now, now),
  );
  await c.env.DB.batch(statements);
  const signature: Signature = { id, name, body_html: bodyHtml, is_default: isDefault, created_at: now, updated_at: now };
  return c.json({ signature }, 201);
});

accountRoutes.patch('/settings/signatures/:id', async (c) => {
  const user = c.get('user');
  const id = c.req.param('id');
  const existing = await c.env.DB.prepare(`SELECT id, name, body_html, is_default, created_at, updated_at FROM signatures WHERE id = ? AND user_id = ?`)
    .bind(id, user.id)
    .first<SignatureRow>();
  if (!existing) fail(404, 'Signature not found.', 'not_found');
  const body = await parseBody(c, SignatureUpdateSchema);
  const name = body.name !== undefined ? body.name.trim() : existing.name;
  if (!name) fail(400, 'Give this signature a name.', 'invalid_name');
  const bodyHtml = body.body_html !== undefined ? sanitizeRichHtml(body.body_html) : existing.body_html;
  const isDefault = body.is_default !== undefined ? body.is_default : Boolean(existing.is_default);
  const now = nowIso();
  const statements: D1PreparedStatement[] = [];
  if (isDefault) {
    statements.push(
      c.env.DB.prepare(`UPDATE signatures SET is_default = 0, updated_at = ? WHERE user_id = ? AND id != ?`).bind(now, user.id, id),
    );
  }
  statements.push(
    c.env.DB.prepare(`UPDATE signatures SET name = ?, body_html = ?, is_default = ?, updated_at = ? WHERE id = ? AND user_id = ?`).bind(
      name,
      bodyHtml,
      isDefault ? 1 : 0,
      now,
      id,
      user.id,
    ),
  );
  await c.env.DB.batch(statements);
  const signature: Signature = {
    id,
    name,
    body_html: bodyHtml,
    is_default: isDefault,
    created_at: existing.created_at,
    updated_at: now,
  };
  return c.json({ signature });
});

accountRoutes.delete('/settings/signatures/:id', async (c) => {
  const user = c.get('user');
  const id = c.req.param('id');
  const existing = await c.env.DB.prepare(`SELECT id FROM signatures WHERE id = ? AND user_id = ?`).bind(id, user.id).first<{ id: string }>();
  if (!existing) fail(404, 'Signature not found.', 'not_found');
  await c.env.DB.prepare(`DELETE FROM signatures WHERE id = ? AND user_id = ?`).bind(id, user.id).run();
  if (user.preferences.signature_id === id) {
    const nextPrefs = normalizePreferences({ ...user.preferences, signature_id: null }, user.language);
    await c.env.DB.prepare(`UPDATE users SET preferences = ?, updated_at = ? WHERE id = ?`)
      .bind(JSON.stringify(nextPrefs), nowIso(), user.id)
      .run();
  }
  return c.json({ ok: true });
});

// ---------- Blocked senders ----------

accountRoutes.get('/settings/blocked-senders', async (c) => {
  const user = c.get('user');
  return c.json({ blocked_senders: await fetchBlockedSenders(c.env, user.id) });
});

accountRoutes.post('/settings/blocked-senders', async (c) => {
  const user = c.get('user');
  const body = await parseBody(c, z.object({ email: z.string().min(3).max(254) }));
  const email = body.email.trim().toLowerCase();
  if (!isValidEmail(email)) fail(400, 'Please enter a valid email address.', 'invalid_email');
  const existing = await c.env.DB.prepare(`SELECT id, email, created_at FROM blocked_senders WHERE user_id = ? AND email = ? COLLATE NOCASE`)
    .bind(user.id, email)
    .first<BlockedSender>();
  if (existing) return c.json({ sender: existing });
  const id = newId('blk');
  const createdAt = nowIso();
  await c.env.DB.prepare(`INSERT OR IGNORE INTO blocked_senders (id, user_id, email, created_at) VALUES (?, ?, ?, ?)`)
    .bind(id, user.id, email, createdAt)
    .run();
  const sender = await c.env.DB.prepare(`SELECT id, email, created_at FROM blocked_senders WHERE user_id = ? AND email = ? COLLATE NOCASE`)
    .bind(user.id, email)
    .first<BlockedSender>();
  if (!sender) fail(500, 'Could not block that sender. Please try again.', 'block_failed');
  return c.json({ sender }, 201);
});

accountRoutes.delete('/settings/blocked-senders/:id', async (c) => {
  const user = c.get('user');
  const id = c.req.param('id');
  const existing = await c.env.DB.prepare(`SELECT id FROM blocked_senders WHERE id = ? AND user_id = ?`).bind(id, user.id).first<{ id: string }>();
  if (!existing) fail(404, 'Blocked sender not found.', 'not_found');
  await c.env.DB.prepare(`DELETE FROM blocked_senders WHERE id = ? AND user_id = ?`).bind(id, user.id).run();
  return c.json({ ok: true });
});

// ---------- Filters ----------

const FilterActionsSchema = z.object({
  label_ids: z.array(z.string().max(100)).max(50).optional(),
  archive: z.boolean().optional(),
  mark_read: z.boolean().optional(),
  star: z.boolean().optional(),
  important: z.boolean().optional(),
  trash: z.boolean().optional(),
  spam: z.boolean().optional(),
  forward: z.string().max(254).nullable().optional(),
});

const FilterCreateSchema = z.object({
  name: z.string().max(100).optional(),
  enabled: z.boolean().optional(),
  match_field: z.enum(['from', 'to', 'subject', 'body', 'any', 'has_attachment']),
  operator: z.enum(['contains', 'equals', 'not_contains']),
  value: z.string().max(300).optional(),
  actions: FilterActionsSchema,
  sort_order: z.number().int().min(-100000).max(100000).optional(),
});

const FilterUpdateSchema = z.object({
  name: z.string().max(100).optional(),
  enabled: z.boolean().optional(),
  match_field: z.enum(['from', 'to', 'subject', 'body', 'any', 'has_attachment']).optional(),
  operator: z.enum(['contains', 'equals', 'not_contains']).optional(),
  value: z.string().max(300).optional(),
  actions: FilterActionsSchema.optional(),
  sort_order: z.number().int().min(-100000).max(100000).optional(),
});

async function sanitizeFilterActions(env: Bindings, userId: string, actions: FilterActions): Promise<FilterActions> {
  const clean: FilterActions = {};
  if (actions.label_ids?.length) {
    const ids = Array.from(new Set(actions.label_ids.map((id) => id.trim()).filter(Boolean)));
    if (ids.length > 0) {
      const rows = await env.DB.prepare(`SELECT id FROM labels WHERE user_id = ? AND id IN (${placeholders(ids.length)})`)
        .bind(userId, ...ids)
        .all<{ id: string }>();
      const owned = new Set(rows.results.map((r) => r.id));
      if (owned.size !== ids.length) fail(400, 'One or more selected labels were not found.', 'invalid_labels');
      clean.label_ids = ids;
    }
  }
  if (actions.archive) clean.archive = true;
  if (actions.mark_read) clean.mark_read = true;
  if (actions.star) clean.star = true;
  if (actions.important) clean.important = true;
  if (actions.trash) clean.trash = true;
  if (actions.spam) clean.spam = true;
  if (actions.forward !== undefined && actions.forward !== null) {
    const fwd = actions.forward.trim().toLowerCase();
    if (fwd) {
      if (!isValidEmail(fwd)) fail(400, 'Enter a valid forwarding email address.', 'invalid_forward_address');
      clean.forward = fwd;
    }
  }
  const hasAction =
    Boolean(clean.archive || clean.mark_read || clean.star || clean.important || clean.trash || clean.spam || clean.forward) ||
    Boolean(clean.label_ids && clean.label_ids.length > 0);
  if (!hasAction) fail(400, 'Choose at least one action for this filter.', 'no_actions');
  return clean;
}

function validateFilterCondition(matchField: FilterField, value: string): void {
  if (matchField !== 'has_attachment' && !value.trim()) {
    fail(400, 'Enter a value for this filter to match.', 'missing_filter_value');
  }
}

accountRoutes.get('/settings/filters', async (c) => {
  const user = c.get('user');
  return c.json({ filters: await fetchFilters(c.env, user.id) });
});

accountRoutes.post('/settings/filters', async (c) => {
  const user = c.get('user');
  const body = await parseBody(c, FilterCreateSchema);
  const value = (body.value || '').trim();
  validateFilterCondition(body.match_field, value);
  const actions = await sanitizeFilterActions(c.env, user.id, body.actions);
  const name = (body.name || '').trim() || `Filter for ${body.match_field}`;
  if (name.length > 80) fail(400, 'Filter name must be 80 characters or fewer.', 'invalid_name');
  const id = newId('flt');
  const now = nowIso();
  const sortOrder = body.sort_order ?? 0;
  const enabled = body.enabled === undefined ? true : body.enabled;
  await c.env.DB.prepare(
    `INSERT INTO filters (id, user_id, name, enabled, match_field, operator, value, actions_json, sort_order, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  )
    .bind(id, user.id, name, enabled ? 1 : 0, body.match_field, body.operator, value, JSON.stringify(actions), sortOrder, now, now)
    .run();
  const filter: MailFilter = {
    id,
    name,
    enabled,
    match_field: body.match_field,
    operator: body.operator,
    value,
    actions,
    sort_order: sortOrder,
    created_at: now,
    updated_at: now,
  };
  return c.json({ filter }, 201);
});

accountRoutes.patch('/settings/filters/:id', async (c) => {
  const user = c.get('user');
  const id = c.req.param('id');
  const existing = await c.env.DB.prepare(
    `SELECT id, name, enabled, match_field, operator, value, actions_json, sort_order, created_at, updated_at
     FROM filters WHERE id = ? AND user_id = ?`,
  )
    .bind(id, user.id)
    .first<FilterRow>();
  if (!existing) fail(404, 'Filter not found.', 'not_found');
  const body = await parseBody(c, FilterUpdateSchema);
  const current = mapFilter(existing);

  const matchField = body.match_field ?? current.match_field;
  const operator = body.operator ?? current.operator;
  const value = body.value !== undefined ? body.value.trim() : current.value;
  validateFilterCondition(matchField, value);
  const actions = body.actions !== undefined ? await sanitizeFilterActions(c.env, user.id, body.actions) : current.actions;
  const name = body.name !== undefined ? body.name.trim() || `Filter for ${matchField}` : current.name;
  if (name.length > 80) fail(400, 'Filter name must be 80 characters or fewer.', 'invalid_name');
  const enabled = body.enabled !== undefined ? body.enabled : current.enabled;
  const sortOrder = body.sort_order !== undefined ? body.sort_order : current.sort_order;
  const now = nowIso();

  await c.env.DB.prepare(
    `UPDATE filters SET name = ?, enabled = ?, match_field = ?, operator = ?, value = ?, actions_json = ?, sort_order = ?, updated_at = ?
     WHERE id = ? AND user_id = ?`,
  )
    .bind(name, enabled ? 1 : 0, matchField, operator, value, JSON.stringify(actions), sortOrder, now, id, user.id)
    .run();
  const filter: MailFilter = {
    ...current,
    name,
    enabled,
    match_field: matchField,
    operator,
    value,
    actions,
    sort_order: sortOrder,
    updated_at: now,
  };
  return c.json({ filter });
});

accountRoutes.delete('/settings/filters/:id', async (c) => {
  const user = c.get('user');
  const id = c.req.param('id');
  const existing = await c.env.DB.prepare(`SELECT id FROM filters WHERE id = ? AND user_id = ?`).bind(id, user.id).first<{ id: string }>();
  if (!existing) fail(404, 'Filter not found.', 'not_found');
  await c.env.DB.prepare(`DELETE FROM filters WHERE id = ? AND user_id = ?`).bind(id, user.id).run();
  return c.json({ ok: true });
});

// ---------- Forwarding ----------

accountRoutes.patch('/settings/forwarding', async (c) => {
  const user = c.get('user');
  const body = await parseBody(c, z.object({ enabled: z.boolean(), email: z.string().max(254), keep_copy: z.boolean() }));
  const email = body.email.trim().toLowerCase();
  if (email && !isValidEmail(email)) fail(400, 'Please enter a valid forwarding email address.', 'invalid_email');
  if (body.enabled && !email) fail(400, 'Enter a forwarding address before enabling forwarding.', 'missing_forward_email');
  if (email && email === user.email.toLowerCase()) {
    fail(400, 'Forwarding address must be different from your own email address.', 'self_forward');
  }
  const forwarding: ForwardingSettings = { enabled: body.enabled, email, keep_copy: body.keep_copy };
  await c.env.DB.prepare(
    `INSERT INTO user_settings (user_id, key, value, updated_at) VALUES (?, 'forwarding', ?, ?)
     ON CONFLICT(user_id, key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
  )
    .bind(user.id, JSON.stringify(forwarding), nowIso())
    .run();
  return c.json({ forwarding });
});

// ============================================================================
// Labels
// ============================================================================

const LabelCreateSchema = z.object({
  name: z.string().max(80),
  color: z.string().max(16).nullable().optional(),
});
const LabelUpdateSchema = z.object({
  name: z.string().max(80).optional(),
  color: z.string().max(16).nullable().optional(),
});

accountRoutes.get('/labels', async (c) => {
  const user = c.get('user');
  return c.json({ labels: await fetchLabelsWithCounts(c.env, user.id) });
});

accountRoutes.post('/labels', async (c) => {
  const user = c.get('user');
  const body = await parseBody(c, LabelCreateSchema);
  const name = body.name.trim();
  if (!name) fail(400, 'Label name cannot be empty.', 'invalid_name');
  if (name.length > 60) fail(400, 'Label name must be 60 characters or fewer.', 'invalid_name');
  let color: string | null = null;
  if (body.color !== undefined && body.color !== null && body.color !== '') {
    if (!isHexColor(body.color)) fail(400, 'Label color must be a hex value such as #1a73e8.', 'invalid_color');
    color = body.color.toLowerCase();
  }
  const duplicate = await c.env.DB.prepare(`SELECT id FROM labels WHERE user_id = ? AND name = ? COLLATE NOCASE`)
    .bind(user.id, name)
    .first<{ id: string }>();
  if (duplicate) fail(409, 'A label with that name already exists.', 'label_exists');
  const id = newId('lbl');
  const now = nowIso();
  try {
    await c.env.DB.prepare(`INSERT INTO labels (id, user_id, name, color, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)`)
      .bind(id, user.id, name, color, now, now)
      .run();
  } catch (err) {
    if (/UNIQUE/i.test(String((err as Error)?.message || err))) fail(409, 'A label with that name already exists.', 'label_exists');
    throw err;
  }
  const label: Label = { id, name, color, unread_count: 0, total_count: 0 };
  return c.json({ label }, 201);
});

accountRoutes.patch('/labels/:id', async (c) => {
  const user = c.get('user');
  const id = c.req.param('id');
  const existing = await c.env.DB.prepare(`SELECT id, name, color FROM labels WHERE id = ? AND user_id = ?`)
    .bind(id, user.id)
    .first<{ id: string; name: string; color: string | null }>();
  if (!existing) fail(404, 'Label not found.', 'not_found');
  const body = await parseBody(c, LabelUpdateSchema);
  let name = existing.name;
  if (body.name !== undefined) {
    name = body.name.trim();
    if (!name) fail(400, 'Label name cannot be empty.', 'invalid_name');
    if (name.length > 60) fail(400, 'Label name must be 60 characters or fewer.', 'invalid_name');
    const duplicate = await c.env.DB.prepare(`SELECT id FROM labels WHERE user_id = ? AND name = ? COLLATE NOCASE AND id != ?`)
      .bind(user.id, name, id)
      .first<{ id: string }>();
    if (duplicate) fail(409, 'A label with that name already exists.', 'label_exists');
  }
  let color = existing.color;
  if (body.color !== undefined) {
    if (body.color === null || body.color === '') color = null;
    else {
      if (!isHexColor(body.color)) fail(400, 'Label color must be a hex value such as #1a73e8.', 'invalid_color');
      color = body.color.toLowerCase();
    }
  }
  try {
    await c.env.DB.prepare(`UPDATE labels SET name = ?, color = ?, updated_at = ? WHERE id = ? AND user_id = ?`)
      .bind(name, color, nowIso(), id, user.id)
      .run();
  } catch (err) {
    if (/UNIQUE/i.test(String((err as Error)?.message || err))) fail(409, 'A label with that name already exists.', 'label_exists');
    throw err;
  }
  const all = await fetchLabelsWithCounts(c.env, user.id);
  const label = all.find((l) => l.id === id) || { id, name, color, unread_count: 0, total_count: 0 };
  return c.json({ label });
});

accountRoutes.delete('/labels/:id', async (c) => {
  const user = c.get('user');
  const id = c.req.param('id');
  const existing = await c.env.DB.prepare(`SELECT id FROM labels WHERE id = ? AND user_id = ?`).bind(id, user.id).first<{ id: string }>();
  if (!existing) fail(404, 'Label not found.', 'not_found');
  await c.env.DB.prepare(`DELETE FROM labels WHERE id = ? AND user_id = ?`).bind(id, user.id).run();
  return c.json({ ok: true });
});

// ============================================================================
// Contacts and contact groups
// ============================================================================

interface ContactRow {
  id: string;
  display_name: string;
  email: string;
  phone: string;
  company: string;
  job_title: string;
  notes: string;
  created_at: string;
  updated_at: string;
}

interface GroupRow {
  id: string;
  name: string;
  color: string;
  created_at: string;
  member_count?: number | string;
}

async function fetchContactGroups(env: Bindings, userId: string): Promise<ContactGroup[]> {
  const rows = await env.DB.prepare(
    `SELECT g.id, g.name, g.color, g.created_at,
            (SELECT COUNT(*) FROM contact_group_members gm WHERE gm.group_id = g.id) AS member_count
     FROM contact_groups g WHERE g.user_id = ? ORDER BY g.name COLLATE NOCASE ASC`,
  )
    .bind(userId)
    .all<GroupRow>();
  return rows.results.map((g) => ({
    id: g.id,
    name: g.name,
    color: g.color || '#1a73e8',
    created_at: g.created_at,
    member_count: Number(g.member_count || 0),
  }));
}

async function fetchContacts(
  env: Bindings,
  userId: string,
  opts: { q?: string; groupId?: string; contactId?: string } = {},
): Promise<Contact[]> {
  const where = ['c.user_id = ?'];
  const args: unknown[] = [userId];
  if (opts.contactId) {
    where.push('c.id = ?');
    args.push(opts.contactId);
  }
  if (opts.groupId) {
    where.push('EXISTS (SELECT 1 FROM contact_group_members fgm WHERE fgm.contact_id = c.id AND fgm.group_id = ?)');
    args.push(opts.groupId);
  }
  if (opts.q && opts.q.trim()) {
    const pattern = likePattern(opts.q.trim());
    where.push(`(c.display_name LIKE ? ESCAPE '\\' OR c.email LIKE ? ESCAPE '\\' OR c.company LIKE ? ESCAPE '\\')`);
    args.push(pattern, pattern, pattern);
  }
  const rows = await env.DB.prepare(
    `SELECT c.id, c.display_name, c.email, c.phone, c.company, c.job_title, c.notes, c.created_at, c.updated_at
     FROM contacts c WHERE ${where.join(' AND ')}
     ORDER BY c.display_name COLLATE NOCASE ASC, c.email COLLATE NOCASE ASC`,
  )
    .bind(...args)
    .all<ContactRow>();

  const [groups, memberships] = await Promise.all([
    fetchContactGroups(env, userId),
    env.DB.prepare(
      `SELECT gm.contact_id, gm.group_id FROM contact_group_members gm
       JOIN contacts c ON c.id = gm.contact_id WHERE c.user_id = ?`,
    )
      .bind(userId)
      .all<{ contact_id: string; group_id: string }>(),
  ]);
  const groupMap = new Map(groups.map((g) => [g.id, g]));
  const memberMap = new Map<string, string[]>();
  for (const m of memberships.results) {
    const list = memberMap.get(m.contact_id) || [];
    list.push(m.group_id);
    memberMap.set(m.contact_id, list);
  }
  return rows.results.map((row) => {
    const groupIds = memberMap.get(row.id) || [];
    const contactGroups = groupIds.map((gid) => groupMap.get(gid)).filter((g): g is ContactGroup => Boolean(g));
    return {
      id: row.id,
      display_name: row.display_name,
      email: row.email,
      phone: row.phone || '',
      company: row.company || '',
      job_title: row.job_title || '',
      notes: row.notes || '',
      group_ids: groupIds,
      groups: contactGroups,
      created_at: row.created_at,
      updated_at: row.updated_at,
    };
  });
}

async function ensureOwnedGroupIds(env: Bindings, userId: string, groupIds: string[]): Promise<string[]> {
  const unique = Array.from(new Set(groupIds.map((id) => id.trim()).filter(Boolean)));
  if (unique.length === 0) return [];
  const rows = await env.DB.prepare(`SELECT id FROM contact_groups WHERE user_id = ? AND id IN (${placeholders(unique.length)})`)
    .bind(userId, ...unique)
    .all<{ id: string }>();
  if (rows.results.length !== unique.length) {
    fail(400, 'One or more selected groups were not found.', 'invalid_groups');
  }
  return unique;
}

async function fetchSingleContact(env: Bindings, userId: string, id: string): Promise<Contact | null> {
  const list = await fetchContacts(env, userId, { contactId: id });
  return list[0] || null;
}

const ContactCreateSchema = z.object({
  display_name: z.string().max(120),
  email: z.string().min(3).max(254),
  phone: z.string().max(60).optional(),
  company: z.string().max(120).optional(),
  job_title: z.string().max(120).optional(),
  notes: z.string().max(4000).optional(),
  group_ids: z.array(z.string().max(100)).max(100).optional(),
});

const ContactUpdateSchema = z.object({
  display_name: z.string().max(120).optional(),
  email: z.string().max(254).optional(),
  phone: z.string().max(60).optional(),
  company: z.string().max(120).optional(),
  job_title: z.string().max(120).optional(),
  notes: z.string().max(4000).optional(),
  group_ids: z.array(z.string().max(100)).max(100).optional(),
});

accountRoutes.get('/contacts', async (c) => {
  const user = c.get('user');
  const [contacts, groups] = await Promise.all([
    fetchContacts(c.env, user.id, { q: c.req.query('q') || undefined, groupId: c.req.query('group_id') || undefined }),
    fetchContactGroups(c.env, user.id),
  ]);
  return c.json({ contacts, groups });
});

accountRoutes.get('/contacts/export', async (c) => {
  const user = c.get('user');
  const contacts = await fetchContacts(c.env, user.id);
  const csvCell = (value: unknown): string => `"${String(value ?? '').replace(/"/g, '""')}"`;
  const header = ['Display Name', 'Email', 'Phone', 'Company', 'Job Title', 'Notes', 'Groups'];
  const lines = [header.map(csvCell).join(',')];
  for (const contact of contacts) {
    lines.push(
      [
        contact.display_name,
        contact.email,
        contact.phone,
        contact.company,
        contact.job_title,
        contact.notes,
        (contact.groups || []).map((g) => g.name).join('; '),
      ]
        .map(csvCell)
        .join(','),
    );
  }
  return c.json({ csv: lines.join('\r\n'), filename: 'aeromail-contacts.csv', count: contacts.length });
});

function parseCsvRows(input: string): string[][] {
  const text = String(input || '').replace(/^\uFEFF/, '');
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let inQuotes = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      row.push(field);
      field = '';
    } else if (ch === '\r' || ch === '\n') {
      if (ch === '\r' && text[i + 1] === '\n') i += 1;
      row.push(field);
      field = '';
      rows.push(row);
      row = [];
    } else {
      field += ch;
    }
  }
  if (field.length > 0 || row.length > 0) {
    row.push(field);
    rows.push(row);
  }
  return rows.filter((r) => r.some((cell) => cell.trim().length > 0));
}

function normalizeCsvHeader(value: string): string {
  return value
    .replace(/^\uFEFF/, '')
    .trim()
    .toLowerCase()
    .replace(/[\s-]+/g, '_');
}

accountRoutes.post('/contacts/import', async (c) => {
  const user = c.get('user');
  const body = await parseBody(c, z.object({ csv: z.string().min(1).max(2_000_000) }));
  const rows = parseCsvRows(body.csv);
  if (rows.length === 0) fail(400, 'The CSV file is empty.', 'empty_csv');
  const headerRow = rows[0].map(normalizeCsvHeader);
  const aliases: Record<string, string> = {
    name: 'name',
    display_name: 'name',
    full_name: 'name',
    email: 'email',
    e_mail: 'email',
    mail: 'email',
    phone: 'phone',
    phone_number: 'phone',
    mobile: 'phone',
    company: 'company',
    organisation: 'company',
    organization: 'company',
    job_title: 'job_title',
    title: 'job_title',
    role: 'job_title',
    notes: 'notes',
    note: 'notes',
    groups: 'groups',
    group: 'groups',
  };
  const colIndex: Record<string, number> = {};
  headerRow.forEach((raw, idx) => {
    const key = aliases[raw];
    if (key && colIndex[key] === undefined) colIndex[key] = idx;
  });
  if (colIndex.email === undefined) fail(400, 'The CSV file must include an Email column.', 'missing_email_column');

  const dataRows = rows.slice(1);
  if (dataRows.length > 2000) fail(400, 'Import up to 2,000 contacts at a time.', 'too_many_rows');

  const existingRows = await c.env.DB.prepare(`SELECT email FROM contacts WHERE user_id = ?`).bind(user.id).all<{ email: string }>();
  const seen = new Set(existingRows.results.map((r) => r.email.toLowerCase()));
  const existingGroups = await fetchContactGroups(c.env, user.id);
  const groupByName = new Map(existingGroups.map((g) => [g.name.toLowerCase(), g.id]));
  const errors: string[] = [];
  let groupsCreated = 0;
  let imported = 0;
  let skipped = 0;
  const statements: D1PreparedStatement[] = [];
  const cell = (row: string[], key: string): string => {
    const idx = colIndex[key];
    if (idx === undefined) return '';
    return String(row[idx] ?? '').trim();
  };

  const flush = async () => {
    if (statements.length === 0) return;
    await c.env.DB.batch(statements.splice(0, statements.length));
  };

  for (let r = 0; r < dataRows.length; r += 1) {
    const row = dataRows[r];
    const rowNumber = r + 2;
    const email = cell(row, 'email').toLowerCase();
    if (!isValidEmail(email)) {
      skipped += 1;
      if (errors.length < 25) errors.push(`Row ${rowNumber}: invalid email address.`);
      continue;
    }
    if (seen.has(email)) {
      skipped += 1;
      if (errors.length < 25) errors.push(`Row ${rowNumber}: contact already exists.`);
      continue;
    }
    const now = nowIso();
    const contactId = newId('con');
    const displayName = (cell(row, 'name') || email.split('@')[0]).slice(0, 100);
    statements.push(
      c.env.DB.prepare(
        `INSERT INTO contacts (id, user_id, display_name, email, phone, company, job_title, notes, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).bind(
        contactId,
        user.id,
        displayName,
        email,
        cell(row, 'phone').slice(0, 60),
        cell(row, 'company').slice(0, 120),
        cell(row, 'job_title').slice(0, 120),
        cell(row, 'notes').slice(0, 4000),
        now,
        now,
      ),
    );
    const rawGroups = cell(row, 'groups');
    const groupNames = Array.from(
      new Set(
        rawGroups
          .split(/[;|]/)
          .map((g) => g.trim())
          .filter(Boolean)
          .map((g) => g.slice(0, 60)),
      ),
    );
    for (const groupName of groupNames) {
      let groupId = groupByName.get(groupName.toLowerCase());
      if (!groupId) {
        groupId = newId('grp');
        groupByName.set(groupName.toLowerCase(), groupId);
        groupsCreated += 1;
        statements.push(
          c.env.DB.prepare(`INSERT INTO contact_groups (id, user_id, name, color, created_at) VALUES (?, ?, ?, ?, ?)`).bind(
            groupId,
            user.id,
            groupName,
            '#1a73e8',
            now,
          ),
        );
      }
      statements.push(
        c.env.DB.prepare(`INSERT OR IGNORE INTO contact_group_members (contact_id, group_id) VALUES (?, ?)`).bind(contactId, groupId),
      );
    }
    seen.add(email);
    imported += 1;
    if (statements.length >= 150) await flush();
  }
  await flush();
  return c.json({ imported, skipped, errors, groups_created: groupsCreated });
});

accountRoutes.post('/contacts', async (c) => {
  const user = c.get('user');
  const body = await parseBody(c, ContactCreateSchema);
  const displayName = body.display_name.trim();
  const email = body.email.trim().toLowerCase();
  if (!displayName) fail(400, 'Contact name cannot be empty.', 'invalid_name');
  if (!isValidEmail(email)) fail(400, 'Please enter a valid email address.', 'invalid_email');
  const groupIds = await ensureOwnedGroupIds(c.env, user.id, body.group_ids || []);
  const duplicate = await c.env.DB.prepare(`SELECT id FROM contacts WHERE user_id = ? AND email = ? COLLATE NOCASE`)
    .bind(user.id, email)
    .first<{ id: string }>();
  if (duplicate) fail(409, 'A contact with this email address already exists.', 'contact_exists');
  const id = newId('con');
  const now = nowIso();
  const statements: D1PreparedStatement[] = [
    c.env.DB.prepare(
      `INSERT INTO contacts (id, user_id, display_name, email, phone, company, job_title, notes, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).bind(
      id,
      user.id,
      displayName,
      email,
      (body.phone || '').trim(),
      (body.company || '').trim(),
      (body.job_title || '').trim(),
      (body.notes || '').trim(),
      now,
      now,
    ),
    ...groupIds.map((gid) =>
      c.env.DB.prepare(`INSERT OR IGNORE INTO contact_group_members (contact_id, group_id) VALUES (?, ?)`).bind(id, gid),
    ),
  ];
  try {
    await c.env.DB.batch(statements);
  } catch (err) {
    if (/UNIQUE/i.test(String((err as Error)?.message || err))) fail(409, 'A contact with this email address already exists.', 'contact_exists');
    throw err;
  }
  const contact = await fetchSingleContact(c.env, user.id, id);
  if (!contact) fail(500, 'Contact was saved but could not be loaded.', 'contact_load_failed');
  return c.json({ contact }, 201);
});

accountRoutes.patch('/contacts/:id', async (c) => {
  const user = c.get('user');
  const id = c.req.param('id');
  const existing = await fetchSingleContact(c.env, user.id, id);
  if (!existing) fail(404, 'Contact not found.', 'not_found');
  const body = await parseBody(c, ContactUpdateSchema);
  let displayName = existing.display_name;
  if (body.display_name !== undefined) {
    displayName = body.display_name.trim();
    if (!displayName) fail(400, 'Contact name cannot be empty.', 'invalid_name');
  }
  let email = existing.email;
  if (body.email !== undefined) {
    email = body.email.trim().toLowerCase();
    if (!isValidEmail(email)) fail(400, 'Please enter a valid email address.', 'invalid_email');
    if (email !== existing.email.toLowerCase()) {
      const duplicate = await c.env.DB.prepare(`SELECT id FROM contacts WHERE user_id = ? AND email = ? COLLATE NOCASE AND id != ?`)
        .bind(user.id, email, id)
        .first<{ id: string }>();
      if (duplicate) fail(409, 'A contact with this email address already exists.', 'contact_exists');
    }
  }
  let groupIds: string[] | undefined;
  if (body.group_ids !== undefined) {
    groupIds = await ensureOwnedGroupIds(c.env, user.id, body.group_ids);
  }
  const now = nowIso();
  const statements: D1PreparedStatement[] = [
    c.env.DB.prepare(
      `UPDATE contacts SET display_name = ?, email = ?, phone = ?, company = ?, job_title = ?, notes = ?, updated_at = ?
       WHERE id = ? AND user_id = ?`,
    ).bind(
      displayName,
      email,
      body.phone !== undefined ? body.phone.trim() : existing.phone,
      body.company !== undefined ? body.company.trim() : existing.company,
      body.job_title !== undefined ? body.job_title.trim() : existing.job_title,
      body.notes !== undefined ? body.notes.trim() : existing.notes,
      now,
      id,
      user.id,
    ),
  ];
  if (groupIds !== undefined) {
    statements.push(c.env.DB.prepare(`DELETE FROM contact_group_members WHERE contact_id = ?`).bind(id));
    for (const gid of groupIds) {
      statements.push(c.env.DB.prepare(`INSERT OR IGNORE INTO contact_group_members (contact_id, group_id) VALUES (?, ?)`).bind(id, gid));
    }
  }
  try {
    await c.env.DB.batch(statements);
  } catch (err) {
    if (/UNIQUE/i.test(String((err as Error)?.message || err))) fail(409, 'A contact with this email address already exists.', 'contact_exists');
    throw err;
  }
  const contact = await fetchSingleContact(c.env, user.id, id);
  if (!contact) fail(404, 'Contact not found.', 'not_found');
  return c.json({ contact });
});

accountRoutes.delete('/contacts/:id', async (c) => {
  const user = c.get('user');
  const id = c.req.param('id');
  const existing = await c.env.DB.prepare(`SELECT id FROM contacts WHERE id = ? AND user_id = ?`).bind(id, user.id).first<{ id: string }>();
  if (!existing) fail(404, 'Contact not found.', 'not_found');
  await c.env.DB.prepare(`DELETE FROM contacts WHERE id = ? AND user_id = ?`).bind(id, user.id).run();
  return c.json({ ok: true });
});

// Contact groups

const GroupCreateSchema = z.object({ name: z.string().max(80), color: z.string().max(16).optional() });
const GroupUpdateSchema = z.object({ name: z.string().max(80).optional(), color: z.string().max(16).optional() });

accountRoutes.get('/contact-groups', async (c) => {
  const user = c.get('user');
  return c.json({ groups: await fetchContactGroups(c.env, user.id) });
});

accountRoutes.post('/contact-groups', async (c) => {
  const user = c.get('user');
  const body = await parseBody(c, GroupCreateSchema);
  const name = body.name.trim();
  if (!name) fail(400, 'Group name cannot be empty.', 'invalid_name');
  if (name.length > 60) fail(400, 'Group name must be 60 characters or fewer.', 'invalid_name');
  let color = '#1a73e8';
  if (body.color !== undefined && body.color !== '') {
    if (!isHexColor(body.color)) fail(400, 'Group color must be a hex value such as #1a73e8.', 'invalid_color');
    color = body.color.toLowerCase();
  }
  const duplicate = await c.env.DB.prepare(`SELECT id FROM contact_groups WHERE user_id = ? AND name = ? COLLATE NOCASE`)
    .bind(user.id, name)
    .first<{ id: string }>();
  if (duplicate) fail(409, 'A group with that name already exists.', 'group_exists');
  const id = newId('grp');
  const createdAt = nowIso();
  try {
    await c.env.DB.prepare(`INSERT INTO contact_groups (id, user_id, name, color, created_at) VALUES (?, ?, ?, ?, ?)`)
      .bind(id, user.id, name, color, createdAt)
      .run();
  } catch (err) {
    if (/UNIQUE/i.test(String((err as Error)?.message || err))) fail(409, 'A group with that name already exists.', 'group_exists');
    throw err;
  }
  const group: ContactGroup = { id, name, color, created_at: createdAt, member_count: 0 };
  return c.json({ group }, 201);
});

accountRoutes.patch('/contact-groups/:id', async (c) => {
  const user = c.get('user');
  const id = c.req.param('id');
  const existing = await c.env.DB.prepare(`SELECT id, name, color, created_at FROM contact_groups WHERE id = ? AND user_id = ?`)
    .bind(id, user.id)
    .first<GroupRow>();
  if (!existing) fail(404, 'Group not found.', 'not_found');
  const body = await parseBody(c, GroupUpdateSchema);
  let name = existing.name;
  if (body.name !== undefined) {
    name = body.name.trim();
    if (!name) fail(400, 'Group name cannot be empty.', 'invalid_name');
    if (name.length > 60) fail(400, 'Group name must be 60 characters or fewer.', 'invalid_name');
    const duplicate = await c.env.DB.prepare(`SELECT id FROM contact_groups WHERE user_id = ? AND name = ? COLLATE NOCASE AND id != ?`)
      .bind(user.id, name, id)
      .first<{ id: string }>();
    if (duplicate) fail(409, 'A group with that name already exists.', 'group_exists');
  }
  let color = existing.color || '#1a73e8';
  if (body.color !== undefined && body.color !== '') {
    if (!isHexColor(body.color)) fail(400, 'Group color must be a hex value such as #1a73e8.', 'invalid_color');
    color = body.color.toLowerCase();
  }
  try {
    await c.env.DB.prepare(`UPDATE contact_groups SET name = ?, color = ? WHERE id = ? AND user_id = ?`).bind(name, color, id, user.id).run();
  } catch (err) {
    if (/UNIQUE/i.test(String((err as Error)?.message || err))) fail(409, 'A group with that name already exists.', 'group_exists');
    throw err;
  }
  const groups = await fetchContactGroups(c.env, user.id);
  const group = groups.find((g) => g.id === id) || { id, name, color, created_at: existing.created_at, member_count: 0 };
  return c.json({ group });
});

accountRoutes.delete('/contact-groups/:id', async (c) => {
  const user = c.get('user');
  const id = c.req.param('id');
  const existing = await c.env.DB.prepare(`SELECT id FROM contact_groups WHERE id = ? AND user_id = ?`).bind(id, user.id).first<{ id: string }>();
  if (!existing) fail(404, 'Group not found.', 'not_found');
  await c.env.DB.prepare(`DELETE FROM contact_groups WHERE id = ? AND user_id = ?`).bind(id, user.id).run();
  return c.json({ ok: true });
});

// ============================================================================
// Side apps: calendar events, tasks, notes
// ============================================================================

interface EventRow {
  id: string;
  title: string;
  description: string;
  start_at: string;
  end_at: string;
  all_day: number;
  location: string;
  color: string;
  created_at: string;
  updated_at: string;
}

function mapEvent(row: EventRow): CalendarEvent {
  return { ...row, all_day: Boolean(row.all_day) };
}

const EventCreateSchema = z.object({
  title: z.string().max(160),
  description: z.string().max(4000).optional(),
  start_at: z.string().min(1).max(60),
  end_at: z.string().min(1).max(60),
  all_day: z.boolean().optional(),
  location: z.string().max(200).optional(),
  color: z.string().max(16).optional(),
});
const EventUpdateSchema = z.object({
  title: z.string().max(160).optional(),
  description: z.string().max(4000).optional(),
  start_at: z.string().min(1).max(60).optional(),
  end_at: z.string().min(1).max(60).optional(),
  all_day: z.boolean().optional(),
  location: z.string().max(200).optional(),
  color: z.string().max(16).optional(),
});

accountRoutes.get('/apps/events', async (c) => {
  const user = c.get('user');
  const where = ['user_id = ?'];
  const args: unknown[] = [user.id];
  const start = c.req.query('start');
  const end = c.req.query('end');
  if (start) {
    const parsed = parseIsoDate(start);
    if (!parsed) fail(400, 'Invalid start date.', 'invalid_date');
    where.push('start_at >= ?');
    args.push(parsed);
  }
  if (end) {
    const parsed = parseIsoDate(end);
    if (!parsed) fail(400, 'Invalid end date.', 'invalid_date');
    where.push('start_at <= ?');
    args.push(parsed);
  }
  const rows = await c.env.DB.prepare(
    `SELECT id, title, description, start_at, end_at, all_day, location, color, created_at, updated_at
     FROM calendar_events WHERE ${where.join(' AND ')} ORDER BY start_at ASC`,
  )
    .bind(...args)
    .all<EventRow>();
  return c.json({ events: rows.results.map(mapEvent) });
});

accountRoutes.post('/apps/events', async (c) => {
  const user = c.get('user');
  const body = await parseBody(c, EventCreateSchema);
  const title = body.title.trim();
  if (!title) fail(400, 'Event title cannot be empty.', 'invalid_title');
  const startAt = parseIsoDate(body.start_at);
  const endAt = parseIsoDate(body.end_at);
  if (!startAt || !endAt) fail(400, 'Enter a valid start and end date.', 'invalid_date');
  if (endAt < startAt) fail(400, 'The end time must be after the start time.', 'invalid_date_range');
  let color = '#1a73e8';
  if (body.color !== undefined && body.color !== '') {
    if (!isHexColor(body.color)) fail(400, 'Event color must be a hex value.', 'invalid_color');
    color = body.color.toLowerCase();
  }
  const id = newId('evt');
  const now = nowIso();
  await c.env.DB.prepare(
    `INSERT INTO calendar_events (id, user_id, title, description, start_at, end_at, all_day, location, color, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  )
    .bind(id, user.id, title.slice(0, 140), (body.description || '').trim(), startAt, endAt, body.all_day ? 1 : 0, (body.location || '').trim(), color, now, now)
    .run();
  const event: CalendarEvent = {
    id,
    title,
    description: (body.description || '').trim(),
    start_at: startAt,
    end_at: endAt,
    all_day: Boolean(body.all_day),
    location: (body.location || '').trim(),
    color,
    created_at: now,
    updated_at: now,
  };
  return c.json({ event }, 201);
});

accountRoutes.patch('/apps/events/:id', async (c) => {
  const user = c.get('user');
  const id = c.req.param('id');
  const existing = await c.env.DB.prepare(
    `SELECT id, title, description, start_at, end_at, all_day, location, color, created_at, updated_at
     FROM calendar_events WHERE id = ? AND user_id = ?`,
  )
    .bind(id, user.id)
    .first<EventRow>();
  if (!existing) fail(404, 'Event not found.', 'not_found');
  const body = await parseBody(c, EventUpdateSchema);
  const title = body.title !== undefined ? body.title.trim() : existing.title;
  if (!title) fail(400, 'Event title cannot be empty.', 'invalid_title');
  const startAt = body.start_at !== undefined ? parseIsoDate(body.start_at) : existing.start_at;
  const endAt = body.end_at !== undefined ? parseIsoDate(body.end_at) : existing.end_at;
  if (!startAt || !endAt) fail(400, 'Enter a valid start and end date.', 'invalid_date');
  if (endAt < startAt) fail(400, 'The end time must be after the start time.', 'invalid_date_range');
  let color = existing.color || '#1a73e8';
  if (body.color !== undefined && body.color !== '') {
    if (!isHexColor(body.color)) fail(400, 'Event color must be a hex value.', 'invalid_color');
    color = body.color.toLowerCase();
  }
  const description = body.description !== undefined ? body.description.trim() : existing.description;
  const location = body.location !== undefined ? body.location.trim() : existing.location;
  const allDay = body.all_day !== undefined ? body.all_day : Boolean(existing.all_day);
  const now = nowIso();
  await c.env.DB.prepare(
    `UPDATE calendar_events SET title = ?, description = ?, start_at = ?, end_at = ?, all_day = ?, location = ?, color = ?, updated_at = ?
     WHERE id = ? AND user_id = ?`,
  )
    .bind(title, description, startAt, endAt, allDay ? 1 : 0, location, color, now, id, user.id)
    .run();
  const event: CalendarEvent = {
    id,
    title,
    description,
    start_at: startAt,
    end_at: endAt,
    all_day: allDay,
    location,
    color,
    created_at: existing.created_at,
    updated_at: now,
  };
  return c.json({ event });
});

accountRoutes.delete('/apps/events/:id', async (c) => {
  const user = c.get('user');
  const id = c.req.param('id');
  const existing = await c.env.DB.prepare(`SELECT id FROM calendar_events WHERE id = ? AND user_id = ?`).bind(id, user.id).first<{ id: string }>();
  if (!existing) fail(404, 'Event not found.', 'not_found');
  await c.env.DB.prepare(`DELETE FROM calendar_events WHERE id = ? AND user_id = ?`).bind(id, user.id).run();
  return c.json({ ok: true });
});

// Tasks

interface TaskRow {
  id: string;
  title: string;
  notes: string;
  due_at: string | null;
  completed: number;
  created_at: string;
  updated_at: string;
}

function mapTask(row: TaskRow): TaskItem {
  return { ...row, completed: Boolean(row.completed) };
}

const TaskCreateSchema = z.object({
  title: z.string().max(240),
  notes: z.string().max(4000).optional(),
  due_at: z.string().max(60).nullable().optional(),
});
const TaskUpdateSchema = z.object({
  title: z.string().max(240).optional(),
  notes: z.string().max(4000).optional(),
  due_at: z.string().max(60).nullable().optional(),
  completed: z.boolean().optional(),
});

accountRoutes.get('/apps/tasks', async (c) => {
  const user = c.get('user');
  const rows = await c.env.DB.prepare(
    `SELECT id, title, notes, due_at, completed, created_at, updated_at
     FROM tasks WHERE user_id = ? ORDER BY completed ASC, created_at DESC`,
  )
    .bind(user.id)
    .all<TaskRow>();
  return c.json({ tasks: rows.results.map(mapTask) });
});

accountRoutes.post('/apps/tasks', async (c) => {
  const user = c.get('user');
  const body = await parseBody(c, TaskCreateSchema);
  const title = body.title.trim();
  if (!title) fail(400, 'Task title cannot be empty.', 'invalid_title');
  let dueAt: string | null = null;
  if (body.due_at !== undefined && body.due_at !== null && body.due_at !== '') {
    dueAt = parseIsoDate(body.due_at);
    if (!dueAt) fail(400, 'Enter a valid due date.', 'invalid_date');
  }
  const id = newId('tsk');
  const now = nowIso();
  await c.env.DB.prepare(`INSERT INTO tasks (id, user_id, title, notes, due_at, completed, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 0, ?, ?)`)
    .bind(id, user.id, title.slice(0, 200), (body.notes || '').trim(), dueAt, now, now)
    .run();
  const task: TaskItem = {
    id,
    title,
    notes: (body.notes || '').trim(),
    due_at: dueAt,
    completed: false,
    created_at: now,
    updated_at: now,
  };
  return c.json({ task }, 201);
});

accountRoutes.patch('/apps/tasks/:id', async (c) => {
  const user = c.get('user');
  const id = c.req.param('id');
  const existing = await c.env.DB.prepare(
    `SELECT id, title, notes, due_at, completed, created_at, updated_at FROM tasks WHERE id = ? AND user_id = ?`,
  )
    .bind(id, user.id)
    .first<TaskRow>();
  if (!existing) fail(404, 'Task not found.', 'not_found');
  const body = await parseBody(c, TaskUpdateSchema);
  const title = body.title !== undefined ? body.title.trim() : existing.title;
  if (!title) fail(400, 'Task title cannot be empty.', 'invalid_title');
  let dueAt = existing.due_at;
  if (body.due_at !== undefined) {
    if (body.due_at === null || body.due_at === '') dueAt = null;
    else {
      dueAt = parseIsoDate(body.due_at);
      if (!dueAt) fail(400, 'Enter a valid due date.', 'invalid_date');
    }
  }
  const notes = body.notes !== undefined ? body.notes.trim() : existing.notes;
  const completed = body.completed !== undefined ? body.completed : Boolean(existing.completed);
  const now = nowIso();
  await c.env.DB.prepare(`UPDATE tasks SET title = ?, notes = ?, due_at = ?, completed = ?, updated_at = ? WHERE id = ? AND user_id = ?`)
    .bind(title, notes, dueAt, completed ? 1 : 0, now, id, user.id)
    .run();
  const task: TaskItem = {
    id,
    title,
    notes,
    due_at: dueAt,
    completed,
    created_at: existing.created_at,
    updated_at: now,
  };
  return c.json({ task });
});

accountRoutes.delete('/apps/tasks/:id', async (c) => {
  const user = c.get('user');
  const id = c.req.param('id');
  const existing = await c.env.DB.prepare(`SELECT id FROM tasks WHERE id = ? AND user_id = ?`).bind(id, user.id).first<{ id: string }>();
  if (!existing) fail(404, 'Task not found.', 'not_found');
  await c.env.DB.prepare(`DELETE FROM tasks WHERE id = ? AND user_id = ?`).bind(id, user.id).run();
  return c.json({ ok: true });
});

// Notes

interface NoteRow {
  id: string;
  title: string;
  content: string;
  color: string;
  pinned: number;
  created_at: string;
  updated_at: string;
}

function mapNote(row: NoteRow): NoteItem {
  return { ...row, pinned: Boolean(row.pinned) };
}

const NoteCreateSchema = z.object({
  title: z.string().max(200).optional(),
  content: z.string().max(20000).optional(),
  color: z.string().max(16).optional(),
  pinned: z.boolean().optional(),
});
const NoteUpdateSchema = z.object({
  title: z.string().max(200).optional(),
  content: z.string().max(20000).optional(),
  color: z.string().max(16).optional(),
  pinned: z.boolean().optional(),
});

accountRoutes.get('/apps/notes', async (c) => {
  const user = c.get('user');
  const rows = await c.env.DB.prepare(
    `SELECT id, title, content, color, pinned, created_at, updated_at
     FROM notes WHERE user_id = ? ORDER BY pinned DESC, updated_at DESC`,
  )
    .bind(user.id)
    .all<NoteRow>();
  return c.json({ notes: rows.results.map(mapNote) });
});

accountRoutes.post('/apps/notes', async (c) => {
  const user = c.get('user');
  const body = await parseBody(c, NoteCreateSchema);
  let color = '#fff8c5';
  if (body.color !== undefined && body.color !== '') {
    if (!isHexColor(body.color)) fail(400, 'Note color must be a hex value.', 'invalid_color');
    color = body.color.toLowerCase();
  }
  const id = newId('nte');
  const now = nowIso();
  const title = (body.title || '').trim();
  const content = body.content || '';
  const pinned = Boolean(body.pinned);
  await c.env.DB.prepare(
    `INSERT INTO notes (id, user_id, title, content, color, pinned, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  )
    .bind(id, user.id, title, content, color, pinned ? 1 : 0, now, now)
    .run();
  const note: NoteItem = { id, title, content, color, pinned, created_at: now, updated_at: now };
  return c.json({ note }, 201);
});

accountRoutes.patch('/apps/notes/:id', async (c) => {
  const user = c.get('user');
  const id = c.req.param('id');
  const existing = await c.env.DB.prepare(
    `SELECT id, title, content, color, pinned, created_at, updated_at FROM notes WHERE id = ? AND user_id = ?`,
  )
    .bind(id, user.id)
    .first<NoteRow>();
  if (!existing) fail(404, 'Note not found.', 'not_found');
  const body = await parseBody(c, NoteUpdateSchema);
  const title = body.title !== undefined ? body.title.trim() : existing.title;
  const content = body.content !== undefined ? body.content : existing.content;
  let color = existing.color || '#fff8c5';
  if (body.color !== undefined && body.color !== '') {
    if (!isHexColor(body.color)) fail(400, 'Note color must be a hex value.', 'invalid_color');
    color = body.color.toLowerCase();
  }
  const pinned = body.pinned !== undefined ? body.pinned : Boolean(existing.pinned);
  const now = nowIso();
  await c.env.DB.prepare(`UPDATE notes SET title = ?, content = ?, color = ?, pinned = ?, updated_at = ? WHERE id = ? AND user_id = ?`)
    .bind(title, content, color, pinned ? 1 : 0, now, id, user.id)
    .run();
  const note: NoteItem = {
    id,
    title,
    content,
    color,
    pinned,
    created_at: existing.created_at,
    updated_at: now,
  };
  return c.json({ note });
});

accountRoutes.delete('/apps/notes/:id', async (c) => {
  const user = c.get('user');
  const id = c.req.param('id');
  const existing = await c.env.DB.prepare(`SELECT id FROM notes WHERE id = ? AND user_id = ?`).bind(id, user.id).first<{ id: string }>();
  if (!existing) fail(404, 'Note not found.', 'not_found');
  await c.env.DB.prepare(`DELETE FROM notes WHERE id = ? AND user_id = ?`).bind(id, user.id).run();
  return c.json({ ok: true });
});

// ============================================================================
// Notifications
// ============================================================================

interface NotificationItem {
  id: string;
  type: string;
  title: string;
  body: string;
  link: string | null;
  is_read: boolean;
  created_at: string;
}

interface NotificationRow {
  id: string;
  type: string;
  title: string;
  body: string;
  link: string | null;
  is_read: number;
  created_at: string;
}

accountRoutes.get('/notifications', async (c) => {
  const user = c.get('user');
  const [rows, unreadRow] = await Promise.all([
    c.env.DB.prepare(
      `SELECT id, type, title, body, link, is_read, created_at FROM notifications WHERE user_id = ? ORDER BY created_at DESC LIMIT 30`,
    )
      .bind(user.id)
      .all<NotificationRow>(),
    c.env.DB.prepare(`SELECT COUNT(*) AS n FROM notifications WHERE user_id = ? AND is_read = 0`).bind(user.id).first<{ n: number }>(),
  ]);
  const notifications: NotificationItem[] = rows.results.map((row) => ({
    id: row.id,
    type: row.type,
    title: row.title,
    body: row.body || '',
    link: row.link ?? null,
    is_read: Boolean(row.is_read),
    created_at: row.created_at,
  }));
  return c.json({ notifications, unread: Number(unreadRow?.n || 0) });
});

accountRoutes.post('/notifications/:id/read', async (c) => {
  const user = c.get('user');
  const id = c.req.param('id');
  const existing = await c.env.DB.prepare(`SELECT id FROM notifications WHERE id = ? AND user_id = ?`).bind(id, user.id).first<{ id: string }>();
  if (!existing) fail(404, 'Notification not found.', 'not_found');
  await c.env.DB.prepare(`UPDATE notifications SET is_read = 1 WHERE id = ? AND user_id = ?`).bind(id, user.id).run();
  return c.json({ ok: true });
});

accountRoutes.post('/notifications/read-all', async (c) => {
  const user = c.get('user');
  await c.env.DB.prepare(`UPDATE notifications SET is_read = 1 WHERE user_id = ? AND is_read = 0`).bind(user.id).run();
  return c.json({ ok: true });
});

// ============================================================================
// Avatar media (authenticated via global middleware)
// ============================================================================

accountRoutes.get('/media/avatar/:userId', async (c) => {
  const userId = c.req.param('userId');
  const row = await c.env.DB.prepare(`SELECT avatar_key FROM users WHERE id = ?`).bind(userId).first<{ avatar_key: string | null }>();
  if (!row?.avatar_key) fail(404, 'Avatar not found.', 'not_found');
  const object = await c.env.BUCKET.get(row.avatar_key);
  if (!object) fail(404, 'Avatar not found.', 'not_found');
  const contentType = object.httpMetadata?.contentType || 'application/octet-stream';
  const headers = new Headers();
  headers.set('Content-Type', contentType);
  headers.set('Cache-Control', 'private, max-age=300');
  headers.set('X-Content-Type-Options', 'nosniff');
  if (object.httpEtag) headers.set('ETag', object.httpEtag);
  return new Response(object.body as ReadableStream, { status: 200, headers });
});
