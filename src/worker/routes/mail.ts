import { Hono } from 'hono';
import { z } from 'zod';
import type { AppEnv, Bindings } from '../env';
import type { Address, AttachmentInfo, BulkActionResponse, MailFolder } from '../../shared/types';
import { domainOf, htmlToPlainText, isValidEmail, makeSnippet } from '../../shared/text';
import { newId, nowIso } from '../lib/crypto';
import { clampInt, fail, parseBody } from '../lib/http';
import { loadSettings } from '../lib/settings';
import { sanitizeRichHtml } from '../lib/sanitize';
import { getBlob, putBlob } from '../lib/storage';
import { notifyUser } from '../durable/MailboxRoom';
import { getMailCounts, getThreadDetail, listThreads } from '../mail/listing';
import {
  cleanupUnreferencedStorageKeys,
  collectStorageKeysForEmails,
  createThread,
  deleteEmailsPermanently,
  normalizeMessageId,
  parseAddressList,
  parseReferences,
  parseStringList,
  refreshThread,
  toAttachmentInfo,
} from '../mail/shared';
import {
  checkSendLimits,
  createOutboundMessage,
  maybeRunMaintenance,
  processDueScheduled,
} from '../mail/outbound';

export const mailRoutes = new Hono<AppEnv>();

// ---------------------------------------------------------------------------
// Schemas & helpers
// ---------------------------------------------------------------------------

const AddressSchema = z.object({
  name: z.string().max(120).nullish(),
  email: z.string().max(254),
});

const ComposeSchema = z.object({
  to: z.array(AddressSchema).max(200).optional(),
  cc: z.array(AddressSchema).max(200).optional(),
  bcc: z.array(AddressSchema).max(200).optional(),
  subject: z.string().max(2000).optional(),
  body_html: z.string().max(1_500_000).optional(),
  body_text: z.string().max(500_000).optional(),
  attachment_ids: z.array(z.string().min(1).max(100)).max(60).optional(),
  thread_id: z.string().max(100).nullish(),
  in_reply_to: z.string().max(500).nullish(),
  references: z.array(z.string().max(500)).max(40).optional(),
  reply_mode: z.enum(['new', 'reply', 'reply_all', 'forward']).optional(),
  scheduled_at: z.string().max(50).nullish(),
  from_mailbox_id: z.string().max(100).optional(),
  draft_id: z.string().max(100).nullish(),
});

const BulkSchema = z.object({
  thread_ids: z.array(z.string().max(100)).max(200).optional(),
  email_ids: z.array(z.string().max(100)).max(200).optional(),
  action: z.enum([
    'archive', 'trash', 'spam', 'not_spam', 'delete_forever', 'read', 'unread', 'star', 'unstar',
    'important', 'not_important', 'snooze', 'unsnooze', 'label', 'move',
  ]),
  label_ids: z.array(z.string().max(100)).max(50).optional(),
  label_mode: z.enum(['add', 'remove']).optional(),
  until: z.string().max(50).nullish(),
  folder: z.enum(['inbox', 'archive', 'spam', 'trash']).optional(),
});

function normalizeAddresses(list: { name?: string | null; email: string }[] | undefined, fieldLabel: string): Address[] {
  if (!list) return [];
  const out: Address[] = [];
  const seen = new Set<string>();
  for (const raw of list) {
    const email = String(raw.email || '').trim().toLowerCase();
    if (!isValidEmail(email)) {
      fail(400, `Enter a valid email address in ${fieldLabel}: ${raw.email || '(empty)'}`, 'invalid_recipient');
    }
    if (seen.has(email)) continue;
    seen.add(email);
    out.push({ name: String(raw.name || '').trim().slice(0, 120), email });
  }
  return out;
}

async function resolveComposeAddresses(
  env: Bindings,
  body: z.infer<typeof ComposeSchema>,
  mode: 'draft' | 'send',
): Promise<{ to: Address[]; cc: Address[]; bcc: Address[] }> {
  const settings = await loadSettings(env);
  const to = normalizeAddresses(body.to, 'To');
  const cc = normalizeAddresses(body.cc, 'Cc');
  const bcc = normalizeAddresses(body.bcc, 'Bcc');
  const unique = new Set([...to, ...cc, ...bcc].map((a) => a.email));
  if (unique.size > settings.max_recipients) {
    fail(400, `A message can have at most ${settings.max_recipients} recipients.`, 'too_many_recipients');
  }
  if (mode === 'send' && unique.size === 0) fail(400, 'Add at least one recipient.', 'no_recipients');
  return { to, cc, bcc };
}

function cleanSubjectInput(raw: string | undefined): string {
  return String(raw || '').replace(/[\r\n]+/g, ' ').trim().slice(0, 998);
}

// ---------------------------------------------------------------------------
// Lists, counts, thread detail
// ---------------------------------------------------------------------------

mailRoutes.get('/mail/counts', async (c) => {
  const user = c.get('user');
  await maybeRunMaintenance(c.env);
  const counts = await getMailCounts(c.env, user.id);
  return c.json(counts);
});

mailRoutes.get('/mail/messages', async (c) => {
  const user = c.get('user');
  await maybeRunMaintenance(c.env);
  const view = (c.req.query('folder') || c.req.query('view') || 'inbox').toLowerCase();
  const result = await listThreads(c.env, user.id, {
    view,
    category: c.req.query('category'),
    labelId: c.req.query('label_id'),
    q: c.req.query('q'),
    page: clampInt(c.req.query('page'), 1, 100_000, 1),
    limit: clampInt(c.req.query('limit'), 1, 100, 50),
    userEmail: user.email,
  });
  return c.json(result);
});

