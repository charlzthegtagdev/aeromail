import type { Bindings } from '../env';
import type { Address, SystemSettings } from '../../shared/types';
import {
  domainOf,
  escapeHtml,
  formatAddressList,
  htmlToPlainText,
  isValidEmail,
  makeSnippet,
} from '../../shared/text';
import { newId, nowIso } from '../lib/crypto';
import { HttpError, fail } from '../lib/http';
import { loadSettings } from '../lib/settings';
import { sanitizeRichHtml, normalizeInlineImagesForSend } from '../lib/sanitize';
import { getBlob } from '../lib/storage';
import { notifyUser } from '../durable/MailboxRoom';
import { deliverLocalCopy } from './deliver';
import {
  MAX_DELIVERY_ATTEMPTS,
  addNotification,
  cleanupUnreferencedStorageKeys,
  createThread,
  generateMessageId,
  getAttachmentMetaForEmail,
  insertEmailLog,
  normalizeIncomingMessage,
  normalizeMessageId,
  parseAddressList,
  parseReferences,
  parseStringList,
  refreshThread,
  setSystemState,
  updateDeliveryLog,
  type AttachmentMeta,
  type Forwarder,
  type IncomingMessage,
  type LocalMailbox,
  type OutboundForwardPayload,
} from './shared';
import { resolveProvider, sendViaTransport, type TransportAddress, type TransportAttachment, type TransportMessage } from './transport';

// ---------- Send limits & mailbox checks ----------

export interface CheckedSender {
  user: { id: string; email: string; display_name: string; status: string; daily_send_limit: number };
  mailbox: { id: string; user_id: string; address: string; domain_id: string; domain_name: string };
  domain: {
    id: string;
    name: string;
    status: string;
    sending_policy: string;
    daily_send_limit: number;
    verified_at: string | null;
  };
}

function startOfTodayUtc(): string {
  return `${new Date().toISOString().slice(0, 10)}T00:00:00.000Z`;
}

export async function checkSendLimits(
  env: Bindings,
  userId: string,
  mailboxId: string | null | undefined,
  settings: SystemSettings,
  recipientCount: number,
): Promise<CheckedSender> {
  const user = await env.DB.prepare(`SELECT id, email, display_name, status, daily_send_limit FROM users WHERE id = ?`)
    .bind(userId)
    .first<CheckedSender['user']>();
  if (!user) fail(401, 'Your account could not be loaded.', 'account_not_found');
  if (user.status !== 'active') fail(403, 'Your account is suspended and cannot send mail.', 'account_suspended');

  let mailbox = mailboxId
    ? await env.DB.prepare(
        `SELECT m.id, m.user_id, m.address, m.domain_id, d.name AS domain_name
         FROM mailboxes m JOIN domains d ON d.id = m.domain_id WHERE m.id = ? AND m.user_id = ?`,
      )
        .bind(mailboxId, userId)
        .first<CheckedSender['mailbox']>()
    : await env.DB.prepare(
        `SELECT m.id, m.user_id, m.address, m.domain_id, d.name AS domain_name
         FROM mailboxes m JOIN domains d ON d.id = m.domain_id WHERE m.user_id = ? ORDER BY m.is_primary DESC LIMIT 1`,
      )
        .bind(userId)
        .first<CheckedSender['mailbox']>();
  if (!mailbox) fail(403, 'You do not have a mailbox that can send this message.', 'no_mailbox');

  const domain = await env.DB.prepare(
    `SELECT id, name, status, sending_policy, daily_send_limit, verified_at FROM domains WHERE id = ?`,
  )
    .bind(mailbox.domain_id)
    .first<CheckedSender['domain']>();
  if (!domain) fail(403, 'The sending domain could not be found.', 'domain_not_found');
  if (domain.status !== 'verified') {
    fail(403, `The domain ${domain.name} is not verified for sending yet. Ask an administrator to verify its DNS records.`, 'domain_not_verified');
  }
  if (domain.sending_policy === 'deny') {
    fail(403, `Sending from ${domain.name} is disabled by the administrator.`, 'domain_sending_disabled');
  }
  if (domain.sending_policy === 'authenticated_only' && !domain.verified_at) {
    fail(403, `The domain ${domain.name} requires authenticated sending.`, 'domain_sending_disabled');
  }
  if (recipientCount < 1) fail(400, 'Add at least one recipient.', 'no_recipients');
  if (recipientCount > settings.max_recipients) {
    fail(400, `A message can have at most ${settings.max_recipients} recipients.`, 'too_many_recipients');
  }

  const today = startOfTodayUtc();
  const userSent = await env.DB.prepare(
    `SELECT COUNT(*) AS n FROM emails WHERE user_id = ? AND direction = 'outbound' AND is_draft = 0 AND sent_at IS NOT NULL AND sent_at >= ?`,
  )
    .bind(userId, today)
    .first<{ n: number }>();
  const userLimit = Number(user.daily_send_limit || 0);
  if (userLimit > 0 && Number(userSent?.n || 0) >= userLimit) {
    fail(429, `Daily sending limit reached (${userLimit} messages). Try again tomorrow or ask an administrator to raise the limit.`, 'daily_send_limit');
  }

  const domainLimit = Number(domain.daily_send_limit || 0);
  if (domainLimit > 0) {
    const domainSent = await env.DB.prepare(
      `SELECT COUNT(*) AS n FROM emails WHERE direction = 'outbound' AND is_draft = 0 AND sent_at IS NOT NULL AND sent_at >= ?
       AND lower(substr(from_email, instr(from_email, '@') + 1)) = ?`,
    )
      .bind(today, domain.name.toLowerCase())
      .first<{ n: number }>();
    if (Number(domainSent?.n || 0) >= domainLimit) {
      fail(429, `The daily sending limit for ${domain.name} has been reached. Try again tomorrow.`, 'domain_daily_limit');
    }
  }

  return { user, mailbox, domain };
}

// ---------- Delivery rows & queueing ----------

export interface CreatedDelivery {
  id: string;
  address: string;
  kind: 'to' | 'cc' | 'bcc';
}

