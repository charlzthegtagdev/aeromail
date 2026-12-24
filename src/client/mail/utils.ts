import DOMPurify from 'dompurify';
import type { Address, AttachmentInfo, EmailFull, Label, Signature, ThreadDetail, UserPreferences } from '../../shared/types';
import { escapeHtml, htmlToPlainText, parseAddressInput } from '../../shared/text';

export type ComposeMode = 'new' | 'reply' | 'reply_all' | 'forward';

export interface ComposeAttachment {
  id: string;
  filename: string;
  content_type: string;
  size_bytes: number;
  is_inline: boolean;
  content_id: string | null;
}

export interface ComposeSeed {
  /** When set, the compose window loads this saved draft from the server. */
  draftId?: string;
  threadId?: string | null;
  inReplyTo?: string | null;
  references?: string[];
  replyMode: ComposeMode;
  to?: Address[];
  cc?: Address[];
  bcc?: Address[];
  subject?: string;
  bodyHtml?: string;
  attachments?: ComposeAttachment[];
}

export const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export function isValidEmail(value: string): boolean {
  return EMAIL_PATTERN.test(String(value || '').trim());
}

export function errorMessage(err: unknown, fallback = 'Something went wrong. Please try again.'): string {
  if (err && typeof err === 'object' && 'message' in err) {
    const msg = String((err as { message?: unknown }).message || '');
    if (msg) return msg;
  }
  return fallback;
}

export function addressLabel(a: { name?: string | null; email: string }): string {
  return a.name ? `${a.name} <${a.email}>` : a.email;
}

export function addressName(a: { name?: string | null; email: string }): string {
  return a.name?.trim() || a.email;
}

export function addressListNames(list: Address[] | undefined | null, limit = 3): string {
  const items = list || [];
  if (items.length === 0) return '';
  const names = items.slice(0, limit).map((a) => addressName(a));
  return items.length > limit ? `${names.join(', ')} +${items.length - limit}` : names.join(', ');
}

export function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Convert stored cid: inline image references into app attachment URLs for editing. */
export function toEditorHtml(html: string, attachments: ComposeAttachment[] | AttachmentInfo[]): string {
  let out = html || '';
  for (const a of attachments) {
    const cid = a.content_id ? a.content_id.replace(/^cid:/i, '') : '';
    if (!cid) continue;
    const re = new RegExp(`cid:${escapeRegExp(cid)}(?![A-Za-z0-9_.-])`, 'gi');
    out = out.replace(re, `/api/attachments/${a.id}`);
  }
  return out;
}

/** Convert inline image preview URLs back to cid: references for storage and delivery. */
export function toStorageHtml(html: string, attachments: ComposeAttachment[] | AttachmentInfo[]): string {
  let out = html || '';
  for (const a of attachments) {
    if (!a.is_inline) continue;
    const cid = a.content_id || a.id;
    out = out.split(`/api/attachments/${a.id}`).join(`cid:${cid}`);
  }
  return out;
}

export interface SanitizedEmail {
  html: string;
  blockedImages: number;
  hasRemoteImages: boolean;
}

/** Rewrites inline images, sanitizes untrusted email HTML, and blocks remote images on request. */
export function sanitizeEmailHtml(
  rawHtml: string,
  attachments: AttachmentInfo[],
  options: { blockRemoteImages?: boolean } = {},
): SanitizedEmail {
  const rewritten = toEditorHtml(rawHtml || '', attachments);
  const clean = DOMPurify.sanitize(rewritten, {
    USE_PROFILES: { html: true },
    ADD_ATTR: ['target', 'rel'],
    FORBID_TAGS: ['form', 'input', 'button', 'select', 'textarea', 'iframe', 'object', 'embed', 'meta', 'link', 'base'],
  });
  const doc = new DOMParser().parseFromString(`<div id="am-root">${clean}</div>`, 'text/html');
  const root = doc.getElementById('am-root');
  if (!root) return { html: clean, blockedImages: 0, hasRemoteImages: false };

  let blockedImages = 0;
  let remoteTotal = 0;
  root.querySelectorAll('a').forEach((a) => {
    a.setAttribute('target', '_blank');
    a.setAttribute('rel', 'noopener noreferrer nofollow');
    const href = a.getAttribute('href') || '';
    if (/^\s*javascript:/i.test(href)) a.removeAttribute('href');
  });
  root.querySelectorAll('img').forEach((img) => {
    const src = img.getAttribute('src') || '';
    const isRemote = /^(https?:)?\/\//i.test(src);
    if (isRemote) {
      remoteTotal += 1;
      if (options.blockRemoteImages) {
        img.setAttribute('data-blocked-src', src);
        img.removeAttribute('src');
        img.classList.add('am-img-blocked');
        img.setAttribute('alt', img.getAttribute('alt') || 'Remote image blocked');
        blockedImages += 1;
      }
    }
    img.setAttribute('loading', 'lazy');
    img.setAttribute('referrerpolicy', 'no-referrer');
  });
  root.querySelectorAll('[style]').forEach((el) => {
    // Remove any CSS that can overlay the app UI.
    const style = (el.getAttribute('style') || '').replace(/position\s*:\s*fixed/gi, 'position: static');
    el.setAttribute('style', style);
  });

  return { html: root.innerHTML, blockedImages, hasRemoteImages: remoteTotal > 0 };
}

