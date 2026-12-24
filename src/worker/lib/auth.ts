import type { Context, MiddlewareHandler } from 'hono';
import { getCookie } from 'hono/cookie';
import { createRemoteJWKSet, jwtVerify } from 'jose';
import type { AppEnv, Bindings } from '../env';
import { SESSION_COOKIE } from '../env';
import type { AuthUser, Mailbox, RoleId } from '../../shared/types';
import { nowIso, safeJsonParse, fail, getClientIp, HttpError } from './http';
import { sha256Hex } from './crypto';
import { normalizePreferences } from './settings';

interface UserRow {
  id: string;
  email: string;
  display_name: string;
  avatar_key: string | null;
  role_id: RoleId;
  role_name: string;
  status: 'active' | 'suspended';
  storage_quota_mb: number;
  daily_send_limit: number;
  timezone: string;
  language: string;
  two_factor_enabled: number;
  two_factor_secret: string | null;
  must_change_password: number;
  preferences: string;
  created_at: string;
}

export async function buildAuthUser(env: Bindings, userId: string): Promise<AuthUser | null> {
  const row = await env.DB.prepare(
    `SELECT u.id, u.email, u.display_name, u.avatar_key, u.role_id, r.name AS role_name, u.status,
            u.storage_quota_mb, u.daily_send_limit, u.timezone, u.language, u.two_factor_enabled,
            u.two_factor_secret, u.must_change_password, u.preferences, u.created_at
     FROM users u JOIN roles r ON r.id = u.role_id WHERE u.id = ?`,
  )
    .bind(userId)
    .first<UserRow>();
  if (!row) return null;

  const [permRows, mailboxRows] = await Promise.all([
    env.DB.prepare(
      `SELECT rp.permission_id FROM role_permissions rp WHERE rp.role_id = ? ORDER BY rp.permission_id`,
    )
      .bind(row.role_id)
      .all<{ permission_id: string }>(),
    env.DB.prepare(
      `SELECT m.id, m.address, m.domain_id, d.name AS domain_name, m.is_primary
       FROM mailboxes m JOIN domains d ON d.id = m.domain_id
       WHERE m.user_id = ? ORDER BY m.is_primary DESC, m.created_at ASC`,
    )
      .bind(userId)
      .all<Mailbox>(),
  ]);

  return {
    id: row.id,
    email: row.email,
    display_name: row.display_name,
    avatar_url: row.avatar_key ? `/api/media/avatar/${row.id}` : null,
    role: row.role_id,
    role_name: row.role_name,
    permissions: permRows.results.map((r) => r.permission_id),
    status: row.status,
    two_factor_enabled: Boolean(row.two_factor_enabled),
    must_change_password: Boolean(row.must_change_password),
    storage_quota_mb: Number(row.storage_quota_mb),
    daily_send_limit: Number(row.daily_send_limit),
    timezone: row.timezone || 'UTC',
    language: row.language || 'en',
    preferences: normalizePreferences(safeJsonParse<unknown>(row.preferences, {}), row.language || 'en'),
    mailboxes: mailboxRows.results,
    created_at: row.created_at,
  };
}

export interface SessionContext {
  user: AuthUser;
  sessionId: string;
  csrfToken: string;
}

export async function getSessionContext(env: Bindings, token: string | undefined | null): Promise<SessionContext | null> {
  if (!token) return null;
  const tokenHash = await sha256Hex(token);
  const session = await env.DB.prepare(
    `SELECT s.id, s.user_id, s.csrf_token, s.expires_at, s.last_seen_at, u.status
     FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token_hash = ?`,
  )
    .bind(tokenHash)
    .first<{ id: string; user_id: string; csrf_token: string; expires_at: string; last_seen_at: string; status: string }>();
  if (!session) return null;
  const now = nowIso();
  if (session.expires_at <= now || session.status !== 'active') {
    await env.DB.prepare(`DELETE FROM sessions WHERE id = ?`).bind(session.id).run();
    return null;
  }
  const user = await buildAuthUser(env, session.user_id);
  if (!user) return null;
  if (new Date(session.last_seen_at).getTime() < Date.now() - 5 * 60_000) {
    await env.DB.prepare(`UPDATE sessions SET last_seen_at = ? WHERE id = ?`).bind(now, session.id).run();
  }
  return { user, sessionId: session.id, csrfToken: session.csrf_token };
}

