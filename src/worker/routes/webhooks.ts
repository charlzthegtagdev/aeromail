import { Hono } from 'hono';
import type { AppEnv, Bindings } from '../env';
import { base64ToBytes, hmacSha256Hex, timingSafeEqual } from '../lib/crypto';
import { fail, nowIso, safeJsonParse } from '../lib/http';
import { isValidEmail, splitAddress } from '../../shared/text';
import { ingestInboundMessage } from '../mail/inbound';
import { addNotification, normalizeIncomingMessage, updateDeliveryLog } from '../mail/shared';
import { notifyUser } from '../durable/MailboxRoom';

export const webhookRoutes = new Hono<AppEnv>();

async function verifyWebhook(env: Bindings, rawBody: string, header: string | undefined): Promise<void> {
  const secret = env.EMAIL_WEBHOOK_SECRET || env.INBOUND_WEBHOOK_SECRET;
  if (!secret) {
    if (env.DEMO_MODE === 'true' && !header) return;
    if (env.DEMO_MODE === 'true') {
      // A signature was sent but no secret exists to verify it: reject.
      fail(401, 'Webhook signature could not be verified.', 'invalid_signature');
    }
    fail(503, 'Webhook secret is not configured on the Worker.', 'webhook_not_configured');
  }
  if (!header) fail(401, 'Missing webhook signature.', 'missing_signature');
  const provided = header.replace(/^sha256=/i, '').trim().toLowerCase();
  const expected = await hmacSha256Hex(secret, rawBody);
  if (!timingSafeEqual(provided, expected)) fail(401, 'Invalid webhook signature.', 'invalid_signature');
}

function parseAddressValue(value: unknown): { name: string; email: string } | null {
  if (typeof value === 'string') {
    const a = splitAddress(value);
    return isValidEmail(a.email) ? { name: a.name.slice(0, 120), email: a.email } : null;
  }
  if (value && typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    const email = String(obj.email || obj.address || '').trim().toLowerCase();
    if (!isValidEmail(email)) return null;
    return { name: String(obj.name || '').trim().slice(0, 120), email };
  }
  return null;
}

function parseAddressArray(value: unknown): { name: string; email: string }[] {
  const rawList = Array.isArray(value) ? value : typeof value === 'string' ? value.split(',') : value ? [value] : [];
  const out: { name: string; email: string }[] = [];
  for (const item of rawList) {
    const parsed = parseAddressValue(item);
    if (parsed) out.push(parsed);
  }
  return out;
}

/**
 * Provider-neutral inbound webhook. Any inbound mail provider or SMTP bridge
 * can forward parsed messages here. Requests must be signed with
 * INBOUND_WEBHOOK_SECRET (HMAC-SHA256 of the raw body, hex or "sha256=<hex>").
 */