mailRoutes.get('/mail/threads/:id', async (c) => {
  const user = c.get('user');
  const detail = await getThreadDetail(c.env, user.id, c.req.param('id'));
  return c.json(detail);
});

// ---------------------------------------------------------------------------
// Bulk actions
// ---------------------------------------------------------------------------

interface TargetEmailRow {
  id: string;
  thread_id: string;
  direction: string;
  folder: MailFolder;
  previous_folder: string | null;
  is_snoozed: number;
  is_draft: number;
}

async function loadTargets(env: Bindings, userId: string, threadIds: string[], emailIds: string[]): Promise<TargetEmailRow[]> {
  // D1 allows at most 100 bound parameters per statement, so query in chunks.
  const found = new Map<string, TargetEmailRow>();
  const CHUNK = 40;
  const runChunk = async (column: 'thread_id' | 'id', ids: string[]) => {
    for (let i = 0; i < ids.length; i += CHUNK) {
      const part = ids.slice(i, i + CHUNK);
      const rows = await env.DB.prepare(
        `SELECT id, thread_id, direction, folder, previous_folder, is_snoozed, is_draft FROM emails WHERE user_id = ? AND ${column} IN (${part.map(() => '?').join(', ')})`,
      )
        .bind(userId, ...part)
        .all<TargetEmailRow>();
      for (const row of rows.results) found.set(row.id, row);
    }
  };
  await runChunk('thread_id', threadIds);
  await runChunk('id', emailIds);
  return Array.from(found.values());
}