function uniqueRecipients(to: Address[], cc: Address[], bcc: Address[]): { address: string; kind: 'to' | 'cc' | 'bcc'; name: string }[] {
  const map = new Map<string, { address: string; kind: 'to' | 'cc' | 'bcc'; name: string }>();
  const order: Record<'to' | 'cc' | 'bcc', number> = { to: 0, cc: 1, bcc: 2 };
  for (const [kind, list] of [
    ['to', to],
    ['cc', cc],
    ['bcc', bcc],
  ] as [('to' | 'cc' | 'bcc'), Address[]][]) {
    for (const raw of list) {
      const email = String(raw.email || '').trim().toLowerCase();
      if (!email || !isValidEmail(email)) continue;
      const existing = map.get(email);
      if (!existing) map.set(email, { address: email, kind, name: raw.name || '' });
      else if (order[kind] < order[existing.kind]) {
        existing.kind = kind;
        existing.name = existing.name || raw.name || '';
      }
    }
  }
  return [...map.values()];
}

export async function createDeliveriesForEmail(
  env: Bindings,
  input: {
    emailId: string;
    userId: string;
    fromEmail: string;
    to: Address[];
    cc: Address[];
    bcc: Address[];
    sizeBytes?: number;
  },
  settings?: SystemSettings,
): Promise<CreatedDelivery[]> {
  const cfg = settings || (await loadSettings(env));
  const provider = resolveProvider(env, cfg);
  const recipients = uniqueRecipients(input.to, input.cc, input.bcc);
  const out: CreatedDelivery[] = [];
  const now = nowIso();
  for (const r of recipients) {
    const deliveryId = newId('dlv');
    await env.DB.prepare(
      `INSERT INTO email_delivery (id, email_id, user_id, recipient_kind, recipient_address, status, provider, attempts, queued_at, updated_at)
       VALUES (?, ?, ?, ?, ?, 'queued', ?, 0, ?, ?)`,
    )
      .bind(deliveryId, input.emailId, input.userId, r.kind, r.address, provider, now, now)
      .run();
    await insertEmailLog(env, {
      deliveryId,
      emailId: input.emailId,
      userId: input.userId,
      direction: 'outbound',
      fromAddress: input.fromEmail,
      toAddress: r.address,
      status: 'queued',
      detail: 'Queued for delivery',
      sizeBytes: input.sizeBytes || 0,
      provider,
    });
    out.push({ id: deliveryId, address: r.address, kind: r.kind });
  }
  return out;
}

export async function enqueueDeliveryJobs(env: Bindings, deliveryIds: string[]): Promise<void> {
  for (const deliveryId of deliveryIds) {
    try {
      await env.EMAIL_QUEUE.send({ type: 'outbound', deliveryId });
    } catch (err) {
      console.warn('queue send failed; processing outbound delivery inline', err);
      try {
        await processOutboundDelivery(env, deliveryId);
      } catch (inner) {
        console.error('inline outbound processing failed', inner);
      }
    }
  }
}

// ---------- Outbound message creation ----------

export interface CreateOutboundInput {
  userId: string;
  mailboxId?: string | null;
  to: Address[];
  cc?: Address[];
  bcc?: Address[];
  subject: string;
  html: string;
  text?: string;
  attachmentIds?: string[];
  draftId?: string | null;
  threadId?: string | null;
  inReplyTo?: string | null;
  references?: string[];
  replyMode?: 'new' | 'reply' | 'reply_all' | 'forward';
  scheduledAt?: string | null;
  autoForwarded?: boolean;
  sourceAttachments?: AttachmentMeta[];
}

export interface CreateOutboundResult {
  emailId: string;
  threadId: string;
  scheduled: boolean;
  scheduledAt: string | null;
  deliveries: CreatedDelivery[];
}

interface DraftRow {
  id: string;
  thread_id: string;
  from_name: string;
  from_email: string;
  mailbox_id: string | null;
  is_starred: number;
  is_important: number;
  category: string;
  subject: string;
  message_id: string | null;
  in_reply_to: string | null;
  references_json: string;
}

function cleanSubject(subject: string): string {
  return String(subject || '').replace(/[\r\n]+/g, ' ').trim().slice(0, 998) || '(no subject)';
}

