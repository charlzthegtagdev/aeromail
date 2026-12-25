import PostalMime, { type Address as PostalAddress } from 'postal-mime';
import type { Bindings, QueueJob } from '../env';
import type { Address } from '../../shared/types';
import { domainOf, isValidEmail, splitAddress } from '../../shared/text';
import { newId, nowIso } from '../lib/crypto';
import { loadSettings } from '../lib/settings';
import { deleteBlob, getBlob } from '../lib/storage';
import { deliverLocalCopy } from './deliver';
import { forwardDeliveredEmail } from './outbound';
import { insertEmailLog, normalizeIncomingMessage, type IncomingMessage } from './shared';

function flattenPostalAddresses(list: PostalAddress[] | undefined): Address[] {
  const out: Address[] = [];
  if (!list) return out;
  for (const item of list) {
    if ('group' in item && Array.isArray(item.group)) {
      for (const member of item.group) {
        if (member.address && isValidEmail(member.address)) out.push({ name: (member.name || '').trim(), email: member.address.trim().toLowerCase() });
      }
    } else if (item.address && isValidEmail(item.address)) {
      out.push({ name: (item.name || '').trim(), email: item.address.trim().toLowerCase() });
    }
  }
  return out;
}

function splitEnvelopeRecipients(value: string | undefined | null): string[] {
  const raw = String(value || '').trim();
  if (!raw) return [];
  // Cloudflare Email Workers may supply a JSON array or a comma-separated list.
  if (raw.startsWith('[')) {
    try {
      const arr = JSON.parse(raw);
      if (Array.isArray(arr)) return arr.map((v) => String(v).trim().toLowerCase()).filter(Boolean);
    } catch {
      // Fall through to delimiter parsing.
    }
  }
  return raw
    .split(/[;,]/)
    .map((v) => v.trim().replace(/^<|>$/g, '').toLowerCase())
    .filter(Boolean);
}

/** Parses a raw RFC 822 message (from Cloudflare Email Routing) into our normalized shape. */
export async function parseRawInbound(
  raw: ArrayBuffer | Uint8Array,
  envelopeFrom: string,
  envelopeTo: string,
  authResults?: string,
): Promise<IncomingMessage> {
  const parser = new PostalMime({ attachmentEncoding: 'arraybuffer', maxPartCount: 2000 });
  const parsed = await parser.parse(raw);
  const fromList = flattenPostalAddresses(parsed.from ? [parsed.from] : []);
  const envelopeFromAddr = splitAddress(envelopeFrom || '');
  const from: Address = fromList[0] || { name: '', email: envelopeFromAddr.email || 'unknown@localhost' };
  let to = flattenPostalAddresses(parsed.to);
  const cc = flattenPostalAddresses(parsed.cc);
  const bcc = flattenPostalAddresses(parsed.bcc);
  const replyTo = flattenPostalAddresses(parsed.replyTo);
  if (to.length === 0) {
    const envTo = splitEnvelopeRecipients(envelopeTo);
    to = envTo.map((email) => ({ name: '', email }));
  }

  const headers = parsed.headers || [];
  const autoForwardHeader = headers.find((h) => h.key === 'x-aeromail-auto-forward');
  const autoForwarded = autoForwardHeader?.value?.trim() === '1';
  const authHeaders = headers
    .filter((h) => ['authentication-results', 'received-spf', 'arc-authentication-results'].includes(h.key))
    .map((h) => `${h.key}: ${h.value}`)
    .join(' | ');

  const attachments = (parsed.attachments || []).map((att) => {
    let data: Uint8Array;
    if (att.content instanceof ArrayBuffer) data = new Uint8Array(att.content);
    else if (att.content instanceof Uint8Array) data = att.content;
    else if (typeof att.content === 'string') data = new TextEncoder().encode(att.content);
    else data = new Uint8Array(0);
    return {
      filename: att.filename || `attachment-${newId('f').slice(-6)}`,
      contentType: att.mimeType || 'application/octet-stream',
      contentId: att.contentId ? att.contentId.replace(/^<|>$/g, '') : null,
      data,
    };
  });

  const sizeBytes = raw instanceof ArrayBuffer ? raw.byteLength : raw.byteLength;
  return normalizeIncomingMessage({
    from,
    to,
    cc,
    bcc,
    replyTo,
    subject: parsed.subject || '(no subject)',
    html: parsed.html || '',
    text: parsed.text || '',
    messageId: parsed.messageId || null,
    inReplyTo: parsed.inReplyTo || null,
    references: parsed.references || '',
    date: parsed.date || nowIso(),
    attachments,
    authResults: authResults || authHeaders,
    autoForwarded,
    rawSize: sizeBytes,
  });
}

interface RecipientMailboxRow {
  mailbox_id: string;
  address: string;
  domain_id: string;
  user_id: string;
  email: string;
  display_name: string;
  status: string;
}

