import type { Bindings } from '../env';
import type { SystemSettings } from '../../shared/types';
import { domainOf } from '../../shared/text';
import { bytesToBase64 } from '../lib/crypto';
import { cfApi, getCloudflareAuth } from '../lib/cloudflare';

export interface TransportAddress {
  name: string;
  email: string;
}

export interface TransportAttachment {
  filename: string;
  contentType: string;
  content: Uint8Array;
  isInline: boolean;
  contentId: string | null;
}

export interface TransportMessage {
  from: TransportAddress;
  to: TransportAddress[];
  cc: TransportAddress[];
  bcc: TransportAddress[];
  replyTo: TransportAddress[];
  subject: string;
  html: string;
  text: string;
  attachments: TransportAttachment[];
  headers: Record<string, string>;
}

export interface TransportResult {
  ok: boolean;
  provider: string;
  provider_message_id?: string | null;
  detail?: string;
  retryable?: boolean;
}

export type ProviderName = 'cloudflare' | 'capture';

export function resolveProvider(env: Bindings, settings: SystemSettings): ProviderName {
  const fromSettings = settings.email_provider;
  const fromEnv = env.EMAIL_PROVIDER;
  // The admin setting is authoritative; env is the default written by loadSettings.
  if (fromSettings === 'cloudflare' || fromSettings === 'capture') return fromSettings;
  if (fromEnv === 'cloudflare' || fromEnv === 'capture') return fromEnv;
  return 'cloudflare';
}

function cleanHeaderValue(value: string): string {
  return String(value || '').replace(/[\r\n]+/g, ' ').slice(0, 900);
}

/** Cloudflare Email Sending accepts a plain address or an object with address and name. */
function cfAddress(address: TransportAddress): string | { address: string; name: string } {
  const name = (address.name || '').replace(/[\r\n]+/g, ' ').trim();
  return name ? { address: address.email, name } : address.email;
}

interface CloudflareSendResponse {
  message_id?: string;
  delivered?: string[];
  permanent_bounces?: string[];
  queued?: string[];
}

/**
 * Sends a message through Cloudflare Email Service using the connected API
 * token. The sender domain must be onboarded for Email Sending (the Admin →
 * Cloudflare setup does this automatically and adds DKIM/SPF records).
 *
 * Workers Free plan note: Cloudflare only allows sending to verified
 * destination addresses in your Cloudflare account. Sending to arbitrary
 * recipients requires the Workers Paid plan. Cloudflare's error is returned
 * verbatim in the delivery log when this limit applies.
 */
async function sendCloudflare(env: Bindings, settings: SystemSettings, msg: TransportMessage): Promise<TransportResult> {
  const auth = await getCloudflareAuth(env);
  if (!auth) {
    return {
      ok: false,
      provider: 'cloudflare',
      retryable: false,
      detail: 'Cloudflare is not connected. Open Admin → Cloudflare and add your API token.',
    };
  }
  const senderDomain = domainOf(msg.from.email);
  const row = await env.DB.prepare(
    `SELECT name, cf_zone_id, cf_account_id FROM domains WHERE lower(name) = ?`,
  )
    .bind(senderDomain)
    .first<{ name: string; cf_zone_id: string | null; cf_account_id: string | null }>();
  const accountId = row?.cf_account_id || auth.accountId;
  if (!row?.cf_zone_id || !accountId) {
    return {
      ok: false,
      provider: 'cloudflare',
      retryable: false,
      detail: `The domain ${senderDomain} is not set up on Cloudflare yet. Open Admin → Cloudflare and run setup for this domain.`,
    };
  }

  const bodyBytes =
    msg.attachments.reduce((sum, a) => sum + a.content.byteLength, 0) +
    new TextEncoder().encode(msg.html || '').length +
    new TextEncoder().encode(msg.text || '').length;
  if (bodyBytes > 25 * 1024 * 1024) {
    return {
      ok: false,
      provider: 'cloudflare',
      retryable: false,
      detail: 'Cloudflare Email Sending accepts messages up to 25 MiB including attachments.',
    };
  }

  const payload: Record<string, unknown> = {
    from: cfAddress({ name: msg.from.name || settings.provider_from_name, email: msg.from.email }),
    subject: msg.subject,
    html: msg.html || undefined,
    text: msg.text || undefined,
  };
  if (msg.to.length) payload.to = msg.to.map(cfAddress);
  if (msg.cc.length) payload.cc = msg.cc.map(cfAddress);
  if (msg.bcc.length) payload.bcc = msg.bcc.map(cfAddress);
  if (msg.replyTo.length) payload.reply_to = cfAddress(msg.replyTo[0]);
  const headers: Record<string, string> = {};
  for (const [k, v] of Object.entries(msg.headers || {})) headers[k] = cleanHeaderValue(v);
  if (Object.keys(headers).length) payload.headers = headers;
  if (msg.attachments.length) {
    payload.attachments = msg.attachments.map((a) => ({
      content: bytesToBase64(a.content),
      filename: a.filename,
      type: a.contentType || 'application/octet-stream',
      disposition: a.isInline ? 'inline' : 'attachment',
      ...(a.isInline && a.contentId ? { content_id: a.contentId.replace(/^cid:/i, '') } : {}),
    }));
  }

  const res = await cfApi<CloudflareSendResponse>(
    auth.token,
    `/accounts/${encodeURIComponent(accountId)}/email/sending/send`,
    { method: 'POST', body: payload, timeoutMs: 30_000 },
  );
  if (!res.ok) {
    const detail = res.errors.join('; ') || `Cloudflare Email Service returned HTTP ${res.status}`;
    const retryable = res.status === 0 || res.status === 429 || res.status >= 500;
    return { ok: false, provider: 'cloudflare', retryable, detail: `Cloudflare Email Service: ${detail}` };
  }
  return {
    ok: true,
    provider: 'cloudflare',
    provider_message_id: res.result?.message_id || null,
    detail: 'Accepted by Cloudflare Email Service',
  };
}

/**
 * Sends an outbound message through the configured transport adapter.
 * - `cloudflare`: Cloudflare Email Service (the real transport).
 * - `capture`: demo/test adapter. External mail is recorded as delivered but
 *   never leaves the platform. It refuses to run unless DEMO_MODE is enabled.
 */
export async function sendViaTransport(env: Bindings, settings: SystemSettings, msg: TransportMessage): Promise<TransportResult> {
  const provider = resolveProvider(env, settings);
  if (provider === 'cloudflare') return sendCloudflare(env, settings, msg);

  if (env.DEMO_MODE !== 'true') {
    return {
      ok: false,
      provider: 'capture',
      retryable: false,
      detail: 'Email provider is set to capture, which only works in demo mode. Select Cloudflare Email Service in admin settings.',
    };
  }
  const bounced = msg.to.some((a) => a.email.toLowerCase().startsWith('bounce@') || a.email.toLowerCase().endsWith('@bounce.invalid'));
  if (bounced) {
    return { ok: false, provider: 'capture', retryable: false, detail: 'Simulated bounce in demo sandbox (bounce@ address).' };
  }
  return {
    ok: true,
    provider: 'capture',
    provider_message_id: `capture_${crypto.randomUUID()}`,
    detail: 'Captured by demo sandbox transport (not sent to the internet)',
  };
}

export function transportConfigured(env: Bindings, provider: ProviderName, cloudflareConnected: boolean): boolean {
  if (provider === 'capture') return env.DEMO_MODE === 'true';
  if (provider === 'cloudflare') return cloudflareConnected;
  return false;
}