webhookRoutes.post('/inbound/email', async (c) => {
  const rawBody = await c.req.text();
  await verifyWebhook(c.env, rawBody, c.req.header('x-aeromail-signature') || c.req.header('x-webhook-signature'));
  let payload: Record<string, unknown>;
  try {
    const parsed = JSON.parse(rawBody);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('bad shape');
    payload = parsed as Record<string, unknown>;
  } catch {
    fail(400, 'Inbound webhook body must be a JSON object.', 'invalid_json');
  }
  if (rawBody.length > 36 * 1024 * 1024) fail(413, 'Inbound payload is too large.', 'too_large');

  const from = parseAddressValue(payload.from) || parseAddressValue({ name: payload.from_name, email: payload.from_email });
  if (!from) fail(400, 'A valid sender address is required.', 'invalid_from');
  const to = parseAddressArray(payload.to);
  const cc = parseAddressArray(payload.cc);
  const bcc = parseAddressArray(payload.bcc);
  const replyTo = parseAddressArray(payload.reply_to ?? payload.replyTo);
  if (to.length === 0 && cc.length === 0 && !payload.envelope_to) {
    fail(400, 'At least one recipient is required.', 'invalid_to');
  }

  const rawAttachments = Array.isArray(payload.attachments) ? payload.attachments : [];
  const attachments = rawAttachments.slice(0, 50).map((item) => {
    const obj = (item && typeof item === 'object' ? item : {}) as Record<string, unknown>;
    const b64 = typeof obj.content_base64 === 'string' ? obj.content_base64 : typeof obj.data_base64 === 'string' ? obj.data_base64 : typeof obj.data === 'string' ? obj.data : '';
    let data: Uint8Array<ArrayBuffer> = new Uint8Array(0);
    try {
      data = b64 ? (base64ToBytes(b64) as Uint8Array<ArrayBuffer>) : new Uint8Array(0);
    } catch {
      data = new Uint8Array(0);
    }
    return {
      filename: typeof obj.filename === 'string' ? obj.filename : typeof obj.name === 'string' ? obj.name : 'attachment',
      contentType: typeof obj.content_type === 'string' ? obj.content_type : typeof obj.contentType === 'string' ? obj.contentType : 'application/octet-stream',
      contentId: typeof obj.content_id === 'string' ? obj.content_id : typeof obj.contentId === 'string' ? obj.contentId : null,
      data,
    };
  });
  const totalAttachmentBytes = attachments.reduce((sum, a) => sum + a.data.byteLength, 0);
  if (totalAttachmentBytes > 30 * 1024 * 1024) fail(413, 'Attachments exceed the 30 MB inbound limit.', 'too_large');

  const message = normalizeIncomingMessage({
    from,
    to,
    cc,
    bcc,
    replyTo,
    subject: typeof payload.subject === 'string' ? payload.subject : '',
    html: typeof payload.html === 'string' ? payload.html : typeof payload.html_body === 'string' ? payload.html_body : '',
    text: typeof payload.text === 'string' ? payload.text : typeof payload.text_body === 'string' ? payload.text_body : '',
    messageId: typeof payload.message_id === 'string' ? payload.message_id : typeof payload.messageId === 'string' ? payload.messageId : null,
    inReplyTo: typeof payload.in_reply_to === 'string' ? payload.in_reply_to : typeof payload.inReplyTo === 'string' ? payload.inReplyTo : null,
    references: payload.references ?? payload.references_header ?? [],
    date: typeof payload.date === 'string' ? payload.date : null,
    attachments,
    authResults: typeof payload.auth_results === 'string' ? payload.auth_results : '',
    autoForwarded: payload.auto_forwarded === true || payload.autoForwarded === true,
    spamScore: typeof payload.spam_score === 'number' ? payload.spam_score : 0,
    rawSize: rawBody.length,
  });

  const envelopeRaw = payload.envelope_to ?? payload.envelopeTo;
  let envelopeTo: string[] | undefined;
  if (Array.isArray(envelopeRaw)) envelopeTo = envelopeRaw.map((v) => String(v).trim().toLowerCase()).filter(Boolean);
  else if (typeof envelopeRaw === 'string' && envelopeRaw.trim()) envelopeTo = envelopeRaw.split(/[;,]/).map((v) => v.trim().toLowerCase()).filter(Boolean);

  const result = await ingestInboundMessage(c.env, message, { envelopeTo });
  return c.json({ ok: true, ...result }, 202);
});

interface ProviderEvent {
  event?: string;
  type?: string;
  delivery_id?: string;
  deliveryId?: string;
  provider_message_id?: string;
  providerMessageId?: string;
  message_id?: string;
  recipient?: string;
  reason?: string;
  detail?: string;
  bounce_type?: string;
  bounceType?: string;
}

/**
 * Signed delivery-event webhook. Providers or an SMTP bridge report bounces,
 * deferrals, deliveries and complaints here. Signed with EMAIL_WEBHOOK_SECRET
 * (or INBOUND_WEBHOOK_SECRET).
 */