/** Removes inline attachment images from a quoted reply/forward body. */
function stripInlineAttachmentImages(html: string): string {
  return (html || '').replace(/<img\b[^>]*src=["']\/api\/attachments\/[^"']+["'][^>]*>/gi, '');
}

export function defaultSignatureHtml(signatures: Signature[], prefs: UserPreferences): string {
  if (!signatures || signatures.length === 0) return '';
  const chosen = (prefs.signature_id && signatures.find((s) => s.id === prefs.signature_id)) || signatures.find((s) => s.is_default) || null;
  return chosen?.body_html || '';
}

function uniqueAddresses(list: Address[]): Address[] {
  const seen = new Set<string>();
  const out: Address[] = [];
  for (const a of list) {
    const email = a.email.trim().toLowerCase();
    if (!email || seen.has(email)) continue;
    seen.add(email);
    out.push({ name: (a.name || '').trim(), email });
  }
  return out;
}

/** Builds a compose seed for Reply, Reply all, or Forward from a message inside a thread. */
export function buildReplySeed(
  mode: 'reply' | 'reply_all' | 'forward',
  thread: ThreadDetail,
  message: EmailFull,
  userEmail: string,
  ownAddresses: string[],
  signatureHtml: string,
): ComposeSeed {
  const own = new Set([userEmail.toLowerCase(), ...ownAddresses.map((a) => a.toLowerCase())]);
  const rawQuote = stripInlineAttachmentImages(toEditorHtml(message.body_html || message.body_text || '', message.attachments));
  const quoteBlock = `<blockquote class="am-quote-block">${rawQuote}</blockquote>`;
  const dateStr = new Date(message.sent_at || message.received_at || message.created_at).toLocaleString('en-US', {
    weekday: 'short',
    month: 'short',
    day: 'numeric',
    year: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  });
  const fromText = message.from_name ? `${message.from_name} <${message.from_email}>` : message.from_email;
  const sigPart = signatureHtml ? `${signatureHtml}<br>` : '';

  if (mode === 'forward') {
    const toLine = [...message.to, ...message.cc].map(addressLabel).join(', ');
    const bodyHtml =
      `<div><br></div>${sigPart}` +
      `<div class="am-quote">` +
      `<p>---------- Forwarded message ----------<br>` +
      `From: ${escapeHtml(fromText)}<br>` +
      `Date: ${escapeHtml(dateStr)}<br>` +
      `Subject: ${escapeHtml(message.subject)}<br>` +
      `To: ${escapeHtml(toLine)}</p>` +
      quoteBlock +
      `</div>`;
    return {
      replyMode: 'forward',
      threadId: null,
      inReplyTo: null,
      references: [],
      to: [],
      cc: [],
      bcc: [],
      subject: /^fwd?:\s*/i.test(message.subject) ? message.subject : `Fwd: ${message.subject}`,
      bodyHtml,
    };
  }

  const seedTo: Address[] = [];
  if (message.direction === 'inbound') {
    if (!own.has(message.from_email.toLowerCase())) {
      seedTo.push({ name: message.from_name || '', email: message.from_email });
    }
  } else {
    for (const a of message.to) if (!own.has(a.email.toLowerCase())) seedTo.push(a);
  }
  let seedCc: Address[] = [];
  if (mode === 'reply_all') {
    const extras: Address[] = [];
    if (message.direction === 'inbound') {
      extras.push(...message.to, ...message.cc);
    } else {
      extras.push(...message.cc);
      if (!own.has(message.from_email.toLowerCase())) extras.push({ name: message.from_name || '', email: message.from_email });
    }
    seedCc = uniqueAddresses(extras).filter((a) => !own.has(a.email.toLowerCase()) && !seedTo.some((t) => t.email === a.email));
    if (seedTo.length === 0) {
      // Replying to your own message with no other recipients: keep the thread subject.
      seedCc = [];
    }
  }
  const bodyHtml =
    `<div><br></div>${sigPart}` +
    `<div class="am-quote"><p>On ${escapeHtml(dateStr)}, ${escapeHtml(fromText)} wrote:</p>${quoteBlock}</div>`;
  const references = Array.from(new Set([...message.references, message.message_id].filter(Boolean) as string[]));
  return {
    replyMode: mode,
    threadId: thread.id,
    inReplyTo: message.message_id,
    references,
    to: seedTo,
    cc: seedCc,
    bcc: [],
    subject: /^re:\s*/i.test(message.subject) ? message.subject : `Re: ${message.subject}`,
    bodyHtml,
  };
}

