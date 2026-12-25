import type { Bindings } from '../env';
import type {
  Address,
  AttachmentInfo,
  FilterActions,
  MailFilter,
  MailFolder,
  Mailbox,
  SystemSettings,
} from '../../shared/types';
import {
  domainOf,
  escapeHtml,
  htmlToPlainText,
  isValidEmail,
  makeSnippet,
  normalizeSubject,
} from '../../shared/text';
import { newId, nowIso } from '../lib/crypto';
import { safeJsonParse } from '../lib/http';
import { sanitizeRichHtml } from '../lib/sanitize';
import { deleteBlobs } from '../lib/storage';

export const MAX_DELIVERY_ATTEMPTS = 3;
export const OWNER_SORT_DATE_SQL = `COALESCE(sent_at, received_at, scheduled_at, updated_at, created_at)`;

export interface IncomingAttachment {
  filename: string;
  contentType: string;
  contentId: string | null;
  data: Uint8Array;
}

export interface IncomingMessage {
  from: Address;
  to: Address[];
  cc: Address[];
  bcc: Address[];
  replyTo: Address[];
  subject: string;
  html: string;
  text: string;
  snippet: string;
  messageId: string;
  inReplyTo: string | null;
  references: string[];
  date: string;
  attachments: IncomingAttachment[];
  authResults: string;
  autoForwarded: boolean;
  spamScore: number;
  rawSize: number;
}

export interface AttachmentMeta {
  id?: string;
  storage_key: string;
  filename: string;
  content_type: string;
  size_bytes: number;
  is_inline: boolean;
  content_id: string | null;
  scan_status?: string;
}

export interface LocalUserLite {
  id: string;
  email: string;
  display_name: string;
  status?: string;
}

export interface LocalMailbox {
  id: string;
  user_id: string;
  address: string;
  domain_id: string;
}

export interface MailboxRow extends Mailbox {
  user_id?: string;
}

export interface OutboundForwardPayload {
  userId: string;
  forwardingEmail: string;
  subject: string;
  html: string;
  text: string;
  fromName: string;
  fromEmail: string;
  to: Address[];
  date: string;
  attachmentsMeta: AttachmentMeta[];
}

export type Forwarder = (env: Bindings, payload: OutboundForwardPayload) => Promise<void>;

export interface DeliverLocalResult {
  emailId: string;
  threadId: string;
  folder: MailFolder;
  category: string;
  snippet: string;
  created: boolean;
}

export function asAddress(value: unknown): Address | null {
  if (!value || typeof value !== 'object') return null;
  const v = value as Record<string, unknown>;
  const email = typeof v.email === 'string' ? v.email.trim().toLowerCase() : typeof v.address === 'string' ? v.address.trim().toLowerCase() : '';
  if (!email) return null;
  const name = typeof v.name === 'string' ? v.name.trim().slice(0, 120) : '';
  return { name, email: email.slice(0, 254) };
}

export function parseAddressList(raw: unknown, limit = 100): Address[] {
  let value: unknown = raw;
  if (typeof raw === 'string') {
    try {
      value = JSON.parse(raw);
    } catch {
      value = [];
    }
  }
  if (!Array.isArray(value)) return [];
  const out: Address[] = [];
  const seen = new Set<string>();
  for (const item of value) {
    const addr = asAddress(item);
    if (!addr || seen.has(addr.email)) continue;
    seen.add(addr.email);
    out.push(addr);
    if (out.length >= limit) break;
  }
  return out;
}

export function parseStringList(raw: unknown, limit = 100): string[] {
  let value: unknown = raw;
  if (typeof raw === 'string') {
    try {
      value = JSON.parse(raw);
    } catch {
      value = [];
    }
  }
  if (!Array.isArray(value)) return [];
  const out: string[] = [];
  for (const item of value) {
    if (typeof item === 'string' && item.trim()) out.push(item.trim());
    if (out.length >= limit) break;
  }
  return out;
}

export function normalizeMessageId(value: string | null | undefined): string {
  const raw = String(value || '').trim();
  if (!raw) return '';
  const match = raw.match(/<([^<>\s]+)>/);
  const inner = match ? match[1] : raw.replace(/^<|>$/g, '').trim();
  if (!inner || !inner.includes('@')) return inner ? `<${inner.replace(/[<>\s]/g, '')}@aeromail.local>` : '';
  return `<${inner}>`;
}