mailRoutes.post('/mail/bulk', async (c) => {
  const user = c.get('user');
  const body = await parseBody(c, BulkSchema);
  const threadIds = Array.from(new Set((body.thread_ids || []).filter(Boolean)));
  const emailIds = Array.from(new Set((body.email_ids || []).filter(Boolean)));
  if (threadIds.length === 0 && emailIds.length === 0) fail(400, 'Select at least one conversation.', 'no_selection');

  const targets = await loadTargets(c.env, user.id, threadIds, emailIds);
  if (targets.length === 0) {
    return c.json<BulkActionResponse>({ ok: true, affected: 0, deleted: 0 });
  }

  const now = nowIso();
  const affectedThreads = new Set<string>(targets.map((t) => t.thread_id));
  let affected = 0;
  let deleted = 0;
  const action = body.action;

  const setFolderTrash = async (list: TargetEmailRow[]): Promise<void> => {
    const toDelete: string[] = [];
    for (const t of list) {
      if (t.folder === 'trash') {
        toDelete.push(t.id);
        continue;
      }
      const prev = ['inbox', 'archive', 'sent', 'draft', 'scheduled', 'spam'].includes(t.folder) ? t.folder : t.previous_folder || 'inbox';
      await c.env.DB.prepare(
        `UPDATE emails SET previous_folder = ?, folder = 'trash', is_snoozed = 0, snooze_until = NULL, trashed_at = ?, updated_at = ? WHERE id = ? AND user_id = ?`,
      )
        .bind(prev, now, now, t.id, user.id)
        .run();
      if (t.folder === 'draft') await c.env.DB.prepare(`DELETE FROM drafts WHERE email_id = ?`).bind(t.id).run();
      affected += 1;
    }
    if (toDelete.length > 0) {
      deleted += await deleteEmailsPermanently(c.env, toDelete);
      affected += toDelete.length;
    }
  };

  switch (action) {
    case 'archive': {
      for (const t of targets) {
        if (t.folder !== 'inbox') continue;
        const res = await c.env.DB.prepare(
          `UPDATE emails SET folder = 'archive', is_snoozed = 0, snooze_until = NULL, updated_at = ? WHERE id = ? AND user_id = ? AND folder = 'inbox'`,
        )
          .bind(now, t.id, user.id)
          .run();
        affected += Number(res.meta?.changes || 0);
      }
      break;
    }
    case 'trash': {
      await setFolderTrash(targets);
      break;
    }
    case 'delete_forever': {
      const invalid = targets.filter((t) => t.folder !== 'trash' && t.folder !== 'spam');
      if (invalid.length > 0) fail(400, 'Only messages in Trash or Spam can be deleted forever.', 'not_in_trash');
      const count = await deleteEmailsPermanently(c.env, targets.map((t) => t.id));
      deleted = count;
      affected = count;
      break;
    }
    case 'spam': {
      for (const t of targets) {
        if (t.direction !== 'inbound' || !['inbox', 'archive'].includes(t.folder)) continue;
        const res = await c.env.DB.prepare(
          `UPDATE emails SET folder = 'spam', previous_folder = ?, is_snoozed = 0, snooze_until = NULL, updated_at = ? WHERE id = ? AND user_id = ?`,
        )
          .bind(t.folder, now, t.id, user.id)
          .run();
        affected += Number(res.meta?.changes || 0);
      }
      break;
    }
    case 'not_spam': {
      for (const t of targets) {
        if (t.folder !== 'spam') continue;
        const res = await c.env.DB.prepare(
          `UPDATE emails SET folder = 'inbox', previous_folder = NULL, trashed_at = NULL, updated_at = ? WHERE id = ? AND user_id = ? AND folder = 'spam'`,
        )
          .bind(now, t.id, user.id)
          .run();
        affected += Number(res.meta?.changes || 0);
      }
      break;
    }
    case 'read':
    case 'unread': {
      const read = action === 'read' ? 1 : 0;
      for (const t of targets) {
        const res = await c.env.DB.prepare(`UPDATE emails SET is_read = ?, updated_at = ? WHERE id = ? AND user_id = ?`)
          .bind(read, now, t.id, user.id)
          .run();
        affected += Number(res.meta?.changes || 0);
      }
      break;
    }
    case 'star':
    case 'unstar': {
      const star = action === 'star' ? 1 : 0;
      for (const t of targets) {
        const res = await c.env.DB.prepare(`UPDATE emails SET is_starred = ?, updated_at = ? WHERE id = ? AND user_id = ?`)
          .bind(star, now, t.id, user.id)
          .run();
        affected += Number(res.meta?.changes || 0);
      }
      break;
    }
    case 'important':
    case 'not_important': {
      const imp = action === 'important' ? 1 : 0;
      for (const t of targets) {
        const res = await c.env.DB.prepare(`UPDATE emails SET is_important = ?, updated_at = ? WHERE id = ? AND user_id = ?`)
          .bind(imp, now, t.id, user.id)
          .run();
        affected += Number(res.meta?.changes || 0);
      }
      break;
    }
    case 'snooze': {
      if (!body.until) fail(400, 'Choose when this conversation should return.', 'snooze_time_required');
      const when = new Date(body.until);
      if (Number.isNaN(when.getTime())) fail(400, 'Choose a valid snooze date and time.', 'invalid_snooze_time');
      if (when.getTime() <= Date.now() + 5_000) fail(400, 'Snooze time must be in the future.', 'invalid_snooze_time');
      if (when.getTime() > Date.now() + 365 * 24 * 3600_000) fail(400, 'Snooze time is too far in the future.', 'invalid_snooze_time');
      const untilIso = when.toISOString();
      for (const t of targets) {
        if (!['inbox', 'archive'].includes(t.folder)) continue;
        const res = await c.env.DB.prepare(
          `UPDATE emails SET folder = 'inbox', previous_folder = NULL, is_snoozed = 1, snooze_until = ?, updated_at = ? WHERE id = ? AND user_id = ?`,
        )
          .bind(untilIso, now, t.id, user.id)
          .run();
        affected += Number(res.meta?.changes || 0);
      }
      break;
    }
    case 'unsnooze': {
      for (const t of targets) {
        if (!t.is_snoozed) continue;
        const res = await c.env.DB.prepare(`UPDATE emails SET is_snoozed = 0, snooze_until = NULL, updated_at = ? WHERE id = ? AND user_id = ?`)
          .bind(now, t.id, user.id)
          .run();
        affected += Number(res.meta?.changes || 0);
      }
      break;
    }
    case 'label': {
      const requested = Array.from(new Set(body.label_ids || []));
      if (requested.length === 0) fail(400, 'Choose at least one label.', 'no_labels');
      const owned = await c.env.DB.prepare(
        `SELECT id FROM labels WHERE user_id = ? AND id IN (${requested.map(() => '?').join(', ')})`,
      )
        .bind(user.id, ...requested)
        .all<{ id: string }>();
      const labelIds = owned.results.map((r) => r.id);
      if (labelIds.length === 0) fail(400, 'The selected labels could not be found.', 'labels_not_found');
      const mode = body.label_mode || 'add';
      for (const t of targets) {
        for (const labelId of labelIds) {
          if (mode === 'remove') {
            await c.env.DB.prepare(`DELETE FROM email_labels WHERE email_id = ? AND label_id = ?`).bind(t.id, labelId).run();
          } else {
            await c.env.DB.prepare(`INSERT OR IGNORE INTO email_labels (email_id, label_id) VALUES (?, ?)`).bind(t.id, labelId).run();
          }
        }
        affected += 1;
      }
      break;
    }
    case 'move': {
      if (!body.folder) fail(400, 'Choose a destination folder.', 'move_folder_required');
      if (body.folder === 'trash') {
        await setFolderTrash(targets);
      } else if (body.folder === 'spam') {
        for (const t of targets) {
          if (t.direction !== 'inbound' || t.folder === 'spam' || t.folder === 'trash') continue;
          const res = await c.env.DB.prepare(
            `UPDATE emails SET folder = 'spam', previous_folder = ?, is_snoozed = 0, snooze_until = NULL, updated_at = ? WHERE id = ? AND user_id = ?`,
          )
            .bind(t.folder, now, t.id, user.id)
            .run();
          affected += Number(res.meta?.changes || 0);
        }
      } else if (body.folder === 'archive') {
        for (const t of targets) {
          if (t.folder !== 'inbox') continue;
          const res = await c.env.DB.prepare(`UPDATE emails SET folder = 'archive', is_snoozed = 0, snooze_until = NULL, updated_at = ? WHERE id = ? AND user_id = ?`)
            .bind(now, t.id, user.id)
            .run();
          affected += Number(res.meta?.changes || 0);
        }
      } else {
        for (const t of targets) {
          if (!['archive', 'spam', 'trash'].includes(t.folder)) continue;
          const res = await c.env.DB.prepare(
            `UPDATE emails SET folder = 'inbox', previous_folder = NULL, trashed_at = NULL, is_snoozed = 0, snooze_until = NULL, updated_at = ? WHERE id = ? AND user_id = ?`,
          )
            .bind(now, t.id, user.id)
            .run();
          affected += Number(res.meta?.changes || 0);
        }
      }
      break;
    }
    default:
      fail(400, 'Unknown action.', 'unknown_action');
  }

  for (const threadId of affectedThreads) {
    await refreshThread(c.env, threadId);
  }
  if (affectedThreads.size > 0) {
    await notifyUser(c.env, user.id, { type: 'mail:updated', action, folders: [...affectedThreads].slice(0, 5) });
  }
  return c.json<BulkActionResponse>({ ok: true, affected, deleted });
});