export const requireAuth: MiddlewareHandler<AppEnv> = async (c, next) => {
  const token = getCookie(c, SESSION_COOKIE);
  const ctx = await getSessionContext(c.env, token);
  if (!ctx) {
    return c.json({ error: 'Authentication required. Please sign in again.', code: 'unauthenticated' }, 401);
  }
  c.set('user', ctx.user);
  c.set('session', { id: ctx.sessionId, csrf_token: ctx.csrfToken });
  await next();
};

// ---------- Optional Cloudflare Access verification for the admin area ----------

let accessJwks: ReturnType<typeof createRemoteJWKSet> | null = null;
let accessJwksTeam = '';

async function verifyCloudflareAccess(c: Context<AppEnv>): Promise<void> {
  const teamRaw = c.env.ACCESS_TEAM_DOMAIN;
  const aud = c.env.ACCESS_AUD;
  if (!teamRaw || !aud) return;
  const team = teamRaw.replace(/^https?:\/\//, '').replace(/\/+$/, '');
  const token = c.req.header('cf-access-jwt-assertion');
  if (!token) {
    fail(403, 'Cloudflare Access authentication is required for the admin area.', 'access_required');
  }
  try {
    if (!accessJwks || accessJwksTeam !== team) {
      accessJwks = createRemoteJWKSet(new URL(`https://${team}/cdn-cgi/access/certs`));
      accessJwksTeam = team;
    }
    await jwtVerify(token, accessJwks, { issuer: `https://${team}`, audience: aud });
  } catch (err) {
    console.error('Cloudflare Access JWT verification failed', err);
    fail(403, 'Cloudflare Access token is invalid or expired.', 'access_invalid');
  }
}

export interface AdminScope {
  user: AuthUser;
  domainIds: string[] | null; // null = global scope; array = Domain Administrator's assigned domains
  isDomainScoped: boolean;
  isSuper: boolean;
  ip: string;
}

export function hasPermission(user: AuthUser | undefined | null, permission: string): boolean {
  if (!user) return false;
  if (user.role === 'super_admin') return true;
  return user.permissions.includes(permission);
}

export async function requireAdmin(c: Context<AppEnv>, permission: string): Promise<AdminScope> {
  const user = c.get('user');
  if (!user) fail(401, 'Authentication required.', 'unauthenticated');
  await verifyCloudflareAccess(c);
  if (!hasPermission(user, permission)) {
    throw new HttpError(403, 'You do not have permission to perform this action.', 'forbidden');
  }
  let domainIds: string[] | null = null;
  if (user.role === 'domain_admin') {
    const rows = await c.env.DB.prepare(`SELECT domain_id FROM admin_domain_assignments WHERE user_id = ?`)
      .bind(user.id)
      .all<{ domain_id: string }>();
    domainIds = rows.results.map((r) => r.domain_id);
  }
  return {
    user,
    domainIds,
    isDomainScoped: user.role === 'domain_admin',
    isSuper: user.role === 'super_admin',
    ip: getClientIp(c),
  };
}

export function assertDomainInScope(scope: AdminScope, domainId: string | null | undefined): void {
  if (!scope.isDomainScoped) return;
  if (!domainId || !scope.domainIds?.includes(domainId)) {
    fail(403, 'This resource is outside your assigned domains.', 'domain_scope');
  }
}

export function scopeInClause(column: string, domainIds: string[]): { sql: string; args: string[] } {
  if (domainIds.length === 0) return { sql: 'AND 1 = 0', args: [] };
  return { sql: `AND ${column} IN (${domainIds.map(() => '?').join(', ')})`, args: domainIds };
}

export async function activeSessionCount(env: Bindings, userId: string): Promise<number> {
  const row = await env.DB.prepare(`SELECT COUNT(*) AS n FROM sessions WHERE user_id = ? AND expires_at > ?`)
    .bind(userId, nowIso())
    .first<{ n: number }>();
  return Number(row?.n || 0);
}