webhookRoutes.post('/webhooks/email-provider', async (c) => {
  const rawBody = await c.req.text();
  await verifyWebhook(c.env, rawBody, c.req.header('x-aeromail-signature') || c.req.header('x-webhook-signature'));
  const payload = safeJsonParse<{ events?: ProviderEvent[] } & ProviderEvent>(rawBody, {});
  const events: ProviderEvent[] = Array.isArray(payload.events) ? payload.events : [payload];
  let processed = 0;
  const now = nowIso();

  for (const ev of events.slice(0, 100)) {
    const rawEvent = String(ev.event || ev.type || '').toLowerCase();
    const deliveryId = ev.delivery_id || ev.deliveryId || null;
    const providerId = ev.provider_message_id || ev.providerMessageId || ev.message_id || null;
    let delivery: { id: string; user_id: string; email_id: string; status: string } | null = null;
    if (deliveryId) {
      delivery = await c.env.DB.prepare(`SELECT id, user_id, email_id, status FROM email_delivery WHERE id = ?`).bind(deliveryId).first();
    } else if (providerId) {
      delivery = await c.env.DB.prepare(`SELECT id, user_id, email_id, status FROM email_delivery WHERE provider_message_id = ? LIMIT 1`).bind(providerId).first();
    }
    if (!delivery) continue;

    const reason = String(ev.reason || ev.detail || '').slice(0, 500);
    if (['delivered', 'delivery', 'ok'].includes(rawEvent)) {
      await c.env.DB.prepare(
        `UPDATE email_delivery SET status = 'delivered', delivered_at = COALESCE(delivered_at, ?), failed_at = NULL, next_attempt_at = NULL, last_error = NULL, provider_message_id = COALESCE(provider_message_id, ?), updated_at = ? WHERE id = ?`,
      )
        .bind(now, providerId, now, delivery.id)
        .run();
      await updateDeliveryLog(c.env, delivery.id, 'delivered', reason || 'Delivered (provider webhook)');
    } else if (['bounce', 'bounced', 'hard_bounce', 'soft_bounce'].includes(rawEvent)) {
      const bounceType = String(ev.bounce_type || ev.bounceType || (rawEvent === 'soft_bounce' ? 'soft' : 'hard')).slice(0, 60);
      await c.env.DB.prepare(
        `UPDATE email_delivery SET status = 'bounced', bounce_type = ?, last_error = ?, failed_at = ?, next_attempt_at = NULL, updated_at = ? WHERE id = ?`,
      )
        .bind(bounceType, reason || 'Message bounced (provider webhook)', now, now, delivery.id)
        .run();
      await updateDeliveryLog(c.env, delivery.id, 'bounced', reason || 'Message bounced (provider webhook)');
      await addNotification(c.env, delivery.user_id, {
        type: 'delivery',
        title: 'Message bounced',
        body: (reason || 'The receiving server rejected this message.').slice(0, 300),
        link: '/mail/sent',
      });
      await notifyUser(c.env, delivery.user_id, { type: 'mail:delivery', deliveryId: delivery.id, emailId: delivery.email_id, status: 'bounced', detail: reason });
    } else if (['complaint', 'spam_complaint'].includes(rawEvent)) {
      await c.env.DB.prepare(
        `UPDATE email_delivery SET status = 'failed', bounce_type = 'complaint', last_error = ?, failed_at = ?, next_attempt_at = NULL, updated_at = ? WHERE id = ?`,
      )
        .bind(reason || 'Recipient marked the message as spam', now, now, delivery.id)
        .run();
      await updateDeliveryLog(c.env, delivery.id, 'failed', reason || 'Spam complaint reported by provider');
    } else if (['deferred', 'delay', 'delayed'].includes(rawEvent)) {
      const nextAt = new Date(Date.now() + 10 * 60_000).toISOString();
      await c.env.DB.prepare(
        `UPDATE email_delivery SET status = 'deferred', last_error = ?, next_attempt_at = ?, updated_at = ? WHERE id = ? AND status != 'delivered'`,
      )
        .bind(reason || 'Delivery deferred by provider', nextAt, now, delivery.id)
        .run();
      await updateDeliveryLog(c.env, delivery.id, 'deferred', reason || 'Delivery deferred by provider');
    } else if (['failed', 'failure', 'rejected'].includes(rawEvent)) {
      await c.env.DB.prepare(
        `UPDATE email_delivery SET status = 'failed', last_error = ?, failed_at = ?, next_attempt_at = NULL, updated_at = ? WHERE id = ?`,
      )
        .bind(reason || 'Delivery failed (provider webhook)', now, now, delivery.id)
        .run();
      await updateDeliveryLog(c.env, delivery.id, 'failed', reason || 'Delivery failed (provider webhook)');
      await addNotification(c.env, delivery.user_id, {
        type: 'delivery',
        title: 'Message delivery failed',
        body: (reason || 'The email provider could not deliver this message.').slice(0, 300),
        link: '/mail/sent',
      });
    } else {
      continue;
    }
    processed += 1;
  }
  return c.json({ ok: true, processed });
});