mailRoutes.post('/mail/empty-trash', async (c) => {
  const user = c.get('user');
  const rows = await c.env.DB.prepare(`SELECT id, thread_id FROM emails WHERE user_id = ? AND folder = 'trash' LIMIT 1000`).bind(user.id).all<{ id: string; thread_id: string }>();
  if (rows.results.length === 0) return c.json({ ok: true, deleted: 0 });
  const deleted = await deleteEmailsPermanently(c.env, rows.results.map((r) => r.id));
  for (const threadId of new Set(rows.results.map((r) => r.thread_id))) await refreshThread(c.env, threadId);
  await notifyUser(c.env, user.id, { type: 'mail:updated', action: 'empty_trash' });
  return c.json({ ok: true, deleted });
});

// ---------------------------------------------------------------------------
// Sending
// ---------------------------------------------------------------------------

mailRoutes.post('/mail/send', async (c) => {
  const user = c.get('user');
  const body = await parseBody(c, ComposeSchema);
  const settings = await loadSettings(c.env);
  const { to, cc, bcc } = await resolveComposeAddresses(c.env, body, 'send');
  const recipientCount = new Set([...to, ...cc, ...bcc].map((a) => a.email)).size;
  const checked = await checkSendLimits(c.env, user.id, body.from_mailbox_id || null, settings, recipientCount);
  const result = await createOutboundMessage(c.env, {
    userId: user.id,
    mailboxId: checked.mailbox.id,
    to,
    cc,
    bcc,
    subject: body.subject || '',
    html: body.body_html || '',
    text: body.body_text || '',
    attachmentIds: body.attachment_ids || [],
    draftId: body.draft_id || null,
    threadId: body.thread_id || null,
    inReplyTo: body.in_reply_to || null,
    references: body.references || [],
    replyMode: body.reply_mode || 'new',
    scheduledAt: body.scheduled_at || null,
  });
  return c.json(result, 201);
});

// ---------------------------------------------------------------------------
// Drafts
// ---------------------------------------------------------------------------

interface DraftEmailRow {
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
  category: string;
  in_reply_to: string | null;
  references_json: string;
  updated_at: string;
  created_at: string;
  size_bytes: number;
}

interface DraftMirrorRow {
  id: string;
  thread_id: string | null;
  to_json: string;
  cc_json: string;
  bcc_json: string;
  subject: string;
  body_html: string;
  body_text: string;
  attachment_ids: string;
  in_reply_to: string | null;
  references_json: string;
  reply_mode: string;
}

async function setDraftAttachments(env: Bindings, userId: string, emailId: string, attachmentIds: string[]): Promise<{ count: number; size: number }> {
  // Unlink everything currently on the draft, then link the selected owned uploads.
  await env.DB.prepare(`UPDATE attachments SET email_id = NULL WHERE email_id = ? AND uploader_id = ?`).bind(emailId, userId).run();
  const unique = Array.from(new Set(attachmentIds.filter((id) => typeof id === 'string' && id.length > 0))).slice(0, 60);
  if (unique.length > 0) {
    await env.DB.prepare(
      `UPDATE attachments SET email_id = ? WHERE uploader_id = ? AND email_id IS NULL AND id IN (${unique.map(() => '?').join(', ')})`,
    )
      .bind(emailId, userId, ...unique)
      .run();
  }
  const row = await env.DB.prepare(`SELECT COUNT(*) AS n, COALESCE(SUM(size_bytes), 0) AS s FROM attachments WHERE email_id = ?`)
    .bind(emailId)
    .first<{ n: number; s: number }>();
  return { count: Number(row?.n || 0), size: Number(row?.s || 0) };
}

async function upsertDraftMirror(
  env: Bindings,
  input: {
    emailId: string;
    userId: string;
    threadId: string;
    to: Address[];
    cc: Address[];
    bcc: Address[];
    subject: string;
    html: string;
    text: string;
    attachmentIds: string[];
    inReplyTo: string | null;
    references: string[];
    replyMode: string;
    now: string;
  },
): Promise<void> {
  await env.DB.prepare(
    `INSERT INTO drafts (id, user_id, email_id, thread_id, to_json, cc_json, bcc_json, subject, body_html, body_text, attachment_ids, in_reply_to, references_json, reply_mode, scheduled_at, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)
     ON CONFLICT(email_id) DO UPDATE SET thread_id = excluded.thread_id, to_json = excluded.to_json, cc_json = excluded.cc_json, bcc_json = excluded.bcc_json,
       subject = excluded.subject, body_html = excluded.body_html, body_text = excluded.body_text, attachment_ids = excluded.attachment_ids,
       in_reply_to = excluded.in_reply_to, references_json = excluded.references_json, reply_mode = excluded.reply_mode, updated_at = excluded.updated_at`,
  )
    .bind(
      input.emailId,
      input.userId,
      input.emailId,
      input.threadId,
      JSON.stringify(input.to),
      JSON.stringify(input.cc),
      JSON.stringify(input.bcc),
      input.subject,
      input.html,
      input.text,
      JSON.stringify(input.attachmentIds),
      input.inReplyTo,
      JSON.stringify(input.references),
      input.replyMode,
      input.now,
      input.now,
    )
    .run();
}

