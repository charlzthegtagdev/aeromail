import { Hono, type Context } from 'hono';
import { deleteCookie, setCookie } from 'hono/cookie';
import { z } from 'zod';
import type { AppEnv, Bindings } from '../env';
import { CSRF_COOKIE, SESSION_COOKIE } from '../env';
import type { AuthUser, RoleId } from '../../shared/types';
import { domainOf, isValidEmail } from '../../shared/text';
import {
  addHoursIso,
  decryptSecret,
  hashPassword,
  newId,
  nowIso,
  randomToken,
  sha256Hex,
  verifyPassword,
  verifyTotp,
} from '../lib/crypto';
import { fail, getClientIp, parseBody, rateLimit, recordRateLimitHit, writeAudit } from '../lib/http';
import { buildAuthUser } from '../lib/auth';
import { loadSettings, normalizePreferences } from '../lib/settings';

export const authRoutes = new Hono<AppEnv>();

// A valid PBKDF2 hash used to equalize timing when an account does not exist.
const DUMMY_HASH =
  'pbkdf2_sha256$210000$AAAAAAAAAAAAAAAAAAAAAA==$AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=';

const RegisterSchema = z.object({
  display_name: z.string().min(1).max(100),
  email: z.string().min(3).max(254),
  password: z.string().min(1).max(256),
  turnstile_token: z.string().max(4096).nullable().optional(),
  turnstileToken: z.string().max(4096).nullable().optional(),
});

const LoginSchema = z.object({
  email: z.string().min(1).max(254),
  password: z.string().min(1).max(256),
  turnstile_token: z.string().max(4096).nullable().optional(),
  turnstileToken: z.string().max(4096).nullable().optional(),
});

const TwoFactorLoginSchema = z.object({
  challenge_token: z.string().max(300).optional(),
  challengeToken: z.string().max(300).optional(),
  code: z.string().min(4).max(12),
});

interface SessionRow {
  id: string;
  user_id: string;
  csrf_token: string;
  expires_at: string;
}

interface AuthUserRow {
  id: string;
  email: string;
  password_hash: string;
  status: 'active' | 'suspended';
  two_factor_enabled: number;
  two_factor_secret: string | null;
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

async function verifyTurnstile(
  env: Bindings,
  enabledBySettings: boolean,
  token: string | null | undefined,
  ip: string,
): Promise<void> {
  if (!(enabledBySettings && env.TURNSTILE_SECRET_KEY && env.TURNSTILE_SITE_KEY)) return;
  if (!token) fail(400, 'Please complete the bot check and try again.', 'turnstile_required');
  try {
    const form = new FormData();
    form.append('secret', env.TURNSTILE_SECRET_KEY);
    form.append('response', token);
    form.append('remoteip', ip);
    const res = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
      method: 'POST',
      body: form,
    });
    const data = (await res.json().catch(() => null)) as { success?: boolean } | null;
    if (!res.ok || !data?.success) {
      fail(400, 'Bot check failed. Please try again.', 'turnstile_failed');
    }
  } catch (err) {
    if (err instanceof Error && err.message && (err as { status?: number }).status) throw err;
    console.error('Turnstile verification failed', err);
    fail(502, 'Could not verify the bot check right now. Please try again.', 'turnstile_unavailable');
  }
}

interface CreatedSession {
  id: string;
  token: string;
  csrf: string;
  ttlSeconds: number;
}

