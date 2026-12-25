import { Hono, type Context } from 'hono';
import { HTTPException } from 'hono/http-exception';
import type { AppEnv, Bindings, QueueJob } from './env';
import { APP_VERSION } from './env';
import { HttpError, fail, nowIso } from './lib/http';
import { timingSafeEqual } from './lib/crypto';
import { requireAuth } from './lib/auth';
import { loadSettings, publicConfig } from './lib/settings';
import { authRoutes } from './routes/auth';
import { accountRoutes } from './routes/account';
import { adminRoutes } from './routes/admin';
import { cloudflareRoutes } from './routes/cloudflare';
import { mailRoutes } from './routes/mail';
import { webhookRoutes } from './routes/webhooks';
import { ensureDemoSeed } from './mail/seed';
import { emailHandler, queueHandler, scheduledHandler } from './mail/runner';
import { MailboxRoom } from './durable/MailboxRoom';

export { MailboxRoom };

const app = new Hono<AppEnv>();

const PUBLIC_API_PATTERNS: RegExp[] = [
  /^\/api\/health$/,
  /^\/api\/public\/config$/,
  /^\/api\/auth\/(register|login|login\/2fa)$/,
  /^\/api\/webhooks\//,
  /^\/api\/inbound\//,
];

function isPublicApi(path: string): boolean {
  return PUBLIC_API_PATTERNS.some((re) => re.test(path));
}

function applySecurityHeaders(c: Context<AppEnv>): void {
  c.header('X-Content-Type-Options', 'nosniff');
  c.header('X-Frame-Options', 'DENY');
  c.header('Referrer-Policy', 'strict-origin-when-cross-origin');
  c.header('Permissions-Policy', 'camera=(), microphone=(), geolocation=(), payment=()');
  c.header('Cross-Origin-Opener-Policy', 'same-origin');
  c.header('Cross-Origin-Resource-Policy', 'same-origin');
  if (c.req.path.startsWith('/api/')) {
    c.header('Cache-Control', 'no-store, no-cache, must-revalidate, private');
    c.header('Pragma', 'no-cache');
  }
}

// Security headers for every Worker-generated response (never for WebSocket upgrades).
app.use('*', async (c, next) => {
  if ((c.req.header('upgrade') || '').toLowerCase() === 'websocket') {
    await next();
    return;
  }
  try {
    await next();
  } finally {
    if (!c.res?.headers) {
      // No response yet (error path); onError applies headers itself.
    } else if (!c.res.headers.get('content-type')?.startsWith('text/event-stream')) {
      applySecurityHeaders(c);
    }
  }
});

// Seed the demo workspace (DEMO_MODE only) before any API request is handled.
app.use('/api/*', async (c, next) => {
  await ensureDemoSeed(c.env);
  await next();
});

// ---------------------------------------------------------------------------
// Public endpoints
// ---------------------------------------------------------------------------

app.get('/api/health', async (c) => {
  let dbOk = false;
  try {
    const row = await c.env.DB.prepare(`SELECT 1 AS ok`).first<{ ok: number }>();
    dbOk = Number(row?.ok || 0) === 1;
  } catch (err) {
    console.error('health db check failed', err);
  }
  if (!dbOk) {
    return c.json({ ok: false, status: 'error', version: APP_VERSION, time: nowIso() }, 503);
  }
  return c.json({ ok: true, status: 'ok', version: APP_VERSION, time: nowIso() });
});

app.get('/api/public/config', async (c) => {
  const config = await publicConfig(c.env);
  return c.json(config);
});

// ---------------------------------------------------------------------------
// Authentication, CSRF and maintenance gate for everything under /api
// (middleware MUST be registered before the routes it protects)
// ---------------------------------------------------------------------------

app.use('/api/*', async (c, next) => {
  if (isPublicApi(c.req.path)) {
    await next();
    return;
  }
  return requireAuth(c, next);
});