mailRoutes.post('/mail/drafts', async (c) => {
  const user = c.get('user');
  const body = await parseBody(c, ComposeSchema);
  const settings = await loadSettings(c.env);
  const { to, cc, bcc } = await resolveComposeAddresses(c.env, body, 'draft');
  const now = nowIso();
  const mode = body.reply_mode || 'new';
  const subject = cleanSubjectInput(body.subject);
  const html = sanitizeRichHtml(body.body_html || '');
  const text = (body.body_text?.trim() ? body.body_text : htmlToPlainText(html)).slice(0, 500_000);
  const snippet = makeSnippet(text || html, 200) || '(No content)';

  const mailbox = body.from_mailbox_id
    ? await c.env.DB.prepare(`SELECT id, address FROM mailboxes WHERE id = ? AND user_id = ?`).bind(body.from_mailbox_id, user.id).first<{ id: string; address: string }>()
    : await c.env.DB.prepare(`SELECT id, address FROM mailboxes WHERE user_id = ? ORDER BY is_primary DESC LIMIT 1`).bind(user.id).first<{ id: string; address: string }>();
  if (!mailbox) fail(403, 'No mailbox is available for drafts.', 'no_mailbox');

  // Resolve thread & reply headers.
  let thread: { id: string; category: string } | null = null;
  if (body.thread_id && mode !== 'forward') {
    thread = await c.env.DB.prepare(`SELECT id, category FROM email_threads WHERE id = ? AND user_id = ?`).bind(body.thread_id, user.id).first<{ id: string; category: string }>();
  }
  const existingThread = thread;
  if (!thread) {
    const created = await createThread(c.env, user.id, subject || '(no subject)', snippet, 'primary', now);
    thread = { id: created.id, category: 'primary' };
  }
  let inReplyTo: string | null = null;
  let references: string[] = [];
  if (mode !== 'forward' && existingThread) {
    const parent = await c.env.DB.prepare(
      `SELECT message_id, references_json FROM emails WHERE thread_id = ? AND user_id = ? AND message_id IS NOT NULL
       ORDER BY COALESCE(sent_at, received_at, updated_at, created_at) DESC LIMIT 1`,
    )
      .bind(thread.id, user.id)
      .first<{ message_id: string; references_json: string }>();
    inReplyTo = normalizeMessageId(body.in_reply_to) || normalizeMessageId(parent?.message_id) || null;
    const rawRefs = [...parseReferences(parent?.references_json), ...(body.references || [])];
    if (parent?.message_id) rawRefs.push(parent.message_id);
    references = parseReferences(rawRefs, inReplyTo || undefined);
  } else if (mode !== 'forward') {
    inReplyTo = normalizeMessageId(body.in_reply_to) || null;
    references = parseReferences(body.references || [], inReplyTo || undefined);
  }

  const emailId = newId('eml');
  const attachmentIds = (body.attachment_ids || []).slice(0, 60);
  const baseSize = new TextEncoder().encode(html).length + new TextEncoder().encode(text).length;

  await c.env.DB.prepare(
    `INSERT INTO emails (id, thread_id, user_id, mailbox_id, direction, folder, from_name, from_email, to_json, cc_json, bcc_json, reply_to_json,
       subject, body_html, body_text, snippet, category, is_read, is_starred, is_important, is_snoozed, snooze_until, previous_folder, scheduled_at,
       sent_at, received_at, created_at, updated_at, size_bytes, has_attachments, message_id, in_reply_to, references_json, is_draft, spam_score, auth_results, trashed_at)
     VALUES (?, ?, ?, ?, 'outbound', 'draft', ?, ?, ?, ?, ?, '[]', ?, ?, ?, ?, ?, 1, 0, 0, 0, NULL, NULL, NULL, NULL, NULL, ?, ?, ?, 0, NULL, ?, ?, 1, 0, '', NULL)`,
  )
    .bind(
      emailId,
      thread.id,
      user.id,
      mailbox.id,
      user.display_name,
      mailbox.address,
      JSON.stringify(to),
      JSON.stringify(cc),
      JSON.stringify(bcc),
      subject,
      html,
      text,
      snippet,
      existingThread?.category || 'primary',
      now,
      now,
      baseSize,
      inReplyTo,
      JSON.stringify(references),
    )
    .run();

  const att = await setDraftAttachments(c.env, user.id, emailId, attachmentIds);
  if (att.count > 0) {
    await c.env.DB.prepare(`UPDATE emails SET has_attachments = 1, size_bytes = ? WHERE id = ?`).bind(baseSize + att.size, emailId).run();
  }
  await upsertDraftMirror(c.env, {
    emailId,
    userId: user.id,
    threadId: thread.id,
    to,
    cc,
    bcc,
    subject,
    html,
    text,
    attachmentIds,
    inReplyTo,
    references,
    replyMode: mode,
    now,
  });
  await refreshThread(c.env, thread.id, subject || '(no subject)');
  void settings;
  return c.json({ draft_id: emailId, thread_id: thread.id, updated_at: now }, 201);
});

