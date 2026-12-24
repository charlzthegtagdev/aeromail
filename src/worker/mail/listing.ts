import type { Bindings } from '../env';
import type {
  Address,
  AttachmentInfo,
  EmailFull,
  Label,
  MailCounts,
  MailFolder,
  ThreadDetail,
  ThreadListResponse,
  ThreadRow,
} from '../../shared/types';
import { clampInt, fail } from '../lib/http';
import { buildSearchFilter, isMeaningfulSearch } from './search';
import { parseAddressList, parseStringList, toAttachmentInfo } from './shared';

const SORT_DATE_SQL = `COALESCE(e.sent_at, e.received_at, e.scheduled_at, e.updated_at, e.created_at)`;

interface ListEmailRow {
  id: string;
  thread_id: string;
  direction: string;
  folder: MailFolder;
  from_name: string;
  from_email: string;
  to_json: string;
  cc_json: string;
  subject: string;
  snippet: string;
  category: string;
  is_read: number;
  is_starred: number;
  is_important: number;
  is_snoozed: number;
  snooze_until: string | null;
  scheduled_at: string | null;
  sent_at: string | null;
  received_at: string | null;
  created_at: string;
  updated_at: string;
  has_attachments: number;
  is_draft: number;
  sort_at: string;
}

const ALLOWED_CATEGORIES = ['primary', 'promotions', 'social', 'updates', 'forums'];
const ALLOWED_VIEWS = ['inbox', 'starred', 'snoozed', 'sent', 'drafts', 'important', 'scheduled', 'all', 'spam', 'trash', 'label', 'search', 'archive'];

export interface ListParams {
  view: string;
  category?: string;
  labelId?: string;
  q?: string;
  page?: number;
  limit?: number;
  userEmail: string;
}

