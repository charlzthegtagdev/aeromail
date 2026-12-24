import type { Bindings } from '../env';
import type { SystemSettings } from '../../shared/types';
import { bytesToBase64 } from '../lib/crypto';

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

export type ProviderName = 'capture' | 'resend' | 'postmark' | 'smtp_bridge';

export function resolveProvider(env: Bindings, settings: SystemSettings): ProviderName {
  const fromSettings = settings.email_provider;
  const fromEnv = env.EMAIL_PROVIDER;
  // The admin setting is authoritative; env is the default written by loadSettings.
  if (fromSettings === 'resend' || fromSettings === 'postmark' || fromSettings === 'smtp_bridge' || fromSettings === 'capture') {
    return fromSettings;
  }
  if (fromEnv === 'resend' || fromEnv === 'postmark' || fromEnv === 'smtp_bridge' || fromEnv === 'capture') return fromEnv;
  return 'capture';
}

function formatFrom(address: TransportAddress, fallbackName: string): string {
  const name = (address.name || fallbackName || '').replace(/["<>\\\r\n]/g, '').trim();
  return name ? `${name} <${address.email}>` : address.email;
}

function cleanHeaderValue(value: string): string {
  return String(value || '').replace(/[\r\n]+/g, ' ').slice(0, 900);
}

function withTimeout(ms: number): AbortSignal | undefined {
  try {
    return AbortSignal.timeout(ms);
  } catch {
    return undefined;
  }
}

async function sendResend(env: Bindings, settings: SystemSettings, msg: TransportMessage): Promise<TransportResult> {
  const apiKey = env.RESEND_API_KEY;
  if (!apiKey) {
    return { ok: false, provider: 'resend', retryable: false, detail: 'RESEND_API_KEY is not configured on the Worker.' };
  }
  const payload: Record<string, unknown> = {
    from: formatFrom(msg.from, settings.provider_from_name),
    to: msg.to.map((a) => (a.name ? `${a.name} <${a.email}>` : a.email)),
    subject: msg.subject,
    html: msg.html,
    text: msg.text,
  };
  if (msg.cc.length) payload.cc = msg.cc.map((a) => (a.name ? `${a.name} <${a.email}>` : a.email));
  if (msg.bcc.length) payload.bcc = msg.bcc.map((a) => (a.name ? `${a.name} <${a.email}>` : a.email));
  if (msg.replyTo.length) payload.reply_to = msg.replyTo.map((a) => a.email);
  const headers: Record<string, string> = {};
  for (const [k, v] of Object.entries(msg.headers)) headers[k] = cleanHeaderValue(v);
  if (Object.keys(headers).length) payload.headers = headers;
  if (msg.attachments.length) {
    payload.attachments = msg.attachments.map((a) => ({
      filename: a.filename,
      content: bytesToBase64(a.content),
      content_type: a.contentType,
      ...(a.isInline && a.contentId ? { content_id: a.contentId, content_disposition: 'inline' } : { content_disposition: 'attachment' }),
    }));
  }

  try {
    const res = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(payload),
      signal: withTimeout(20_000),
    });
    const data = (await res.json().catch(() => null)) as { id?: string; message?: string; error?: string; name?: string } | null;
    if (!res.ok) {
      const detail = data?.message || data?.error || `Resend returned HTTP ${res.status}`;
      const retryable = res.status === 429 || res.status >= 500;
      return { ok: false, provider: 'resend', retryable, detail: `Resend: ${detail}` };
    }
    return { ok: true, provider: 'resend', provider_message_id: data?.id || null, detail: 'Accepted by Resend' };
  } catch (err) {
    return { ok: false, provider: 'resend', retryable: true, detail: `Resend network error: ${String((err as Error)?.message || err)}` };
  }
}

