import type { Context } from 'hono';
import type { ZodType } from 'zod';
import type { Bindings } from '../env';
import { newId, nowIso } from './crypto';
export { nowIso } from './crypto';

export class HttpError extends Error {
  status: number;
  code?: string;
  details?: unknown;

  constructor(status: number, message: string, code?: string, details?: unknown) {
    super(message);
    this.name = 'HttpError';
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

export function fail(status: number, message: string, code?: string, details?: unknown): never {
  throw new HttpError(status, message, code, details);
}

export async function parseBody<T>(c: Context, schema: ZodType<T>): Promise<T> {
  let raw: unknown;
  try {
    raw = await c.req.json();
  } catch {
    throw new HttpError(400, 'Request body must be valid JSON', 'invalid_json');
  }
  const result = schema.safeParse(raw);
  if (!result.success) {
    const first = result.error.issues[0];
    const path = first?.path?.join('.') || '';
    const message = first ? `${path ? `${path}: ` : ''}${first.message}` : 'Invalid request body';
    throw new HttpError(400, message, 'validation_error', result.error.issues);
  }
  return result.data;
}

export function getClientIp(c: Context): string {
  return (
    c.req.header('cf-connecting-ip') ||
    c.req.header('x-forwarded-for')?.split(',')[0]?.trim() ||
    c.req.header('x-real-ip') ||
    '127.0.0.1'
  );
}

export function getOrigin(c: Context): string {
  const url = new URL(c.req.url);
  return `${url.protocol}//${url.host}`;
}

export interface AuditInput {
  actorUserId?: string | null;
  actorEmail?: string | null;
  action: string;
  targetType?: string;
  targetId?: string | null;
  metadata?: Record<string, unknown>;
  ip?: string | null;
}

export async function writeAudit(env: Bindings, input: AuditInput): Promise<void> {
  try {
    await env.DB.prepare(
      `INSERT INTO audit_logs (id, actor_user_id, actor_email, action, target_type, target_id, metadata, ip, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
      .bind(
        newId('aud'),
        input.actorUserId ?? null,
        input.actorEmail ?? 'system',
        input.action,
        input.targetType ?? '',
        input.targetId ?? null,
        JSON.stringify(input.metadata ?? {}),
        input.ip ?? '',
        nowIso(),
      )
      .run();
  } catch (err) {
    console.error('audit write failed', err);
  }
}

export async function recordRateLimitHit(env: Bindings, bucketKey: string, route: string): Promise<void> {
  try {
    await env.DB.prepare(`INSERT INTO rate_limit_hits (id, bucket_key, route, created_at) VALUES (?, ?, ?, ?)`)
      .bind(newId('rl'), bucketKey, route, nowIso())
      .run();
  } catch (err) {
    console.error('rate limit hit log failed', err);
  }
}

/**
 * Fixed-window rate limiter backed by KV. Returns { allowed, retryAfter }.
 * Each call increments the counter; the first call in a window sets the TTL.
 */
export async function rateLimit(
  env: Bindings,
  key: string,
  limit: number,
  windowSeconds: number,
): Promise<{ allowed: boolean; remaining: number; retryAfter: number }> {
  const bucket = `rl:${key}:${Math.floor(Date.now() / (windowSeconds * 1000))}`;
  try {
    const raw = await env.KV.get(bucket);
    const count = raw ? Number(raw) || 0 : 0;
    if (count >= limit) {
      return { allowed: false, remaining: 0, retryAfter: windowSeconds };
    }
    await env.KV.put(bucket, String(count + 1), { expirationTtl: Math.max(60, windowSeconds) });
    return { allowed: true, remaining: Math.max(0, limit - count - 1), retryAfter: 0 };
  } catch (err) {
    console.error('rate limiter unavailable', err);
    return { allowed: true, remaining: limit, retryAfter: 0 };
  }
}

export function safeJsonParse<T>(value: unknown, fallback: T): T {
  if (typeof value !== 'string' || !value) return fallback;
  try {
    return JSON.parse(value) as T;
  } catch {
    return fallback;
  }
}

export function clampInt(value: unknown, min: number, max: number, fallback: number): number {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(n)));
}

export function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, (m) => `\\${m}`);
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  const i = Math.min(units.length - 1, Math.floor(Math.log(bytes) / Math.log(1024)));
  return `${(bytes / 1024 ** i).toFixed(i === 0 ? 0 : 1)} ${units[i]}`;
}