export function parseReferences(raw: unknown, inReplyTo?: string | null): string[] {
  const values: string[] = [];
  if (Array.isArray(raw)) {
    for (const v of raw) if (typeof v === 'string') values.push(v);
  } else if (typeof raw === 'string') {
    const matches = raw.match(/<[^<>]+>/g);
    if (matches) values.push(...matches);
    else values.push(...raw.split(/\s+/));
  }
  if (inReplyTo) values.push(inReplyTo);
  const out: string[] = [];
  const seen = new Set<string>();
  for (const v of values) {
    const id = normalizeMessageId(v);
    if (id && !seen.has(id)) {
      seen.add(id);
      out.push(id);
    }
  }
  return out.slice(-30);
}

export function generateMessageId(fromEmail: string): string {
  const domain = domainOf(fromEmail) || 'aeromail.local';
  return `<${crypto.randomUUID()}@${domain}>`;
}

export function textToHtml(text: string): string {
  const escaped = escapeHtml(String(text || '')).replace(/\r\n/g, '\n').replace(/\n/g, '<br>\n');
  return escaped ? `<div>${escaped}</div>` : '';
}

export function isHexColor(value: unknown): value is string {
  return typeof value === 'string' && /^#[0-9a-fA-F]{6}$/.test(value);
}

export function normalizeIncomingMessage(input: {
  from?: Address | null;
  to?: Address[];
  cc?: Address[];
  bcc?: Address[];
  replyTo?: Address[];
  subject?: string;
  html?: string;
  text?: string;
  messageId?: string | null;
  inReplyTo?: string | null;
  references?: unknown;
  date?: string | null;
  attachments?: IncomingAttachment[];
  authResults?: string;
  autoForwarded?: boolean;
  spamScore?: number;
  rawSize?: number;
}): IncomingMessage {
  const from: Address = input.from && input.from.email ? input.from : { name: 'Unknown sender', email: 'unknown@localhost' };
  const to = (input.to || []).filter((a) => a.email).slice(0, 100);
  const cc = (input.cc || []).filter((a) => a.email).slice(0, 100);
  const bcc = (input.bcc || []).filter((a) => a.email).slice(0, 100);
  const replyTo = (input.replyTo || []).filter((a) => a.email).slice(0, 10);
  const subject = String(input.subject || '').replace(/[\r\n]+/g, ' ').trim().slice(0, 998) || '(no subject)';

  let html = input.html ? sanitizeRichHtml(input.html) : '';
  const rawText = String(input.text || '');
  if (!html && rawText) html = textToHtml(rawText);
  const text = (rawText || htmlToPlainText(html)).replace(/\u0000/g, '').trim().slice(0, 500_000);
  if (!html) html = textToHtml(text);
  const snippet = makeSnippet(text || html, 200) || '(no content)';
  const messageId = normalizeMessageId(input.messageId) || generateMessageId(from.email);
  const inReplyTo = normalizeMessageId(input.inReplyTo) || null;
  const references = parseReferences(input.references, inReplyTo || undefined);
  let date = nowIso();
  if (input.date) {
    const d = new Date(input.date);
    if (!Number.isNaN(d.getTime())) date = d.toISOString();
  }
  const attachments = (input.attachments || []).slice(0, 50).map((a) => ({
    filename: (a.filename || 'attachment').replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_').slice(0, 180),
    contentType: a.contentType || 'application/octet-stream',
    contentId: a.contentId ? a.contentId.replace(/^<|>$/g, '') : null,
    data: a.data instanceof Uint8Array ? a.data : new Uint8Array(0),
  }));

  return {
    from,
    to,
    cc,
    bcc,
    replyTo,
    subject,
    html,
    text,
    snippet,
    messageId,
    inReplyTo,
    references,
    date,
    attachments,
    authResults: String(input.authResults || '').slice(0, 2000),
    autoForwarded: Boolean(input.autoForwarded),
    spamScore: Number.isFinite(input.spamScore) ? Number(input.spamScore) : 0,
    rawSize: Number(input.rawSize || 0),
  };
}

// ---------- Classification & heuristics ----------

const SOCIAL_DOMAINS = new Set([
  'linkedin.com', 'discord.com', 'facebook.com', 'instagram.com', 'x.com', 'twitter.com', 'reddit.com',
  'tiktok.com', 'pinterest.com', 'meetup.com', 'threads.net', 'quora.com', 'snapchat.com', 'twitch.tv',
]);
const SOCIAL_DOMAINS_PREFIX = ['linkedin.', 'discord.', 'facebook.', 'instagram.', 'reddit.', 'twitter.', 'tiktok.'];
const UPDATE_DOMAINS = new Set([
  'accounts.google.com', 'google.com', 'github.com', 'gitlab.com', 'stripe.com', 'paypal.com', 'apple.com',
  'microsoft.com', 'cloudflare.com', 'amazon.com', 'openai.com', 'slack.com', 'notion.so', 'vercel.com',
  'sendgrid.net', 'mailchimp.com',
]);