mailRoutes.patch('/mail/drafts/:id', async (c) => {
  const user = c.get('user');
  const id = c.req.param('id');
  const body = await parseBody(c, ComposeSchema);
  const existing = await c.env.DB.prepare(
    `SELECT id, thread_id, user_id, mailbox_id, from_name, from_email, to_json, cc_json, bcc_json, subject, body_html, body_text, snippet, category,
            in_reply_to, references_json, updated_at, created_at, size_bytes
     FROM emails WHERE id = ? AND user_id = ? AND folder = 'draft' AND is_draft = 1`,
  )
    .bind(id, user.id)
    .first<DraftEmailRow>();
  if (!existing) fail(404, 'Draft not found.', 'draft_not_found');
  const mirror = await c.env.DB.prepare(
    `SELECT id, thread_id, to_json, cc_json, bcc_json, subject, body_html, body_text, attachment_ids, in_reply_to, references_json, reply_mode FROM drafts WHERE email_id = ?`,
  )
    .bind(id)
    .first<DraftMirrorRow>();

  const to = body.to !== undefined ? normalizeAddresses(body.to, 'To') : parseAddressList(existing.to_json);
  const cc = body.cc !== undefined ? normalizeAddresses(body.cc, 'Cc') : parseAddressList(existing.cc_json);
  const bcc = body.bcc !== undefined ? normalizeAddresses(body.bcc, 'Bcc') : parseAddressList(existing.bcc_json);
  const settings = await loadSettings(c.env);
  const unique = new Set([...to, ...cc, ...bcc].map((a) => a.email));
  if (unique.size > settings.max_recipients) fail(400, `A message can have at most ${settings.max_recipients} recipients.`, 'too_many_recipients');

  const subject = body.subject !== undefined ? cleanSubjectInput(body.subject) : existing.subject;
  const html = body.body_html !== undefined ? sanitizeRichHtml(body.body_html) : existing.body_html;
  const text = (body.body_text?.trim() ? body.body_text : htmlToPlainText(html)).slice(0, 500_000);
  const snippet = makeSnippet(text || html, 200) || '(No content)';
  const attachmentIds = body.attachment_ids !== undefined ? body.attachment_ids.slice(0, 60) : parseStringList(mirror?.attachment_ids);
  const now = nowIso();
  const baseSize = new TextEncoder().encode(html).length + new TextEncoder().encode(text).length;

  await c.env.DB.prepare(
    `UPDATE emails SET to_json = ?, cc_json = ?, bcc_json = ?, subject = ?, body_html = ?, body_text = ?, snippet = ?, updated_at = ?, size_bytes = ? WHERE id = ? AND user_id = ?`,
  )
    .bind(JSON.stringify(to), JSON.stringify(cc), JSON.stringify(bcc), subject, html, text, snippet, now, baseSize, id, user.id)
    .run();
  const att = await setDraftAttachments(c.env, user.id, id, attachmentIds);
  await c.env.DB.prepare(`UPDATE emails SET has_attachments = ?, size_bytes = ? WHERE id = ? AND user_id = ?`)
    .bind(att.count > 0 ? 1 : 0, baseSize + att.size, id, user.id)
    .run();
  await upsertDraftMirror(c.env, {
    emailId: id,
    userId: user.id,
    threadId: existing.thread_id,
    to,
    cc,
    bcc,
    subject,
    html,
    text,
    attachmentIds,
    inReplyTo: existing.in_reply_to,
    references: parseStringList(existing.references_json),
    replyMode: mirror?.reply_mode || 'new',
    now,
  });
  await refreshThread(c.env, existing.thread_id, subject || '(no subject)');
  return c.json({ draft_id: id, thread_id: existing.thread_id, updated_at: now });
});

mailRoutes.get('/mail/drafts/:id', async (c) => {
  const user = c.get('user');
  const id = c.req.param('id');
  const existing = await c.env.DB.prepare(
    `SELECT id, thread_id, user_id, mailbox_id, from_name, from_email, to_json, cc_json, bcc_json, subject, body_html, body_text, snippet, category,
            in_reply_to, references_json, updated_at, created_at, size_bytes
     FROM emails WHERE id = ? AND user_id = ? AND folder = 'draft' AND is_draft = 1`,
  )
    .bind(id, user.id)
    .first<DraftEmailRow>();
  if (!existing) fail(404, 'Draft not found.', 'draft_not_found');
  const mirror = await c.env.DB.prepare(
    `SELECT id, thread_id, to_json, cc_json, bcc_json, subject, body_html, body_text, attachment_ids, in_reply_to, references_json, reply_mode FROM drafts WHERE email_id = ?`,
  )
    .bind(id)
    .first<DraftMirrorRow>();
  const attRows = await c.env.DB.prepare(
    `SELECT id, email_id, filename, content_type, size_bytes, is_inline, content_id, scan_status FROM attachments WHERE email_id = ? ORDER BY is_inline ASC, created_at ASC`,
  )
    .bind(id)
    .all<AttachmentInfo & { is_inline: number | boolean }>();
  const attachments = attRows.results.map(toAttachmentInfo);
  return c.json({
    draft: {
      id: existing.id,
      thread_id: existing.thread_id,
      from_mailbox_id: existing.mailbox_id,
      to: parseAddressList(existing.to_json),
      cc: parseAddressList(existing.cc_json),
      bcc: parseAddressList(existing.bcc_json),
      subject: existing.subject || '',
      body_html: existing.body_html || '',
      body_text: existing.body_text || '',
      attachment_ids: attachments.map((a) => a.id),
      attachments,
      in_reply_to: existing.in_reply_to,
      references: parseStringList(existing.references_json),
      reply_mode: mirror?.reply_mode || 'new',
      scheduled_at: null,
      updated_at: existing.updated_at,
    },
  });
});