export async function getMailCounts(env: Bindings, userId: string): Promise<MailCounts> {
  const now = new Date().toISOString();
  const activeSnooze = `(is_snoozed = 0 OR snooze_until IS NULL OR snooze_until <= ?)`;
  const notHidden = `folder NOT IN ('trash', 'spam', 'draft', 'scheduled')`;

  const [agg, catRows, labelRows, unreadRows] = await Promise.all([
    env.DB.prepare(
      `SELECT
         SUM(CASE WHEN folder = 'inbox' AND ${activeSnooze} THEN 1 ELSE 0 END) AS inbox_total,
         SUM(CASE WHEN folder = 'spam' THEN 1 ELSE 0 END) AS spam_total,
         SUM(CASE WHEN is_starred = 1 AND ${notHidden} THEN 1 ELSE 0 END) AS starred_total,
         SUM(CASE WHEN is_snoozed = 1 AND snooze_until IS NOT NULL AND snooze_until > ? AND folder NOT IN ('trash', 'spam') THEN 1 ELSE 0 END) AS snoozed_total,
         SUM(CASE WHEN folder = 'sent' THEN 1 ELSE 0 END) AS sent_total,
         SUM(CASE WHEN folder = 'draft' THEN 1 ELSE 0 END) AS drafts_total,
         SUM(CASE WHEN is_important = 1 AND ${notHidden} THEN 1 ELSE 0 END) AS important_total,
         SUM(CASE WHEN folder = 'scheduled' THEN 1 ELSE 0 END) AS scheduled_total,
         SUM(CASE WHEN ${notHidden} THEN 1 ELSE 0 END) AS all_total,
         SUM(CASE WHEN folder = 'trash' THEN 1 ELSE 0 END) AS trash_total,
         SUM(CASE WHEN folder = 'inbox' AND ${activeSnooze} AND is_read = 0 THEN 1 ELSE 0 END) AS inbox_unread,
         SUM(CASE WHEN folder = 'spam' AND is_read = 0 THEN 1 ELSE 0 END) AS spam_unread,
         SUM(CASE WHEN is_starred = 1 AND ${notHidden} AND is_read = 0 THEN 1 ELSE 0 END) AS starred_unread,
         SUM(CASE WHEN is_snoozed = 1 AND snooze_until IS NOT NULL AND snooze_until > ? AND folder NOT IN ('trash', 'spam') AND is_read = 0 THEN 1 ELSE 0 END) AS snoozed_unread,
         SUM(CASE WHEN is_important = 1 AND ${notHidden} AND is_read = 0 THEN 1 ELSE 0 END) AS important_unread
       FROM emails WHERE user_id = ?`,
    )
      .bind(now, now, now, now, userId)
      .first<Record<string, number | null>>(),
    env.DB.prepare(
      `SELECT category, COUNT(*) AS n FROM emails
       WHERE user_id = ? AND folder = 'inbox' AND is_read = 0 AND ${activeSnooze} GROUP BY category`,
    )
      .bind(userId, now)
      .all<{ category: string; n: number }>(),
    env.DB.prepare(
      `SELECT el.label_id, COUNT(*) AS n FROM email_labels el JOIN emails e ON e.id = el.email_id
       WHERE e.user_id = ? AND e.is_read = 0 AND e.folder NOT IN ('trash', 'spam', 'draft')
       GROUP BY el.label_id`,
    )
      .bind(userId)
      .all<{ label_id: string; n: number }>(),
    Promise.resolve(null),
  ]);

  const categories: Record<string, number> = {};
  for (const c of ALLOWED_CATEGORIES) categories[c] = 0;
  for (const row of catRows.results) categories[row.category] = Number(row.n || 0);

  const labels: Record<string, number> = {};
  for (const row of labelRows.results) labels[row.label_id] = Number(row.n || 0);

  const num = (key: string) => Number(agg?.[key] || 0);
  void unreadRows;

  return {
    inbox: num('inbox_unread'),
    spam: num('spam_unread'),
    starred: num('starred_unread'),
    snoozed: num('snoozed_total'),
    sent: 0,
    drafts: num('drafts_total'),
    important: num('important_unread'),
    scheduled: 0,
    all: 0,
    trash: 0,
    categories,
    labels,
    folder_totals: {
      inbox: num('inbox_total'),
      spam: num('spam_total'),
      starred: num('starred_total'),
      snoozed: num('snoozed_total'),
      sent: num('sent_total'),
      drafts: num('drafts_total'),
      important: num('important_total'),
      scheduled: num('scheduled_total'),
      all: num('all_total'),
      trash: num('trash_total'),
    },
  };
}