function domainMatches(domain: string, set: Set<string>, prefixes: string[] = []): boolean {
  if (set.has(domain)) return true;
  for (const entry of set) if (domain.endsWith(`.${entry}`)) return true;
  return prefixes.some((p) => domain.startsWith(p));
}

export function classifyEmail(msg: Pick<IncomingMessage, 'from' | 'subject' | 'text' | 'html'>): string {
  const fromDomain = domainOf(msg.from.email);
  const subject = msg.subject.toLowerCase();
  const body = (msg.text || htmlToPlainText(msg.html)).toLowerCase();
  const combined = `${subject}\n${body}`;

  const promoSignals = [
    /unsubscribe/, /% off/, /\bsale\b/, /\bdeal(s)?\b/, /\boffer(s)?\b/, /limited[- ]time/, /newsletter/,
    /\bpromo(tion)?(s|al)?\b/, /coupon/, /clearance/, /\bdiscount/, /free shipping/, /order now/, /shop now/,
    /save (up to|big|\d)/, /special price/, /black friday/, /cyber monday/, /exclusive (offer|deal|access)/,
  ];
  const strongUpdate = [
    /security alert/, /verification code/, /verify your (email|address|account)/, /one[- ]time (verification|passcode|code)/,
    /password reset/, /reset your password/, /two[- ]factor/, /new sign-in/, /suspicious sign-in/, /account (alert|security)/,
  ];
  const social = [
    /mentioned you/, /connection request/, /new follower/, /friend request/, /posted (a|on|some)/, /invited you to connect/,
    /is on a roll/, /reacted to your/, /commented on your/, /sent you a message on/,
  ];
  const updates = [
    /receipt/, /\binvoice\b/, /payment (received|failed|declined|confirmation)/, /billing/, /subscription/,
    /has expired/, /expired \d+ days ago/, /security alert/, /verification/, /verify/, /sign[- ]in/, /password/,
    /your order/, /shipped/, /delivered/, /account (update|notice|notification)/, /\balert\b/, /reminder:/,
    /dns (issue|configuration)/, /hosting account/,
  ];

  if (domainMatches(fromDomain, SOCIAL_DOMAINS, SOCIAL_DOMAINS_PREFIX) || social.some((r) => r.test(combined))) {
    // Social networks also send billing/security notices; route those to Updates.
    if (strongUpdate.some((r) => r.test(subject)) || /security alert|verification code|verify your email/.test(subject)) return 'updates';
    return 'social';
  }
  if (strongUpdate.some((r) => r.test(subject))) return 'updates';
  const promoScore = promoSignals.reduce((n, r) => n + (r.test(combined) ? 1 : 0), 0);
  if (promoScore >= 2) return 'promotions';
  if (domainMatches(fromDomain, UPDATE_DOMAINS) || updates.some((r) => r.test(subject))) return 'updates';
  if (promoScore >= 1 && !/re:\s|fwd:\s/i.test(subject)) return 'promotions';
  return 'primary';
}

