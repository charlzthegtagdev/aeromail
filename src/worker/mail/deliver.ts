import type { Bindings } from '../env';
import type { Address, MailFolder, SystemSettings } from '../../shared/types';
import { isValidEmail } from '../../shared/text';
import { newId, nowIso } from '../lib/crypto';
import { putBlob } from '../lib/storage';
import { notifyUser } from '../durable/MailboxRoom';
import {
  addNotification,
  classifyEmail,
  computeSpamScore,
  createThread,
  filterMatches,
  findThreadForIncoming,
  insertEmailLog,
  loadUserFilters,
  parseJsonSafe,
  type AttachmentMeta,
  type DeliverLocalResult,
  type Forwarder,
  type IncomingMessage,
  type LocalMailbox,
  type LocalUserLite,
} from './shared';

export interface DeliverLocalInput {
  user: LocalUserLite;
  mailbox: LocalMailbox;
  recipientKind: 'to' | 'cc' | 'bcc';
  message: IncomingMessage;
  attachmentsMeta?: AttachmentMeta[];
  originalSenderId?: string | null;
  settings: SystemSettings;
  forwarder?: Forwarder;
  skipForwarding?: boolean;
}

/**
 * Inserts an incoming message into one local user's mailbox. Handles thread
 * linking, spam scoring, blocked senders, filters, labels, attachments, logs,
 * real-time events, notifications and automatic forwarding.
 */