export async function listThreads(env: Bindings, userId: string, params: ListParams): Promise<ThreadListResponse> {
  const now = new Date().toISOString();
  const view = ALLOWED_VIEWS.includes(params.view) ? params.view : 'inbox';
  const pageReq = clampInt(params.page, 1, 100_000, 1);
  const limit = clampInt(params.limit, 1, 100, 50);
  const category = ALLOWED_CATEGORIES.includes(String(params.category || '')) ? String(params.category) : 'primary';

  let where = 'e.user_id = ?';
  let args: (string | number)[] = [userId];
  let labelId: string | undefined;

  const activeSnooze = `(e.is_snoozed = 0 OR e.snooze_until IS NULL OR e.snooze_until <= ?)`;
  switch (view) {
    case 'inbox':
      where = `e.user_id = ? AND e.folder = 'inbox' AND e.category = ? AND ${activeSnooze}`;
      args = [userId, category, now];
      break;
    case 'starred':
      where = `e.user_id = ? AND e.is_starred = 1 AND e.folder NOT IN ('trash', 'spam', 'draft', 'scheduled')`;
      break;
    case 'snoozed':
      where = `e.user_id = ? AND e.is_snoozed = 1 AND e.snooze_until IS NOT NULL AND e.snooze_until > ? AND e.folder NOT IN ('trash', 'spam')`;
      args = [userId, now];
      break;
    case 'sent':
      where = `e.user_id = ? AND e.folder = 'sent'`;
      break;
    case 'drafts':
      where = `e.user_id = ? AND e.folder = 'draft'`;
      break;
    case 'important':
      where = `e.user_id = ? AND e.is_important = 1 AND e.folder NOT IN ('trash', 'spam', 'draft', 'scheduled')`;
      break;
    case 'scheduled':
      where = `e.user_id = ? AND e.folder = 'scheduled'`;
      break;
    case 'all':
      where = `e.user_id = ? AND e.folder NOT IN ('trash', 'spam', 'draft', 'scheduled')`;
      break;
    case 'spam':
      where = `e.user_id = ? AND e.folder = 'spam'`;
      break;
    case 'trash':
      where = `e.user_id = ? AND e.folder = 'trash'`;
      break;
    case 'archive':
      where = `e.user_id = ? AND e.folder = 'archive' AND ${activeSnooze}`;
      args = [userId, now];
      break;
    case 'label': {
      const lid = String(params.labelId || '').trim();
      if (!lid) fail(400, 'A label is required for this view.', 'label_required');
      const owned = await env.DB.prepare(`SELECT id FROM labels WHERE id = ? AND user_id = ?`).bind(lid, userId).first<{ id: string }>();
      if (!owned) {
        return { rows: [], total: 0, page: 1, limit, total_pages: 1, view, label_id: lid };
      }
      labelId = lid;
      where = `e.user_id = ? AND e.folder NOT IN ('trash', 'spam', 'draft', 'scheduled') AND EXISTS (SELECT 1 FROM email_labels el WHERE el.email_id = e.id AND el.label_id = ?)`;
      args = [userId, lid];
      break;
    }
    case 'search': {
      const q = String(params.q || '').trim();
      if (!q || !isMeaningfulSearch(q)) fail(400, 'Enter a search term or choose a search filter.', 'search_required');
      const filter = buildSearchFilter(q, userId, params.userEmail || '', now);
      where = filter.sql;
      args = filter.args;
      break;
    }
    default:
      where = `e.user_id = ? AND e.folder = 'inbox' AND e.category = ? AND ${activeSnooze}`;
      args = [userId, category, now];
  }

  const grouped = view !== 'drafts';
  const requestedPage = pageReq;

  let total = 0;
  let totalPages = 1;
  let page = 1;
  let emailRows: ListEmailRow[] = [];

  if (grouped) {
    const countRow = await env.DB.prepare(`SELECT COUNT(DISTINCT e.thread_id) AS n FROM emails e WHERE ${where}`).bind(...args).first<{ n: number }>();
    total = Number(countRow?.n || 0);
    totalPages = Math.max(1, Math.ceil(total / limit));
    page = Math.min(Math.max(1, requestedPage), totalPages);
    if (total > 0) {
      const rows = await env.DB.prepare(
        `WITH matched AS (
           SELECT e.id, e.thread_id, e.direction, e.folder, e.from_name, e.from_email, e.to_json, e.cc_json, e.subject, e.snippet,
                  e.category, e.is_read, e.is_starred, e.is_important, e.is_snoozed, e.snooze_until, e.scheduled_at, e.sent_at,
                  e.received_at, e.created_at, e.updated_at, e.has_attachments, e.is_draft, ${SORT_DATE_SQL} AS sort_at
           FROM emails e WHERE ${where}
         ), page_threads AS (
           SELECT thread_id, MAX(sort_at) AS thread_last FROM matched GROUP BY thread_id
           ORDER BY thread_last DESC, thread_id DESC LIMIT ? OFFSET ?
         )
         SELECT m.* FROM matched m JOIN page_threads p ON p.thread_id = m.thread_id
         ORDER BY p.thread_last DESC, m.sort_at DESC, m.id DESC`,
      )
        .bind(...args, limit, (page - 1) * limit)
        .all<ListEmailRow>();
      emailRows = rows.results;
    }
  } else {
    const countRow = await env.DB.prepare(`SELECT COUNT(*) AS n FROM emails e WHERE ${where}`).bind(...args).first<{ n: number }>();
    total = Number(countRow?.n || 0);
    totalPages = Math.max(1, Math.ceil(total / limit));
    page = Math.min(Math.max(1, requestedPage), totalPages);
    if (total > 0) {
      const rows = await env.DB.prepare(
        `SELECT e.id, e.thread_id, e.direction, e.folder, e.from_name, e.from_email, e.to_json, e.cc_json, e.subject, e.snippet,
                e.category, e.is_read, e.is_starred, e.is_important, e.is_snoozed, e.snooze_until, e.scheduled_at, e.sent_at,
                e.received_at, e.created_at, e.updated_at, e.has_attachments, e.is_draft, ${SORT_DATE_SQL} AS sort_at
         FROM emails e WHERE ${where} ORDER BY ${SORT_DATE_SQL} DESC, e.id DESC LIMIT ? OFFSET ?`,
      )
        .bind(...args, limit, (page - 1) * limit)
        .all<ListEmailRow>();
      emailRows = rows.results;
    }
  }

  if (emailRows.length === 0) {
    return { rows: [], total, page, limit, total_pages: totalPages, view, ...(view === 'inbox' ? { category } : {}), ...(labelId ? { label_id: labelId } : {}), ...(params.q && view === 'search' ? { q: params.q } : {}) };
  }

  const emailIds = emailRows.map((r) => r.id);
  const ph = emailIds.map(() => '?').join(', ');
  const [labelRows, attachmentRows] = await Promise.all([
    env.DB.prepare(`SELECT email_id, label_id FROM email_labels WHERE email_id IN (${ph})`).bind(...emailIds).all<{ email_id: string; label_id: string }>(),
    env.DB.prepare(`SELECT email_id, COUNT(*) AS n FROM attachments WHERE email_id IN (${ph}) GROUP BY email_id`).bind(...emailIds).all<{ email_id: string; n: number }>(),
  ]);
  const labelsByEmail = new Map<string, string[]>();
  for (const row of labelRows.results) {
    const list = labelsByEmail.get(row.email_id) || [];
    list.push(row.label_id);
    labelsByEmail.set(row.email_id, list);
  }
  const attachmentsByEmail = new Map<string, number>();
  for (const row of attachmentRows.results) attachmentsByEmail.set(row.email_id, Number(row.n || 0));

  // Group rows by thread while preserving sorted order.
  const order: string[] = [];
  const groups = new Map<string, ListEmailRow[]>();
  for (const row of emailRows) {
    if (!groups.has(row.thread_id)) {
      groups.set(row.thread_id, []);
      order.push(row.thread_id);
    }
    groups.get(row.thread_id)!.push(row);
  }

  const threadRows: ThreadRow[] = [];
  for (const threadId of order) {
    const group = groups.get(threadId) || [];
    if (group.length === 0) continue;
    const latest = group[0];
    const unreadCount = group.filter((g) => !g.is_read).length;
    const activeSnoozeRow = group.find((g) => g.is_snoozed && g.snooze_until && g.snooze_until > now);
    const labelSet = new Set<string>();
    let attachmentCount = 0;
    for (const g of group) {
      for (const id of labelsByEmail.get(g.id) || []) labelSet.add(id);
      attachmentCount += attachmentsByEmail.get(g.id) || 0;
    }
    const isDraftView = view === 'drafts';
    threadRows.push({
      id: threadId,
      thread_id: threadId,
      email_id: latest.id,
      subject: latest.subject?.trim() || '(no subject)',
      snippet: latest.snippet || '',
      category: latest.category || 'primary',
      from_name: latest.from_name || latest.from_email,
      from_email: latest.from_email,
      to: parseAddressList(latest.to_json),
      cc: parseAddressList(latest.cc_json),
      date: latest.sort_at,
      is_read: isDraftView ? true : unreadCount === 0,
      is_starred: group.some((g) => Boolean(g.is_starred)),
      is_important: group.some((g) => Boolean(g.is_important)),
      is_snoozed: Boolean(activeSnoozeRow),
      snooze_until: activeSnoozeRow?.snooze_until || null,
      has_attachments: group.some((g) => Boolean(g.has_attachments)) || attachmentCount > 0,
      attachment_count: attachmentCount,
      message_count: group.length,
      unread_count: unreadCount,
      label_ids: [...labelSet],
      folder: latest.folder,
      is_draft: Boolean(latest.is_draft),
      is_outbound: latest.direction === 'outbound',
      scheduled_at: latest.folder === 'scheduled' ? latest.scheduled_at : null,
    });
  }

  return {
    rows: threadRows,
    total,
    page,
    limit,
    total_pages: totalPages,
    view,
    ...(view === 'inbox' ? { category } : {}),
    ...(labelId ? { label_id: labelId } : {}),
    ...(params.q && view === 'search' ? { q: params.q } : {}),
  };
}