export function newComposeSeed(signatureHtml: string): ComposeSeed {
  return {
    replyMode: 'new',
    to: [],
    cc: [],
    bcc: [],
    subject: '',
    bodyHtml: `<div><br></div>${signatureHtml || ''}`,
  };
}

export function plainTextOf(html: string): string {
  return htmlToPlainText(html || '');
}

export function parseComposerInput(value: string): Address[] {
  return parseAddressInput(value).filter((a) => isValidEmail(a.email));
}

// ---------- Snooze / schedule date helpers ----------

export function startOfDay(d: Date): Date {
  return new Date(d.getFullYear(), d.getMonth(), d.getDate());
}

export function addDays(d: Date, days: number): Date {
  const next = new Date(d);
  next.setDate(next.getDate() + days);
  return next;
}

export function atTime(d: Date, hours: number, minutes = 0): Date {
  return new Date(d.getFullYear(), d.getMonth(), d.getDate(), hours, minutes, 0, 0);
}

export function laterToday(now = new Date()): Date {
  const evening = atTime(now, 18, 0);
  if (evening.getTime() > now.getTime() + 30 * 60_000) return evening;
  return new Date(now.getTime() + 4 * 3600_000);
}

export function tomorrowMorning(now = new Date()): Date {
  return atTime(addDays(startOfDay(now), 1), 8, 0);
}

export function thisWeekend(now = new Date()): Date {
  const day = now.getDay(); // 0 Sun .. 6 Sat
  let delta = (6 - day + 7) % 7;
  if (delta === 0) delta = 7;
  return atTime(addDays(startOfDay(now), delta), 9, 0);
}

export function nextWeek(now = new Date()): Date {
  const day = now.getDay();
  let delta = (1 - day + 7) % 7;
  if (delta === 0) delta = 7;
  if (day === 0) delta = 1;
  return atTime(addDays(startOfDay(now), delta), 9, 0);
}

export interface SnoozePreset {
  id: string;
  label: string;
  hint: string;
  date: Date;
}

export function snoozePresets(now = new Date()): SnoozePreset[] {
  return [
    { id: 'later', label: 'Later today', hint: laterToday(now).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' }), date: laterToday(now) },
    { id: 'tomorrow', label: 'Tomorrow', hint: '8:00 AM', date: tomorrowMorning(now) },
    { id: 'weekend', label: 'This weekend', hint: 'Sat, 9:00 AM', date: thisWeekend(now) },
    { id: 'nextweek', label: 'Next week', hint: 'Mon, 9:00 AM', date: nextWeek(now) },
  ];
}

export function schedulePresets(now = new Date()): { id: string; label: string; hint: string; date: Date }[] {
  return [
    { id: 'later', label: 'Later today', hint: laterToday(now).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' }), date: laterToday(now) },
    { id: 'tomorrow', label: 'Tomorrow morning', hint: '8:00 AM', date: tomorrowMorning(now) },
    { id: 'afternoon', label: 'Tomorrow afternoon', hint: '1:00 PM', date: atTime(addDays(startOfDay(now), 1), 13, 0) },
    { id: 'monday', label: 'Next week', hint: 'Mon, 9:00 AM', date: nextWeek(now) },
  ];
}

export function toDateTimeLocalValue(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

export function formatListRange(page: number, limit: number, total: number): string {
  if (total <= 0) return '0 of 0';
  const start = (page - 1) * limit + 1;
  const end = Math.min(total, page * limit);
  return `${start}–${end} of ${total}`;
}

export function labelIdsToLabels(ids: string[], labels: Label[]): Label[] {
  const byId = new Map(labels.map((l) => [l.id, l]));
  return ids.map((id) => byId.get(id)).filter((l): l is Label => Boolean(l));
}
