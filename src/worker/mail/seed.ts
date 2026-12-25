import type { Bindings } from '../env';
import type { RoleId } from '../../shared/types';
import { domainOf, htmlToPlainText, isValidEmail, makeSnippet, normalizeSubject } from '../../shared/text';
import { base64ToBytes, hashPassword } from '../lib/crypto';
import { normalizePreferences } from '../lib/settings';
import { putBlob } from '../lib/storage';

let seededThisIsolate = false;
let seedPromise: Promise<void> | null = null;

export async function ensureDemoSeed(env: Bindings): Promise<void> {
  if (env.DEMO_MODE !== 'true') return;
  if (seededThisIsolate) return;
  if (seedPromise) return seedPromise;
  seedPromise = (async () => {
    const row = await env.DB.prepare(`SELECT COUNT(*) AS n FROM users`).first<{ n: number }>();
    if (Number(row?.n || 0) > 0) {
      seededThisIsolate = true;
      return;
    }
    await seedDemoData(env);
    seededThisIsolate = true;
  })().catch((err) => {
    seedPromise = null;
    console.error('demo seed failed', err);
    throw err;
  });
  return seedPromise;
}

interface SeedUser {
  key: string;
  email: string;
  displayName: string;
  password: string;
  role: RoleId;
  status: 'active' | 'suspended';
  domainId: string;
  quotaMb: number;
  dailyLimit: number;
  twoFactor?: boolean;
}

interface SeedAddress {
  name: string;
  email: string;
}

interface SeedAttachment {
  filename: string;
  contentType: string;
  content: string | Uint8Array;
}

interface SeedEmailSpec {
  key: string;
  threadKey: string;
  threadSubject?: string;
  threadCategory?: string;
  userEmail: string;
  folder: 'inbox' | 'archive' | 'sent' | 'draft' | 'scheduled' | 'spam' | 'trash';
  fromName?: string;
  fromEmail?: string;
  to?: SeedAddress[];
  cc?: SeedAddress[];
  bcc?: SeedAddress[];
  subject: string;
  html: string;
  text?: string;
  snippet?: string;
  category?: string;
  isRead?: boolean;
  isStarred?: boolean;
  isImportant?: boolean;
  isSnoozed?: boolean;
  snoozeUntil?: string | null;
  previousFolder?: string | null;
  sentAt?: string;
  receivedAt?: string;
  scheduledAt?: string;
  updatedAt?: string;
  createdAt?: string;
  messageId?: string;
  inReplyTo?: string | null;
  references?: string[];
  labels?: string[];
  attachments?: SeedAttachment[];
  deliveryStatus?: 'delivered' | 'failed' | 'bounced';
  deliveryError?: string;
  bounceType?: string | null;
  spamScore?: number;
  replyMode?: string;
  isDraft?: boolean;
}

const PNG_1X1 = base64ToBytes('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9Zl1sAAAAASUVORK5CYII=');

function paragraph(...lines: string[]): string {
  return `<div dir="ltr" style="font-family:Arial,Helvetica,sans-serif;font-size:14px;line-height:1.55;color:#202124">${lines
    .map((l) => `<p style="margin:0 0 12px">${l}</p>`)
    .join('')}</div>`;
}