mailRoutes.delete('/mail/drafts/:id', async (c) => {
  const user = c.get('user');
  const id = c.req.param('id');
  const existing = await c.env.DB.prepare(`SELECT id, thread_id FROM emails WHERE id = ? AND user_id = ? AND folder = 'draft' AND is_draft = 1`)
    .bind(id, user.id)
    .first<{ id: string; thread_id: string }>();
  if (!existing) fail(404, 'Draft not found.', 'draft_not_found');
  const keys = await collectStorageKeysForEmails(c.env, [id]);
  await c.env.DB.prepare(`DELETE FROM emails WHERE id = ? AND user_id = ?`).bind(id, user.id).run();
  await cleanupUnreferencedStorageKeys(c.env, keys);
  await refreshThread(c.env, existing.thread_id);
  await notifyUser(c.env, user.id, { type: 'mail:updated', folder: 'drafts' });
  return c.json({ ok: true });
});

// ---------------------------------------------------------------------------
// Attachment upload & secure download
// ---------------------------------------------------------------------------

const BLOCKED_EXTENSIONS = new Set([
  'exe', 'bat', 'cmd', 'com', 'scr', 'pif', 'msi', 'msp', 'vbs', 'vbe', 'js', 'jse', 'mjs', 'cjs', 'ws', 'wsf', 'wsh',
  'ps1', 'psm1', 'jar', 'dll', 'sys', 'lnk', 'hta', 'cpl', 'reg', 'sh', 'bash', 'apk', 'app', 'html', 'htm', 'xhtml',
  'xht', 'svg', 'svgz', 'swf', 'url', 'scf', 'inf', 'gadget',
]);
const BLOCKED_MIME = new Set([
  'application/x-msdownload', 'application/x-msdos-program', 'application/x-executable', 'application/x-sh',
  'application/x-shockwave-flash', 'application/java-archive', 'application/x-httpd-php', 'text/html',
  'application/xhtml+xml', 'image/svg+xml', 'application/javascript', 'text/javascript', 'application/x-ms-installer',
]);
const INLINE_IMAGE_MIME = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);
const MIME_BY_EXT: Record<string, string> = {
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp',
  pdf: 'application/pdf', txt: 'text/plain', csv: 'text/csv', md: 'text/markdown', json: 'application/json',
  zip: 'application/zip', doc: 'application/msword', docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xls: 'application/vnd.ms-excel', xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  ppt: 'application/vnd.ms-powerpoint', pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  mp3: 'audio/mpeg', wav: 'audio/wav', mp4: 'video/mp4', mov: 'video/quicktime', ics: 'text/calendar',
};

function extensionOf(name: string): string {
  const idx = name.lastIndexOf('.');
  return idx >= 0 ? name.slice(idx + 1).toLowerCase() : '';
}