async function lookupMailbox(env: Bindings, address: string): Promise<RecipientMailboxRow | null> {
  return env.DB.prepare(
    `SELECT m.id AS mailbox_id, m.address, m.domain_id, u.id AS user_id, u.email, u.display_name, u.status
     FROM mailboxes m JOIN users u ON u.id = m.user_id WHERE m.address = ? COLLATE NOCASE LIMIT 1`,
  )
    .bind(address)
    .first<RecipientMailboxRow>();
}

/**
 * Delivers an inbound message to every local recipient. Recipients come from the
 * envelope when available (authoritative for Bcc), otherwise from To/Cc/Bcc.
 * Domain catch-all addresses are honored when configured.
 */
export async function ingestInboundMessage(
  env: Bindings,
  message: IncomingMessage,
  options: { envelopeTo?: string[] } = {},
): Promise<{ delivered: number; skipped: number }> {
  const settings = await loadSettings(env);
  const envelope = (options.envelopeTo && options.envelopeTo.length > 0 ? options.envelopeTo : splitEnvelopeRecipients(options.envelopeTo?.join(',')))
    .map((a) => a.trim().toLowerCase())
    .filter((a) => a && isValidEmail(a));
  const headerAll = [...message.to, ...message.cc, ...message.bcc].map((a) => a.email.toLowerCase());
  const candidates = Array.from(new Set(envelope.length > 0 ? envelope : headerAll));
  if (candidates.length === 0) return { delivered: 0, skipped: 0 };

  let delivered = 0;
  let skipped = 0;
  const seenMailboxIds = new Set<string>();
  const toSet = new Set(message.to.map((a) => a.email.toLowerCase()));
  const ccSet = new Set(message.cc.map((a) => a.email.toLowerCase()));

  for (const recipient of candidates) {
    let mailbox = await lookupMailbox(env, recipient);
    let catchAll = false;
    if (!mailbox) {
      const domain = await env.DB.prepare(`SELECT catch_all, catch_all_target, status FROM domains WHERE name = ? COLLATE NOCASE`)
        .bind(domainOf(recipient))
        .first<{ catch_all: number; catch_all_target: string | null; status: string }>();
      if (!domain) {
        // Not a domain hosted on this platform.
        skipped += 1;
        continue;
      }
      if (domain.status === 'disabled') {
        skipped += 1;
        continue;
      }
      if (domain.catch_all && domain.catch_all_target) {
        const target = await lookupMailbox(env, domain.catch_all_target);
        if (target) {
          mailbox = target;
          catchAll = true;
        }
      }
      if (!mailbox) {
        await insertEmailLog(env, {
          emailId: null,
          userId: null,
          direction: 'inbound',
          fromAddress: message.from.email,
          toAddress: recipient,
          status: 'failed',
          detail: 'Recipient mailbox does not exist on this platform',
          sizeBytes: message.rawSize,
          provider: 'inbound',
        });
        skipped += 1;
        continue;
      }
    }
    if (seenMailboxIds.has(mailbox.mailbox_id)) continue;
    seenMailboxIds.add(mailbox.mailbox_id);

    let recipientKind: 'to' | 'cc' | 'bcc' = 'to';
    if (!catchAll) {
      if (toSet.has(recipient) || message.to.length === 0) recipientKind = 'to';
      else if (ccSet.has(recipient)) recipientKind = 'cc';
      else recipientKind = 'bcc';
    }

    try {
      await deliverLocalCopy(env, {
        user: { id: mailbox.user_id, email: mailbox.email, display_name: mailbox.display_name, status: mailbox.status },
        mailbox: { id: mailbox.mailbox_id, address: mailbox.address, domain_id: mailbox.domain_id, user_id: mailbox.user_id },
        recipientKind,
        message,
        settings,
        forwarder: forwardDeliveredEmail,
      });
      delivered += 1;
    } catch (err) {
      console.error('inbound delivery failed for', recipient, err);
      await insertEmailLog(env, {
        emailId: null,
        userId: mailbox.user_id,
        direction: 'inbound',
        fromAddress: message.from.email,
        toAddress: recipient,
        status: 'failed',
        detail: `Inbound processing error: ${String((err as Error)?.message || err).slice(0, 240)}`,
        sizeBytes: message.rawSize,
        provider: 'inbound',
      });
      skipped += 1;
    }
  }
  return { delivered, skipped };
}

/** Queue job: parse a raw message stored in D1 blob storage by the Email Worker entry point. */
export async function processInboundRawJob(env: Bindings, job: QueueJob): Promise<{ delivered: number; skipped: number }> {
  if (!job.storageKey) return { delivered: 0, skipped: 0 };
  const object = await getBlob(env, job.storageKey);
  if (!object) {
    console.warn('raw inbound object missing', job.storageKey);
    return { delivered: 0, skipped: 0 };
  }
  const raw = object.data;
  const envelopeTo = splitEnvelopeRecipients(job.envelopeTo);
  const message = await parseRawInbound(raw, job.envelopeFrom || '', job.envelopeTo || '', job.authResults);
  // Remove the raw copy after parsing to minimize content retention.
  try {
    await deleteBlob(env, job.storageKey);
  } catch (err) {
    console.warn('raw inbound cleanup failed', err);
  }
  return ingestInboundMessage(env, message, { envelopeTo });
}