async function seedDemoData(env: Bindings): Promise<void> {
  const now = new Date();
  const nowIsoStr = now.toISOString();
  const hour = 3600_000;
  const hoursAgo = (h: number) => new Date(now.getTime() - h * hour).toISOString();
  const daysAgo = (d: number, h = 11, m = 0) => new Date(now.getFullYear(), now.getMonth(), now.getDate() - d, h, m, 5, 0).toISOString();
  const daysAhead = (d: number, h = 10, m = 0) => new Date(now.getFullYear(), now.getMonth(), now.getDate() + d, h, m, 0, 0).toISOString();

  // ---------- Domains ----------
  const dkimPlaceholder =
    'MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAvAeroMailDemoKeyReplaceByRotatingDKIMInAdminConsole7fQ2x9wT3kL0pR8sV5nB6mC4jH1yZ';
  const verifiedAt = daysAgo(12, 9, 30);
  const domains = [
    { id: 'seed-dom-aeromail', name: 'aeromail.app', status: 'verified', primary: 1, dkim: dkimPlaceholder, limit: 5000 },
    { id: 'seed-dom-northstar', name: 'northstar.io', status: 'verified', primary: 0, dkim: dkimPlaceholder, limit: 2000 },
    { id: 'seed-dom-acme', name: 'acme.test', status: 'pending', primary: 0, dkim: dkimPlaceholder, limit: 1000 },
  ];
  for (const d of domains) {
    const pass = (key: string, found: string) => ({ [key]: { status: 'pass', found, detail: 'Verified (demo seed)' } });
    const pending = (key: string) => ({ [key]: { status: 'pending', found: '', detail: 'Waiting for DNS records' } });
    const checks =
      d.status === 'verified'
        ? {
            ...pass('mx', '10 mx.aeromail.app'),
            ...pass('spf', 'v=spf1 include:_spf.aeromail.app ~all'),
            ...pass('dkim', `v=DKIM1; k=rsa; p=${d.dkim.slice(0, 48)}…`),
            ...pass('dmarc', `v=DMARC1; p=quarantine; rua=mailto:dmarc@${d.name}; pct=100`),
          }
        : {
            ...pending('mx'),
            ...pending('spf'),
            ...pending('dkim'),
            ...pending('dmarc'),
          };
    await env.DB.prepare(
      `INSERT OR IGNORE INTO domains (id, name, status, is_primary, catch_all, catch_all_target, dkim_selector, dkim_public_key, dkim_private_key, spf_include, mx_host, dmarc_policy, sending_policy, daily_send_limit, verified_at, last_checked_at, dns_checks, created_at, updated_at)
       VALUES (?, ?, ?, ?, 0, NULL, 'mail', ?, NULL, '_spf.aeromail.app', 'mx.aeromail.app', 'quarantine', 'allow', ?, ?, ?, ?, ?, ?)`,
    )
      .bind(
        d.id,
        d.name,
        d.status,
        d.primary,
        d.dkim,
        d.limit,
        d.status === 'verified' ? verifiedAt : null,
        d.status === 'verified' ? verifiedAt : daysAgo(1, 14, 0),
        JSON.stringify(checks),
        daysAgo(12, 9, 20),
        daysAgo(1, 14, 0),
      )
      .run();
  }

  // ---------- Users & mailboxes ----------
  const users: SeedUser[] = [
    { key: 'demo', email: 'demo@aeromail.app', displayName: 'Charlz Rider', password: 'Demo1234!', role: 'user', status: 'active', domainId: 'seed-dom-aeromail', quotaMb: 5120, dailyLimit: 200 },
    { key: 'admin', email: 'admin@aeromail.app', displayName: 'Ava Morgan', password: 'Admin123!', role: 'super_admin', status: 'active', domainId: 'seed-dom-aeromail', quotaMb: 10240, dailyLimit: 1000 },
    { key: 'jordan', email: 'jordan@aeromail.app', displayName: 'Jordan Lee', password: 'Demo1234!', role: 'admin', status: 'active', domainId: 'seed-dom-aeromail', quotaMb: 5120, dailyLimit: 500 },
    { key: 'sam', email: 'sam@aeromail.app', displayName: 'Sam Rivera', password: 'Demo1234!', role: 'support_admin', status: 'active', domainId: 'seed-dom-aeromail', quotaMb: 5120, dailyLimit: 100 },
    { key: 'dana', email: 'dana@aeromail.app', displayName: 'Dana Patel', password: 'Demo1234!', role: 'domain_admin', status: 'active', domainId: 'seed-dom-aeromail', quotaMb: 5120, dailyLimit: 200 },
    { key: 'audrey', email: 'audrey@aeromail.app', displayName: 'Audrey Kim', password: 'Demo1234!', role: 'read_only', status: 'active', domainId: 'seed-dom-aeromail', quotaMb: 2048, dailyLimit: 50 },
    { key: 'maya', email: 'maya@northstar.io', displayName: 'Maya Chen', password: 'Demo1234!', role: 'user', status: 'active', domainId: 'seed-dom-northstar', quotaMb: 5120, dailyLimit: 200 },
    { key: 'liam', email: 'liam@northstar.io', displayName: 'Liam Foster', password: 'Demo1234!', role: 'user', status: 'active', domainId: 'seed-dom-northstar', quotaMb: 5120, dailyLimit: 200 },
    { key: 'sofia', email: 'sofia@northstar.io', displayName: 'Sofia Alvarez', password: 'Demo1234!', role: 'user', status: 'suspended', domainId: 'seed-dom-northstar', quotaMb: 2048, dailyLimit: 100 },
    { key: 'noah', email: 'noah@aeromail.app', displayName: 'Noah Williams', password: 'Demo1234!', role: 'user', status: 'active', domainId: 'seed-dom-aeromail', quotaMb: 2048, dailyLimit: 150 },
  ];

  const userByEmail = new Map<string, { id: string; email: string; displayName: string; mailboxId: string; role: RoleId }>();
  for (const u of users) {
    const userId = `seed-usr-${u.key}`;
    const mailboxId = `seed-mbx-${u.key}`;
    const prefs = normalizePreferences(
      {
        signature_id: u.key === 'demo' ? 'seed-sig-demo-default' : null,
        language: 'en',
        timezone: undefined,
      } as Record<string, unknown>,
      'en',
    );
    const passwordHash = await hashPassword(u.password);
    const createdAt = daysAgo(16 - (u.key.length % 5), 10, 0);
    await env.DB.prepare(
      `INSERT OR IGNORE INTO users (id, email, display_name, password_hash, role_id, status, storage_quota_mb, daily_send_limit, timezone, language, two_factor_enabled, preferences, last_login_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'en', 0, ?, ?, ?, ?)`,
    )
      .bind(
        userId,
        u.email,
        u.displayName,
        passwordHash,
        u.role,
        u.status,
        u.quotaMb,
        u.dailyLimit,
        u.key === 'demo' ? 'Europe/London' : 'UTC',
        JSON.stringify(prefs),
        hoursAgo(2 + (u.key.length % 12)),
        createdAt,
        createdAt,
      )
      .run();
    await env.DB.prepare(
      `INSERT OR IGNORE INTO mailboxes (id, user_id, domain_id, address, is_primary, created_at) VALUES (?, ?, ?, ?, 1, ?)`,
    )
      .bind(mailboxId, userId, u.domainId, u.email, createdAt)
      .run();
    userByEmail.set(u.email, { id: userId, email: u.email, displayName: u.displayName, mailboxId, role: u.role });
  }
  const demo = userByEmail.get('demo@aeromail.app')!;
  const admin = userByEmail.get('admin@aeromail.app')!;
  const maya = userByEmail.get('maya@northstar.io')!;
  const liam = userByEmail.get('liam@northstar.io')!;
  const jordan = userByEmail.get('jordan@aeromail.app')!;

  // Dana (Domain Administrator) manages northstar.io only.
  await env.DB.prepare(`INSERT OR IGNORE INTO admin_domain_assignments (user_id, domain_id, created_at) VALUES (?, ?, ?)`)
    .bind('seed-usr-dana', 'seed-dom-northstar', verifiedAt)
    .run();

  // ---------- Signatures ----------
  const sigHtml =
    '<div dir="ltr"><p><strong>Charlz Rider</strong><br>Product Designer · Northstar Labs</p><p style="color:#5f6368">charlz@aeromail.app · aeromail.app</p></div>';
  await env.DB.prepare(
    `INSERT OR IGNORE INTO signatures (id, user_id, name, body_html, is_default, created_at, updated_at) VALUES (?, ?, ?, ?, 1, ?, ?)`,
  )
    .bind('seed-sig-demo-default', demo.id, 'Professional', sigHtml, daysAgo(10, 9, 0), daysAgo(10, 9, 0))
    .run();
  await env.DB.prepare(
    `INSERT OR IGNORE INTO signatures (id, user_id, name, body_html, is_default, created_at, updated_at) VALUES (?, ?, ?, ?, 0, ?, ?)`,
  )
    .bind('seed-sig-demo-short', demo.id, 'Short', '<div dir="ltr"><p>Thanks,<br>Charlz</p></div>', daysAgo(10, 9, 5), daysAgo(10, 9, 5))
    .run();
  await env.DB.prepare(
    `INSERT OR IGNORE INTO signatures (id, user_id, name, body_html, is_default, created_at, updated_at) VALUES (?, ?, ?, ?, 1, ?, ?)`,
  )
    .bind('seed-sig-admin', admin.id, 'Default', '<div dir="ltr"><p><strong>Ava Morgan</strong><br>Platform Administrator · AeroMail</p></div>', daysAgo(12, 9, 0), daysAgo(12, 9, 0))
    .run();

  // ---------- Labels, blocked senders, filters, forwarding ----------
  const labelDefs = [
    { id: 'seed-lbl-work', name: 'Work', color: '#1a73e8' },
    { id: 'seed-lbl-personal', name: 'Personal', color: '#188038' },
    { id: 'seed-lbl-travel', name: 'Travel', color: '#e37400' },
    { id: 'seed-lbl-receipts', name: 'Receipts', color: '#00acc1' },
    { id: 'seed-lbl-newsletters', name: 'Newsletters', color: '#a142f4' },
  ];
  for (const l of labelDefs) {
    await env.DB.prepare(`INSERT OR IGNORE INTO labels (id, user_id, name, color, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)`)
      .bind(l.id, demo.id, l.name, l.color, daysAgo(11, 9, 0), daysAgo(11, 9, 0))
      .run();
  }
  await env.DB.prepare(`INSERT OR IGNORE INTO blocked_senders (id, user_id, email, created_at) VALUES (?, ?, ?, ?)`)
    .bind('seed-blocked-1', demo.id, 'promo@superdeals.win', daysAgo(3, 12, 0))
    .run();
  await env.DB.prepare(
    `INSERT OR IGNORE INTO filters (id, user_id, name, enabled, match_field, operator, value, actions_json, sort_order, created_at, updated_at) VALUES (?, ?, ?, 1, 'subject', 'contains', ?, ?, 0, ?, ?)`,
  )
    .bind(
      'seed-filter-newsletters',
      demo.id,
      'Label newsletters',
      'newsletter',
      JSON.stringify({ label_ids: ['seed-lbl-newsletters'], mark_read: true }),
      daysAgo(9, 10, 0),
      daysAgo(9, 10, 0),
    )
    .run();
  await env.DB.prepare(
    `INSERT OR IGNORE INTO filters (id, user_id, name, enabled, match_field, operator, value, actions_json, sort_order, created_at, updated_at) VALUES (?, ?, ?, 1, 'from', 'contains', ?, ?, 1, ?, ?)`,
  )
    .bind(
      'seed-filter-maya',
      demo.id,
      'Star mail from Maya',
      'maya@northstar.io',
      JSON.stringify({ star: true, important: true, label_ids: ['seed-lbl-work'] }),
      daysAgo(9, 10, 5),
      daysAgo(9, 10, 5),
    )
    .run();
  await env.DB.prepare(
    `INSERT OR IGNORE INTO user_settings (user_id, key, value, updated_at) VALUES (?, 'forwarding', ?, ?)`,
  )
    .bind(demo.id, JSON.stringify({ enabled: false, email: '', keep_copy: true }), daysAgo(10, 9, 0))
    .run();

  // ---------- Seed email helpers ----------
  const threads = new Map<string, { id: string; subject: string; category: string; userId: string }>();

  const addEmail = async (s: SeedEmailSpec): Promise<string> => {
    const owner = userByEmail.get(s.userEmail);
    if (!owner) throw new Error(`Seed owner missing: ${s.userEmail}`);
    const folder = s.folder;
    const outbound = folder === 'sent' || folder === 'draft' || folder === 'scheduled';
    const direction = outbound ? 'outbound' : 'inbound';
    const fromName = s.fromName ?? (outbound ? owner.displayName : '');
    const fromEmail = s.fromEmail ?? (outbound ? owner.email : '');
    const domain = domainOf(owner.email);
    const messageId = s.messageId || `<seed-${s.key}@${domainOf(fromEmail) || domain}>`;
    const to = s.to || [];
    const cc = s.cc || [];
    const bcc = s.bcc || [];
    const emailId = `seed-eml-${s.key}`;
    const category = s.category || s.threadCategory || 'primary';
    const threadSubject = s.threadSubject || s.subject || '(no subject)';
    const bodyText = s.text || htmlToPlainText(s.html);
    const snippet = s.snippet || makeSnippet(bodyText || s.html, 190) || '(No content)';
    const receivedAt = folder === 'sent' || folder === 'draft' || folder === 'scheduled' ? null : s.receivedAt || nowIsoStr;
    const sentAt = folder === 'sent' ? s.sentAt || nowIsoStr : null;
    const scheduledAt = folder === 'scheduled' ? s.scheduledAt || daysAhead(2) : null;
    const createdAt = s.createdAt || sentAt || receivedAt || s.updatedAt || nowIsoStr;
    const updatedAt = s.updatedAt || sentAt || receivedAt || createdAt;

    let thread = threads.get(s.threadKey);
    if (!thread) {
      const threadId = `seed-thr-${s.threadKey}`;
      await env.DB.prepare(
        `INSERT OR IGNORE INTO email_threads (id, user_id, subject, normalized_subject, snippet, last_message_at, message_count, category, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?, ?)`,
      )
        .bind(threadId, owner.id, threadSubject, normalizeSubject(threadSubject), snippet, sentAt || receivedAt || scheduledAt || createdAt, s.threadCategory || category, createdAt, updatedAt)
        .run();
      thread = { id: threadId, subject: threadSubject, category: s.threadCategory || category, userId: owner.id };
      threads.set(s.threadKey, thread);
    }

    let attachmentSize = 0;
    const preparedAttachments: { id: string; key: string; filename: string; contentType: string; size: number }[] = [];
    for (const [idx, att] of (s.attachments || []).entries()) {
      const bytes = typeof att.content === 'string' ? new TextEncoder().encode(att.content) : att.content;
      const key = `seed/attachments/${s.key}/${idx}-${att.filename}`;
      await putBlob(env, key, bytes, { contentType: att.contentType });
      attachmentSize += bytes.byteLength;
      preparedAttachments.push({ id: `seed-att-${s.key}-${idx}`, key, filename: att.filename, contentType: att.contentType, size: bytes.byteLength });
    }
    const baseSize = new TextEncoder().encode(s.html).length + new TextEncoder().encode(bodyText).length;
    const hasAttachments = preparedAttachments.length > 0;
    const isRead = s.isRead ?? (outbound ? true : false);
    const isDraft = folder === 'draft' ? 1 : 0;
    const previousFolder = s.previousFolder ?? (folder === 'trash' ? 'inbox' : folder === 'spam' ? 'inbox' : null);
    const isSnoozed = s.isSnoozed ? 1 : 0;
    const snoozeUntil = s.isSnoozed ? s.snoozeUntil || null : null;
    const trashedAt = folder === 'trash' ? updatedAt : null;

    await env.DB.prepare(
      `INSERT OR IGNORE INTO emails (id, thread_id, user_id, mailbox_id, direction, folder, from_name, from_email, to_json, cc_json, bcc_json, reply_to_json,
         subject, body_html, body_text, snippet, category, is_read, is_starred, is_important, is_snoozed, snooze_until, previous_folder, scheduled_at,
         sent_at, received_at, created_at, updated_at, size_bytes, has_attachments, message_id, in_reply_to, references_json, is_draft, spam_score, auth_results, trashed_at, auto_forwarded)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '[]', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'local=pass', ?, 0)`,
    )
      .bind(
        emailId,
        thread.id,
        owner.id,
        owner.mailboxId,
        direction,
        folder,
        fromName,
        fromEmail,
        JSON.stringify(to),
        JSON.stringify(cc),
        JSON.stringify(bcc),
        s.subject,
        s.html,
        bodyText,
        snippet,
        category,
        isRead ? 1 : 0,
        s.isStarred ? 1 : 0,
        s.isImportant ? 1 : 0,
        isSnoozed,
        snoozeUntil,
        previousFolder,
        scheduledAt,
        sentAt,
        receivedAt,
        createdAt,
        updatedAt,
        baseSize + attachmentSize,
        hasAttachments ? 1 : 0,
        isDraft ? null : messageId,
        s.inReplyTo ? s.inReplyTo : null,
        JSON.stringify(s.references || []),
        isDraft,
        s.spamScore || 0,
        trashedAt,
      )
      .run();

    for (let i = 0; i < preparedAttachments.length; i += 1) {
      const a = preparedAttachments[i];
      await env.DB.prepare(
        `INSERT OR IGNORE INTO attachments (id, email_id, uploader_id, storage_key, filename, content_type, size_bytes, is_inline, content_id, scan_status, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 0, NULL, 'clean', ?)`,
      )
        .bind(a.id, emailId, owner.id, a.key, a.filename, a.contentType, a.size, createdAt)
        .run();
    }

    for (const labelId of s.labels || []) {
      await env.DB.prepare(`INSERT OR IGNORE INTO email_labels (email_id, label_id) VALUES (?, ?)`).bind(emailId, labelId).run();
    }

    const recipientRows: { kind: 'to' | 'cc' | 'bcc'; list: SeedAddress[] }[] = [
      { kind: 'to', list: to },
      { kind: 'cc', list: cc },
      { kind: 'bcc', list: bcc },
    ];
    let rcpIdx = 0;
    for (const group of recipientRows) {
      for (const addr of group.list) {
        await env.DB.prepare(
          `INSERT OR IGNORE INTO email_recipients (id, email_id, kind, name, address, user_id, delivery_status, created_at) VALUES (?, ?, ?, ?, ?, NULL, ?, ?)`,
        )
          .bind(
            `seed-rcp-${s.key}-${rcpIdx++}`,
            emailId,
            group.kind,
            addr.name,
            addr.email.toLowerCase(),
            folder === 'scheduled' ? 'scheduled' : folder === 'sent' ? (s.deliveryStatus || 'delivered') : 'delivered',
            createdAt,
          )
          .run();
      }
    }

    if (folder === 'draft') {
      await env.DB.prepare(
        `INSERT OR IGNORE INTO drafts (id, user_id, email_id, thread_id, to_json, cc_json, bcc_json, subject, body_html, body_text, attachment_ids, in_reply_to, references_json, reply_mode, scheduled_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)`,
      )
        .bind(
          emailId,
          owner.id,
          emailId,
          thread.id,
          JSON.stringify(to),
          JSON.stringify(cc),
          JSON.stringify(bcc),
          s.subject,
          s.html,
          bodyText,
          JSON.stringify(preparedAttachments.map((a) => a.id)),
          s.inReplyTo || null,
          JSON.stringify(s.references || []),
          s.replyMode || 'new',
          createdAt,
          updatedAt,
        )
        .run();
    }

    if (folder === 'sent') {
      const seen = new Set<string>();
      let dIdx = 0;
      for (const r of [...to.map((a) => ({ ...a, kind: 'to' as const })), ...cc.map((a) => ({ ...a, kind: 'cc' as const })), ...bcc.map((a) => ({ ...a, kind: 'bcc' as const }))]) {
        const address = r.email.toLowerCase();
        if (!isValidEmail(address) || seen.has(address)) continue;
        seen.add(address);
        const status = s.deliveryStatus || 'delivered';
        const deliveryId = `seed-dlv-${s.key}-${dIdx}`;
        const provider = domainOf(address) === 'aeromail.app' || domainOf(address) === 'northstar.io' ? 'local' : 'capture';
        dIdx += 1;
        await env.DB.prepare(
          `INSERT OR IGNORE INTO email_delivery (id, email_id, user_id, recipient_kind, recipient_address, status, provider, provider_message_id, attempts, last_error, bounce_type, queued_at, sent_at, delivered_at, failed_at, next_attempt_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, NULL, ?)`,
        )
          .bind(
            deliveryId,
            emailId,
            owner.id,
            r.kind,
            address,
            status,
            provider,
            status === 'delivered' ? `seed-msg-${s.key}-${dIdx}` : null,
            status === 'delivered' ? null : s.deliveryError || 'Delivery failed',
            status === 'bounced' ? s.bounceType || 'mailbox_not_found' : null,
            sentAt || nowIsoStr,
            sentAt || nowIsoStr,
            status === 'delivered' ? sentAt || nowIsoStr : null,
            status === 'delivered' ? null : sentAt || nowIsoStr,
            sentAt || nowIsoStr,
          )
          .run();
        const detail =
          status === 'delivered'
            ? provider === 'local'
              ? `Delivered to local mailbox ${address}`
              : 'Captured by demo sandbox transport (not sent to the internet)'
            : s.deliveryError || 'Delivery failed';
        await env.DB.prepare(
          `INSERT OR IGNORE INTO email_logs (id, delivery_id, email_id, user_id, direction, from_address, to_address, status, detail, size_bytes, provider, created_at, updated_at)
           VALUES (?, ?, ?, ?, 'outbound', ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
          .bind(`seed-log-out-${s.key}-${dIdx}`, deliveryId, emailId, owner.id, owner.email, address, status, detail, baseSize + attachmentSize, provider, sentAt || nowIsoStr, sentAt || nowIsoStr)
          .run();
      }
    } else if (folder !== 'draft' && folder !== 'scheduled') {
      const logStatus = folder === 'spam' ? 'spam' : folder === 'trash' || folder === 'archive' ? 'filtered' : 'received';
      const detail =
        folder === 'spam' ? 'Routed to Spam' : folder === 'trash' ? 'Moved to Trash' : folder === 'archive' ? 'Archived' : 'Delivered to Inbox';
      await env.DB.prepare(
        `INSERT OR IGNORE INTO email_logs (id, delivery_id, email_id, user_id, direction, from_address, to_address, status, detail, size_bytes, provider, created_at, updated_at)
         VALUES (?, NULL, ?, ?, 'inbound', ?, ?, ?, ?, ?, 'local', ?, ?)`,
      )
        .bind(`seed-log-in-${s.key}`, emailId, owner.id, fromEmail, owner.email, logStatus, detail, baseSize + attachmentSize, receivedAt || nowIsoStr, receivedAt || nowIsoStr)
        .run();
    }
    return emailId;
  };

  // ---------- Inbox: Primary ----------
  await addEmail({
    key: 'trekmail-dns', threadKey: 'trekmail-dns', userEmail: demo.email, folder: 'inbox', category: 'primary',
    fromName: 'TrekMail', fromEmail: 'support@trekmail.io', to: [{ name: 'Charlz Rider', email: demo.email }],
    subject: 'Reminder: DNS issue on charlzarmy.com still unresolved',
    html: paragraph(
      'Hi Charlz,',
      'This is a follow-up reminder. A <strong>DNS configuration issue</strong> on <strong>charlzarmy.com</strong> is still unresolved and may be affecting email delivery for your domain.',
      'We checked MX, SPF, and DKIM again at 06:04. The SPF record is still missing the include for your sending provider. Update the record in your DNS dashboard, then run verification again.',
      '— The TrekMail Deliverability Team',
    ),
    receivedAt: hoursAgo(1.1), isRead: false, isImportant: true,
  });
  await addEmail({
    key: 'q4-1', threadKey: 'q4-launch', threadSubject: 'Q4 launch plan — final review', userEmail: demo.email, folder: 'inbox', category: 'primary',
    fromName: 'Maya Chen', fromEmail: maya.email, to: [{ name: 'Charlz Rider', email: demo.email }], cc: [{ name: 'Jordan Lee', email: jordan.email }],
    subject: 'Q4 launch plan — final review',
    html: paragraph(
      'Hi Charlz,',
      'I attached the launch brief for the Q4 release. The timeline is tight: design freeze on the 27th, beta invites on the 28th, and the public announcement on the 30th.',
      'Could you review the onboarding flow and the new email templates before our sync tomorrow? I flagged two open questions in the brief.',
      'Thanks,<br>Maya',
    ),
    receivedAt: daysAgo(3, 10, 15), isRead: true, isStarred: true, isImportant: true, labels: ['seed-lbl-work'],
    messageId: '<q4-launch-1@northstar.io>',
    attachments: [{ filename: 'q4-launch-brief.txt', contentType: 'text/plain', content: 'Q4 Launch Brief\n\nDesign freeze: 27th\nBeta invites: 28th\nPublic launch: 30th\n\nOpen questions:\n1. Should existing workspaces get the new onboarding by default?\n2. Do we migrate old templates automatically or offer an import tool?\n' }],
  });
  await addEmail({
    key: 'q4-2', threadKey: 'q4-launch', userEmail: demo.email, folder: 'sent', category: 'primary',
    fromName: 'Charlz Rider', fromEmail: demo.email, to: [{ name: 'Maya Chen', email: maya.email }], cc: [{ name: 'Jordan Lee', email: jordan.email }],
    subject: 'Re: Q4 launch plan — final review',
    html: paragraph(
      'Hi Maya,',
      'Thanks — the brief looks solid. I would keep existing workspaces on the current onboarding for one release and offer the new flow as an opt-in tour. That lowers migration risk.',
      'I will send comments on the email templates by end of day.',
      'Best,<br>Charlz',
    ),
    sentAt: daysAgo(2, 16, 40), isRead: true, labels: ['seed-lbl-work'],
    messageId: '<q4-launch-2@aeromail.app>', inReplyTo: '<q4-launch-1@northstar.io>', references: ['<q4-launch-1@northstar.io>'],
  });
  await addEmail({
    key: 'q4-3', threadKey: 'q4-launch', userEmail: demo.email, folder: 'inbox', category: 'primary',
    fromName: 'Maya Chen', fromEmail: maya.email, to: [{ name: 'Charlz Rider', email: demo.email }], cc: [{ name: 'Jordan Lee', email: jordan.email }],
    subject: 'Re: Q4 launch plan — final review',
    html: paragraph(
      'Hi Charlz,',
      'I folded in the pricing feedback and the opt-in tour idea. Jordan signed off on the timeline this morning. Two asks before we lock it:',
      '<ul><li>Confirm the email template copy for the beta invite.</li><li>Review the updated pricing table in section 4.</li></ul>',
      'If you can reply before 3pm, we can ship the brief to the wider team today.',
      'Thanks!<br>Maya',
    ),
    receivedAt: hoursAgo(1.6), isRead: false, isImportant: true, labels: ['seed-lbl-work'],
    messageId: '<q4-launch-3@northstar.io>', inReplyTo: '<q4-launch-2@aeromail.app>', references: ['<q4-launch-1@northstar.io>', '<q4-launch-2@aeromail.app>'],
  });
  await addEmail({
    key: 'chatgpt-hair', threadKey: 'chatgpt-hair', userEmail: demo.email, folder: 'inbox', category: 'primary',
    fromName: 'ChatGPT', fromEmail: 'noreply@openai.com', to: [{ name: 'Charlz Rider', email: demo.email }],
    subject: 'Preview a new hair colour on your photo',
    html: paragraph(
      'Hi Charlz,',
      'See two shades side by side on the same photo. Upload a selfie and describe the look you want — from a subtle gloss to a bold copper.',
      'Try it in ChatGPT →',
    ),
    receivedAt: hoursAgo(3.4), isRead: true,
  });
  await addEmail({
    key: 'figma-mobile', threadKey: 'figma-mobile', userEmail: demo.email, folder: 'inbox', category: 'primary',
    fromName: 'Figma', fromEmail: 'notifications@figma.com', to: [{ name: 'Charlz Rider', email: demo.email }],
    subject: 'Maya Chen shared “AeroMail — Mobile flows” with you',
    html: paragraph(
      'Maya Chen invited you to review <strong>AeroMail — Mobile flows</strong>.',
      'She left 4 comments on the compose flow and 2 on the new inbox list density.',
      '<a href="https://www.figma.com/">Open in Figma</a>',
    ),
    receivedAt: hoursAgo(4.6), isRead: false, isImportant: true, labels: ['seed-lbl-work'],
    attachments: [{ filename: 'mobile-flow-notes.txt', contentType: 'text/plain', content: 'Mobile flow review notes\n\n- Compose should open full screen under 640px\n- Keep toolbar actions in a bottom sheet\n- Test narrow row density with long senders\n' }],
  });
  await addEmail({
    key: 'priya-coffee', threadKey: 'priya-coffee', userEmail: demo.email, folder: 'inbox', category: 'primary',
    fromName: 'Priya Nair', fromEmail: 'priya@brightdesk.co', to: [{ name: 'Charlz Rider', email: demo.email }],
    subject: 'Coffee next week?',
    html: paragraph(
      'Hey Charlz,',
      'It has been ages! I am in Manchester on Tuesday and Wednesday. Free for a flat white near Oxford Road?',
      'Priya',
    ),
    receivedAt: daysAgo(2, 9, 20), isRead: true, labels: ['seed-lbl-personal'],
  });
  await addEmail({
    key: 'nina-lunch', threadKey: 'nina-lunch', userEmail: demo.email, folder: 'inbox', category: 'primary',
    fromName: 'Nina Patel', fromEmail: 'nina.patel@gmail.com', to: [{ name: 'Charlz Rider', email: demo.email }],
    subject: 'Photos from Sunday lunch',
    html: paragraph(
      'Here are the photos from Sunday! The one of Dad with the Yorkshire pudding is my favourite.',
      'Send me the recipe for the roast carrots when you get a chance.',
      'Lots of love,<br>Nina',
    ),
    receivedAt: daysAgo(4, 19, 5), isRead: true, labels: ['seed-lbl-personal'],
    attachments: [{ filename: 'sunday-lunch.png', contentType: 'image/png', content: PNG_1X1 }],
  });
  await addEmail({
    key: 'ethan-trail', threadKey: 'ethan-trail', userEmail: demo.email, folder: 'inbox', category: 'primary',
    fromName: 'Ethan Brooks', fromEmail: 'ethan@fieldnote.io', to: [{ name: 'Charlz Rider', email: demo.email }],
    subject: 'Trail notes from the weekend',
    html: paragraph(
      'Mate, the ridge route was incredible. Cold start, clear skies, and not a single soul until the summit.',
      'I mapped the route and wrote up the notes. Next time we should camp at the lower tarn and start before sunrise.',
      'Ethan',
    ),
    receivedAt: daysAgo(3, 18, 40), isRead: false, isStarred: true, labels: ['seed-lbl-personal'],
  });
  await addEmail({
    key: 'sofia-contract', threadKey: 'sofia-contract', userEmail: demo.email, folder: 'inbox', category: 'primary',
    fromName: 'Sofia Alvarez', fromEmail: 'sofia@northstar.io', to: [{ name: 'Charlz Rider', email: demo.email }],
    subject: 'Contract renewal — feedback needed',
    html: paragraph(
      'Hi Charlz,',
      'Before we send the renewal paperwork to legal, could you look at the updated scope and the three new clauses? The main change is the design retainer moving to a monthly rolling agreement.',
      'I need your feedback by Friday so we can keep the January start date.',
      'Best,<br>Sofia',
    ),
    receivedAt: daysAgo(1, 13, 10), isRead: false, isImportant: true, labels: ['seed-lbl-work'],
  });
  await addEmail({
    key: 'jordan-welcome', threadKey: 'jordan-welcome', userEmail: demo.email, folder: 'inbox', category: 'primary',
    fromName: 'Jordan Lee', fromEmail: jordan.email, to: [{ name: 'Charlz Rider', email: demo.email }],
    subject: 'Welcome to the admin team',
    html: paragraph(
      'Hi Charlz,',
      'Your workspace is all set up. As a quick reminder, message content stays private: only delivery metadata appears in administrator logs, and any exceptional access is recorded in the audit trail.',
      'Shout if you need anything,<br>Jordan',
    ),
    receivedAt: daysAgo(5, 11, 15), isRead: true, labels: ['seed-lbl-work'],
  });
  await addEmail({
    key: 'maya-review', threadKey: 'design-review', threadSubject: 'Design review notes', userEmail: demo.email, folder: 'inbox', category: 'primary',
    fromName: 'Maya Chen', fromEmail: maya.email, to: [{ name: 'Charlz Rider', email: demo.email }],
    subject: 'Design review notes',
    html: paragraph(
      'Hi Charlz,',
      'Notes from today’s design review:',
      '<ul><li>Search bar should stay centred at desktop widths.</li><li>Use the lighter shadow for hovered rows.</li><li>Keep one accent colour per theme.</li></ul>',
      'I will update the Figma library tomorrow.',
      'Maya',
    ),
    receivedAt: daysAgo(2, 14, 5), isRead: true, isStarred: true, labels: ['seed-lbl-work'],
    messageId: '<design-review-1@northstar.io>',
  });
  await addEmail({
    key: 'maya-renewal-snoozed', threadKey: 'maya-renewal-snoozed', userEmail: demo.email, folder: 'inbox', category: 'primary',
    fromName: 'Maya Chen', fromEmail: maya.email, to: [{ name: 'Charlz Rider', email: demo.email }],
    subject: 'Contract renewal follow-up',
    html: paragraph(
      'Hi Charlz,',
      'Quick follow-up on the renewal: Sofia needs our final scope notes before the end of the week. I have put them in a shared doc.',
      'Talk soon,<br>Maya',
    ),
    receivedAt: hoursAgo(5.2), isRead: true, isSnoozed: true, snoozeUntil: daysAhead(1, 8, 30), labels: ['seed-lbl-work'], isImportant: true,
  });
  await addEmail({
    key: 'wanderly-flight', threadKey: 'wanderly-flight', userEmail: demo.email, folder: 'archive', category: 'primary',
    fromName: 'Wanderly', fromEmail: 'bookings@wanderly.travel', to: [{ name: 'Charlz Rider', email: demo.email }],
    subject: 'Flight confirmation — LIS 204',
    html: paragraph(
      'Your trip to Lisbon is confirmed.',
      '<strong>Flight LIS 204</strong> · Departure 08:40 · Gate closes 08:05 · Booking reference <strong>Q4-LIS-88X</strong>',
      'Have a great trip!',
    ),
    receivedAt: daysAgo(8, 12, 0), isRead: true, labels: ['seed-lbl-travel'],
  });
  await addEmail({
    key: 'storage-summary', threadKey: 'storage-summary', userEmail: demo.email, folder: 'archive', category: 'primary',
    fromName: 'AeroMail Billing', fromEmail: 'billing@aeromail.app', to: [{ name: 'Charlz Rider', email: demo.email }],
    subject: 'Your annual storage summary',
    html: paragraph(
      'Here is your annual workspace summary.',
      'You are using a small fraction of your storage quota. Attachments are counted toward your quota; messages and labels are not.',
      'Thank you for using AeroMail.',
    ),
    receivedAt: daysAgo(9, 8, 45), isRead: true, labels: ['seed-lbl-receipts'],
  });

  // ---------- Promotions ----------
  await addEmail({
    key: 'promo-chickens', threadKey: 'promo-chickens', userEmail: demo.email, folder: 'inbox', category: 'promotions',
    fromName: 'Discount Experts', fromEmail: 'offers@discount-experts.co.uk', to: [{ name: 'Charlz Rider', email: demo.email }],
    subject: 'CONFIRMED: Your Access Is Ready — Light-Up Chickens with Scarf Decoration - 1, 2 or 3 Designs',
    html: paragraph(
      'Your early access is confirmed!',
      '1, 2 or 3 Light-Up Chickens with Scarf Decoration · Christmas Bedding Sets · 3 Designs & 4 Sizes · Light-Up 2D Reindeer Outdoor Decorations',
      'These prices are reserved for the next 24 hours. <a href="https://example.com/offers">Shop the collection</a>. Unsubscribe at any time.',
    ),
    receivedAt: hoursAgo(2.7), isRead: false,
  });
  await addEmail({
    key: 'promo-clearance', threadKey: 'promo-clearance', userEmail: demo.email, folder: 'inbox', category: 'promotions',
    fromName: 'Discount Experts', fromEmail: 'offers@discount-experts.co.uk', to: [{ name: 'Charlz Rider', email: demo.email }],
    subject: 'Giant Clearance: Massive Savings Inside!',
    html: paragraph(
      'Clearance is live — save up to 70% across the warehouse.',
      'USB Remote Control Helicopter · 30cm Extra-Deep Fitted Bed Sheets · 3-in-1 GPS Tracker Key Rings · Apple iPhone accessories and more.',
      'Prices end Sunday or while stock lasts. Unsubscribe from offers.',
    ),
    receivedAt: daysAgo(1, 17, 30), isRead: true,
  });
  await addEmail({
    key: 'promo-five-off', threadKey: 'promo-five-off', userEmail: demo.email, folder: 'inbox', category: 'promotions',
    fromName: 'Discount Experts', fromEmail: 'offers@discount-experts.co.uk', to: [{ name: 'Charlz Rider', email: demo.email }],
    subject: '✨ Your first order deserves £5 off',
    html: paragraph(
      'A little thank-you for being here: £5 off your first order.',
      'Deep-Sleep Memory Foam Mattress · Ultra Android Smartphone · 4 Colours · Extra-Thick Comfort Design (5 Sizes).',
      'Use code WELCOME5 at checkout. Unsubscribe.',
    ),
    receivedAt: daysAgo(2, 12, 20), isRead: true,
  });
  await addEmail({
    key: 'promo-100web', threadKey: 'promo-100web', userEmail: demo.email, folder: 'inbox', category: 'promotions',
    fromName: '100WebSpace', fromEmail: 'billing@100webspace.com', to: [{ name: 'Charlz Rider', email: demo.email }],
    subject: "100WS hosting account 'charid2' expired 14 days ago.",
    html: paragraph(
      'Dear Charlz Rider,',
      'We would like to inform you that your hosting account <strong>charid2</strong> has expired 14 days ago. Currently, your website and e-mail addresses are suspended and your data will be removed after the grace period.',
      'Renew now to restore your services. Unsubscribe from renewal reminders.',
    ),
    receivedAt: daysAgo(1, 8, 5), isRead: false,
  });
  await addEmail({
    key: 'promo-sendpulse', threadKey: 'promo-sendpulse', userEmail: demo.email, folder: 'inbox', category: 'promotions',
    fromName: 'SendPulse', fromEmail: 'news@sendpulse.com', to: [{ name: 'Charlz Rider', email: demo.email }],
    subject: 'Improve your results with A/B testing!',
    html: paragraph(
      'Hello CJ Rider,',
      'Did you know that you can easily improve your email campaign results? A/B tests allow you to compare different subject lines or email content and send the winner automatically.',
      'Read our guide and boost your open rate. Unsubscribe from the newsletter.',
    ),
    receivedAt: daysAgo(1, 9, 45), isRead: false,
  });
  await addEmail({
    key: 'promo-trekdeals', threadKey: 'promo-trekdeals', userEmail: demo.email, folder: 'inbox', category: 'promotions',
    fromName: 'TrekMail Deals', fromEmail: 'deals@trekmail.io', to: [{ name: 'Charlz Rider', email: demo.email }],
    subject: 'Outdoor gear up to 40% off this week',
    html: paragraph(
      'Pack lighter, go further. Save up to 40% on waterproof shells, trail shoes, and sleeping bags.',
      'Free delivery on orders over £60. Offer ends Sunday. Unsubscribe from TrekMail Deals.',
    ),
    receivedAt: daysAgo(2, 8, 30), isRead: true,
  });
  await addEmail({
    key: 'promo-wanderly', threadKey: 'promo-wanderly', userEmail: demo.email, folder: 'inbox', category: 'promotions',
    fromName: 'Wanderly', fromEmail: 'inspiration@wanderly.travel', to: [{ name: 'Charlz Rider', email: demo.email }],
    subject: '48 hours in Lisbon: member fares from £39',
    html: paragraph(
      'Pastel streets, custard tarts, and rooftop views. Lisbon is calling.',
      'Member fares start at £39 one way this week. Book by Thursday. Unsubscribe from travel inspiration.',
    ),
    receivedAt: daysAgo(3, 7, 50), isRead: false,
  });
  await addEmail({
    key: 'promo-fitshop', threadKey: 'promo-fitshop', userEmail: demo.email, folder: 'inbox', category: 'promotions',
    fromName: 'FitShop', fromEmail: 'hello@fitshop.example', to: [{ name: 'Charlz Rider', email: demo.email }],
    subject: 'Boxing Day drop: 30% off everything',
    html: paragraph(
      'The Boxing Day drop is here. 30% off everything with code RESET30.',
      'New training tees, hoodies, and recovery gear. Shop now — offer ends midnight. Unsubscribe.',
    ),
    receivedAt: daysAgo(2, 10, 10), isRead: true,
  });
  await addEmail({
    key: 'promo-booknook', threadKey: 'promo-booknook', userEmail: demo.email, folder: 'inbox', category: 'promotions',
    fromName: 'BookNook', fromEmail: 'reads@booknook.example', to: [{ name: 'Charlz Rider', email: demo.email }],
    subject: 'Your reading list is waiting — 20% off bestsellers',
    html: paragraph(
      'New year, new shelf. Save 20% on this month’s bestsellers, including our pick for January.',
      'Your first book ships free. Unsubscribe from BookNook offers.',
    ),
    receivedAt: daysAgo(4, 15, 25), isRead: true,
  });
  await addEmail({
    key: 'promo-homecraft', threadKey: 'promo-homecraft', userEmail: demo.email, folder: 'inbox', category: 'promotions',
    fromName: 'HomeCraft', fromEmail: 'offers@homecraft.example', to: [{ name: 'Charlz Rider', email: demo.email }],
    subject: 'Last chance: free shipping on orders over £50',
    html: paragraph(
      'The winter sale ends tonight. Use code COSY at checkout for free shipping on orders over £50.',
      'Shop throws, candles, and kitchen essentials. Last chance — sale ends at midnight. Unsubscribe.',
    ),
    receivedAt: daysAgo(5, 13, 40), isRead: true,
  });

  // ---------- Social ----------
  await addEmail({
    key: 'social-linkedin-nyx', threadKey: 'social-linkedin-nyx', userEmail: demo.email, folder: 'inbox', category: 'social',
    fromName: 'LinkedIn', fromEmail: 'messages-noreply@linkedin.com', to: [{ name: 'Charlz Rider', email: demo.email }],
    subject: 'Nyx, Manchester Area, United Kingdom is on a roll. 🔥',
    html: paragraph(
      'Nyx is on a roll.',
      '186933 Manchester Area, United Kingdom professionals solved LinkedIn Games this week. Can you beat their score?',
      'See how you compare. Unsubscribe from LinkedIn messages.',
    ),
    receivedAt: hoursAgo(2.1), isRead: false,
  });
  await addEmail({
    key: 'social-linkedin-aldi', threadKey: 'social-linkedin-aldi', userEmail: demo.email, folder: 'inbox', category: 'social',
    fromName: 'LinkedIn', fromEmail: 'messages-noreply@linkedin.com', to: [{ name: 'Charlz Rider', email: demo.email }],
    subject: 'Aldi UK Director of Warehouse Operations recently posted',
    html: paragraph(
      'After 12 incredible years, it is time to say goodbye to Aldi. Read the latest post from a leader in your network.',
      'See the full post on LinkedIn. Unsubscribe from LinkedIn messages.',
    ),
    receivedAt: daysAgo(1, 7, 20), isRead: false,
  });
  await addEmail({
    key: 'social-discord-boost', threadKey: 'social-discord-boost', userEmail: demo.email, folder: 'inbox', category: 'social',
    fromName: 'Discord', fromEmail: 'noreply@discord.com', to: [{ name: 'Charlz Rider', email: demo.email }],
    subject: "Hadp, don't lose your Boost & custom emojis!",
    html: paragraph(
      'Hadp, don’t lose your Boost & custom emojis!',
      'Hmm, your payment for your Nitro subscription didn’t go through. If you didn’t allow Forms for Google Docs access to your account data, update your payment method to keep your perks.',
      'Manage your subscription in Discord.',
    ),
    receivedAt: daysAgo(1, 18, 15), isRead: false,
  });
  await addEmail({
    key: 'social-discord-nitro', threadKey: 'social-discord-nitro', userEmail: demo.email, folder: 'inbox', category: 'social',
    fromName: 'Discord', fromEmail: 'noreply@discord.com', to: [{ name: 'Charlz Rider', email: demo.email }],
    subject: 'Hadp, your Nitro payment needs attention',
    html: paragraph(
      'Heads up, Hadp — we couldn’t process your latest Nitro payment.',
      'Update your payment method before the next billing date to keep your Boost and custom emojis.',
      'Open billing settings in Discord.',
    ),
    receivedAt: daysAgo(2, 16, 35), isRead: true,
  });
  await addEmail({
    key: 'social-discord-verify', threadKey: 'social-discord-verify', userEmail: demo.email, folder: 'inbox', category: 'social',
    fromName: 'Discord', fromEmail: 'noreply@discord.com', to: [{ name: 'Charlz Rider', email: demo.email }],
    subject: 'Verify email address for Discord',
    html: paragraph(
      'Hey joshua hudson, thanks for registering for an account on Discord! Before we get started, we just need to confirm that this is you.',
      'Click below to verify your email address. This link expires in 24 hours.',
    ),
    receivedAt: daysAgo(2, 11, 25), isRead: true,
  });
  await addEmail({
    key: 'social-reddit-showoff', threadKey: 'social-reddit-showoff', userEmail: demo.email, folder: 'inbox', category: 'social',
    fromName: 'Reddit', fromEmail: 'noreply@reddit.com', to: [{ name: 'Charlz Rider', email: demo.email }],
    subject: 'r/webdev: Showoff Saturday is live',
    html: paragraph(
      'Show us what you built this week!',
      'Share your side projects, redesigns, and experiments in the weekly Showoff Saturday thread.',
      'Open Reddit to join the conversation. Unsubscribe from community digests.',
    ),
    receivedAt: daysAgo(3, 16, 0), isRead: true,
  });
  await addEmail({
    key: 'social-instagram-photos', threadKey: 'social-instagram-photos', userEmail: demo.email, folder: 'inbox', category: 'social',
    fromName: 'Instagram', fromEmail: 'notification@instagram.com', to: [{ name: 'Charlz Rider', email: demo.email }],
    subject: 'maya.chen and 4 others shared new photos',
    html: paragraph(
      'maya.chen and 4 others shared new photos.',
      'See what your friends have been up to this week on Instagram.',
      'Unsubscribe from email notifications.',
    ),
    receivedAt: daysAgo(4, 20, 10), isRead: true,
  });

  // ---------- Updates ----------
  await addEmail({
    key: 'update-google-security', threadKey: 'update-google-security', userEmail: demo.email, folder: 'inbox', category: 'updates',
    fromName: 'Google', fromEmail: 'no-reply@accounts.google.com', to: [{ name: 'Charlz Rider', email: demo.email }],
    subject: 'Security alert',
    html: paragraph(
      'A new sign-in on Windows',
      'Your Google Account <strong>charlztheddev@gmail.com</strong> was just used to sign in on a new Windows device in Manchester, United Kingdom.',
      'If this was you, no action is needed. If not, review your recent security activity and change your password.',
    ),
    receivedAt: hoursAgo(3.8), isRead: false,
  });
  await addEmail({
    key: 'update-google-forms', threadKey: 'update-google-forms', userEmail: demo.email, folder: 'inbox', category: 'updates',
    fromName: 'Google', fromEmail: 'no-reply@accounts.google.com', to: [{ name: 'Charlz Rider', email: demo.email }],
    subject: 'You shared some Google Account data with Forms for Google Docs',
    html: paragraph(
      'You allowed Forms for Google Docs access to some of your Google Account data.',
      'Keep track of the Google Account data <strong>charlztheddev@gmail.com</strong> shared with Forms for Google Docs. You are receiving this email because you used Sign in with Google.',
      'Review access at myaccount.google.com.',
    ),
    receivedAt: daysAgo(2, 13, 5), isRead: true,
  });
  await addEmail({
    key: 'update-github-advisory', threadKey: 'update-github-advisory', userEmail: demo.email, folder: 'inbox', category: 'updates',
    fromName: 'GitHub', fromEmail: 'notifications@github.com', to: [{ name: 'Charlz Rider', email: demo.email }],
    subject: '[aeromail/platform] Security advisory for a dependency',
    html: paragraph(
      'A dependency in <strong>aeromail/platform</strong> has a published security advisory.',
      'A moderate-severity issue affects versions before 4.2.1. Update the lockfile and run the test suite before your next deployment.',
      'View the advisory on GitHub.',
    ),
    receivedAt: daysAgo(1, 10, 55), isRead: false, labels: ['seed-lbl-work'], isImportant: true,
  });
  await addEmail({
    key: 'update-stripe-invoice', threadKey: 'update-stripe-invoice', userEmail: demo.email, folder: 'inbox', category: 'updates',
    fromName: 'Stripe', fromEmail: 'billing@stripe.com', to: [{ name: 'Charlz Rider', email: demo.email }],
    subject: 'Your December invoice is ready',
    html: paragraph(
      'Your invoice for December is ready to view.',
      '<strong>Northstar Labs · AeroMail Workspace</strong><br>Invoice #INV-2026-1294 · £48.00 · Paid automatically on 23 Dec 2026',
      'Thank you for your business.',
    ),
    receivedAt: daysAgo(2, 7, 35), isRead: true, labels: ['seed-lbl-receipts'],
    attachments: [{ filename: 'invoice-2026-12.txt', contentType: 'text/plain', content: 'AeroMail Workspace Invoice\nInvoice: INV-2026-1294\nDate: 23 Dec 2026\nPlan: Team (monthly)\nSeats: 3\nTotal: GBP 48.00\nStatus: Paid\n' }],
  });
  await addEmail({
    key: 'update-upwork', threadKey: 'update-upwork', userEmail: demo.email, folder: 'inbox', category: 'updates',
    fromName: 'Upwork', fromEmail: 'notifications@upwork.com', to: [{ name: 'Charlz Rider', email: demo.email }],
    subject: 'New invitations to submit proposals',
    html: paragraph(
      'You have 3 new invitations to submit proposals.',
      'Two clients are looking for product design help on design systems, and one needs a landing page refresh before January.',
      'Review invitations on Upwork.',
    ),
    receivedAt: daysAgo(2, 9, 10), isRead: true,
  });
  await addEmail({
    key: 'update-cloudflare-zone', threadKey: 'update-cloudflare-zone', userEmail: demo.email, folder: 'inbox', category: 'updates',
    fromName: 'Cloudflare', fromEmail: 'noreply@cloudflare.com', to: [{ name: 'Charlz Rider', email: demo.email }],
    subject: 'Your zone charlzarmy.com is now active',
    html: paragraph(
      'Great news — <strong>charlzarmy.com</strong> is now active on Cloudflare.',
      'Your nameservers are configured correctly and traffic is being routed through the edge. You can now enable Email Routing and add DNS records for mail.',
      'Open the Cloudflare dashboard to finish setup.',
    ),
    receivedAt: daysAgo(4, 9, 30), isRead: true,
  });
  await addEmail({
    key: 'update-vercel-deploy', threadKey: 'update-vercel-deploy', userEmail: demo.email, folder: 'inbox', category: 'updates',
    fromName: 'Vercel', fromEmail: 'notifications@vercel.com', to: [{ name: 'Charlz Rider', email: demo.email }],
    subject: 'Deployment ready: aeromail-web',
    html: paragraph(
      'Your deployment is ready.',
      '<strong>Project:</strong> aeromail-web<br><strong>Environment:</strong> Preview<br><strong>Commit:</strong> “Polish compose autosave”',
      'View the deployment in your dashboard.',
    ),
    receivedAt: daysAgo(1, 15, 45), isRead: false,
  });
  await addEmail({
    key: 'update-notion-digest', threadKey: 'update-notion-digest', userEmail: demo.email, folder: 'inbox', category: 'updates',
    fromName: 'Notion', fromEmail: 'digest@mail.notion.so', to: [{ name: 'Charlz Rider', email: demo.email }],
    subject: 'Your weekly workspace digest',
    html: paragraph(
      'Here is what changed in your workspace this week.',
      '6 pages updated · 3 comments resolved · 2 databases edited · 1 new template added to Design Ops.',
      'Open Notion to catch up.',
    ),
    receivedAt: daysAgo(3, 8, 0), isRead: true,
  });
  await addEmail({
    key: 'update-linear-digest', threadKey: 'update-linear-digest', userEmail: demo.email, folder: 'inbox', category: 'updates',
    fromName: 'Linear', fromEmail: 'notifications@linear.app', to: [{ name: 'Charlz Rider', email: demo.email }],
    subject: 'Your team moved 14 issues forward',
    html: paragraph(
      'Your team moved 14 issues forward this week.',
      '8 completed · 4 in review · 2 blocked. The mobile compose flow is the only item waiting on your review.',
      'Open Linear to view the cycle.',
    ),
    receivedAt: daysAgo(5, 9, 15), isRead: true,
  });

  // ---------- Sent (separate threads) ----------
  await addEmail({
    key: 'sent-invoice-reminder', threadKey: 'sent-invoice-reminder', userEmail: demo.email, folder: 'sent',
    to: [{ name: 'Accounts', email: 'billing@oldvendor.invalid' }],
    subject: 'Invoice reminder — December',
    html: paragraph('Hi team,', 'Just a reminder that invoice #4821 is now overdue. Could you confirm the payment status?', 'Thanks,<br>Charlz'),
    sentAt: daysAgo(2, 11, 20), deliveryStatus: 'failed', deliveryError: '550 5.7.1 Policy rejection — recipient domain refused the message (demo).',
  });
  await addEmail({
    key: 'sent-partnership', threadKey: 'sent-partnership', userEmail: demo.email, folder: 'sent',
    to: [{ name: 'Partnerships', email: 'partnerships@unknown-startup.invalid' }],
    subject: 'Partnership follow-up',
    html: paragraph('Hello,', 'Following up on our conversation about the AeroMail integration. Let me know if you would like a short demo.', 'Best,<br>Charlz'),
    sentAt: daysAgo(3, 15, 10), deliveryStatus: 'bounced', deliveryError: '550 5.1.1 Recipient address rejected — mailbox not found (demo).', bounceType: 'mailbox_not_found',
  });
  await addEmail({
    key: 'sent-priya', threadKey: 'sent-priya', userEmail: demo.email, folder: 'sent',
    to: [{ name: 'Priya Nair', email: 'priya@brightdesk.co' }],
    subject: 'Re: Coffee next week?',
    html: paragraph('Hi Priya,', 'Tuesday works for me — how about 11am at the café on Oxford Road?', 'Charlz'),
    sentAt: daysAgo(1, 10, 35),
  });
  await addEmail({
    key: 'sent-beta', threadKey: 'sent-beta', userEmail: demo.email, folder: 'sent',
    to: [{ name: 'Jordan Lee', email: jordan.email }, { name: 'Maya Chen', email: maya.email }, { name: 'Liam Foster', email: liam.email }],
    subject: 'AeroMail beta rollout',
    html: paragraph(
      'Hi all,',
      'The beta rollout checklist is ready. Please focus on compose autosave, attachments, and search operators this week.',
      'We will review feedback together on Friday.',
      'Charlz',
    ),
    sentAt: daysAgo(4, 9, 50),
  });
  await addEmail({
    key: 'sent-ethan', threadKey: 'sent-ethan', userEmail: demo.email, folder: 'sent',
    to: [{ name: 'Ethan Brooks', email: 'ethan@fieldnote.io' }],
    subject: 'Re: Trail notes from the weekend',
    html: paragraph('Mate, that route looks brilliant. I am in for the tarn camp next month.', 'Charlz'),
    sentAt: daysAgo(3, 19, 20),
  });
  await addEmail({
    key: 'sent-sofia', threadKey: 'sent-sofia', userEmail: demo.email, folder: 'sent',
    to: [{ name: 'Sofia Alvarez', email: 'sofia@northstar.io' }],
    subject: 'Contract renewal — our questions',
    html: paragraph(
      'Hi Sofia,',
      'Thanks for sending the renewal. My notes are attached. The rolling retainer works for us if we can keep the 30-day notice period.',
      'Can we discuss clause 4 on Thursday?',
      'Best,<br>Charlz',
    ),
    sentAt: daysAgo(2, 14, 15), labels: ['seed-lbl-work'],
    attachments: [{ filename: 'renewal-notes.txt', contentType: 'text/plain', content: 'Renewal notes\n\n- Keep 30-day notice period\n- Confirm design retainer scope\n- Clause 4: clarify extra workshop rates\n' }],
  });

  // ---------- Drafts ----------
  await addEmail({
    key: 'draft-newsletter', threadKey: 'draft-newsletter', threadSubject: 'Ideas for the January newsletter', userEmail: demo.email, folder: 'draft',
    to: [{ name: 'Maya Chen', email: maya.email }], subject: 'Ideas for the January newsletter',
    html: paragraph('Hey team,', 'Here is a first outline for the January newsletter:', '<ul><li>A year in review: our favourite design updates</li><li>Three inbox habits that save time</li><li>What is coming next in AeroMail</li></ul>', 'Thoughts?'),
    updatedAt: hoursAgo(0.8), createdAt: hoursAgo(0.9), isRead: true, replyMode: 'new',
  });
  await addEmail({
    key: 'draft-design-reply', threadKey: 'design-review', userEmail: demo.email, folder: 'draft',
    to: [{ name: 'Maya Chen', email: maya.email }], subject: 'Re: Design review notes',
    html: paragraph('Hi Maya,', 'Thanks for the notes — I agree on all three points. Let us keep the lighter hover shadow and check the centred search on 1280px screens.'),
    updatedAt: daysAgo(1, 17, 10), createdAt: daysAgo(1, 17, 0), isRead: true, replyMode: 'reply',
    messageId: undefined, inReplyTo: '<design-review-1@northstar.io>', references: ['<design-review-1@northstar.io>'],
  });

  // ---------- Scheduled ----------
  await addEmail({
    key: 'scheduled-product-update', threadKey: 'scheduled-product-update', threadSubject: 'Monthly product update — December', userEmail: demo.email, folder: 'scheduled',
    to: [{ name: 'Maya Chen', email: maya.email }, { name: 'Liam Foster', email: liam.email }, { name: 'Jordan Lee', email: jordan.email }],
    subject: 'Monthly product update — December',
    html: paragraph(
      'Hi team,',
      'Here is the December product update: compose autosave is now faster, search understands more operators, and contacts can be imported from CSV.',
      'The full release notes are in the shared workspace.',
      'Charlz',
    ),
    scheduledAt: daysAhead(2, 9, 0), createdAt: hoursAgo(6), isRead: true,
  });

  // ---------- Spam ----------
  await addEmail({
    key: 'spam-prize', threadKey: 'spam-prize', userEmail: demo.email, folder: 'spam',
    fromName: 'Super Deals', fromEmail: 'promo@superdeals.win', to: [{ name: 'Charlz Rider', email: demo.email }],
    subject: 'You have won a £500 gift card — claim now!',
    html: paragraph('CONGRATULATIONS! You have been selected to receive a £500 gift card.', 'Claim your prize within 24 hours by confirming your details. This is 100% free and guaranteed.'),
    receivedAt: daysAgo(1, 21, 15), isRead: false, spamScore: 8.5,
  });
  await addEmail({
    key: 'spam-refund', threadKey: 'spam-refund', userEmail: demo.email, folder: 'spam',
    fromName: 'Secure Billing', fromEmail: 'refunds@secure-billing.top', to: [{ name: 'Charlz Rider', email: demo.email }],
    subject: 'Final notice: claim your refund',
    html: paragraph('Our records show you are owed a refund of £184.50.', 'Act now and submit your bank details to release the wire transfer.'),
    receivedAt: daysAgo(3, 4, 5), isRead: true, spamScore: 9.2,
  });

  // ---------- Trash ----------
  await addEmail({
    key: 'trash-newsletter', threadKey: 'trash-newsletter', userEmail: demo.email, folder: 'trash',
    fromName: 'Weekly Roundup', fromEmail: 'news@example.com', to: [{ name: 'Charlz Rider', email: demo.email }],
    subject: 'Old newsletter you no longer need',
    html: paragraph('This is an older newsletter kept in Trash as a demo. Restore it to Inbox or delete it forever.'),
    receivedAt: daysAgo(6, 8, 30), isRead: true, previousFolder: 'inbox',
  });
  await addEmail({
    key: 'trash-promo', threadKey: 'trash-promo', userEmail: demo.email, folder: 'trash',
    fromName: 'Flash Sale', fromEmail: 'flash@deals.example', to: [{ name: 'Charlz Rider', email: demo.email }],
    subject: 'Flash sale ends tonight',
    html: paragraph('A short flash sale message. It was moved to Trash.'),
    receivedAt: daysAgo(7, 16, 20), isRead: true, previousFolder: 'promotions',
  });

  // Update thread aggregates to match the inserted messages.
  await env.DB.prepare(
    `UPDATE email_threads SET
       message_count = (SELECT COUNT(*) FROM emails e WHERE e.thread_id = email_threads.id),
       snippet = COALESCE((SELECT e.snippet FROM emails e WHERE e.thread_id = email_threads.id ORDER BY COALESCE(e.sent_at, e.received_at, e.scheduled_at, e.updated_at, e.created_at) DESC LIMIT 1), snippet),
       last_message_at = COALESCE((SELECT COALESCE(e.sent_at, e.received_at, e.scheduled_at, e.updated_at, e.created_at) FROM emails e WHERE e.thread_id = email_threads.id ORDER BY COALESCE(e.sent_at, e.received_at, e.scheduled_at, e.updated_at, e.created_at) DESC LIMIT 1), last_message_at)`,
  ).run();
  await env.DB.prepare(`DELETE FROM email_threads WHERE message_count = 0`).run();

  // A couple of messages for other users so admin metrics and scoped views have real data.
  await addEmail({
    key: 'maya-inbox-1', threadKey: 'maya-inbox-1', userEmail: maya.email, folder: 'inbox', category: 'primary',
    fromName: 'Charlz Rider', fromEmail: demo.email, to: [{ name: 'Maya Chen', email: maya.email }],
    subject: 'Re: Design review notes', html: paragraph('Hi Maya,', 'Thanks for the notes — I agree on all three points. Let us keep the lighter hover shadow.'),
    receivedAt: daysAgo(2, 14, 25), isRead: true, labels: [],
  });
  await addEmail({
    key: 'maya-inbox-2', threadKey: 'maya-inbox-2', userEmail: maya.email, folder: 'inbox', category: 'updates',
    fromName: 'Northstar IT', fromEmail: 'it@northstar.io', to: [{ name: 'Maya Chen', email: maya.email }],
    subject: 'Password rotation reminder',
    html: paragraph('Hi Maya,', 'Your workspace password is due for rotation in 5 days. Update it from account settings.'),
    receivedAt: hoursAgo(7), isRead: false,
  });
  await addEmail({
    key: 'liam-inbox-1', threadKey: 'liam-inbox-1', userEmail: liam.email, folder: 'inbox', category: 'primary',
    fromName: 'Jordan Lee', fromEmail: jordan.email, to: [{ name: 'Liam Foster', email: liam.email }],
    subject: 'Welcome to AeroMail',
    html: paragraph('Hi Liam,', 'Your Northstar workspace is ready. Sign in and set up your signature and mobile notifications.'),
    receivedAt: daysAgo(1, 9, 0), isRead: false,
  });
  await addEmail({
    key: 'admin-inbox-1', threadKey: 'admin-inbox-1', userEmail: admin.email, folder: 'inbox', category: 'updates',
    fromName: 'AeroMail System', fromEmail: 'system@aeromail.app', to: [{ name: 'Ava Morgan', email: admin.email }],
    subject: 'Daily platform health summary',
    html: paragraph('Good morning Ava,', 'All core services are operational. One outbound delivery is deferred and one bounced in the last 72 hours. Review the Email Operations page for details.'),
    receivedAt: hoursAgo(1.5), isRead: false,
  });
  await addEmail({
    key: 'admin-sent-1', threadKey: 'admin-sent-1', userEmail: admin.email, folder: 'sent',
    to: [{ name: 'Dana Patel', email: 'dana@aeromail.app' }],
    subject: 'Northstar domain administration',
    html: paragraph('Hi Dana,', 'You have been assigned as Domain Administrator for northstar.io. You can manage its users, DNS settings, and delivery logs from the admin console.'),
    sentAt: daysAgo(2, 10, 0),
  });

  // ---------- Contacts & groups ----------
  const groups = [
    { id: 'seed-grp-work', name: 'Work', color: '#1a73e8' },
    { id: 'seed-grp-clients', name: 'Clients', color: '#188038' },
    { id: 'seed-grp-personal', name: 'Personal', color: '#e37400' },
    { id: 'seed-grp-family', name: 'Family', color: '#d93025' },
  ];
  for (const g of groups) {
    await env.DB.prepare(`INSERT OR IGNORE INTO contact_groups (id, user_id, name, color, created_at) VALUES (?, ?, ?, ?, ?)`)
      .bind(g.id, demo.id, g.name, g.color, daysAgo(11, 10, 0))
      .run();
  }
  const contactDefs = [
    { key: 'maya', name: 'Maya Chen', email: 'maya@northstar.io', phone: '+44 20 7946 0312', company: 'Northstar Labs', title: 'Product Lead', notes: 'Leads Q4 launch planning.', groups: ['seed-grp-work'] },
    { key: 'liam', name: 'Liam Foster', email: 'liam@northstar.io', phone: '+44 20 7946 0313', company: 'Northstar Labs', title: 'Frontend Engineer', notes: 'Works on the design system.', groups: ['seed-grp-work'] },
    { key: 'sofia', name: 'Sofia Alvarez', email: 'sofia@northstar.io', phone: '+44 20 7946 0314', company: 'Northstar Labs', title: 'Operations Manager', notes: 'Contract renewals and vendor onboarding.', groups: ['seed-grp-work', 'seed-grp-clients'] },
    { key: 'jordan', name: 'Jordan Lee', email: 'jordan@aeromail.app', phone: '', company: 'AeroMail', title: 'Administrator', notes: 'Platform operations.', groups: ['seed-grp-work'] },
    { key: 'priya', name: 'Priya Nair', email: 'priya@brightdesk.co', phone: '+44 161 496 0180', company: 'BrightDesk', title: 'Design Director', notes: 'Old friend from studio days.', groups: ['seed-grp-clients', 'seed-grp-personal'] },
    { key: 'ethan', name: 'Ethan Brooks', email: 'ethan@fieldnote.io', phone: '', company: 'Fieldnote', title: 'Photographer', notes: 'Weekend trail trips.', groups: ['seed-grp-personal'] },
    { key: 'nina', name: 'Nina Patel', email: 'nina.patel@gmail.com', phone: '+44 7700 900 214', company: '', title: '', notes: 'Sister. Sunday lunches.', groups: ['seed-grp-family', 'seed-grp-personal'] },
  ];
  for (const cdef of contactDefs) {
    const cid = `seed-con-${cdef.key}`;
    await env.DB.prepare(
      `INSERT OR IGNORE INTO contacts (id, user_id, display_name, email, phone, company, job_title, notes, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
      .bind(cid, demo.id, cdef.name, cdef.email, cdef.phone, cdef.company, cdef.title, cdef.notes, daysAgo(10, 10, 0), daysAgo(10, 10, 0))
      .run();
    for (const gid of cdef.groups) {
      await env.DB.prepare(`INSERT OR IGNORE INTO contact_group_members (contact_id, group_id) VALUES (?, ?)`).bind(cid, gid).run();
    }
  }

  // ---------- Calendar, tasks, notes ----------
  const todayAt = (dayOffset: number, h: number, m = 0) => new Date(now.getFullYear(), now.getMonth(), now.getDate() + dayOffset, h, m, 0, 0).toISOString();
  const events = [
    { id: 'seed-evt-1', title: 'Design review — compose flow', desc: 'Walk through the autosave and attachment states with Maya.', start: todayAt(0, 14, 0), end: todayAt(0, 15, 0), loc: 'Meet · Design', color: '#1a73e8' },
    { id: 'seed-evt-2', title: 'Q4 launch sync', desc: 'Final check on launch timeline and beta invites.', start: todayAt(1, 10, 0), end: todayAt(1, 10, 45), loc: 'Meet · Launch room', color: '#188038' },
    { id: 'seed-evt-3', title: 'Coffee with Priya', desc: 'Café on Oxford Road.', start: todayAt(3, 11, 0), end: todayAt(3, 12, 0), loc: 'Oxford Road, Manchester', color: '#e37400' },
  ];
  for (const e of events) {
    await env.DB.prepare(
      `INSERT OR IGNORE INTO calendar_events (id, user_id, title, description, start_at, end_at, all_day, location, color, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?)`,
    )
      .bind(e.id, demo.id, e.title, e.desc, e.start, e.end, e.loc, e.color, nowIsoStr, nowIsoStr)
      .run();
  }
  const tasks = [
    { id: 'seed-task-1', title: 'Review Q4 launch brief', notes: 'Check section 4 pricing table and template copy.', due: daysAhead(1, 17, 0), done: 0 },
    { id: 'seed-task-2', title: 'Reply to Sofia about renewal', notes: 'Confirm 30-day notice and clause 4.', due: daysAhead(2, 12, 0), done: 0 },
    { id: 'seed-task-3', title: 'Book trains to Lisbon', notes: 'Airport transfer and tap card.', due: daysAgo(1, 12, 0), done: 1 },
  ];
  for (const t of tasks) {
    await env.DB.prepare(
      `INSERT OR IGNORE INTO tasks (id, user_id, title, notes, due_at, completed, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    )
      .bind(t.id, demo.id, t.title, t.notes, t.due, t.done, nowIsoStr, nowIsoStr)
      .run();
  }
  const notes = [
    { id: 'seed-note-1', title: 'Newsletter outline', content: 'January newsletter ideas:\n• Year in review\n• Three inbox habits\n• What is next in AeroMail', color: '#fff8c5', pinned: 1 },
    { id: 'seed-note-2', title: 'Gift ideas', content: 'Nina: cookbook + good olive oil\nEthan: trail map print\nMaya: ceramic pour-over set', color: '#e8f0fe', pinned: 0 },
  ];
  for (const n of notes) {
    await env.DB.prepare(
      `INSERT OR IGNORE INTO notes (id, user_id, title, content, color, pinned, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    )
      .bind(n.id, demo.id, n.title, n.content, n.color, n.pinned, nowIsoStr, nowIsoStr)
      .run();
  }

  // ---------- Notifications ----------
  const notifDefs = [
    { id: 'seed-ntf-1', type: 'mail', title: 'New message from Maya Chen', body: 'Re: Q4 launch plan — final review', link: 'seed-thr-q4-launch', read: 0, at: hoursAgo(1.6) },
    { id: 'seed-ntf-2', type: 'mail', title: 'New message from TrekMail', body: 'Reminder: DNS issue on charlzarmy.com still unresolved', link: 'seed-thr-trekmail-dns', read: 0, at: hoursAgo(1.1) },
    { id: 'seed-ntf-3', type: 'system', title: 'Welcome to AeroMail', body: 'Your demo workspace is ready. Explore labels, filters, and the admin console.', link: null, read: 1, at: daysAgo(1, 9, 0) },
  ];
  for (const n of notifDefs) {
    await env.DB.prepare(
      `INSERT OR IGNORE INTO notifications (id, user_id, type, title, body, link, is_read, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    )
      .bind(n.id, demo.id, n.type, n.title, n.body, n.link ? `/mail/thread/${n.link}` : null, n.read, n.at)
      .run();
  }

  // ---------- Administrative audit trail ----------
  const auditDefs = [
    { id: 'seed-aud-1', action: 'admin.domain.verify', targetType: 'domain', targetId: 'seed-dom-northstar', metadata: { domain: 'northstar.io', status: 'verified' }, at: daysAgo(3, 9, 40) },
    { id: 'seed-aud-2', action: 'admin.user.create', targetType: 'user', targetId: 'seed-usr-liam', metadata: { email: 'liam@northstar.io', role: 'user' }, at: daysAgo(3, 10, 15) },
    { id: 'seed-aud-3', action: 'admin.user.suspend', targetType: 'user', targetId: 'seed-usr-sofia', metadata: { email: 'sofia@northstar.io', reason: 'Policy review (demo)' }, at: daysAgo(2, 11, 5) },
    { id: 'seed-aud-4', action: 'admin.settings.update', targetType: 'settings', targetId: null, metadata: { keys: ['platform_name', 'max_attachment_mb'] }, at: daysAgo(2, 15, 30) },
    { id: 'seed-aud-5', action: 'admin.domain.create', targetType: 'domain', targetId: 'seed-dom-acme', metadata: { domain: 'acme.test' }, at: daysAgo(1, 12, 0) },
    { id: 'seed-aud-6', action: 'admin.role.update', targetType: 'role', targetId: 'support_admin', metadata: { permissions: 7 }, at: daysAgo(1, 14, 20) },
    { id: 'seed-aud-7', action: 'admin.queue.retry', targetType: 'delivery', targetId: `seed-dlv-sent-invoice-reminder-0`, metadata: { requeued: 1 }, at: hoursAgo(20) },
    { id: 'seed-aud-8', action: 'admin.user.reset_password', targetType: 'user', targetId: 'seed-usr-noah', metadata: { email: 'noah@aeromail.app' }, at: hoursAgo(8) },
  ];
  for (const a of auditDefs) {
    await env.DB.prepare(
      `INSERT OR IGNORE INTO audit_logs (id, actor_user_id, actor_email, action, target_type, target_id, metadata, ip, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
      .bind(a.id, admin.id, admin.email, a.action, a.targetType, a.targetId, JSON.stringify(a.metadata), '203.0.113.24', a.at)
      .run();
  }

  await env.DB.prepare(
    `INSERT INTO system_state (key, value, updated_at) VALUES ('demo_seeded', ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
  )
    .bind(nowIsoStr, nowIsoStr)
    .run();
}