interface FullEmailRow {
  id: string;
  thread_id: string;
  folder: MailFolder;
  direction: 'inbound' | 'outbound';
  from_name: string;
  from_email: string;
  to_json: string;
  cc_json: string;
  bcc_json: string;
  reply_to_json: string;
  subject: string;
  body_html: string;
  body_text: string;
  snippet: string;
  category: string;
  is_read: number;
  is_starred: number;
  is_important: number;
  is_snoozed: number;
  snooze_until: string | null;
  scheduled_at: string | null;
  sent_at: string | null;
  received_at: string | null;
  created_at: string;
  updated_at: string;
  size_bytes: number;
  has_attachments: number;
  message_id: string | null;
  in_reply_to: string | null;
  references_json: string;
  is_draft: number;
}

export async function getThreadDetail(env: Bindings, userId: string, threadId: string): Promise<ThreadDetail> {
  const thread = await env.DB.prepare(
    `SELECT id, subject, normalized_subject, snippet, category, created_at, updated_at FROM email_threads WHERE id = ? AND user_id = ?`,
  )
    .bind(threadId, userId)
    .first<{ id: string; subject: string; normalized_subject: string; snippet: string; category: string; created_at: string; updated_at: string }>();
  if (!thread) fail(404, 'Conversation not found.', 'thread_not_found');

  const rows = await env.DB.prepare(
    `SELECT id, thread_id, folder, direction, from_name, from_email, to_json, cc_json, bcc_json, reply_to_json, subject, body_html, body_text, snippet,
            category, is_read, is_starred, is_important, is_snoozed, snooze_until, scheduled_at, sent_at, received_at, created_at, updated_at,
            size_bytes, has_attachments, message_id, in_reply_to, references_json, is_draft
     FROM emails WHERE thread_id = ? AND user_id = ? ORDER BY COALESCE(sent_at, received_at, scheduled_at, updated_at, created_at) ASC, created_at ASC`,
  )
    .bind(threadId, userId)
    .all<FullEmailRow>();
  if (rows.results.length === 0) fail(404, 'Conversation not found.', 'thread_not_found');

  const emailIds = rows.results.map((r) => r.id);
  const ph = emailIds.map(() => '?').join(', ');
  const [attachmentRows, labelRows, labelDefs] = await Promise.all([
    env.DB.prepare(
      `SELECT id, email_id, filename, content_type, size_bytes, is_inline, content_id, scan_status FROM attachments WHERE email_id IN (${ph}) ORDER BY is_inline ASC, created_at ASC`,
    )
      .bind(...emailIds)
      .all<AttachmentInfo & { is_inline: number | boolean }>(),
    env.DB.prepare(`SELECT email_id, label_id FROM email_labels WHERE email_id IN (${ph})`).bind(...emailIds).all<{ email_id: string; label_id: string }>(),
    env.DB.prepare(`SELECT id, name, color FROM labels WHERE user_id = ? ORDER BY name COLLATE NOCASE`).bind(userId).all<Label>(),
  ]);

  const attachmentsByEmail = new Map<string, AttachmentInfo[]>();
  for (const row of attachmentRows.results) {
    const list = attachmentsByEmail.get(row.email_id || '') || [];
    list.push(toAttachmentInfo(row));
    attachmentsByEmail.set(row.email_id || '', list);
  }
  const labelIdsByEmail = new Map<string, string[]>();
  for (const row of labelRows.results) {
    const list = labelIdsByEmail.get(row.email_id) || [];
    list.push(row.label_id);
    labelIdsByEmail.set(row.email_id, list);
  }

  const messages: EmailFull[] = rows.results.map((r) => ({
    id: r.id,
    thread_id: r.thread_id,
    folder: r.folder,
    direction: r.direction,
    from_name: r.from_name,
    from_email: r.from_email,
    to: parseAddressList(r.to_json),
    cc: parseAddressList(r.cc_json),
    bcc: parseAddressList(r.bcc_json),
    reply_to: parseAddressList(r.reply_to_json),
    subject: r.subject || '(no subject)',
    body_html: r.body_html || '',
    body_text: r.body_text || '',
    snippet: r.snippet || '',
    category: r.category,
    is_read: Boolean(r.is_read),
    is_starred: Boolean(r.is_starred),
    is_important: Boolean(r.is_important),
    is_snoozed: Boolean(r.is_snoozed),
    snooze_until: r.snooze_until,
    scheduled_at: r.scheduled_at,
    sent_at: r.sent_at,
    received_at: r.received_at,
    created_at: r.created_at,
    updated_at: r.updated_at,
    size_bytes: Number(r.size_bytes || 0),
    has_attachments: Boolean(r.has_attachments),
    message_id: r.message_id,
    in_reply_to: r.in_reply_to,
    references: parseStringList(r.references_json),
    is_draft: Boolean(r.is_draft),
    attachments: attachmentsByEmail.get(r.id) || [],
  }));

  const labelIdSet = new Set<string>();
  for (const list of labelIdsByEmail.values()) for (const id of list) labelIdSet.add(id);
  const labels: Label[] = labelDefs.results.filter((l) => labelIdSet.has(l.id));

  const participantSet = new Set<string>();
  for (const m of messages) {
    const fromLabel = m.from_name || m.from_email;
    if (fromLabel) participantSet.add(fromLabel);
    for (const a of [...m.to, ...m.cc]) {
      const label = a.name || a.email;
      if (label) participantSet.add(label);
    }
  }

  const now = new Date().toISOString();
  const activeSnooze = [...messages].reverse().find((m) => m.is_snoozed && m.snooze_until && m.snooze_until > now);
  const latest = messages[messages.length - 1];

  return {
    id: thread.id,
    subject: thread.subject || latest.subject || '(no subject)',
    normalized_subject: thread.normalized_subject,
    snippet: thread.snippet || latest.snippet || '',
    category: thread.category || latest.category || 'primary',
    created_at: thread.created_at,
    updated_at: thread.updated_at,
    messages,
    label_ids: [...labelIdSet],
    labels,
    is_starred: messages.some((m) => m.is_starred),
    is_important: messages.some((m) => m.is_important),
    is_snoozed: Boolean(activeSnooze),
    snooze_until: activeSnooze?.snooze_until || null,
    is_read: messages.every((m) => m.is_read),
    has_attachments: messages.some((m) => m.has_attachments || m.attachments.length > 0),
    folder: latest.folder,
    participant_names: [...participantSet].slice(0, 12),
  };
}

export function addressesToJson(list: Address[]): string {
  return JSON.stringify(list);
}