export function computeSpamScore(msg: Pick<IncomingMessage, 'subject' | 'text' | 'html' | 'authResults' | 'from'>): number {
  let score = 0;
  const auth = (msg.authResults || '').toLowerCase();
  if (auth) {
    if (/dmarc=fail/.test(auth)) score += 2.5;
    if (/spf=fail|spf=softfail/.test(auth)) score += 1.5;
    if (/dkim=fail/.test(auth)) score += 1;
  }
  const subject = msg.subject || '';
  const text = msg.text || htmlToPlainText(msg.html);
  const combined = `${subject}\n${text}`;
  const patterns = [
    /\bviagra\b/i, /\blottery\b/i, /\byou( have|'ve)? won\b/i, /\bclaim your (prize|reward|money)\b/i,
    /\bact now\b/i, /\b100% free\b/i, /\bwire transfer\b/i, /\bcrypto giveaway\b/i, /\bguaranteed income\b/i,
    /\brisk[- ]free\b/i, /\bmiracle cure\b/i, /\blose \d+ (pounds|kg)\b/i, /\bnigerian prince\b/i,
  ];
  for (const pattern of patterns) if (pattern.test(combined)) score += 2;
  const letters = subject.replace(/[^A-Za-z]/g, '');
  if (letters.length >= 12 && letters === letters.toUpperCase()) score += 1;
  const links = (msg.html.match(/https?:\/\//gi) || []).length;
  if (links > 12) score += 1;
  return Math.min(10, Math.round(score * 10) / 10);
}

// ---------- Threads ----------

export interface ThreadHit {
  id: string;
  subject: string;
  category: string;
}

export interface ResolvedThread {
  thread: ThreadHit;
  created: boolean;
}

export async function findThreadForIncoming(
  env: Bindings,
  userId: string,
  subject: string,
  inReplyTo: string | null,
  references: string[],
  autoForwarded = false,
): Promise<ThreadHit | null> {
  if (autoForwarded) return null;
  if (inReplyTo) {
    const row = await env.DB.prepare(
      `SELECT t.id, t.subject, t.category FROM emails e JOIN email_threads t ON t.id = e.thread_id
       WHERE e.user_id = ? AND e.message_id = ? ORDER BY e.created_at DESC LIMIT 1`,
    )
      .bind(userId, inReplyTo)
      .first<ThreadHit>();
    if (row) return row;
  }
  const refs = references.filter((r) => r && r !== inReplyTo).slice(-5).reverse();
  for (const ref of refs) {
    const row = await env.DB.prepare(
      `SELECT t.id, t.subject, t.category FROM emails e JOIN email_threads t ON t.id = e.thread_id
       WHERE e.user_id = ? AND e.message_id = ? ORDER BY e.created_at DESC LIMIT 1`,
    )
      .bind(userId, ref)
      .first<ThreadHit>();
    if (row) return row;
  }
  const normalized = normalizeSubject(subject);
  if (normalized) {
    const cutoff = new Date(Date.now() - 45 * 24 * 3600_000).toISOString();
    const row = await env.DB.prepare(
      `SELECT id, subject, category FROM email_threads
       WHERE user_id = ? AND normalized_subject = ? AND updated_at >= ? ORDER BY last_message_at DESC LIMIT 1`,
    )
      .bind(userId, normalized, cutoff)
      .first<ThreadHit>();
    if (row) return row;
  }
  return null;
}

export async function createThread(
  env: Bindings,
  userId: string,
  subject: string,
  snippet: string,
  category: string,
  timestamp: string,
): Promise<ThreadHit> {
  const id = newId('thr');
  const now = nowIso();
  const cleanSubject = (subject || '(no subject)').slice(0, 500);
  await env.DB.prepare(
    `INSERT INTO email_threads (id, user_id, subject, normalized_subject, snippet, last_message_at, message_count, category, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?, ?)`,
  )
    .bind(id, userId, cleanSubject, normalizeSubject(cleanSubject), snippet.slice(0, 200), timestamp, category, now, now)
    .run();
  return { id, subject: cleanSubject, category };
}

export async function refreshThread(env: Bindings, threadId: string, preferSubject?: string): Promise<void> {
  const thread = await env.DB.prepare(`SELECT id, subject, user_id FROM email_threads WHERE id = ?`).bind(threadId).first<{ id: string; subject: string; user_id: string }>();
  if (!thread) return;
  const latest = await env.DB.prepare(
    `SELECT id, subject, snippet, category, COALESCE(sent_at, received_at, scheduled_at, updated_at, created_at) AS sort_at
     FROM emails WHERE thread_id = ? ORDER BY COALESCE(sent_at, received_at, scheduled_at, updated_at, created_at) DESC, id DESC LIMIT 1`,
  )
    .bind(threadId)
    .first<{ id: string; subject: string; snippet: string; category: string; sort_at: string }>();
  const countRow = await env.DB.prepare(`SELECT COUNT(*) AS n FROM emails WHERE thread_id = ?`).bind(threadId).first<{ n: number }>();
  const count = Number(countRow?.n || 0);
  if (!latest || count === 0) {
    await env.DB.prepare(`DELETE FROM email_threads WHERE id = ?`).bind(threadId).run();
    return;
  }
  const now = nowIso();
  const currentNorm = normalizeSubject(thread.subject || '');
  const shouldReplaceSubject = !thread.subject || thread.subject === '(no subject)' || !currentNorm || (preferSubject && count <= 2 && /^(re|fwd?):/i.test(thread.subject || ''));
  const subject = shouldReplaceSubject && preferSubject ? preferSubject.slice(0, 500) : thread.subject || latest.subject || '(no subject)';
  await env.DB.prepare(
    `UPDATE email_threads SET subject = ?, normalized_subject = ?, snippet = ?, last_message_at = ?, message_count = ?, updated_at = ? WHERE id = ?`,
  )
    .bind(subject, normalizeSubject(subject), (latest.snippet || '').slice(0, 200), latest.sort_at || now, count, now, threadId)
    .run();
}

// ---------- Attachments helpers ----------

export async function getAttachmentMetaForEmail(env: Bindings, emailId: string): Promise<AttachmentMeta[]> {
  const rows = await env.DB.prepare(
    `SELECT id, storage_key, filename, content_type, size_bytes, is_inline, content_id, scan_status FROM attachments WHERE email_id = ? ORDER BY is_inline ASC, created_at ASC`,
  )
    .bind(emailId)
    .all<{ id: string; storage_key: string; filename: string; content_type: string; size_bytes: number; is_inline: number; content_id: string | null; scan_status: string }>();
  return rows.results.map((r) => ({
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

export function toAttachmentInfo(row: {
  id: string;
  email_id: string | null;
  filename: string;
  content_type: string;
  size_bytes: number;
  is_inline: number | boolean;
  content_id: string | null;
  scan_status: string;
}): AttachmentInfo {
  return {
    id: row.id,
    email_id: row.email_id,
    filename: row.filename,
    content_type: row.content_type,
    size_bytes: Number(row.size_bytes || 0),
    is_inline: Boolean(row.is_inline),
    content_id: row.content_id,
    scan_status: row.scan_status,
  };
}

export async function collectStorageKeysForEmails(env: Bindings, emailIds: string[]): Promise<string[]> {
  if (emailIds.length === 0) return [];
  const keys = new Set<string>();
  for (let i = 0; i < emailIds.length; i += 50) {
    const chunk = emailIds.slice(i, i + 50);
    const rows = await env.DB.prepare(
      `SELECT DISTINCT storage_key FROM attachments WHERE email_id IN (${chunk.map(() => '?').join(', ')})`,
    )
      .bind(...chunk)
      .all<{ storage_key: string }>();
    for (const row of rows.results) keys.add(row.storage_key);
  }
  return [...keys];
}

export async function cleanupUnreferencedStorageKeys(env: Bindings, keys: string[]): Promise<void> {
  const unique = [...new Set(keys.filter(Boolean))];
  const orphaned: string[] = [];
  for (const key of unique) {
    try {
      const row = await env.DB.prepare(`SELECT COUNT(*) AS n FROM attachments WHERE storage_key = ?`).bind(key).first<{ n: number }>();
      if (Number(row?.n || 0) === 0) orphaned.push(key);
    } catch (err) {
      console.warn('storage cleanup check failed for key', key, err);
    }
  }
  if (orphaned.length > 0) {
    try {
      await deleteBlobs(env, orphaned);
    } catch (err) {
      console.warn('storage cleanup failed', err);
    }
  }
}

/** Deletes email rows permanently and removes stored blobs that are no longer referenced. */
export async function deleteEmailsPermanently(env: Bindings, emailIds: string[]): Promise<number> {
  if (emailIds.length === 0) return 0;
  const keys = await collectStorageKeysForEmails(env, emailIds);
  let deleted = 0;
  for (let i = 0; i < emailIds.length; i += 50) {
    const chunk = emailIds.slice(i, i + 50);
    const res = await env.DB.prepare(`DELETE FROM emails WHERE id IN (${chunk.map(() => '?').join(', ')})`).bind(...chunk).run();
    deleted += Number(res.meta?.changes || 0);
  }
  await cleanupUnreferencedStorageKeys(env, keys);
  return deleted;
}

// ---------- Delivery log helpers ----------

export async function insertEmailLog(
  env: Bindings,
  input: {
    deliveryId?: string | null;
    emailId?: string | null;
    userId?: string | null;
    direction: 'inbound' | 'outbound';
    fromAddress: string;
    toAddress: string;
    status: string;
    detail?: string;
    sizeBytes?: number;
    provider?: string;
  },
): Promise<string> {
  const id = newId('log');
  const now = nowIso();
  await env.DB.prepare(
    `INSERT INTO email_logs (id, delivery_id, email_id, user_id, direction, from_address, to_address, status, detail, size_bytes, provider, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  )
    .bind(
      id,
      input.deliveryId ?? null,
      input.emailId ?? null,
      input.userId ?? null,
      input.direction,
      String(input.fromAddress || '').slice(0, 254),
      String(input.toAddress || '').slice(0, 254),
      input.status,
      (input.detail || '').slice(0, 500),
      Number(input.sizeBytes || 0),
      (input.provider || '').slice(0, 40),
      now,
      now,
    )
    .run();
  return id;
}

export async function updateDeliveryLog(
  env: Bindings,
  deliveryId: string,
  status: string,
  detail: string,
  extra?: { sizeBytes?: number; provider?: string },
): Promise<void> {
  const now = nowIso();
  try {
    await env.DB.prepare(
      `UPDATE email_logs SET status = ?, detail = ?, updated_at = ?, provider = COALESCE(?, provider), size_bytes = COALESCE(?, size_bytes) WHERE delivery_id = ?`,
    )
      .bind(status, detail.slice(0, 500), now, extra?.provider ?? null, extra?.sizeBytes ?? null, deliveryId)
      .run();
  } catch (err) {
    console.warn('email log update failed', err);
  }
}

export async function setSystemState(env: Bindings, key: string, value: string): Promise<void> {
  try {
    await env.DB.prepare(
      `INSERT INTO system_state (key, value, updated_at) VALUES (?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
    )
      .bind(key, value, nowIso())
      .run();
  } catch (err) {
    console.warn('system state write failed', key, err);
  }
}

export async function addNotification(
  env: Bindings,
  userId: string,
  input: { type: string; title: string; body?: string; link?: string | null },
): Promise<void> {
  try {
    await env.DB.prepare(
      `INSERT INTO notifications (id, user_id, type, title, body, link, is_read, created_at) VALUES (?, ?, ?, ?, ?, ?, 0, ?)`,
    )
      .bind(newId('ntf'), userId, input.type, input.title.slice(0, 180), (input.body || '').slice(0, 500), input.link ?? null, nowIso())
      .run();
  } catch (err) {
    console.warn('notification insert failed', err);
  }
}

export async function loadUserFilters(env: Bindings, userId: string): Promise<MailFilter[]> {
  const rows = await env.DB.prepare(
    `SELECT id, name, enabled, match_field, operator, value, actions_json, sort_order, created_at, updated_at
     FROM filters WHERE user_id = ? AND enabled = 1 ORDER BY sort_order ASC, created_at ASC`,
  )
    .bind(userId)
    .all<{
      id: string; name: string; enabled: number; match_field: MailFilter['match_field']; operator: MailFilter['operator']; value: string;
      actions_json: string; sort_order: number; created_at: string; updated_at: string;
    }>();
  return rows.results.map((r) => ({
    id: r.id,
    name: r.name,
    enabled: Boolean(r.enabled),
    match_field: r.match_field,
    operator: r.operator,
    value: r.value,
    actions: safeJsonParse<FilterActions>(r.actions_json, {}),
    sort_order: Number(r.sort_order || 0),
    created_at: r.created_at,
    updated_at: r.updated_at,
  }));
}

export function filterMatches(filter: MailFilter, msg: IncomingMessage): boolean {
  const field = filter.match_field;
  if (field === 'has_attachment') return msg.attachments.length > 0;
  const needle = (filter.value || '').trim().toLowerCase();
  if (!needle) return false;
  let haystack = '';
  if (field === 'from') haystack = `${msg.from.name} ${msg.from.email}`;
  else if (field === 'to') haystack = [...msg.to, ...msg.cc].map((a) => `${a.name} ${a.email}`).join(' ');
  else if (field === 'subject') haystack = msg.subject;
  else if (field === 'body') haystack = msg.text || htmlToPlainText(msg.html);
  else haystack = `${msg.from.name} ${msg.from.email} ${msg.subject} ${msg.to.map((a) => a.email).join(' ')} ${msg.text || ''}`;
  haystack = haystack.toLowerCase();
  if (filter.operator === 'equals') return haystack === needle || haystack.split(/\s+/).includes(needle);
  if (filter.operator === 'not_contains') return !haystack.includes(needle);
  return haystack.includes(needle);
}

export function parseJsonSafe<T>(raw: unknown, fallback: T): T {
  return safeJsonParse<T>(raw, fallback);
}

export function isLocalDomainSync(domain: string, localDomains: Set<string>): boolean {
  return localDomains.has(domain);
}

export function validMailboxAddress(email: string): boolean {
  return isValidEmail(email);
}