async function sendPostmark(env: Bindings, settings: SystemSettings, msg: TransportMessage): Promise<TransportResult> {
  const token = env.POSTMARK_SERVER_TOKEN;
  if (!token) {
    return { ok: false, provider: 'postmark', retryable: false, detail: 'POSTMARK_SERVER_TOKEN is not configured on the Worker.' };
  }
  const payload: Record<string, unknown> = {
    From: formatFrom(msg.from, settings.provider_from_name),
    To: msg.to.map((a) => (a.name ? `${a.name} <${a.email}>` : a.email)).join(', '),
    Subject: msg.subject,
    HtmlBody: msg.html,
    TextBody: msg.text,
    MessageStream: 'outbound',
  };
  if (msg.cc.length) payload.Cc = msg.cc.map((a) => (a.name ? `${a.name} <${a.email}>` : a.email)).join(', ');
  if (msg.bcc.length) payload.Bcc = msg.bcc.map((a) => (a.name ? `${a.name} <${a.email}>` : a.email)).join(', ');
  if (msg.replyTo.length) payload.ReplyTo = msg.replyTo.map((a) => a.email).join(', ');
  const headers = Object.entries(msg.headers).map(([Name, Value]) => ({ Name, Value: cleanHeaderValue(Value) }));
  if (headers.length) payload.Headers = headers;
  if (msg.attachments.length) {
    payload.Attachments = msg.attachments.map((a) => ({
      Name: a.filename,
      Content: bytesToBase64(a.content),
      ContentType: a.contentType,
      ...(a.isInline && a.contentId ? { ContentID: `cid:${a.contentId.replace(/^cid:/i, '')}` } : {}),
    }));
  }

  try {
    const res = await fetch('https://api.postmarkapp.com/email', {
      method: 'POST',
      headers: {
        'X-Postmark-Server-Token': token,
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify(payload),
      signal: withTimeout(20_000),
    });
    const data = (await res.json().catch(() => null)) as { MessageID?: string; Message?: string; ErrorCode?: number } | null;
    if (!res.ok) {
      const detail = data?.Message || `Postmark returned HTTP ${res.status}`;
      const retryable = res.status === 429 || res.status >= 500;
      return { ok: false, provider: 'postmark', retryable, detail: `Postmark: ${detail}` };
    }
    return { ok: true, provider: 'postmark', provider_message_id: data?.MessageID || null, detail: 'Accepted by Postmark' };
  } catch (err) {
    return { ok: false, provider: 'postmark', retryable: true, detail: `Postmark network error: ${String((err as Error)?.message || err)}` };
  }
}

/**
 * HTTPS SMTP relay bridge. Workers cannot open raw TCP/SMTP sockets, so a tiny
 * self-hosted bridge receives this JSON and submits it to a local MTA (Postfix,
 * msmtp, Mailpit, etc.). See README for the bridge contract.
 */
async function sendSmtpBridge(env: Bindings, settings: SystemSettings, msg: TransportMessage): Promise<TransportResult> {
  const url = env.SMTP_RELAY_URL;
  const secret = env.SMTP_RELAY_SECRET;
  if (!url || !secret) {
    return { ok: false, provider: 'smtp_bridge', retryable: false, detail: 'SMTP_RELAY_URL and SMTP_RELAY_SECRET are not configured on the Worker.' };
  }
  const payload = {
    envelopeFrom: msg.from.email,
    from: formatFrom(msg.from, settings.provider_from_name),
    to: msg.to.map((a) => a.email),
    cc: msg.cc.map((a) => a.email),
    bcc: msg.bcc.map((a) => a.email),
    replyTo: msg.replyTo.map((a) => a.email),
    subject: msg.subject,
    html: msg.html,
    text: msg.text,
    headers: msg.headers,
    attachments: msg.attachments.map((a) => ({
      filename: a.filename,
      contentType: a.contentType,
      contentBase64: bytesToBase64(a.content),
      inline: a.isInline,
      contentId: a.contentId,
    })),
  };
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${secret}`,
        'X-AeroMail-Relay': '1',
      },
      body: JSON.stringify(payload),
      signal: withTimeout(25_000),
    });
    const data = (await res.json().catch(() => null)) as { ok?: boolean; messageId?: string; id?: string; detail?: string; error?: string } | null;
    if (!res.ok || data?.ok === false) {
      const detail = data?.detail || data?.error || `SMTP bridge returned HTTP ${res.status}`;
      return { ok: false, provider: 'smtp_bridge', retryable: res.status === 429 || res.status >= 500 || res.status === 408, detail: `SMTP bridge: ${detail}` };
    }
    return { ok: true, provider: 'smtp_bridge', provider_message_id: data?.messageId || data?.id || null, detail: 'Submitted to SMTP bridge' };
  } catch (err) {
    return { ok: false, provider: 'smtp_bridge', retryable: true, detail: `SMTP bridge network error: ${String((err as Error)?.message || err)}` };
  }
}

/**
 * Sends an outbound message through the configured transport adapter.
 * `capture` is a demo/test adapter: external mail is recorded as delivered but
 * never leaves the platform. It refuses to run when DEMO_MODE is not enabled.
 */
export async function sendViaTransport(env: Bindings, settings: SystemSettings, msg: TransportMessage): Promise<TransportResult> {
  const provider = resolveProvider(env, settings);
  if (provider === 'capture') {
    if (env.DEMO_MODE !== 'true') {
      return {
        ok: false,
        provider: 'capture',
        retryable: false,
        detail: 'Email provider is set to capture, which only works in demo mode. Configure Resend, Postmark, or an SMTP bridge.',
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
  if (provider === 'resend') return sendResend(env, settings, msg);
  if (provider === 'postmark') return sendPostmark(env, settings, msg);
  return sendSmtpBridge(env, settings, msg);
}

export function transportConfigured(env: Bindings, provider: ProviderName): boolean {
  if (provider === 'capture') return env.DEMO_MODE === 'true';
  if (provider === 'resend') return Boolean(env.RESEND_API_KEY);
  if (provider === 'postmark') return Boolean(env.POSTMARK_SERVER_TOKEN);
  if (provider === 'smtp_bridge') return Boolean(env.SMTP_RELAY_URL && env.SMTP_RELAY_SECRET);
  return false;
}