async function createSession(env: Bindings, userId: string, ip: string, userAgent: string, ttlHours: number): Promise<CreatedSession> {
  const now = nowIso();
  const token = randomToken(32);
  const csrf = randomToken(24);
  const id = newId('ses');
  const expiresAt = addHoursIso(now, ttlHours);
  const tokenHash = await sha256Hex(token);
  await env.DB.prepare(
    `INSERT INTO sessions (id, user_id, token_hash, csrf_token, ip, user_agent, created_at, expires_at, last_seen_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  )
    .bind(id, userId, tokenHash, csrf, ip || '', (userAgent || '').slice(0, 300), now, expiresAt, now)
    .run();
  return { id, token, csrf, ttlSeconds: Math.max(1, Math.round(ttlHours * 3600)) };
}

function setSessionCookies(c: Context<AppEnv>, session: CreatedSession): void {
  const url = new URL(c.req.url);
  const secure = url.protocol === 'https:';
  setCookie(c, SESSION_COOKIE, session.token, {
    httpOnly: true,
    secure,
    sameSite: 'Lax',
    path: '/',
    maxAge: session.ttlSeconds,
  });
  setCookie(c, CSRF_COOKIE, session.csrf, {
    httpOnly: false,
    secure,
    sameSite: 'Lax',
    path: '/',
    maxAge: session.ttlSeconds,
  });
}

function clearSessionCookies(c: Context<AppEnv>): void {
  deleteCookie(c, SESSION_COOKIE, { path: '/' });
  deleteCookie(c, CSRF_COOKIE, { path: '/' });
}

async function finishLogin(
  c: Context<AppEnv>,
  userId: string,
  options: { viaTwoFactor: boolean; actorEmail: string },
): Promise<Response> {
  const settings = await loadSettings(c.env);
  const ip = getClientIp(c);
  const userAgent = c.req.header('user-agent') || '';
  const session = await createSession(c.env, userId, ip, userAgent, settings.session_ttl_hours);
  const now = nowIso();
  await c.env.DB.prepare(`UPDATE users SET last_login_at = ?, updated_at = ? WHERE id = ?`).bind(now, now, userId).run();
  setSessionCookies(c, session);
  await writeAudit(c.env, {
    actorUserId: userId,
    actorEmail: options.actorEmail,
    action: 'auth.login',
    targetType: 'user',
    targetId: userId,
    metadata: { two_factor: options.viaTwoFactor },
    ip,
  });
  const user = await buildAuthUser(c.env, userId);
  if (!user) fail(500, 'Your account could not be loaded. Please try again.', 'account_load_failed');
  return c.json({ user, csrf_token: session.csrf });
}

function encryptionKey(env: Bindings): string {
  return env.ENCRYPTION_KEY || env.SESSION_SECRET || 'aeromail-development-secret';
}

// POST /api/auth/register
authRoutes.post('/register', async (c) => {
  const settings = await loadSettings(c.env);
  const ip = getClientIp(c);
  const regLimit = await rateLimit(c.env, `register-ip:${ip}`, 10, 3600);
  if (!regLimit.allowed) {
    await recordRateLimitHit(c.env, `register-ip:${ip}`, '/api/auth/register');
    fail(429, 'Too many registration attempts. Please wait and try again.', 'rate_limited');
  }

  const body = await parseBody(c, RegisterSchema);
  const email = body.email.trim().toLowerCase();
  const displayName = body.display_name.trim();
  if (!isValidEmail(email)) fail(400, 'Please enter a valid email address.', 'invalid_email');
  if (!displayName) fail(400, 'Please enter your name.', 'invalid_name');
  if (displayName.length > 80) fail(400, 'Name must be 80 characters or fewer.', 'invalid_name');
  const policyError = passwordPolicyError(body.password, settings.password_min_length);
  if (policyError) fail(400, policyError, 'weak_password');

  await verifyTurnstile(c.env, settings.turnstile_enabled, body.turnstile_token ?? body.turnstileToken, ip);

  const countRow = await c.env.DB.prepare(`SELECT COUNT(*) AS n FROM users`).first<{ n: number }>();
  const userCount = Number(countRow?.n || 0);
  const domain = domainOf(email);
  const now = nowIso();
  let domainRow = await c.env.DB.prepare(`SELECT id, status FROM domains WHERE name = ? COLLATE NOCASE`)
    .bind(domain)
    .first<{ id: string; status: string }>();

  let roleId: RoleId;
  if (userCount === 0) {
    // First-run setup: the first account owns the platform.
    roleId = 'super_admin';
    if (!domainRow) {
      const domainId = newId('dom');
      await c.env.DB.prepare(
        `INSERT INTO domains (id, name, status, is_primary, spf_include, mx_host, created_at, updated_at)
         VALUES (?, ?, 'pending', 1, ?, ?, ?, ?)`,
      )
        .bind(domainId, domain, settings.spf_include, settings.mx_host, now, now)
        .run();
      domainRow = { id: domainId, status: 'pending' };
    }
  } else {
    if (!settings.allow_registration) {
      fail(403, 'Registration is disabled for this platform.', 'registration_disabled');
    }
    if (!domainRow || domainRow.status !== 'verified') {
      fail(403, 'This email domain is not hosted on this platform.', 'domain_not_hosted');
    }
    roleId = settings.default_role;
  }

  const existing = await c.env.DB.prepare(`SELECT id FROM users WHERE email = ? COLLATE NOCASE`).bind(email).first<{ id: string }>();
  if (existing) fail(409, 'An account with this email already exists.', 'email_taken');

  const userId = newId('usr');
  const mailboxId = newId('mbx');
  const passwordHash = await hashPassword(body.password);
  const preferences = normalizePreferences({ language: 'en' });
  try {
    await c.env.DB.batch([
      c.env.DB.prepare(
        `INSERT INTO users (id, email, display_name, password_hash, role_id, status, storage_quota_mb, daily_send_limit,
                            timezone, language, preferences, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, 'active', ?, ?, 'UTC', 'en', ?, ?, ?)`,
      ).bind(
        userId,
        email,
        displayName,
        passwordHash,
        roleId,
        settings.default_storage_quota_mb,
        settings.default_daily_send_limit,
        JSON.stringify(preferences),
        now,
        now,
      ),
      c.env.DB.prepare(
        `INSERT INTO mailboxes (id, user_id, domain_id, address, is_primary, created_at) VALUES (?, ?, ?, ?, 1, ?)`,
      ).bind(mailboxId, userId, domainRow.id, email, now),
    ]);
  } catch (err) {
    console.error('registration insert failed', err);
    const message = String((err as Error)?.message || err);
    if (/UNIQUE/i.test(message)) fail(409, 'An account with this email already exists.', 'email_taken');
    fail(500, 'Could not create your account. Please try again.', 'registration_failed');
  }

  const session = await createSession(c.env, userId, ip, c.req.header('user-agent') || '', settings.session_ttl_hours);
  setSessionCookies(c, session);
  await writeAudit(c.env, {
    actorUserId: userId,
    actorEmail: email,
    action: 'auth.register',
    targetType: 'user',
    targetId: userId,
    metadata: { role: roleId, first_user: userCount === 0 },
    ip,
  });
  const user = await buildAuthUser(c.env, userId);
  if (!user) fail(500, 'Your account was created but could not be loaded. Please sign in.', 'account_load_failed');
  return c.json({ user, csrf_token: session.csrf }, 201);
});

// POST /api/auth/login
authRoutes.post('/login', async (c) => {
  const ip = getClientIp(c);
  const settings = await loadSettings(c.env);
  const body = await parseBody(c, LoginSchema);
  const email = body.email.trim().toLowerCase();

  const [emailLimit, ipLimit] = await Promise.all([
    rateLimit(c.env, `login:${ip}:${email}`, settings.max_login_attempts, 900),
    rateLimit(c.env, `login-ip:${ip}`, 40, 900),
  ]);
  if (!emailLimit.allowed || !ipLimit.allowed) {
    await recordRateLimitHit(c.env, `login:${ip}`, '/api/auth/login');
    fail(429, 'Too many sign-in attempts. Please wait a few minutes and try again.', 'rate_limited');
  }

  await verifyTurnstile(c.env, settings.turnstile_enabled, body.turnstile_token ?? body.turnstileToken, ip);

  const row = await c.env.DB.prepare(
    `SELECT id, email, password_hash, status, two_factor_enabled, two_factor_secret
     FROM users WHERE email = ? COLLATE NOCASE`,
  )
    .bind(email)
    .first<AuthUserRow>();

  const valid = await verifyPassword(body.password, row?.password_hash || DUMMY_HASH);
  if (!row || !valid) {
    await writeAudit(c.env, {
      actorUserId: row?.id ?? null,
      actorEmail: email,
      action: 'auth.login_failed',
      targetType: 'user',
      targetId: row?.id ?? null,
      metadata: { reason: 'invalid_credentials' },
      ip,
    });
    fail(401, 'Invalid email or password.', 'invalid_credentials');
  }
  if (row.status === 'suspended') {
    fail(403, 'Your account has been suspended. Contact an administrator.', 'account_suspended');
  }

  if (row.two_factor_enabled) {
    const challenge = randomToken(24);
    await c.env.KV.put(`2fa:challenge:${challenge}`, JSON.stringify({ userId: row.id }), { expirationTtl: 300 });
    return c.json({ requires_2fa: true, challenge_token: challenge });
  }

  return finishLogin(c, row.id, { viaTwoFactor: false, actorEmail: row.email });
});

// POST /api/auth/login/2fa
authRoutes.post('/login/2fa', async (c) => {
  const ip = getClientIp(c);
  const body = await parseBody(c, TwoFactorLoginSchema);
  const challenge = (body.challenge_token ?? body.challengeToken ?? '').trim();
  if (!challenge) fail(400, 'A verification challenge is required.', 'challenge_required');

  const ipLimit = await rateLimit(c.env, `2fa-ip:${ip}`, 30, 900);
  if (!ipLimit.allowed) {
    await recordRateLimitHit(c.env, `2fa-ip:${ip}`, '/api/auth/login/2fa');
    fail(429, 'Too many verification attempts. Please wait and try again.', 'rate_limited');
  }

  const challengeRaw = await c.env.KV.get(`2fa:challenge:${challenge}`, 'json');
  const challengeData = (challengeRaw && typeof challengeRaw === 'object' ? challengeRaw : null) as { userId?: string } | null;
  if (!challengeData?.userId) {
    fail(401, 'Your verification session has expired. Please sign in again.', 'challenge_expired');
  }

  const codeLimit = await rateLimit(c.env, `2fa:${challenge}`, 6, 300);
  if (!codeLimit.allowed) {
    await recordRateLimitHit(c.env, `2fa:${challenge}`, '/api/auth/login/2fa');
    fail(429, 'Too many verification attempts. Please sign in again.', 'rate_limited');
  }

  const row = await c.env.DB.prepare(
    `SELECT id, email, password_hash, status, two_factor_enabled, two_factor_secret FROM users WHERE id = ?`,
  )
    .bind(challengeData.userId)
    .first<AuthUserRow>();
  if (!row || !row.two_factor_enabled || !row.two_factor_secret) {
    await c.env.KV.delete(`2fa:challenge:${challenge}`);
    fail(401, 'Two-factor authentication is not available for this account. Please sign in again.', 'invalid_challenge');
  }
  if (row.status === 'suspended') {
    fail(403, 'Your account has been suspended. Contact an administrator.', 'account_suspended');
  }

  let secret: string;
  try {
    secret = await decryptSecret(row.two_factor_secret, encryptionKey(c.env));
  } catch (err) {
    console.error('2FA secret decrypt failed', err);
    fail(400, 'Two-factor verification is unavailable. Contact an administrator.', 'two_factor_unavailable');
  }
  const valid = await verifyTotp(secret, body.code);
  if (!valid) {
    fail(401, 'Invalid verification code.', 'invalid_code');
  }

  await c.env.KV.delete(`2fa:challenge:${challenge}`);
  return finishLogin(c, row.id, { viaTwoFactor: true, actorEmail: row.email });
});

// GET /api/auth/me (protected by global auth middleware)
authRoutes.get('/me', async (c) => {
  const user = c.get('user');
  const session = c.get('session');
  return c.json({ user, csrf_token: session.csrf_token, session_id: session.id });
});

// POST /api/auth/logout (protected)
authRoutes.post('/logout', async (c) => {
  const session = c.get('session');
  try {
    await c.env.DB.prepare(`DELETE FROM sessions WHERE id = ?`).bind(session.id).run();
  } catch (err) {
    console.error('logout delete failed', err);
  }
  clearSessionCookies(c);
  return c.json({ ok: true });
});

// Keep AuthUser imported for downstream type expectations and avoid unused warnings.
export type { AuthUser };