export async function deliverLocalCopy(env: Bindings, input: DeliverLocalInput): Promise<DeliverLocalResult> {
  const { user, mailbox, message, settings } = input;
  const now = nowIso();
  const existingThread = await findThreadForIncoming(
    env,
    user.id,
    message.subject,
    message.inReplyTo,
    message.references,
    message.autoForwarded,
  );
  const category = existingThread?.category || classifyEmail(message);

  let spamScore = Math.max(0, Number(message.spamScore || 0), computeSpamScore(message));
  const blocked = await env.DB.prepare(`SELECT 1 AS x FROM blocked_senders WHERE user_id = ? AND email = ? COLLATE NOCASE`)
    .bind(user.id, message.from.email)
    .first<{ x: number }>();
  let spam = Boolean(blocked);
  if (spam) spamScore = Math.max(spamScore, settings.spam_threshold);
  else if (spamScore >= settings.spam_threshold) spam = true;

  let folder: MailFolder = spam ? 'spam' : 'inbox';
  let previousFolder: string | null = null;
  let isRead = 0;
  let isStarred = 0;
  let isImportant = 0;
  const labelIds: string[] = [];
  let forwardTo: string | null = null;

  const filters = await loadUserFilters(env, user.id);
  for (const filter of filters) {
    if (!filterMatches(filter, message)) continue;
    const actions = filter.actions || {};
    if (Array.isArray(actions.label_ids)) {
      for (const rawId of actions.label_ids) {
        if (typeof rawId !== 'string' || labelIds.includes(rawId)) continue;
        const owned = await env.DB.prepare(`SELECT id FROM labels WHERE id = ? AND user_id = ?`).bind(rawId, user.id).first<{ id: string }>();
        if (owned) labelIds.push(rawId);
      }
    }
    if (actions.mark_read) isRead = 1;
    if (actions.star) isStarred = 1;
    if (actions.important) isImportant = 1;
    if (actions.archive && folder === 'inbox') {
      folder = 'archive';
      previousFolder = null;
    }
    if (actions.spam && folder !== 'trash') {
      if (folder !== 'spam') previousFolder = folder;
      folder = 'spam';
    }
    if (actions.trash && folder !== 'trash') {
      previousFolder = folder;
      folder = 'trash';
    }
    if (typeof actions.forward === 'string' && isValidEmail(actions.forward) && actions.forward.toLowerCase() !== message.from.email.toLowerCase()) {
      forwardTo = actions.forward.toLowerCase();
    }
  }
  if ((folder === 'spam' || folder === 'trash') && !previousFolder) previousFolder = 'inbox';

  const thread = existingThread || (await createThread(env, user.id, message.subject, message.snippet, category, now));
  const emailId = newId('eml');

  const originalTo: Address[] = message.to.length ? message.to : [{ name: user.display_name, email: mailbox.address }];
  let to: Address[] = originalTo;
  const cc: Address[] = message.cc;
  const bcc: Address[] = input.recipientKind === 'bcc' ? [{ name: '', email: mailbox.address }] : [];

  if (input.recipientKind !== 'bcc') {
    const alreadyVisible = [...originalTo, ...cc].some((a) => a.email.toLowerCase() === mailbox.address.toLowerCase());
    if (!alreadyVisible) {
      if (input.recipientKind === 'cc') cc.unshift({ name: '', email: mailbox.address });
      else to = [...originalTo, { name: '', email: mailbox.address }];
    }
  }

  const sizeBytes =
    message.rawSize > 0
      ? message.rawSize
      : new TextEncoder().encode(message.html).length + new TextEncoder().encode(message.text).length;

  const insertEmail = env.DB.prepare(
    `INSERT INTO emails (id, thread_id, user_id, mailbox_id, direction, folder, from_name, from_email, to_json, cc_json, bcc_json,
       reply_to_json, subject, body_html, body_text, snippet, category, is_read, is_starred, is_important, is_snoozed, snooze_until,
       previous_folder, scheduled_at, sent_at, received_at, created_at, updated_at, size_bytes, has_attachments, message_id, in_reply_to,
       references_json, is_draft, spam_score, auth_results, trashed_at, auto_forwarded)
     VALUES (?, ?, ?, ?, 'inbound', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, NULL, ?, NULL, NULL, ?, ?, ?, ?, 0, ?, ?, ?, 0, ?, ?, ?, ?)`,
  ).bind(
    emailId,
    thread.id,
    user.id,
    mailbox.id,
    folder,
    message.from.name,
    message.from.email,
    JSON.stringify(to),
    JSON.stringify(cc),
    JSON.stringify(bcc),
    JSON.stringify(message.replyTo),
    message.subject,
    message.html,
    message.text,
    message.snippet,
    category,
    isRead,
    isStarred,
    isImportant,
    previousFolder,
    now,
    now,
    now,
    sizeBytes,
    message.messageId,
    message.inReplyTo,
    JSON.stringify(message.references),
    spamScore,
    message.authResults,
    folder === 'trash' ? now : null,
    message.autoForwarded ? 1 : 0,
  );

  const statements: D1PreparedStatement[] = [insertEmail];

  for (const addr of to) {
    statements.push(
      env.DB.prepare(
        `INSERT INTO email_recipients (id, email_id, kind, name, address, user_id, delivery_status, created_at) VALUES (?, ?, 'to', ?, ?, NULL, 'delivered', ?)`,
      ).bind(newId('rcp'), emailId, addr.name || '', addr.email.toLowerCase(), now),
    );
  }
  for (const addr of cc) {
    statements.push(
      env.DB.prepare(
        `INSERT INTO email_recipients (id, email_id, kind, name, address, user_id, delivery_status, created_at) VALUES (?, ?, 'cc', ?, ?, NULL, 'delivered', ?)`,
      ).bind(newId('rcp'), emailId, addr.name || '', addr.email.toLowerCase(), now),
    );
  }
  for (const addr of bcc) {
    statements.push(
      env.DB.prepare(
        `INSERT INTO email_recipients (id, email_id, kind, name, address, user_id, delivery_status, created_at) VALUES (?, ?, 'bcc', ?, ?, ?, 'delivered', ?)`,
      ).bind(newId('rcp'), emailId, addr.name || '', addr.email.toLowerCase(), user.id, now),
    );
  }
  for (const labelId of labelIds) {
    statements.push(env.DB.prepare(`INSERT OR IGNORE INTO email_labels (email_id, label_id) VALUES (?, ?)`).bind(emailId, labelId));
  }
  if (existingThread) {
    statements.push(
      env.DB.prepare(
        `UPDATE email_threads SET snippet = ?, last_message_at = ?, message_count = message_count + 1, updated_at = ? WHERE id = ?`,
      ).bind(message.snippet.slice(0, 200), now, now, thread.id),
    );
  } else {
    statements.push(
      env.DB.prepare(`UPDATE email_threads SET snippet = ?, last_message_at = ?, message_count = 1, updated_at = ? WHERE id = ?`).bind(
        message.snippet.slice(0, 200),
        now,
        now,
        thread.id,
      ),
    );
  }
  await env.DB.batch(statements);

  // Attachments: metadata passed from local delivery, or bytes stored for external mail.
  const attachmentRows: AttachmentMeta[] = [];
  const maxBytes = Math.max(1, settings.max_attachment_mb) * 1024 * 1024;
  if (input.attachmentsMeta && input.attachmentsMeta.length > 0) {
    const uploaderId = input.originalSenderId || user.id;
    for (const meta of input.attachmentsMeta.slice(0, 50)) {
      const attId = newId('att');
      try {
        await env.DB.prepare(
          `INSERT INTO attachments (id, email_id, uploader_id, storage_key, filename, content_type, size_bytes, is_inline, content_id, scan_status, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
          .bind(
            attId,
            emailId,
            uploaderId,
            meta.storage_key,
            meta.filename,
            meta.content_type,
            meta.size_bytes,
            meta.is_inline ? 1 : 0,
            meta.content_id,
            meta.scan_status || 'not_scanned',
            now,
          )
          .run();
        attachmentRows.push({ ...meta, id: attId });
      } catch (err) {
        console.warn('attachment copy failed', err);
      }
    }
  } else if (message.attachments.length > 0) {
    for (const att of message.attachments.slice(0, 50)) {
      if (!att.data || att.data.byteLength === 0 || att.data.byteLength > maxBytes) continue;
      const attId = newId('att');
      const key = `attachments/${user.id}/${attId}`;
      const isInline = Boolean(att.contentId) && /^image\/(png|jpe?g|gif|webp)$/i.test(att.contentType);
      try {
        await putBlob(env, key, att.data, { contentType: att.contentType || 'application/octet-stream' });
        await env.DB.prepare(
          `INSERT INTO attachments (id, email_id, uploader_id, storage_key, filename, content_type, size_bytes, is_inline, content_id, scan_status, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'not_scanned', ?)`,
        )
          .bind(attId, emailId, user.id, key, att.filename, att.contentType, att.data.byteLength, isInline ? 1 : 0, isInline ? att.contentId : att.contentId, now)
          .run();
        attachmentRows.push({
          id: attId,
          storage_key: key,
          filename: att.filename,
          content_type: att.contentType,
          size_bytes: att.data.byteLength,
          is_inline: isInline,
          content_id: att.contentId,
          scan_status: 'not_scanned',
        });
      } catch (err) {
        console.warn('inbound attachment store failed', err);
      }
    }
  }

  let totalSize = sizeBytes;
  if (attachmentRows.length > 0) {
    totalSize += attachmentRows.reduce((sum, a) => sum + (a.size_bytes || 0), 0);
    await env.DB.prepare(`UPDATE emails SET has_attachments = 1, size_bytes = ? WHERE id = ?`).bind(totalSize, emailId).run();
  }

  const logStatus = folder === 'spam' ? 'spam' : folder === 'trash' ? 'filtered' : folder === 'archive' ? 'filtered' : 'received';
  const logDetail =
    folder === 'spam'
      ? blocked
        ? 'Blocked sender delivered to Spam'
        : 'Spam score routed message to Spam'
      : folder === 'trash'
        ? 'Delivered to Trash by filter'
        : folder === 'archive'
          ? 'Archived by filter'
          : folder === 'inbox'
            ? 'Delivered to Inbox'
            : `Delivered to ${folder}`;
  await insertEmailLog(env, {
    emailId,
    userId: user.id,
    direction: 'inbound',
    fromAddress: message.from.email,
    toAddress: mailbox.address,
    status: logStatus,
    detail: logDetail,
    sizeBytes: totalSize,
    provider: input.attachmentsMeta ? 'local' : 'inbound',
  });

  const selfCopy = message.from.email.toLowerCase() === mailbox.address.toLowerCase();
  if ((folder === 'inbox' || folder === 'archive') && !selfCopy) {
    const fromLabel = message.from.name || message.from.email;
    await addNotification(env, user.id, {
      type: 'mail',
      title: `New message from ${fromLabel}`,
      body: message.subject.slice(0, 160),
      link: `/mail/thread/${thread.id}`,
    });
  }

  if (folder !== 'trash') {
    await notifyUser(env, user.id, {
      type: 'mail:new',
      threadId: thread.id,
      emailId,
      folder,
      category,
      fromName: message.from.name || message.from.email,
      fromEmail: message.from.email,
      subject: message.subject.slice(0, 160),
      snippet: message.snippet.slice(0, 160),
      selfCopy,
    });
  }

  // Automatic forwarding and filter forwarding.
  const forwardTargets = new Set<string>();
  if (forwardTo) forwardTargets.add(forwardTo);
  if (!input.skipForwarding && folder !== 'spam' && folder !== 'trash' && !message.autoForwarded && !selfCopy) {
    try {
      const row = await env.DB.prepare(`SELECT value FROM user_settings WHERE user_id = ? AND key = 'forwarding'`)
        .bind(user.id)
        .first<{ value: string }>();
      const forwarding = parseJsonSafe<{ enabled?: boolean; email?: string }>(row?.value, {});
      if (forwarding.enabled && typeof forwarding.email === 'string' && isValidEmail(forwarding.email)) {
        forwardTargets.add(forwarding.email.toLowerCase());
      }
    } catch (err) {
      console.warn('forwarding lookup failed', err);
    }
  }
  if (input.forwarder) {
    for (const target of forwardTargets) {
      if (target === message.from.email.toLowerCase()) continue;
      try {
        const own = await env.DB.prepare(`SELECT 1 AS x FROM mailboxes WHERE user_id = ? AND address = ? COLLATE NOCASE`)
          .bind(user.id, target)
          .first<{ x: number }>();
        if (own) continue;
        await input.forwarder(env, {
          userId: user.id,
          forwardingEmail: target,
          subject: message.subject,
          html: message.html,
          text: message.text,
          fromName: message.from.name,
          fromEmail: message.from.email,
          to: [...to, ...cc],
          date: now,
          attachmentsMeta: attachmentRows,
        });
      } catch (err) {
        console.warn('forward copy failed', err);
      }
    }
  }

  return {
    emailId,
    threadId: thread.id,
    folder,
    category,
    snippet: message.snippet,
    created: !existingThread,
  };
}
