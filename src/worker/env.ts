import type { AuthUser } from '../shared/types';

export interface QueueJob {
  type: 'outbound' | 'inbound_raw' | 'dispatch_due' | 'retry_deferred';
  deliveryId?: string;
  r2Key?: string;
  envelopeFrom?: string;
  envelopeTo?: string;
  receivedAt?: string;
  authResults?: string;
}

export interface Bindings {
  DB: D1Database;
  BUCKET: R2Bucket;
  KV: KVNamespace;
  MAILBOX_ROOM: DurableObjectNamespace;
  EMAIL_QUEUE: Queue<QueueJob>;
  ASSETS: Fetcher;

  // Public configuration (wrangler.toml [vars])
  APP_NAME?: string;
  APP_URL?: string;
  MAIL_HOSTNAME?: string;
  DEMO_MODE?: string;
  EMAIL_PROVIDER?: string;
  SPF_INCLUDE?: string;
  QUEUE_NAME?: string;

  // Secrets — set with `wrangler secret put`, never in source control
  SESSION_SECRET?: string;
  ENCRYPTION_KEY?: string;
  RESEND_API_KEY?: string;
  POSTMARK_SERVER_TOKEN?: string;
  SMTP_RELAY_URL?: string;
  SMTP_RELAY_SECRET?: string;
  EMAIL_FROM?: string;
  INBOUND_WEBHOOK_SECRET?: string;
  EMAIL_WEBHOOK_SECRET?: string;
  TURNSTILE_SECRET_KEY?: string;
  TURNSTILE_SITE_KEY?: string;
  MALWARE_SCAN_URL?: string;
  MALWARE_SCAN_KEY?: string;
  ACCESS_TEAM_DOMAIN?: string;
  ACCESS_AUD?: string;
}

export interface SessionRecord {
  id: string;
  csrf_token: string;
}

export interface AppVariables {
  user: AuthUser;
  session: SessionRecord;
}

export type AppEnv = {
  Bindings: Bindings;
  Variables: AppVariables;
};

export const SESSION_COOKIE = 'am_session';
export const CSRF_COOKIE = 'am_csrf';
export const APP_VERSION = '1.0.0';