app.use('/api/*', async (c, next) => {
  if (isPublicApi(c.req.path)) {
    await next();
    return;
  }
  const method = c.req.method.toUpperCase();
  if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') {
    await next();
    return;
  }
  const origin = c.req.header('origin');
  if (origin) {
    let originHost = '';
    try {
      originHost = new URL(origin).origin;
    } catch {
      originHost = '';
    }
    if (!originHost || originHost !== new URL(c.req.url).origin) {
      fail(403, 'This request came from an untrusted origin.', 'csrf_origin');
    }
  }
  const fetchSite = c.req.header('sec-fetch-site');
  if (fetchSite === 'cross-site') {
    fail(403, 'Cross-site state-changing requests are not allowed.', 'csrf_origin');
  }
  const session = c.get('session');
  const header = c.req.header('x-csrf-token') || '';
  if (!session || !header || !timingSafeEqual(header, session.csrf_token)) {
    fail(403, 'Your security token is missing or expired. Refresh the page and try again.', 'csrf_failed');
  }
  await next();
});

app.use('/api/*', async (c, next) => {
  if (isPublicApi(c.req.path) || c.req.path === '/api/auth/me' || c.req.path === '/api/auth/logout' || c.req.path === '/api/realtime') {
    await next();
    return;
  }
  const user = c.get('user');
  if (!user || user.role !== 'user') {
    await next();
    return;
  }
  let settings;
  try {
    settings = await loadSettings(c.env);
  } catch (err) {
    console.error('maintenance settings read failed', err);
    await next();
    return;
  }
  if (settings.maintenance_mode) {
    fail(503, settings.maintenance_message || 'AeroMail is being upgraded. Please try again shortly.', 'maintenance');
  }
  await next();
});

// ---------------------------------------------------------------------------
// Real-time updates: forward the WebSocket upgrade to the user's Durable Object
// ---------------------------------------------------------------------------

app.get('/api/realtime', async (c) => {
  const upgrade = (c.req.header('upgrade') || '').toLowerCase();
  if (upgrade !== 'websocket') {
    fail(426, 'This endpoint accepts WebSocket connections only.', 'upgrade_required');
  }
  const user = c.get('user');
  const stub = c.env.MAILBOX_ROOM.get(c.env.MAILBOX_ROOM.idFromName(user.id));
  return stub.fetch(c.req.raw);
});

// ---------------------------------------------------------------------------
// Protected API routes
// ---------------------------------------------------------------------------

app.route('/api/auth', authRoutes);
app.route('/api', webhookRoutes);
app.route('/api', accountRoutes);
app.route('/api', mailRoutes);
app.route('/api/admin/cloudflare', cloudflareRoutes);
app.route('/api/admin', adminRoutes);

// ---------------------------------------------------------------------------
// Fallbacks
// ---------------------------------------------------------------------------

app.notFound(async (c) => {
  if (c.req.path.startsWith('/api/')) {
    return c.json({ error: 'API endpoint not found.', code: 'not_found' }, 404);
  }
  if (c.env.ASSETS) {
    try {
      return await c.env.ASSETS.fetch(c.req.raw);
    } catch (err) {
      console.error('asset fetch failed', err);
    }
  }
  return c.text('Not found', 404);
});

app.onError((err, c) => {
  if (err instanceof HttpError) {
    const res = c.json({ error: err.message, code: err.code || 'error', ...(err.details !== undefined ? { details: err.details } : {}) }, err.status as 400);
    res.headers.set('Cache-Control', 'no-store, no-cache, must-revalidate, private');
    res.headers.set('X-Content-Type-Options', 'nosniff');
    return res;
  }
  if (err instanceof HTTPException) {
    const res = c.json({ error: err.message || 'Request failed.', code: 'http_error' }, err.status);
    res.headers.set('Cache-Control', 'no-store');
    return res;
  }
  console.error('unhandled worker error', err);
  const res = c.json({ error: 'Something went wrong on our side. Please try again.', code: 'internal_error' }, 500);
  res.headers.set('Cache-Control', 'no-store, no-cache, must-revalidate, private');
  res.headers.set('X-Content-Type-Options', 'nosniff');
  return res;
});

const worker = {
  fetch: app.fetch,
  queue: async (batch: MessageBatch<QueueJob>, env: Bindings, ctx: ExecutionContext): Promise<void> => {
    await queueHandler(batch, env, ctx);
  },
  scheduled: async (controller: ScheduledController, env: Bindings, ctx: ExecutionContext): Promise<void> => {
    await scheduledHandler(controller, env, ctx);
  },
  email: async (message: ForwardableEmailMessage, env: Bindings, ctx: ExecutionContext): Promise<void> => {
    await emailHandler(message, env, ctx);
  },
};

export default worker;