function sanitizeFilename(raw: string): string {
  const base = String(raw || 'attachment').split(/[\\/]/).pop() || 'attachment';
  const cleaned = base.replace(/[\u0000-\u001f\u007f<>:"|?*]/g, '_').replace(/\s+/g, ' ').trim();
  return (cleaned || 'attachment').slice(0, 180);
}

function resolveContentType(filename: string, provided: string): string {
  const ext = extensionOf(filename);
  const mapped = MIME_BY_EXT[ext];
  if (mapped) return mapped;
  const clean = (provided || '').split(';')[0].trim().toLowerCase();
  if (clean && /^[a-z0-9.+-]+\/[a-z0-9.+-]+$/.test(clean) && !BLOCKED_MIME.has(clean)) return clean;
  return 'application/octet-stream';
}

async function currentStorageUsed(env: Bindings, userId: string): Promise<number> {
  const row = await env.DB.prepare(
    `SELECT COALESCE(SUM(size_bytes), 0) AS used FROM attachments WHERE uploader_id = ? OR email_id IN (SELECT id FROM emails WHERE user_id = ?)`,
  )
    .bind(userId, userId)
    .first<{ used: number }>();
  return Number(row?.used || 0);
}

type ScanResult = { clean: boolean; status: 'clean' | 'infected' | 'error'; detail: string };

async function scanAttachment(env: Bindings, bytes: Uint8Array, filename: string, contentType: string): Promise<ScanResult> {
  if (!env.MALWARE_SCAN_URL) return { clean: true, status: 'clean', detail: 'not_scanned' };
  try {
    const form = new FormData();
    form.append('file', new File([new Uint8Array(bytes)], filename, { type: contentType }));
    const headers: Record<string, string> = {};
    if (env.MALWARE_SCAN_KEY) headers.Authorization = `Bearer ${env.MALWARE_SCAN_KEY}`;
    const res = await fetch(env.MALWARE_SCAN_URL, { method: 'POST', headers, body: form });
    if (!res.ok) return { clean: false, status: 'error', detail: `Scanner returned HTTP ${res.status}` };
    const data = (await res.json().catch(() => null)) as { clean?: boolean; status?: string; detail?: string; message?: string } | null;
    if (!data) return { clean: false, status: 'error', detail: 'Scanner returned an invalid response' };
    if (data.clean === false || data.status === 'infected' || data.status === 'malicious') {
      return { clean: false, status: 'infected', detail: data.detail || data.message || 'File flagged as malicious' };
    }
    if (data.clean === true || data.status === 'clean' || data.status === 'ok') {
      return { clean: true, status: 'clean', detail: 'clean' };
    }
    return { clean: false, status: 'error', detail: data.detail || 'Scanner did not confirm the file is clean' };
  } catch (err) {
    return { clean: false, status: 'error', detail: `Scanner network error: ${String((err as Error)?.message || err)}` };
  }
}

mailRoutes.post('/mail/attachments', async (c) => {
  const user = c.get('user');
  const settings = await loadSettings(c.env);
  let form: FormData;
  try {
    form = await c.req.formData();
  } catch {
    fail(400, 'Upload an attachment using multipart form data.', 'invalid_upload');
  }
  const file = form.get('file');
  if (!file || typeof file === 'string') fail(400, 'Choose a file to attach.', 'file_required');
  const upload = file as File;
  const inline = form.get('inline') === '1' || form.get('inline') === 'true';
  const maxBytes = Math.max(1, settings.max_attachment_mb) * 1024 * 1024;
  const bytes = new Uint8Array(await upload.arrayBuffer());
  if (bytes.byteLength === 0) fail(400, 'The file is empty.', 'empty_file');
  if (bytes.byteLength > maxBytes) {
    fail(413, `Attachments can be up to ${settings.max_attachment_mb} MB each.`, 'file_too_large');
  }
  const filename = sanitizeFilename(upload.name || 'attachment');
  const ext = extensionOf(filename);
  const rawType = (upload.type || '').toLowerCase();
  if (BLOCKED_EXTENSIONS.has(ext)) fail(400, 'This file type is not allowed for security reasons.', 'blocked_file_type');
  if (rawType && BLOCKED_MIME.has(rawType.split(';')[0].trim())) {
    fail(400, 'This file type is not allowed for security reasons.', 'blocked_file_type');
  }
  const contentType = resolveContentType(filename, upload.type || '');
  if (inline) {
    if (!INLINE_IMAGE_MIME.has(contentType)) {
      fail(400, 'Inline images must be PNG, JPEG, GIF, or WebP.', 'invalid_inline_image');
    }
    if (bytes.byteLength > 5 * 1024 * 1024) fail(413, 'Inline images can be up to 5 MB each.', 'inline_too_large');
  }

  const quotaBytes = Math.max(0, Number(user.storage_quota_mb || 0)) * 1024 * 1024;
  const used = await currentStorageUsed(c.env, user.id);
  if (quotaBytes > 0 && used + bytes.byteLength > quotaBytes) {
    fail(413, 'Storage quota exceeded. Remove some attachments or ask an administrator to raise your quota.', 'quota_exceeded');
  }

  const scan = await scanAttachment(c.env, bytes, filename, contentType);
  if (scan.status === 'infected') {
    fail(422, 'This file was blocked by malware scanning.', 'malware_detected');
  }
  if (scan.status === 'error') {
    fail(502, 'Attachment scanning is unavailable right now. Try again shortly.', 'scan_unavailable');
  }

  const id = newId('att');
  const key = `attachments/${user.id}/${id}`;
  await putBlob(c.env, key, bytes, { contentType });
  const contentId = inline ? `${newId('img')}@aeromail.local` : null;
  const now = nowIso();
  const scanStatus = c.env.MALWARE_SCAN_URL ? 'clean' : 'not_scanned';
  await c.env.DB.prepare(
    `INSERT INTO attachments (id, email_id, uploader_id, storage_key, filename, content_type, size_bytes, is_inline, content_id, scan_status, created_at)
     VALUES (?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  )
    .bind(id, user.id, key, filename, contentType, bytes.byteLength, inline ? 1 : 0, contentId, scanStatus, now)
    .run();

  const attachment: AttachmentInfo = {
    id,
    email_id: null,
    filename,
    content_type: contentType,
    size_bytes: bytes.byteLength,
    is_inline: inline,
    content_id: contentId,
    scan_status: scanStatus,
  };
  return c.json({ attachment }, 201);
});

function contentDisposition(kind: 'inline' | 'attachment', filename: string): string {
  const ascii = filename.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_');
  return `${kind}; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(filename)}`;
}

mailRoutes.get('/attachments/:id', async (c) => {
  const user = c.get('user');
  const id = c.req.param('id');
  const row = await c.env.DB.prepare(
    `SELECT a.id, a.email_id, a.uploader_id, a.storage_key, a.filename, a.content_type, a.size_bytes, a.is_inline, a.content_id, a.scan_status, e.user_id AS email_owner
     FROM attachments a LEFT JOIN emails e ON e.id = a.email_id WHERE a.id = ?`,
  )
    .bind(id)
    .first<{
      id: string; email_id: string | null; uploader_id: string; storage_key: string; filename: string; content_type: string; size_bytes: number;
      is_inline: number; content_id: string | null; scan_status: string; email_owner: string | null;
    }>();
  if (!row) fail(404, 'Attachment not found.', 'not_found');
  if (row.uploader_id !== user.id && row.email_owner !== user.id) {
    fail(404, 'Attachment not found.', 'not_found');
  }
  const blob = await getBlob(c.env, row.storage_key);
  if (!blob) fail(404, 'Attachment file is no longer available.', 'not_found');

  const safeInline = Boolean(row.is_inline) && INLINE_IMAGE_MIME.has(row.content_type) && c.req.query('download') !== '1';
  const headers = new Headers();
  headers.set('Content-Type', safeInline ? row.content_type : 'application/octet-stream');
  headers.set('Content-Disposition', contentDisposition(safeInline ? 'inline' : 'attachment', row.filename));
  headers.set('X-Content-Type-Options', 'nosniff');
  headers.set('Content-Security-Policy', "default-src 'none'; sandbox");
  headers.set('Cache-Control', 'private, max-age=3600');
  headers.set('Content-Length', String(blob.data.byteLength));
  return new Response(blob.data as unknown as BodyInit, { status: 200, headers });
});

// Re-export a helper used by the queue/scheduler for admin-triggered dispatches.
export async function dispatchDueScheduledNow(env: Bindings): Promise<number> {
  return processDueScheduled(env);
}

void domainOf;