export async function createOutboundMessage(env: Bindings, input: CreateOutboundInput): Promise<CreateOutboundResult> {
  const now = nowIso();
  const sender = await env.DB.prepare(
    `SELECT u.id, u.email, u.display_name, m.id AS mailbox_id, m.address AS mailbox_address, m.domain_id, d.name AS domain_name, d.status AS domain_status
     FROM users u JOIN mailboxes m ON m.user_id = u.id JOIN domains d ON d.id = m.domain_id
     WHERE u.id = ? AND m.id = COALESCE(?, (SELECT id FROM mailboxes WHERE user_id = u.id ORDER BY is_primary DESC LIMIT 1))`,
  )
    .bind(input.userId, input.mailboxId || null)
    .first<{
      id: string; email: string; display_name: string; mailbox_id: string; mailbox_address: string; domain_id: string; domain_name: string; domain_status: string;
    }>();
  if (!sender) fail(403, 'No mailbox is available for sending.', 'no_mailbox');

  let draft: DraftRow | null = null;
  if (input.draftId) {
    draft = await env.DB.prepare(
      `SELECT id, thread_id, from_name, from_email, mailbox_id, is_starred, is_important, category, subject, message_id, in_reply_to, references_json
       FROM emails WHERE id = ? AND user_id = ? AND folder = 'draft' AND is_draft = 1`,
    )
      .bind(input.draftId, input.userId)
      .first<DraftRow>();
    if (!draft) fail(404, 'Draft not found. It may have already been sent or discarded.', 'draft_not_found');
  }

  const mode = input.replyMode || 'new';
  const isForward = mode === 'forward';
  const subject = cleanSubject(input.subject);
  const rawText = String(input.text || '');
  const cleanedHtml = sanitizeRichHtml(normalizeInlineImagesForSend(input.html || (rawText ? rawText.replace(/\r?\n/g, '<br>') : '')));
  const bodyText = (rawText.trim() ? rawText : htmlToPlainText(cleanedHtml)).trim().slice(0, 500_000);
  if (!cleanedHtml.trim() && !bodyText) fail(400, 'Write a message before sending.', 'empty_message');
  const html = cleanedHtml || `<div>${escapeHtml(bodyText).replace(/\n/g, '<br>')}</div>`;
  const snippet = makeSnippet(bodyText || html, 200) || '(no content)';

  const to = (input.to || []).filter((a) => a.email);
  const cc = (input.cc || []).filter((a) => a.email);
  const bcc = (input.bcc || []).filter((a) => a.email);
  const recipients = uniqueRecipients(to, cc, bcc);
  if (recipients.length === 0) fail(400, 'Add at least one recipient.', 'no_recipients');

  // Thread resolution.
  let threadId: string | null = null;
  let threadCategory = 'primary';
  if (!isForward) {
    const candidate = draft?.thread_id || input.threadId || null;
    if (candidate) {
      const existingThread = await env.DB.prepare(`SELECT id, category FROM email_threads WHERE id = ? AND user_id = ?`)
        .bind(candidate, input.userId)
        .first<{ id: string; category: string }>();
      if (existingThread) {
        threadId = existingThread.id;
        threadCategory = existingThread.category || 'primary';
      }
    }
  }
  if (!threadId) {
    const created = await createThread(env, input.userId, subject, snippet, 'primary', now);
    threadId = created.id;
    threadCategory = 'primary';
  }

  // Reply headers.
  let inReplyTo: string | null = null;
  let references: string[] = [];
  if (!isForward) {
    const parent = await env.DB.prepare(
      `SELECT message_id, references_json FROM emails
       WHERE thread_id = ? AND user_id = ? AND message_id IS NOT NULL AND id != ?
       ORDER BY COALESCE(sent_at, received_at, updated_at, created_at) DESC LIMIT 1`,
    )
      .bind(threadId, input.userId, draft?.id || '')
      .first<{ message_id: string; references_json: string }>();
    inReplyTo = normalizeMessageId(input.inReplyTo) || normalizeMessageId(parent?.message_id) || null;
    const rawRefs: string[] = [...parseReferences(parent?.references_json), ...(input.references || [])];
    if (parent?.message_id) rawRefs.push(parent.message_id);
    references = parseReferences(rawRefs, inReplyTo || undefined);
  }

  // Attachment selection.
  if (draft) {
    await env.DB.prepare(`UPDATE attachments SET email_id = NULL WHERE email_id = ? AND uploader_id = ?`).bind(draft.id, input.userId).run();
  }
  const desiredIds = (input.attachmentIds || []).filter((id) => typeof id === 'string').slice(0, 50);
  let chosenAttachments: AttachmentMeta[] = [];
  if (desiredIds.length > 0) {
    const rows = await env.DB.prepare(
      `SELECT id, storage_key, filename, content_type, size_bytes, is_inline, content_id, scan_status
       FROM attachments WHERE uploader_id = ? AND email_id IS NULL AND id IN (${desiredIds.map(() => '?').join(', ')})
       ORDER BY created_at ASC`,
    )
      .bind(input.userId, ...desiredIds)
      .all<{ id: string; storage_key: string; filename: string; content_type: string; size_bytes: number; is_inline: number; content_id: string | null; scan_status: string }>();
    chosenAttachments = rows.results.map((r) => ({
      id: r.id,
      storage_key: r.storage_key,
      filename: r.filename,
      content_type: r.content_type,
      size_bytes: Number(r.size_bytes || 0),
      is_inline: Boolean(r.is_inline),
      content_id: r.content_id,
      scan_status: r.scan_status,
    }));
  }
  const extraAttachments = (input.sourceAttachments || []).slice(0, 50);
  const attachmentTotalBytes = [...chosenAttachments, ...extraAttachments].reduce((sum, a) => sum + Number(a.size_bytes || 0), 0);
  const hasAttachments = chosenAttachments.length + extraAttachments.length > 0;
  const baseSize = new TextEncoder().encode(html).length + new TextEncoder().encode(bodyText).length + attachmentTotalBytes;

  let scheduledIso: string | null = null;
  if (input.scheduledAt) {
    const when = new Date(input.scheduledAt);
    if (Number.isNaN(when.getTime())) fail(400, 'Choose a valid date and time for scheduled sending.', 'invalid_schedule');
    if (when.getTime() <= Date.now() + 5_000) fail(400, 'Scheduled send time must be in the future.', 'invalid_schedule');
    if (when.getTime() > Date.now() + 365 * 24 * 3600_000) fail(400, 'Scheduled send time is too far in the future.', 'invalid_schedule');
    scheduledIso = when.toISOString();
  }

  const folder = scheduledIso ? 'scheduled' : 'sent';
  const sentAt = scheduledIso ? null : now;
  const emailId = draft?.id || newId('eml');
  const messageId = normalizeMessageId(draft?.message_id) || generateMessageId(sender.mailbox_address);
  const fromName = sender.display_name || sender.email;
  const fromEmail = sender.mailbox_address;
  const replyTo = [{ name: fromName, email: fromEmail }];
  const category = draft?.category === 'primary' || !draft ? threadCategory : threadCategory || draft.category;
  const autoForwarded = input.autoForwarded ? 1 : 0;

  if (draft) {
    await env.DB.prepare(
      `UPDATE emails SET thread_id = ?, mailbox_id = ?, direction = 'outbound', folder = ?, from_name = ?, from_email = ?,
         to_json = ?, cc_json = ?, bcc_json = ?, reply_to_json = ?, subject = ?, body_html = ?, body_text = ?, snippet = ?, category = ?,
         is_read = 1, is_snoozed = 0, snooze_until = NULL, previous_folder = NULL, scheduled_at = ?, sent_at = ?, updated_at = ?, size_bytes = ?,
         has_attachments = ?, message_id = ?, in_reply_to = ?, references_json = ?, is_draft = 0, auto_forwarded = ?, trashed_at = NULL
       WHERE id = ? AND user_id = ?`,
    )
      .bind(
        threadId,
        sender.mailbox_id,
        folder,
        fromName,
        fromEmail,
        JSON.stringify(to),
        JSON.stringify(cc),
        JSON.stringify(bcc),
        JSON.stringify(replyTo),
        subject,
        html,
        bodyText,
        snippet,
        category,
        scheduledIso,
        sentAt,
        now,
        baseSize,
        hasAttachments ? 1 : 0,
        messageId,
        inReplyTo,
        JSON.stringify(references),
        autoForwarded,
        emailId,
        input.userId,
      )
      .run();
    await env.DB.prepare(`DELETE FROM drafts WHERE email_id = ? AND user_id = ?`).bind(emailId, input.userId).run();
    await env.DB.prepare(`DELETE FROM email_recipients WHERE email_id = ?`).bind(emailId).run();
  } else {
    await env.DB.prepare(
      `INSERT INTO emails (id, thread_id, user_id, mailbox_id, direction, folder, from_name, from_email, to_json, cc_json, bcc_json, reply_to_json,
         subject, body_html, body_text, snippet, category, is_read, is_starred, is_important, is_snoozed, snooze_until, previous_folder, scheduled_at,
         sent_at, received_at, created_at, updated_at, size_bytes, has_attachments, message_id, in_reply_to, references_json, is_draft, spam_score,
         auth_results, trashed_at, auto_forwarded)
       VALUES (?, ?, ?, ?, 'outbound', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 0, 0, 0, NULL, NULL, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, 0, 0, '', NULL, ?)`,
    )
      .bind(
        emailId,
        threadId,
        input.userId,
        sender.mailbox_id,
        folder,
        fromName,
        fromEmail,
        JSON.stringify(to),
        JSON.stringify(cc),
        JSON.stringify(bcc),
        JSON.stringify(replyTo),
        subject,
        html,
        bodyText,
        snippet,
        category,
        scheduledIso,
        sentAt,
        now,
        now,
        baseSize,
        hasAttachments ? 1 : 0,
        messageId,
        inReplyTo,
        JSON.stringify(references),
        autoForwarded,
      )
      .run();
  }

  // Sent-folder recipient rows.
  for (const [kind, list] of [
    ['to', to],
    ['cc', cc],
    ['bcc', bcc],
  ] as [('to' | 'cc' | 'bcc'), Address[]][]) {
    for (const addr of list) {
      await env.DB.prepare(
        `INSERT INTO email_recipients (id, email_id, kind, name, address, user_id, delivery_status, created_at) VALUES (?, ?, ?, ?, ?, NULL, ?, ?)`,
      )
        .bind(newId('rcp'), emailId, kind, addr.name || '', addr.email.toLowerCase(), scheduledIso ? 'scheduled' : 'queued', now)
        .run();
    }
  }

  // Link attachments.
  if (chosenAttachments.length > 0) {
    for (const att of chosenAttachments) {
      if (att.id) {
        await env.DB.prepare(`UPDATE attachments SET email_id = ? WHERE id = ? AND uploader_id = ? AND email_id IS NULL`)
          .bind(emailId, att.id, input.userId)
          .run();
      }
    }
  }
  for (const extra of extraAttachments) {
    await env.DB.prepare(
      `INSERT INTO attachments (id, email_id, uploader_id, storage_key, filename, content_type, size_bytes, is_inline, content_id, scan_status, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
      .bind(
        newId('att'),
        emailId,
        input.userId,
        extra.storage_key,
        extra.filename,
        extra.content_type,
        extra.size_bytes,
        extra.is_inline ? 1 : 0,
        extra.content_id,
        extra.scan_status || 'not_scanned',
        now,
      )
      .run();
  }

  await refreshThread(env, threadId, subject);

  if (scheduledIso) {
    await notifyUser(env, input.userId, { type: 'mail:updated', folder: 'scheduled', threadId, emailId });
    return { emailId, threadId, scheduled: true, scheduledAt: scheduledIso, deliveries: [] };
  }

  const settings = await loadSettings(env);
  const deliveries = await createDeliveriesForEmail(
    env,
    { emailId, userId: input.userId, fromEmail, to, cc, bcc, sizeBytes: baseSize },
    settings,
  );
  await notifyUser(env, input.userId, { type: 'mail:sent', folder: 'sent', threadId, emailId });
  await enqueueDeliveryJobs(env, deliveries.map((d) => d.id));
  return { emailId, threadId, scheduled: false, scheduledAt: null, deliveries };
}

// ---------- Outbound delivery processing ----------

interface DeliveryEmailRow {
  id: string;
  email_id: string;
  user_id: string;
  recipient_kind: 'to' | 'cc' | 'bcc';
  recipient_address: string;
  status: string;
  provider: string;
  provider_message_id: string | null;
  attempts: number;
  last_error: string | null;
  bounce_type: string | null;
  next_attempt_at: string | null;
  from_name: string;
  from_email: string;
  to_json: string;
  cc_json: string;
  bcc_json: string;
  reply_to_json: string;
  subject: string;
  body_html: string;
  body_text: string;
  message_id: string | null;
  in_reply_to: string | null;
  references_json: string;
  email_folder: string;
  auto_forwarded: number;
  email_size: number;
}

interface SiblingDelivery {
  id: string;
  recipient_kind: 'to' | 'cc' | 'bcc';
  recipient_address: string;
  status: string;
  attempts: number;
  next_attempt_at: string | null;
}

interface MailboxLookup extends LocalMailbox {
  user_status: string;
  display_name: string;
  email: string;
  domain_name: string;
}

async function findMailboxByAddress(env: Bindings, address: string): Promise<MailboxLookup | null> {
  return env.DB.prepare(
    `SELECT m.id, m.user_id, m.address, m.domain_id, u.status AS user_status, u.display_name, u.email, d.name AS domain_name
     FROM mailboxes m JOIN users u ON u.id = m.user_id JOIN domains d ON d.id = m.domain_id
     WHERE m.address = ? COLLATE NOCASE LIMIT 1`,
  )
    .bind(address)
    .first<MailboxLookup>();
}

async function localDomainSet(env: Bindings): Promise<Set<string>> {
  const rows = await env.DB.prepare(`SELECT name FROM domains`).all<{ name: string }>();
  return new Set(rows.results.map((r) => r.name.toLowerCase()));
}

async function markPermanentFailure(
  env: Bindings,
  delivery: DeliveryEmailRow,
  status: 'failed' | 'bounced',
  detail: string,
  bounceType: string | null,
  extra?: { provider?: string },
): Promise<void> {
  const now = nowIso();
  await env.DB.prepare(
    `UPDATE email_delivery SET status = ?, attempts = attempts + 1, last_error = ?, bounce_type = ?, failed_at = ?, next_attempt_at = NULL, updated_at = ?, provider = COALESCE(?, provider)
     WHERE id = ?`,
  )
    .bind(status, detail.slice(0, 500), bounceType, now, now, extra?.provider || null, delivery.id)
    .run();
  await updateDeliveryLog(env, delivery.id, status, detail, { provider: extra?.provider });
  await notifyUser(env, delivery.user_id, { type: 'mail:delivery', deliveryId: delivery.id, emailId: delivery.email_id, status, detail });
  await addNotification(env, delivery.user_id, {
    type: 'delivery',
    title: status === 'bounced' ? 'Message bounced' : 'Message delivery failed',
    body: `Could not deliver “${delivery.subject.slice(0, 80)}” to ${delivery.recipient_address}: ${detail}`.slice(0, 400),
    link: '/mail/sent',
  });
}

async function deliverOutboundToMailbox(
  env: Bindings,
  delivery: DeliveryEmailRow,
  mailbox: MailboxLookup,
  settings: SystemSettings,
): Promise<{ ok: boolean; retryable?: boolean }> {
  if (mailbox.user_status !== 'active') {
    await markPermanentFailure(env, delivery, 'failed', 'Recipient account is suspended.', null);
    return { ok: false, retryable: false };
  }
  const attachmentsMeta = await getAttachmentMetaForEmail(env, delivery.email_id);
  const originalTo = parseAddressList(delivery.to_json);
  const originalCc = parseAddressList(delivery.cc_json);
  const kind = delivery.recipient_kind;
  const to = originalTo.length ? originalTo : kind === 'to' ? [{ name: '', email: delivery.recipient_address }] : [];
  const cc = originalCc;
  const bcc: Address[] = kind === 'bcc' ? [{ name: '', email: mailbox.address }] : [];
  const message = normalizeIncomingMessage({
    from: { name: delivery.from_name, email: delivery.from_email },
    to,
    cc,
    bcc,
    subject: delivery.subject,
    html: delivery.body_html,
    text: delivery.body_text,
    messageId: delivery.message_id,
    inReplyTo: delivery.in_reply_to,
    references: parseReferences(delivery.references_json),
    date: nowIso(),
    attachments: [],
    authResults: 'local=pass',
    autoForwarded: Boolean(delivery.auto_forwarded),
  });
  const result = await deliverLocalCopy(env, {
    user: { id: mailbox.user_id, email: mailbox.email, display_name: mailbox.display_name, status: mailbox.user_status },
    mailbox: { id: mailbox.id, address: mailbox.address, domain_id: mailbox.domain_id, user_id: mailbox.user_id },
    recipientKind: kind,
    message,
    attachmentsMeta,
    originalSenderId: delivery.user_id,
    settings,
    forwarder: forwardDeliveredEmail,
  });
  const now = nowIso();
  const detail = `Delivered to local mailbox ${mailbox.address}`;
  await env.DB.prepare(
    `UPDATE email_delivery SET status = 'delivered', attempts = attempts + 1, provider = 'local', provider_message_id = ?, sent_at = COALESCE(sent_at, ?), delivered_at = ?, failed_at = NULL, next_attempt_at = NULL, last_error = NULL, updated_at = ?
     WHERE id = ?`,
  )
    .bind(result.emailId, now, now, now, delivery.id)
    .run();
  await updateDeliveryLog(env, delivery.id, 'delivered', detail, { provider: 'local' });
  await notifyUser(env, delivery.user_id, { type: 'mail:delivery', deliveryId: delivery.id, emailId: delivery.email_id, threadId: result.threadId, status: 'delivered', detail });
  return { ok: true, retryable: false };
}

function buildTransportAttachments(rows: { filename: string; content_type: string; is_inline: number; content_id: string | null; body: Uint8Array }[]): TransportAttachment[] {
  return rows.map((r) => ({
    filename: r.filename,
    contentType: r.content_type || 'application/octet-stream',
    content: r.body,
    isInline: Boolean(r.is_inline),
    contentId: r.content_id || null,
  }));
}

/**
 * Processes one outbound delivery job. Local recipients are delivered directly
 * into their mailbox. External recipients for the same email are grouped into a
 * single provider call so To/Cc/Bcc stay correct. Returns retryable=true when
 * the queue should redeliver the message later.
 */
export async function processOutboundDelivery(env: Bindings, deliveryId: string): Promise<{ ok: boolean; retryable?: boolean; delaySeconds?: number }> {
  const delivery = await env.DB.prepare(
    `SELECT d.id, d.email_id, d.user_id, d.recipient_kind, d.recipient_address, d.status, d.provider, d.provider_message_id,
            d.attempts, d.last_error, d.bounce_type, d.next_attempt_at,
            e.from_name, e.from_email, e.to_json, e.cc_json, e.bcc_json, e.reply_to_json, e.subject, e.body_html, e.body_text,
            e.message_id, e.in_reply_to, e.references_json, e.folder AS email_folder, e.auto_forwarded, e.size_bytes AS email_size
     FROM email_delivery d JOIN emails e ON e.id = d.email_id WHERE d.id = ?`,
  )
    .bind(deliveryId)
    .first<DeliveryEmailRow>();
  if (!delivery) return { ok: true };
  if (delivery.email_folder !== 'sent') return { ok: true };
  if (delivery.status === 'delivered' || delivery.status === 'bounced') return { ok: true };
  if (delivery.status === 'failed') return { ok: true };
  if (delivery.status === 'deferred' && delivery.next_attempt_at && delivery.next_attempt_at > nowIso()) {
    return { ok: true };
  }

  const settings = await loadSettings(env);
  const localDomains = await localDomainSet(env);
  const recipientDomain = domainOf(delivery.recipient_address);

  if (localDomains.has(recipientDomain)) {
    const mailbox = await findMailboxByAddress(env, delivery.recipient_address);
    if (mailbox) {
      return deliverOutboundToMailbox(env, delivery, mailbox, settings);
    }
    const domainRow = await env.DB.prepare(`SELECT catch_all, catch_all_target FROM domains WHERE name = ? COLLATE NOCASE`)
      .bind(recipientDomain)
      .first<{ catch_all: number; catch_all_target: string | null }>();
    if (domainRow?.catch_all && domainRow.catch_all_target) {
      const target = await findMailboxByAddress(env, domainRow.catch_all_target);
      if (target) return deliverOutboundToMailbox(env, delivery, target, settings);
    }
    await markPermanentFailure(env, delivery, 'bounced', `Recipient address does not exist in ${recipientDomain}.`, 'unknown_mailbox');
    return { ok: false, retryable: false };
  }

  // External delivery: group all eligible external recipients for this email.
  const now = nowIso();
  const siblingsRaw = await env.DB.prepare(
    `SELECT id, recipient_kind, recipient_address, status, attempts, next_attempt_at FROM email_delivery
     WHERE email_id = ? AND status IN ('queued', 'deferred') ORDER BY rowid ASC`,
  )
    .bind(delivery.email_id)
    .all<SiblingDelivery>();
  const externalSiblings = siblingsRaw.results.filter((d) => !localDomains.has(domainOf(d.recipient_address)));
  const eligible = externalSiblings.filter((d) => d.attempts < MAX_DELIVERY_ATTEMPTS && (!d.next_attempt_at || d.next_attempt_at <= now));
  if (!eligible.some((d) => d.id === delivery.id)) {
    // This job was already handled, is waiting for its next retry time, or hit the attempt cap.
    if (delivery.attempts >= MAX_DELIVERY_ATTEMPTS && delivery.status !== 'failed') {
      await markPermanentFailure(env, delivery, 'failed', delivery.last_error || 'Delivery failed after maximum attempts.', null);
    }
    return { ok: true };
  }

  const attachmentRows = await env.DB.prepare(
    `SELECT filename, content_type, is_inline, content_id, storage_key FROM attachments WHERE email_id = ? ORDER BY is_inline ASC, created_at ASC`,
  )
    .bind(delivery.email_id)
    .all<{ filename: string; content_type: string; is_inline: number; content_id: string | null; storage_key: string }>();

  const loadedAttachments: { filename: string; content_type: string; is_inline: number; content_id: string | null; body: Uint8Array }[] = [];
  for (const row of attachmentRows.results) {
    const obj = await getBlob(env, row.storage_key);
    if (!obj) {
      for (const sib of eligible) {
        await env.DB.prepare(
          `UPDATE email_delivery SET status = 'failed', attempts = attempts + 1, failed_at = ?, last_error = 'Attachment missing from storage', next_attempt_at = NULL, updated_at = ? WHERE id = ?`,
        )
          .bind(now, now, sib.id)
          .run();
        await updateDeliveryLog(env, sib.id, 'failed', 'Attachment missing from storage');
      }
      await addNotification(env, delivery.user_id, {
        type: 'delivery',
        title: 'Message delivery failed',
        body: `Could not deliver “${delivery.subject.slice(0, 80)}”: an attachment is missing from storage.`,
        link: '/mail/sent',
      });
      return { ok: false, retryable: false };
    }
    loadedAttachments.push({
      filename: row.filename,
      content_type: row.content_type,
      is_inline: row.is_inline,
      content_id: row.content_id,
      body: obj.data,
    });
  }

  const nameLookup = new Map<string, string>();
  for (const a of [...parseAddressList(delivery.to_json), ...parseAddressList(delivery.cc_json), ...parseAddressList(delivery.bcc_json)]) {
    if (a.name) nameLookup.set(a.email.toLowerCase(), a.name);
  }
  const toD = eligible.filter((d) => d.recipient_kind === 'to');
  let ccD = eligible.filter((d) => d.recipient_kind === 'cc');
  let bccD = eligible.filter((d) => d.recipient_kind === 'bcc');
  if (toD.length === 0) {
    const promoted = ccD[0] || bccD[0];
    if (promoted) {
      if (promoted.recipient_kind === 'cc') ccD = ccD.slice(1);
      else bccD = bccD.slice(1);
      toD.push(promoted);
    }
  }
  const toAddr = (d: SiblingDelivery): TransportAddress => ({ name: nameLookup.get(d.recipient_address.toLowerCase()) || '', email: d.recipient_address });

  const headers: Record<string, string> = { 'X-AeroMail-Agent': 'AeroMail' };
  if (delivery.in_reply_to) headers['In-Reply-To'] = delivery.in_reply_to;
  const refs = parseReferences(delivery.references_json);
  if (refs.length) headers['References'] = refs.join(' ');
  if (delivery.auto_forwarded) headers['X-AeroMail-Auto-Forward'] = '1';

  const transportMessage: TransportMessage = {
    from: { name: delivery.from_name, email: delivery.from_email },
    to: toD.map(toAddr),
    cc: ccD.map(toAddr),
    bcc: bccD.map(toAddr),
    replyTo: parseAddressList(delivery.reply_to_json).map((a) => ({ name: a.name, email: a.email })),
    subject: delivery.subject,
    html: delivery.body_html,
    text: delivery.body_text,
    attachments: buildTransportAttachments(loadedAttachments),
    headers,
  };

  const result = await sendViaTransport(env, settings, transportMessage);
  const attemptBase = Math.max(...eligible.map((d) => Number(d.attempts || 0)), Number(delivery.attempts || 0));
  const newAttempts = attemptBase + 1;
  const doneAt = nowIso();

  if (result.ok) {
    for (const sib of eligible) {
      await env.DB.prepare(
        `UPDATE email_delivery SET status = 'delivered', provider = ?, provider_message_id = ?, attempts = attempts + 1, sent_at = COALESCE(sent_at, ?), delivered_at = ?, failed_at = NULL, next_attempt_at = NULL, last_error = NULL, updated_at = ? WHERE id = ?`,
      )
        .bind(result.provider, result.provider_message_id ?? null, doneAt, doneAt, doneAt, sib.id)
        .run();
      await updateDeliveryLog(env, sib.id, 'delivered', result.detail || `Delivered via ${result.provider}`, { provider: result.provider });
      await notifyUser(env, delivery.user_id, { type: 'mail:delivery', deliveryId: sib.id, emailId: delivery.email_id, status: 'delivered', detail: result.detail || '' });
    }
    return { ok: true, retryable: false };
  }

  const detail = result.detail || `${result.provider} delivery failed`;
  if (result.retryable && newAttempts < MAX_DELIVERY_ATTEMPTS) {
    const delaySeconds = 30 * 2 ** (newAttempts - 1);
    const nextAt = new Date(Date.now() + delaySeconds * 1000).toISOString();
    for (const sib of eligible) {
      await env.DB.prepare(
        `UPDATE email_delivery SET status = 'deferred', provider = ?, provider_message_id = ?, attempts = attempts + 1, last_error = ?, next_attempt_at = ?, updated_at = ? WHERE id = ?`,
      )
        .bind(result.provider, result.provider_message_id ?? null, detail.slice(0, 500), nextAt, doneAt, sib.id)
        .run();
      await updateDeliveryLog(env, sib.id, 'deferred', `${detail} (attempt ${newAttempts} of ${MAX_DELIVERY_ATTEMPTS})`, { provider: result.provider });
    }
    return { ok: false, retryable: true, delaySeconds };
  }

  for (const sib of eligible) {
    await env.DB.prepare(
      `UPDATE email_delivery SET status = 'failed', provider = ?, provider_message_id = ?, attempts = attempts + 1, last_error = ?, failed_at = ?, next_attempt_at = NULL, updated_at = ? WHERE id = ?`,
    )
      .bind(result.provider, result.provider_message_id ?? null, detail.slice(0, 500), doneAt, doneAt, sib.id)
      .run();
    await updateDeliveryLog(env, sib.id, 'failed', detail, { provider: result.provider });
    await notifyUser(env, delivery.user_id, { type: 'mail:delivery', deliveryId: sib.id, emailId: delivery.email_id, status: 'failed', detail });
  }
  await addNotification(env, delivery.user_id, {
    type: 'delivery',
    title: 'Message delivery failed',
    body: `Could not deliver “${delivery.subject.slice(0, 80)}” to ${eligible.map((d) => d.recipient_address).join(', ')}: ${detail}`.slice(0, 400),
    link: '/mail/sent',
  });
  return { ok: false, retryable: false };
}

// ---------- Automatic forwarding (used as a callback by deliverLocalCopy) ----------

export const forwardDeliveredEmail: Forwarder = async (env, payload: OutboundForwardPayload): Promise<void> => {
  try {
    const settings = await loadSettings(env);
    const mailbox = await env.DB.prepare(`SELECT id FROM mailboxes WHERE user_id = ? ORDER BY is_primary DESC LIMIT 1`)
      .bind(payload.userId)
      .first<{ id: string }>();
    if (!mailbox) return;
    await checkSendLimits(env, payload.userId, mailbox.id, settings, 1);
    const toLine = formatAddressList(payload.to.slice(0, 5));
    const header = `<div><p>---------- Forwarded message ----------<br>From: ${escapeHtml(payload.fromName || payload.fromEmail)} &lt;${escapeHtml(payload.fromEmail)}&gt;<br>Date: ${escapeHtml(payload.date)}<br>Subject: ${escapeHtml(payload.subject)}<br>To: ${escapeHtml(toLine)}</p><br>${payload.html}</div>`;
    await createOutboundMessage(env, {
      userId: payload.userId,
      mailboxId: mailbox.id,
      to: [{ name: '', email: payload.forwardingEmail }],
      cc: [],
      bcc: [],
      subject: `Fwd: ${payload.subject}`.slice(0, 998),
      html: header,
      text: '',
      replyMode: 'new',
      autoForwarded: true,
      sourceAttachments: payload.attachmentsMeta,
    });
  } catch (err) {
    console.warn('automatic forward skipped', err);
  }
};

// ---------- Scheduled sending, snoozes, retries, maintenance ----------

interface ScheduledEmailRow {
  id: string;
  thread_id: string;
  user_id: string;
  mailbox_id: string | null;
  from_name: string;
  from_email: string;
  to_json: string;
  cc_json: string;
  bcc_json: string;
  subject: string;
  body_html: string;
  body_text: string;
  snippet: string;
  size_bytes: number;
}

export async function processDueScheduled(env: Bindings): Promise<number> {
  const now = nowIso();
  const due = await env.DB.prepare(
    `SELECT id, thread_id, user_id, mailbox_id, from_name, from_email, to_json, cc_json, bcc_json, subject, body_html, body_text, snippet, size_bytes
     FROM emails WHERE folder = 'scheduled' AND scheduled_at IS NOT NULL AND scheduled_at <= ? ORDER BY scheduled_at ASC LIMIT 20`,
  )
    .bind(now)
    .all<ScheduledEmailRow>();
  let released = 0;
  for (const email of due.results) {
    try {
      const settings = await loadSettings(env);
      const to = parseAddressList(email.to_json);
      const cc = parseAddressList(email.cc_json);
      const bcc = parseAddressList(email.bcc_json);
      const count = uniqueRecipients(to, cc, bcc).length;
      await checkSendLimits(env, email.user_id, email.mailbox_id, settings, count);
      const sentAt = nowIso();
      const res = await env.DB.prepare(
        `UPDATE emails SET folder = 'sent', sent_at = ?, scheduled_at = NULL, updated_at = ? WHERE id = ? AND folder = 'scheduled'`,
      )
        .bind(sentAt, sentAt, email.id)
        .run();
      if (Number(res.meta?.changes || 0) === 0) continue;
      await refreshThread(env, email.thread_id, email.subject);
      const deliveries = await createDeliveriesForEmail(
        env,
        { emailId: email.id, userId: email.user_id, fromEmail: email.from_email, to, cc, bcc, sizeBytes: Number(email.size_bytes || 0) },
        settings,
      );
      await env.DB.prepare(`UPDATE email_recipients SET delivery_status = 'queued' WHERE email_id = ?`).bind(email.id).run();
      await notifyUser(env, email.user_id, { type: 'mail:sent', folder: 'sent', threadId: email.thread_id, emailId: email.id });
      await enqueueDeliveryJobs(env, deliveries.map((d) => d.id));
      released += 1;
    } catch (err) {
      const message = err instanceof HttpError ? err.message : 'The scheduled message could not be released.';
      const failedAt = nowIso();
      // A scheduled message that fails policy checks returns to Drafts so the user can fix it.
      await env.DB.prepare(
        `UPDATE emails SET folder = 'draft', is_draft = 1, scheduled_at = NULL, updated_at = ? WHERE id = ? AND folder = 'scheduled'`,
      )
        .bind(failedAt, email.id)
        .run();
      await refreshThread(env, email.thread_id, email.subject);
      await addNotification(env, email.user_id, {
        type: 'delivery',
        title: 'Scheduled message was not sent',
        body: `${message} It was moved to Drafts.`.slice(0, 400),
        link: '/mail/drafts',
      });
      await notifyUser(env, email.user_id, { type: 'mail:updated', folder: 'drafts', threadId: email.thread_id, emailId: email.id });
      console.warn('scheduled email not released', email.id, err);
    }
  }
  return released;
}

export async function wakeDueSnoozes(env: Bindings): Promise<number> {
  const now = nowIso();
  const due = await env.DB.prepare(
    `SELECT e.id, e.user_id, e.thread_id, e.subject FROM emails e
     WHERE e.is_snoozed = 1 AND e.snooze_until IS NOT NULL AND e.snooze_until <= ? ORDER BY e.snooze_until ASC LIMIT 100`,
  )
    .bind(now)
    .all<{ id: string; user_id: string; thread_id: string; subject: string }>();
  let count = 0;
  for (const row of due.results) {
    const res = await env.DB.prepare(`UPDATE emails SET is_snoozed = 0, snooze_until = NULL, updated_at = ? WHERE id = ? AND is_snoozed = 1`)
      .bind(now, row.id)
      .run();
    if (Number(res.meta?.changes || 0) === 0) continue;
    count += 1;
    await addNotification(env, row.user_id, {
      type: 'mail',
      title: 'Snoozed email is back in your inbox',
      body: (row.subject || '(no subject)').slice(0, 160),
      link: `/mail/thread/${row.thread_id}`,
    });
    await notifyUser(env, row.user_id, { type: 'mail:snooze_due', threadId: row.thread_id, emailId: row.id });
  }
  return count;
}

export async function requeueDeferredDeliveries(env: Bindings): Promise<number> {
  const now = nowIso();
  const rows = await env.DB.prepare(
    `SELECT id, attempts, last_error FROM email_delivery
     WHERE status = 'deferred' AND (next_attempt_at IS NULL OR next_attempt_at <= ?) ORDER BY updated_at ASC LIMIT 50`,
  )
    .bind(now)
    .all<{ id: string; attempts: number; last_error: string | null }>();
  let requeued = 0;
  for (const row of rows.results) {
    if (Number(row.attempts || 0) >= MAX_DELIVERY_ATTEMPTS) {
      await env.DB.prepare(
        `UPDATE email_delivery SET status = 'failed', failed_at = ?, next_attempt_at = NULL, updated_at = ? WHERE id = ? AND status = 'deferred'`,
      )
        .bind(now, now, row.id)
        .run();
      await updateDeliveryLog(env, row.id, 'failed', row.last_error || 'Delivery failed after maximum attempts.');
      continue;
    }
    const res = await env.DB.prepare(
      `UPDATE email_delivery SET status = 'queued', next_attempt_at = NULL, updated_at = ? WHERE id = ? AND status = 'deferred'`,
    )
      .bind(now, row.id)
      .run();
    if (Number(res.meta?.changes || 0) === 0) continue;
    requeued += 1;
    await enqueueDeliveryJobs(env, [row.id]);
  }
  return requeued;
}

export async function runCron(env: Bindings): Promise<void> {
  const now = nowIso();
  await setSystemState(env, 'cron_last_run', now);
  try {
    await wakeDueSnoozes(env);
  } catch (err) {
    console.error('cron wakeDueSnoozes failed', err);
  }
  try {
    await processDueScheduled(env);
  } catch (err) {
    console.error('cron processDueScheduled failed', err);
  }
  try {
    await requeueDeferredDeliveries(env);
  } catch (err) {
    console.error('cron requeueDeferred failed', err);
  }
  try {
    await env.DB.prepare(`DELETE FROM sessions WHERE expires_at <= ?`).bind(now).run();
  } catch (err) {
    console.warn('session cleanup failed', err);
  }
  try {
    const cutoff = new Date(Date.now() - 24 * 3600_000).toISOString();
    const orphans = await env.DB.prepare(
      `SELECT id, storage_key FROM attachments WHERE email_id IS NULL AND created_at < ? ORDER BY created_at ASC LIMIT 100`,
    )
      .bind(cutoff)
      .all<{ id: string; storage_key: string }>();
    for (const row of orphans.results) {
      await env.DB.prepare(`DELETE FROM attachments WHERE id = ? AND email_id IS NULL`).bind(row.id).run();
    }
    await cleanupUnreferencedStorageKeys(env, orphans.results.map((r) => r.storage_key));
  } catch (err) {
    console.warn('orphan attachment cleanup failed', err);
  }
  try {
    const cutoff = new Date(Date.now() - 7 * 24 * 3600_000).toISOString();
    await env.DB.prepare(`DELETE FROM rate_limit_hits WHERE created_at < ?`).bind(cutoff).run();
    await env.DB.prepare(`DELETE FROM notifications WHERE is_read = 1 AND created_at < ?`).bind(new Date(Date.now() - 30 * 24 * 3600_000).toISOString()).run();
  } catch (err) {
    console.warn('cron cleanup failed', err);
  }
}

/** Lightweight lazy maintenance for local dev where cron may not run every minute. */
export async function maybeRunMaintenance(env: Bindings): Promise<void> {
  try {
    const key = 'maintenance:lazy-lock';
    const existing = await env.KV.get(key);
    if (existing) return;
    await env.KV.put(key, '1', { expirationTtl: 60 });
    await wakeDueSnoozes(env);
    await processDueScheduled(env);
    await requeueDeferredDeliveries(env);
  } catch (err) {
    console.warn('lazy maintenance failed', err);
  }
}
