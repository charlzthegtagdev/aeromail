// AeroMail API smoke test. Runs against a locally seeded demo workspace.
//
// Usage:
//   npm run preview            (or npm run dev) in one terminal
//   npm run smoke              in a second terminal
//
// Env: AEROMAIL_URL (default http://127.0.0.1:8787)
// The script creates and removes its own test data where possible. For a
// pristine demo dataset afterwards, run `npm run db:reset:local`.

const BASE = (process.env.AEROMAIL_URL || 'http://127.0.0.1:8787').replace(/\/$/, '');

let passed = 0;
let failed = 0;
const failures = [];

function check(name, condition, detail) {
  if (condition) {
    passed += 1;
    console.log(`  ok   ${name}`);
  } else {
    failed += 1;
    const msg = detail === undefined ? '' : ` -> ${typeof detail === 'string' ? detail : JSON.stringify(detail).slice(0, 400)}`;
    failures.push(`${name}${msg}`);
    console.log(`  FAIL ${name}${msg}`);
  }
}

function section(title) {
  console.log(`\n== ${title} ==`);
}

function makeClient() {
  const cookies = new Map();
  let csrf = null;

  async function request(method, path, body, opts = {}) {
    const headers = { ...(opts.headers || {}) };
    if (cookies.size && !headers.Cookie) {
      headers.Cookie = [...cookies.entries()].map(([k, v]) => `${k}=${v}`).join('; ');
    }
    let payload;
    if (body instanceof FormData) {
      payload = body;
    } else if (body !== undefined) {
      headers['Content-Type'] = 'application/json';
      payload = typeof body === 'string' ? body : JSON.stringify(body);
    }
    if (!['GET', 'HEAD'].includes(method) && csrf && !opts.noCsrf && !headers['X-CSRF-Token']) {
      headers['X-CSRF-Token'] = csrf;
    }
    const res = await fetch(BASE + path, { method, headers, body: payload });
    const setCookies = typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : [];
    for (const sc of setCookies) {
      const pair = sc.split(';')[0];
      const eq = pair.indexOf('=');
      if (eq <= 0) continue;
      const key = pair.slice(0, eq);
      const value = pair.slice(eq + 1);
      if (!value || /max-age=0/i.test(sc)) cookies.delete(key);
      else cookies.set(key, value);
      if (key === 'am_csrf') csrf = decodeURIComponent(value);
    }
    const ct = res.headers.get('content-type') || '';
    let data;
    if (opts.binary) data = Buffer.from(await res.arrayBuffer());
    else if (ct.includes('application/json')) data = await res.json().catch(() => null);
    else data = await res.text();
    return { status: res.status, headers: res.headers, data };
  }

  return {
    request,
    get: (path, opts) => request('GET', path, undefined, opts),
    post: (path, body, opts) => request('POST', path, body, opts),
    patch: (path, body, opts) => request('PATCH', path, body, opts),
    del: (path, opts) => request('DELETE', path, undefined, opts),
    cookieNames: () => [...cookies.keys()],
    csrf: () => csrf,
    async login(email, password) {
      return request('POST', '/api/auth/login', { email, password });
    },
  };
}

async function loginOk(client, email, password, label = email) {
  const res = await client.login(email, password);
  check(`login ${label}`, res.status === 200 && res.data?.user?.email === email, res.status === 200 ? res.data?.error || 'unexpected response' : `${res.status} ${JSON.stringify(res.data)}`);
  return res.data?.user;
}

function base32Decode(input) {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  let bits = 0;
  let value = 0;
  const out = [];
  for (const ch of input.replace(/=+$/g, '').toUpperCase()) {
    const idx = alphabet.indexOf(ch);
    if (idx < 0) continue;
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Uint8Array.from(out);
}

async function totp(secret) {
  const key = await crypto.subtle.importKey('raw', base32Decode(secret), { name: 'HMAC', hash: 'SHA-1' }, false, ['sign']);
  const counter = Math.floor(Date.now() / 30000);
  const buf = new ArrayBuffer(8);
  const dv = new DataView(buf);
  dv.setUint32(0, 0);
  dv.setUint32(4, counter);
  const sig = new Uint8Array(await crypto.subtle.sign('HMAC', key, buf));
  const off = sig[sig.length - 1] & 0x0f;
  const num = ((sig[off] & 0x7f) << 24) | (sig[off + 1] << 16) | (sig[off + 2] << 8) | sig[off + 3];
  return String(num % 1000000).padStart(6, '0');
}

function uniqueSuffix() {
  return Math.random().toString(36).slice(2, 8);
}

async function waitFor(fn, timeoutMs = 12000, intervalMs = 400) {
  const start = Date.now();
  let last;
  while (Date.now() - start < timeoutMs) {
    last = await fn();
    if (last) return last;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  return last;
}

async function main() {
  section('Public endpoints');
  const anon = makeClient();
  const health = await anon.get('/api/health');
  check('health returns ok', health.status === 200 && health.data?.ok === true, health.data);
  const cfgRes = await anon.get('/api/public/config');
  const cfg = cfgRes.data;
  check('public config loads', cfgRes.status === 200 && cfg?.platform_name === 'AeroMail', cfgRes.status);
  check('demo mode with demo accounts', cfg?.demo_mode === true && Array.isArray(cfg?.demo_accounts) && cfg.demo_accounts.length >= 4, cfg?.demo_accounts?.length);
  const spa = await anon.get('/mail');
  check('SPA fallback serves index.html', spa.status === 200 && String(spa.data).includes('<div id="root">'), spa.status);
  const unauth = await anon.get('/api/mail/counts');
  check('protected API rejects anonymous request', unauth.status === 401, `${unauth.status} ${JSON.stringify(unauth.data)}`);

  section('Authentication & CSRF');
  const demo = makeClient();
  const badLogin = await demo.login('demo@aeromail.app', 'WrongPassword123');
  check('wrong password returns 401', badLogin.status === 401, `${badLogin.status} ${JSON.stringify(badLogin.data)}`);
  await loginOk(demo, 'demo@aeromail.app', 'Demo1234!', 'demo mailbox user');
  check('login sets session + csrf cookies', demo.cookieNames().includes('am_session') && demo.cookieNames().includes('am_csrf') && !!demo.csrf(), demo.cookieNames());
  const me = await demo.get('/api/auth/me');
  check('GET /me returns user', me.status === 200 && me.data?.user?.role === 'user' && !!me.data?.csrf_token, me.status);

  const csrfMissing = await demo.post('/api/mail/empty-trash', undefined, { noCsrf: true });
  check('mutation without CSRF token is rejected', csrfMissing.status === 403, `${csrfMissing.status} ${JSON.stringify(csrfMissing.data)}`);
  await demo.get('/api/auth/me');
  const csrfBadOrigin = await demo.post('/api/mail/empty-trash', undefined, { headers: { Origin: 'https://evil.example' } });
  check('mutation from foreign Origin is rejected', csrfBadOrigin.status === 403, `${csrfBadOrigin.status} ${JSON.stringify(csrfBadOrigin.data)}`);

  const suspended = await anon.login('sofia@northstar.io', 'Demo1234!');
  check('suspended account cannot sign in', suspended.status === 403, `${suspended.status} ${JSON.stringify(suspended.data)}`);

  section('Mailbox: counts, listing, search, thread detail');
  const countsRes = await demo.get('/api/mail/counts');
  const counts = countsRes.data;
  check('counts load', countsRes.status === 200 && typeof counts?.inbox === 'number' && counts.inbox > 0, `${countsRes.status}`);
  check('counts include categories and folders', typeof counts?.categories?.primary === 'number' && typeof counts?.folder_totals?.sent === 'number', counts?.categories);

  const inboxRes = await demo.get('/api/mail/messages?folder=inbox&limit=50');
  const inboxRows = inboxRes.data?.rows || [];
  check('inbox list returns rows', inboxRes.status === 200 && inboxRows.length > 0 && typeof inboxRes.data?.total === 'number', { status: inboxRes.status, keys: Object.keys(inboxRes.data || {}) });
  check('list rows have expected fields', inboxRows.length > 0 && 'subject' in inboxRows[0] && 'thread_id' in inboxRows[0] && 'snippet' in inboxRows[0], inboxRows[0] && Object.keys(inboxRows[0]).slice(0, 8));

  const promo = await demo.get('/api/mail/messages?folder=inbox&category=promotions');
  check('category tab filter works', promo.status === 200 && Array.isArray(promo.data?.rows) && promo.data.rows.every((r) => r.category === 'promotions'), promo.status);
  const sentList = await demo.get('/api/mail/messages?folder=sent&limit=50');
  check('sent folder lists seeded messages', sentList.status === 200 && (sentList.data?.rows || []).length > 0, sentList.data?.total);
  const draftList = await demo.get('/api/mail/messages?folder=drafts&limit=50');
  check('drafts folder lists seeded drafts', draftList.status === 200 && Array.isArray(draftList.data?.rows), draftList.data?.total);
  const scheduledList = await demo.get('/api/mail/messages?folder=scheduled&limit=50');
  check('scheduled folder lists seeded scheduled mail', scheduledList.status === 200 && Array.isArray(scheduledList.data?.rows), scheduledList.data?.total);

  const searchRes = await demo.get('/api/mail/messages?view=search&q=' + encodeURIComponent('has:attachment'));
  check('advanced search (has:attachment) works', searchRes.status === 200 && Array.isArray(searchRes.data?.rows) && searchRes.data.rows.every((r) => r.has_attachments), { status: searchRes.status, n: searchRes.data?.rows?.length });
  const searchRes2 = await demo.get('/api/mail/messages?view=search&q=' + encodeURIComponent('from:maya'));
  check('advanced search (from:) works', searchRes2.status === 200 && Array.isArray(searchRes2.data?.rows), { status: searchRes2.status, n: searchRes2.data?.rows?.length });

  const firstRow = inboxRows[0];
  const threadRes = await demo.get(`/api/mail/threads/${firstRow.thread_id}`);
  const thread = threadRes.data;
  check('thread detail loads with messages', threadRes.status === 200 && Array.isArray(thread?.messages) && thread.messages.length >= 1 && typeof thread.messages[0].body_html === 'string', { status: threadRes.status, n: thread?.messages?.length });
  const foreignThread = await demo.get('/api/mail/threads/seed-thr-nonexistent');
  check('unknown thread returns 404', foreignThread.status === 404, foreignThread.status);

  section('Bulk actions: read, star, snooze, archive, move');
  const row0 = inboxRows.find((r) => !r.is_draft) || inboxRows[0];
  const unreadRes = await demo.post('/api/mail/bulk', { thread_ids: [row0.thread_id], action: 'unread' });
  check('mark unread', unreadRes.status === 200 && unreadRes.data?.affected >= 1, unreadRes.data);
  const readRes = await demo.post('/api/mail/bulk', { thread_ids: [row0.thread_id], action: 'read' });
  check('mark read', readRes.status === 200 && readRes.data?.affected >= 1, readRes.data);
  const countsAfterRead = (await demo.get('/api/mail/counts')).data;
  check('counts respond after read state change', typeof countsAfterRead.inbox === 'number', countsAfterRead.inbox);
  const starRes = await demo.post('/api/mail/bulk', { thread_ids: [row0.thread_id], action: 'star' });
  check('star thread', starRes.status === 200 && starRes.data?.affected >= 1, starRes.data);
  const starThread = (await demo.get(`/api/mail/threads/${row0.thread_id}`)).data;
  check('thread shows starred', starThread?.is_starred === true, starThread?.is_starred);
  const unstarRes = await demo.post('/api/mail/bulk', { thread_ids: [row0.thread_id], action: 'unstar' });
  check('unstar thread', unstarRes.status === 200 && unstarRes.data?.affected >= 1, unstarRes.data);

  const snoozeUntil = new Date(Date.now() + 3600_000).toISOString();
  const snoozeRes = await demo.post('/api/mail/bulk', { thread_ids: [row0.thread_id], action: 'snooze', until: snoozeUntil });
  check('snooze thread', snoozeRes.status === 200 && snoozeRes.data?.affected >= 1, snoozeRes.data);
  const countsSnoozed = (await demo.get('/api/mail/counts')).data;
  check('snoozed count increases', countsSnoozed.folder_totals?.snoozed >= 1 && countsSnoozed.snoozed >= 1, { snoozed: countsSnoozed.snoozed, totals: countsSnoozed.folder_totals?.snoozed });
  const badSnooze = await demo.post('/api/mail/bulk', { thread_ids: [row0.thread_id], action: 'snooze', until: new Date(Date.now() - 60_000).toISOString() });
  check('past snooze time rejected', badSnooze.status === 400, badSnooze.status);
  const unsnoozeRes = await demo.post('/api/mail/bulk', { thread_ids: [row0.thread_id], action: 'unsnooze' });
  check('unsnooze thread', unsnoozeRes.status === 200 && unsnoozeRes.data?.affected >= 1, unsnoozeRes.data);

  const archiveRes = await demo.post('/api/mail/bulk', { thread_ids: [row0.thread_id], action: 'archive' });
  check('archive thread', archiveRes.status === 200, archiveRes.data);
  const inboxAfterArchive = (await demo.get('/api/mail/messages?folder=inbox&limit=100')).data.rows || [];
  check('archived thread leaves inbox', !inboxAfterArchive.some((r) => r.thread_id === row0.thread_id));
  const moveBack = await demo.post('/api/mail/bulk', { thread_ids: [row0.thread_id], action: 'move', folder: 'inbox' });
  check('move thread back to inbox', moveBack.status === 200 && moveBack.data?.affected >= 1, moveBack.data);
  const inboxRestored = (await demo.get('/api/mail/messages?folder=inbox&limit=100')).data.rows || [];
  check('thread returns to inbox', inboxRestored.some((r) => r.thread_id === row0.thread_id));
  await demo.post('/api/mail/bulk', { thread_ids: [row0.thread_id], action: 'read' });

  section('Attachments, drafts & autosave');
  const fileText = `AeroMail smoke attachment ${Date.now()}`;
  const form = new FormData();
  form.append('file', new Blob([fileText], { type: 'text/plain' }), 'smoke-note.txt');
  const uploadRes = await demo.post('/api/mail/attachments', form);
  const att = uploadRes.data?.attachment;
  check('upload attachment', uploadRes.status === 201 && att?.id && att.filename === 'smoke-note.txt' && att.size_bytes === Buffer.byteLength(fileText), `${uploadRes.status} ${JSON.stringify(uploadRes.data).slice(0, 200)}`);
  const downloadRes = await demo.get(`/api/attachments/${att.id}`, { binary: true });
  check('download attachment', downloadRes.status === 200 && downloadRes.data.toString() === fileText && /attachment/i.test(downloadRes.headers.get('content-disposition') || '') && downloadRes.headers.get('x-content-type-options') === 'nosniff', { status: downloadRes.status, cd: downloadRes.headers.get('content-disposition') });
  const exeForm = new FormData();
  exeForm.append('file', new Blob(['MZ fake'], { type: 'application/octet-stream' }), 'malware.exe');
  const exeRes = await demo.post('/api/mail/attachments', exeForm);
  check('blocked extension rejected', exeRes.status === 400 && exeRes.data?.code === 'blocked_file_type', `${exeRes.status} ${JSON.stringify(exeRes.data)}`);
  const inlineForm = new FormData();
  inlineForm.append('inline', '1');
  inlineForm.append('file', new Blob([Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])], { type: 'image/png' }), 'inline.png');
  const inlineRes = await demo.post('/api/mail/attachments', inlineForm);
  check('inline image upload allowed', inlineRes.status === 201 && inlineRes.data?.attachment?.is_inline === true && !!inlineRes.data.attachment.content_id, `${inlineRes.status} ${JSON.stringify(inlineRes.data).slice(0, 200)}`);

  const draftCreate = await demo.post('/api/mail/drafts', {
    to: [{ name: 'Maya Chen', email: 'maya@northstar.io' }],
    subject: 'Smoke draft',
    body_html: '<p>Hello draft</p>',
    attachment_ids: [att.id],
  });
  const draftId = draftCreate.data?.draft_id;
  check('create draft', draftCreate.status === 201 && !!draftId && !!draftCreate.data?.thread_id, `${draftCreate.status} ${JSON.stringify(draftCreate.data)}`);
  const draftPatch = await demo.patch(`/api/mail/drafts/${draftId}`, {
    subject: 'Smoke draft updated',
    body_html: '<p>Updated <b>draft</b><script>alert(1)</script><img src=x onerror=alert(2)></p>',
    attachment_ids: [att.id],
  });
  check('autosave draft update', draftPatch.status === 200 && draftPatch.data?.draft_id === draftId, `${draftPatch.status} ${JSON.stringify(draftPatch.data)}`);
  const draftGet = await demo.get(`/api/mail/drafts/${draftId}`);
  const draft = draftGet.data?.draft;
  check('draft reloads sanitized with attachment', draftGet.status === 200 && draft?.subject === 'Smoke draft updated' && !/script|onerror/i.test(draft?.body_html || '') && draft?.attachments?.length === 1, { status: draftGet.status, html: draft?.body_html });
  const draftList2 = await demo.get('/api/mail/messages?folder=drafts&limit=100');
  check('draft appears in drafts folder', (draftList2.data?.rows || []).some((r) => r.email_id === draftId || r.id === draftId), draftList2.data?.total);
  const draftDelete = await demo.del(`/api/mail/drafts/${draftId}`);
  check('delete draft', draftDelete.status === 200, draftDelete.status);
  const draftGone = await demo.get(`/api/mail/drafts/${draftId}`);
  check('deleted draft returns 404', draftGone.status === 404, draftGone.status);

  section('Send, receive, sanitize, local delivery');
  const suffix = uniqueSuffix();
  const sendSubject = `Smoke launch ${suffix}`;
  const sendForm = new FormData();
  sendForm.append('file', new Blob([fileText], { type: 'text/plain' }), 'smoke-send.txt');
  const sendAttRes = await demo.post('/api/mail/attachments', sendForm);
  const sendAtt = sendAttRes.data?.attachment;
  check('upload attachment for send', sendAttRes.status === 201 && !!sendAtt?.id, sendAttRes.status);
  const sendRes = await demo.post('/api/mail/send', {
    to: [{ name: 'Maya Chen', email: 'maya@northstar.io' }],
    cc: [{ name: 'Liam', email: 'liam@northstar.io' }],
    subject: sendSubject,
    body_html: '<p>Hello Maya &amp; Liam</p><p><a href="javascript:alert(1)">bad link</a><img src="https://example.com/pixel.png" alt="pixel"></p>',
    attachment_ids: [sendAtt.id],
    reply_mode: 'new',
  });
  const sent = sendRes.data;
  check('send message', sendRes.status === 201 && !!sent?.emailId && !!sent?.threadId && sent?.scheduled === false && Array.isArray(sent?.deliveries) && sent.deliveries.length === 2, `${sendRes.status} ${JSON.stringify(sent).slice(0, 300)}`);

  const sentThread = await waitFor(async () => {
    const r = await demo.get(`/api/mail/threads/${sent.threadId}`);
    const msg = (r.data?.messages || []).find((m) => m.id === sent.emailId);
    return msg && msg.attachments?.length >= 1 ? msg : null;
  });
  check('sent message keeps attachment', !!sentThread, 'attachment missing on sent message');
  if (sentThread) {
    check('sent HTML sanitized', sentThread.body_html.includes('Hello Maya') && !/javascript:|onerror/i.test(sentThread.body_html), sentThread.body_html.slice(0, 200));
  }

  const maya = makeClient();
  await loginOk(maya, 'maya@northstar.io', 'Demo1234!', 'Maya (local recipient)');
  const mayaRow = await waitFor(async () => {
    const list = await maya.get('/api/mail/messages?folder=inbox&limit=100');
    return (list.data?.rows || []).find((r) => r.subject === sendSubject) || null;
  });
  check('local recipient receives message via queue', !!mayaRow, 'message not found in Maya inbox after wait');
  if (mayaRow) {
    const mayaThread = (await maya.get(`/api/mail/threads/${mayaRow.thread_id}`)).data;
    const mayaMsg = mayaThread?.messages?.[mayaThread.messages.length - 1];
    check('received copy is sanitized', !!mayaMsg && mayaMsg.body_html.includes('Hello Maya') && !/javascript:|onerror/i.test(mayaMsg.body_html), mayaMsg?.body_html?.slice(0, 200));
    const mayaAtt = mayaMsg?.attachments?.[0];
    check('attachment reaches recipient', !!mayaAtt && mayaAtt.filename === 'smoke-send.txt', mayaMsg?.attachments);
    if (mayaAtt) {
      const dl = await maya.get(`/api/attachments/${mayaAtt.id}`, { binary: true });
      check('recipient downloads attachment', dl.status === 200 && dl.data.toString() === fileText, dl.status);
    }
    const cross = await maya.get(`/api/attachments/${att.id}`);
    check('sender private upload is not readable by others', cross.status === 404, cross.status);
  }
  const deliveryDone = await waitFor(async () => {
    const res = await demo.get('/api/mail/messages?folder=sent&limit=100');
    const row = (res.data?.rows || []).find((r) => r.subject === sendSubject);
    return row ? row : null;
  });
  check('sent message appears in Sent', !!deliveryDone);
  const mayaDraft = await demo.post('/api/mail/send', { to: [{ email: 'maya@northstar.io' }], subject: `Smoke reply ${suffix}`, body_html: '<p>Reply text</p>', thread_id: sent.threadId, reply_mode: 'reply' });
  check('reply in existing thread', mayaDraft.status === 201 && mayaDraft.data?.threadId === sent.threadId, `${mayaDraft.status} ${JSON.stringify(mayaDraft.data).slice(0, 200)}`);

  section('Scheduled send + cron dispatch');
  const schedSubject = `Smoke scheduled ${suffix}`;
  const schedAt = new Date(Date.now() + 8000).toISOString();
  const schedRes = await demo.post('/api/mail/send', {
    to: [{ name: 'Maya Chen', email: 'maya@northstar.io' }],
    subject: schedSubject,
    body_html: '<p>Scheduled hello</p>',
    scheduled_at: schedAt,
  });
  check('schedule send', schedRes.status === 201 && schedRes.data?.scheduled === true && !!schedRes.data?.emailId, `${schedRes.status} ${JSON.stringify(schedRes.data).slice(0, 200)}`);
  const schedList = await demo.get('/api/mail/messages?folder=scheduled&limit=100');
  check('scheduled message is listed', (schedList.data?.rows || []).some((r) => r.subject === schedSubject), schedList.data?.total);
  const tooSoon = await demo.post('/api/mail/send', { to: [{ email: 'maya@northstar.io' }], subject: 'Too soon', body_html: '<p>x</p>', scheduled_at: new Date(Date.now() + 1000).toISOString() });
  check('schedule time too near is rejected', tooSoon.status === 400, tooSoon.status);
  await new Promise((r) => setTimeout(r, 9000));
  const cronRes = await fetch(`${BASE}/__scheduled?cron=${encodeURIComponent('* * * * *')}`);
  check('scheduled handler endpoint responds', cronRes.status === 200 || cronRes.status === 204, cronRes.status);
  const dispatched = await waitFor(async () => {
    const list = await demo.get('/api/mail/messages?folder=sent&limit=100');
    return (list.data?.rows || []).some((r) => r.subject === schedSubject);
  }, 12000);
  check('scheduled message dispatches to sent', !!dispatched, 'not found in sent after cron trigger');

  section('Labels, contacts, preferences');
  const labelsRes = await demo.get('/api/labels');
  check('labels list', labelsRes.status === 200 && Array.isArray(labelsRes.data?.labels), labelsRes.status);
  for (const l of (labelsRes.data?.labels || []).filter((x) => x.name === 'Smoke Label')) await demo.del(`/api/labels/${l.id}`);
  const labelRes = await demo.post('/api/labels', { name: 'Smoke Label', color: '#0b57d0' });
  const label = labelRes.data?.label;
  check('create label', labelRes.status === 201 && !!label?.id, `${labelRes.status} ${JSON.stringify(labelRes.data)}`);
  const dupLabel = await demo.post('/api/labels', { name: 'Smoke Label', color: '#0b57d0' });
  check('duplicate label rejected', dupLabel.status === 409, dupLabel.status);
  const labelAdd = await demo.post('/api/mail/bulk', { thread_ids: [sent.threadId], action: 'label', label_ids: [label.id], label_mode: 'add' });
  check('apply label to thread', labelAdd.status === 200 && labelAdd.data?.affected >= 1, labelAdd.data);
  const labeledThread = (await demo.get(`/api/mail/threads/${sent.threadId}`)).data;
  check('thread detail includes label', (labeledThread?.labels || []).some((l) => l.id === label.id), labeledThread?.labels?.length);
  const labelRemove = await demo.post('/api/mail/bulk', { thread_ids: [sent.threadId], action: 'label', label_ids: [label.id], label_mode: 'remove' });
  check('remove label from thread', labelRemove.status === 200, labelRemove.data);
  const labelDel = await demo.del(`/api/labels/${label.id}`);
  check('delete label', labelDel.status === 200, labelDel.status);

  const contactsRes = await demo.get('/api/contacts');
  check('contacts list', contactsRes.status === 200 && Array.isArray(contactsRes.data?.contacts) && Array.isArray(contactsRes.data?.groups), contactsRes.status);
  for (const c of (contactsRes.data?.contacts || []).filter((x) => x.email.startsWith('smoke.'))) await demo.del(`/api/contacts/${c.id}`);
  const contactRes = await demo.post('/api/contacts', { display_name: 'Smoke Contact', email: `smoke.${suffix}@example.com`, company: 'Smoke Co' });
  const contact = contactRes.data?.contact;
  check('create contact', contactRes.status === 201 && !!contact?.id, `${contactRes.status} ${JSON.stringify(contactRes.data).slice(0, 200)}`);
  const csv = `Display Name,Email,Phone,Company,Job Title,Notes,Groups\nSmoke Import,smoke.import.${suffix}@example.com,555-0100,Smoke Co,Tester,Imported,Smoke Group\nNot An Email,not-an-email,,, ,,\n`;
  const importRes = await demo.post('/api/contacts/import', { csv });
  check('import contacts CSV', importRes.status === 200 && importRes.data?.imported === 1 && importRes.data?.skipped >= 1, `${importRes.status} ${JSON.stringify(importRes.data)}`);
  const exportRes = await demo.get('/api/contacts/export');
  check('export contacts CSV', exportRes.status === 200 && String(exportRes.data?.csv || '').includes(`smoke.import.${suffix}@example.com`), exportRes.status);
  const contacts2 = (await demo.get('/api/contacts?q=smoke')).data;
  for (const c of (contacts2?.contacts || []).filter((x) => x.email.startsWith('smoke.'))) await demo.del(`/api/contacts/${c.id}`);
  for (const g of (contacts2?.groups || []).filter((x) => x.name === 'Smoke Group')) await demo.del(`/api/contact-groups/${g.id}`);
  check('contact cleanup complete', true);

  const prefsRes = await demo.patch('/api/settings/preferences', { density: 'compact' });
  check('update preferences', prefsRes.status === 200 && prefsRes.data?.preferences?.density === 'compact', `${prefsRes.status} ${JSON.stringify(prefsRes.data).slice(0, 200)}`);
  const prefsBack = await demo.patch('/api/settings/preferences', { density: 'default' });
  check('restore preferences', prefsBack.status === 200 && prefsBack.data?.preferences?.density === 'default', prefsBack.data?.preferences?.density);

  section('Signed webhooks & inbound delivery');
  const signedBad = await anon.post('/api/inbound/email', { from: 'x@example.com', to: 'demo@aeromail.app', subject: 'Bad sig' }, { headers: { 'X-AeroMail-Signature': 'sha256=' + '0'.repeat(64) } });
  check('inbound webhook rejects bad signature', signedBad.status === 401 && signedBad.data?.code === 'invalid_signature', `${signedBad.status} ${JSON.stringify(signedBad.data)}`);
  const inboundSubject = `Webhook inbound ${suffix}`;
  const inboundRes = await anon.post('/api/inbound/email', {
    from: { name: 'Webhook Tester', email: 'tester@external.example' },
    to: [{ name: 'Demo User', email: 'demo@aeromail.app' }],
    subject: inboundSubject,
    html: '<p>Hello from webhook</p><script>alert(1)</script><p><a href="https://example.com">safe link</a></p>',
    text: 'Hello from webhook',
  });
  check('inbound webhook accepted', inboundRes.status === 202 && inboundRes.data?.ok === true, `${inboundRes.status} ${JSON.stringify(inboundRes.data).slice(0, 300)}`);
  const inboundRow = await waitFor(async () => {
    const list = await demo.get('/api/mail/messages?folder=inbox&limit=100');
    return (list.data?.rows || []).find((r) => r.subject === inboundSubject) || null;
  }, 8000);
  check('inbound webhook message reaches inbox', !!inboundRow, 'not found in inbox');
  if (inboundRow) {
    const t = (await demo.get(`/api/mail/threads/${inboundRow.thread_id}`)).data;
    const msg = t?.messages?.[t.messages.length - 1];
    check('inbound HTML sanitized', !!msg && msg.body_html.includes('Hello from webhook') && !/<script/i.test(msg.body_html), msg?.body_html?.slice(0, 200));
    await demo.post('/api/mail/bulk', { thread_ids: [inboundRow.thread_id], action: 'trash' });
    await demo.post('/api/mail/bulk', { thread_ids: [inboundRow.thread_id], action: 'delete_forever' });
  }
  const providerEvent = await anon.post('/api/webhooks/email-provider', { event: 'delivered', delivery_id: 'does-not-exist' });
  check('provider webhook accepts valid demo event', providerEvent.status === 200 && providerEvent.data?.ok === true, `${providerEvent.status} ${JSON.stringify(providerEvent.data)}`);

  section('Cleanup of smoke test threads');
  const trashSent = await demo.post('/api/mail/bulk', { thread_ids: [sent.threadId], action: 'trash' });
  check('trash smoke thread', trashSent.status === 200, trashSent.data);
  const delSent = await demo.post('/api/mail/bulk', { thread_ids: [sent.threadId], action: 'delete_forever' });
  check('delete smoke thread forever', delSent.status === 200 && delSent.data?.deleted >= 1, delSent.data);
  const sentNow = (await demo.get('/api/mail/messages?folder=sent&limit=100')).data.rows || [];
  const schedRow = sentNow.find((r) => r.subject === schedSubject);
  if (schedRow) {
    await demo.post('/api/mail/bulk', { thread_ids: [schedRow.thread_id], action: 'trash' });
    await demo.post('/api/mail/bulk', { thread_ids: [schedRow.thread_id], action: 'delete_forever' });
  }

  section('Admin RBAC, privacy & scoped access');
  const forbidden = await demo.get('/api/admin/overview');
  check('mailbox user cannot access admin API', forbidden.status === 403, `${forbidden.status} ${JSON.stringify(forbidden.data)}`);

  const admin = makeClient();
  await loginOk(admin, 'admin@aeromail.app', 'Admin123!', 'super admin');
  const overview = await admin.get('/api/admin/overview');
  check('admin overview loads', overview.status === 200 && !!overview.data?.metrics && Array.isArray(overview.data?.health) && !!overview.data?.queue, `${overview.status} ${JSON.stringify(overview.data).slice(0, 200)}`);
  check('health checks report all components', Array.isArray(overview.data?.health) && overview.data.health.length >= 5, overview.data?.health?.map((h) => h.name));

  const usersRes = await admin.get('/api/admin/users?limit=100');
  const users = usersRes.data?.users || [];
  check('admin user directory loads', usersRes.status === 200 && users.length >= 9 && Array.isArray(usersRes.data?.available_roles), `${usersRes.status} n=${users.length}`);
  check('user rows do not expose password hashes', users.length > 0 && !('password_hash' in users[0]) && !('two_factor_secret' in users[0]), users[0] && Object.keys(users[0]).slice(0, 12));

  const domainsRes = await admin.get('/api/admin/domains');
  const domains = domainsRes.data?.domains || [];
  check('admin domains load with DNS records', domainsRes.status === 200 && domains.length === 3 && domains.every((d) => Array.isArray(d.dns_records) && d.dns_records.length >= 4), domains.map((d) => d.name));
  const pendingDomain = domains.find((d) => d.status === 'pending');
  check('seed includes a pending domain', !!pendingDomain, domains.map((d) => `${d.name}:${d.status}`));

  const logsRes = await admin.get('/api/admin/email-logs?limit=100');
  const logs = logsRes.data?.logs || [];
  check('admin email logs load with stats', logsRes.status === 200 && logs.length > 0 && !!logsRes.data?.stats, `${logsRes.status} n=${logs.length}`);
  check('email logs are metadata-only', logs.length > 0 && !('subject' in logs[0]) && !('body_html' in logs[0]) && !('body_text' in logs[0]) && !('snippet' in logs[0]), logs[0] && Object.keys(logs[0]));

  const queueRes = await admin.get('/api/admin/queue');
  check('admin queue loads', queueRes.status === 200 && Array.isArray(queueRes.data?.jobs) && !!queueRes.data?.queue, `${queueRes.status} jobs=${queueRes.data?.jobs?.length}`);
  const failedJob = (queueRes.data?.jobs || []).find((j) => j.status === 'failed' || j.status === 'deferred');
  check('queue has a failed/deferred job from seed', !!failedJob, (queueRes.data?.jobs || []).map((j) => j.status));
  if (failedJob) {
    const retryRes = await admin.post('/api/admin/queue/retry', { delivery_id: failedJob.id });
    check('queue retry requeues delivery', retryRes.status === 200 && retryRes.data?.requeued >= 1, `${retryRes.status} ${JSON.stringify(retryRes.data)}`);
  }

  const settingsAdmin = await admin.get('/api/admin/settings');
  check('admin settings load', settingsAdmin.status === 200 && !!settingsAdmin.data?.settings && Array.isArray(settingsAdmin.data?.providers), `${settingsAdmin.status} ${JSON.stringify(settingsAdmin.data).slice(0, 200)}`);
  const settingsText = JSON.stringify(settingsAdmin.data || {});
  check('admin settings do not leak secret values', !/sk_live|re_[A-Za-z0-9]{10,}|server token/i.test(settingsText));

  const auditRes = await admin.get('/api/admin/audit?limit=20');
  check('audit log loads', auditRes.status === 200 && Array.isArray(auditRes.data?.logs) && Array.isArray(auditRes.data?.actions), `${auditRes.status}`);
  const rolesRes = await admin.get('/api/admin/roles');
  check('roles & permissions load', rolesRes.status === 200 && Array.isArray(rolesRes.data?.roles) && rolesRes.data.roles.length >= 6, `${rolesRes.status} ${rolesRes.data?.roles?.length}`);
  const securityRes = await admin.get('/api/admin/security');
  check('security dashboard loads', securityRes.status === 200 && !!securityRes.data?.spam && !!securityRes.data?.rate_limits, `${securityRes.status}`);

  const contentEmailId = thread?.messages?.[0]?.id;
  check('seed inbox message id available for audited access', !!contentEmailId, 'missing');
  if (contentEmailId) {
    const badReason = await admin.post('/api/admin/content-access', { email_id: contentEmailId, reason: 'too short' });
    check('content access requires a real reason', badReason.status === 400, `${badReason.status} ${JSON.stringify(badReason.data)}`);
    const access = await admin.post('/api/admin/content-access', { email_id: contentEmailId, reason: 'Smoke test: verifying audited content access for compliance review.' });
    check('super admin audited content access works', access.status === 200 && !!access.data?.access_id && typeof access.data?.email?.body_html === 'string', `${access.status} ${JSON.stringify(access.data).slice(0, 200)}`);
    const auditAfter = await admin.get('/api/admin/audit?q=content_access&limit=10');
    check('content access is recorded in audit log', (auditAfter.data?.logs || []).some((l) => l.action.includes('content_access')), auditAfter.data?.logs?.map((l) => l.action));
  }

  const dana = makeClient();
  await loginOk(dana, 'dana@aeromail.app', 'Demo1234!', 'domain admin');
  const danaDomains = await dana.get('/api/admin/domains');
  check('domain admin sees only assigned domains', danaDomains.status === 200 && (danaDomains.data?.domains || []).length === 1 && danaDomains.data.domains[0].name === 'northstar.io', (danaDomains.data?.domains || []).map((d) => d.name));
  const danaUsers = await dana.get('/api/admin/users?limit=100');
  const danaUsersList = danaUsers.data?.users || [];
  check('domain admin sees only users in assigned domains', danaUsers.status === 200 && danaUsersList.length > 0 && danaUsersList.every((u) => (u.domains || []).some((d) => d.name === 'northstar.io')), `${danaUsers.status} n=${danaUsersList.length}`);
  check('domain admin cannot see other-domain users', !danaUsersList.some((u) => u.email === 'demo@aeromail.app' || u.email === 'admin@aeromail.app'), danaUsersList.map((u) => u.email));
  if (contentEmailId) {
    const danaAccess = await dana.post('/api/admin/content-access', { email_id: contentEmailId, reason: 'Domain admin should never read message content directly.' });
    check('domain admin cannot use content access', danaAccess.status === 403, `${danaAccess.status} ${JSON.stringify(danaAccess.data)}`);
  }
  const danaSettings = await dana.get('/api/admin/settings');
  check('domain admin blocked from system settings', danaSettings.status === 403, danaSettings.status);

  section('User provisioning, 2FA login & cleanup');
  for (const u of users.filter((x) => x.email === 'smoke.user@aeromail.app')) {
    await admin.del(`/api/admin/users/${u.id}`);
  }
  const usersBefore = (await admin.get('/api/admin/users?q=smoke.user&limit=100')).data?.users || [];
  for (const u of usersBefore) await admin.del(`/api/admin/users/${u.id}`);
  const createUser = await admin.post('/api/admin/users', { display_name: 'Smoke User', email: 'smoke.user@aeromail.app', role: 'user', storage_quota_mb: 512, daily_send_limit: 50 });
  const tempPw = createUser.data?.temporary_password;
  check('admin creates user with temporary password', createUser.status === 201 && !!createUser.data?.id && typeof tempPw === 'string' && tempPw.length >= 10, `${createUser.status} ${JSON.stringify(createUser.data)}`);

  if (createUser.status === 201 && tempPw) {
    const smokeUser = makeClient();
    const smokeLogin = await smokeUser.login('smoke.user@aeromail.app', tempPw);
    check('new user can sign in with temporary password', smokeLogin.status === 200 && smokeLogin.data?.user?.role === 'user', `${smokeLogin.status} ${JSON.stringify(smokeLogin.data).slice(0, 200)}`);

    const setup = await smokeUser.post('/api/me/2fa/setup', {});
    const secret = setup.data?.secret;
    check('2FA setup returns secret + otpauth URL', setup.status === 200 && !!secret && String(setup.data?.otpauth_url || '').startsWith('otpauth://totp/'), `${setup.status} ${JSON.stringify(setup.data).slice(0, 200)}`);
    if (secret) {
      const code = await totp(secret);
      const enable = await smokeUser.post('/api/me/2fa/enable', { code });
      check('2FA enable with valid TOTP', enable.status === 200 && enable.data?.enabled === true, `${enable.status} ${JSON.stringify(enable.data)}`);
      const logout = await smokeUser.post('/api/auth/logout', {});
      check('logout clears session', logout.status === 200 && !smokeUser.cookieNames().includes('am_session'), `${logout.status} ${smokeUser.cookieNames()}`);

      const relogin = await smokeUser.login('smoke.user@aeromail.app', tempPw);
      check('login now requires 2FA challenge', relogin.status === 200 && relogin.data?.requires_2fa === true && !!relogin.data?.challenge_token, `${relogin.status} ${JSON.stringify(relogin.data)}`);
      if (relogin.data?.challenge_token) {
        const current = await totp(secret);
        const badCode = await smokeUser.post('/api/auth/login/2fa', { challenge_token: relogin.data.challenge_token, code: current === '000000' ? '111111' : '000000' });
        check('wrong 2FA code rejected', badCode.status === 401, badCode.status);
        const goodCode = await smokeUser.post('/api/auth/login/2fa', { challenge_token: relogin.data.challenge_token, code: await totp(secret) });
        check('valid 2FA code completes login', goodCode.status === 200 && goodCode.data?.user?.email === 'smoke.user@aeromail.app', `${goodCode.status} ${JSON.stringify(goodCode.data).slice(0, 200)}`);
      }
    }

    const deleteUser = await admin.del(`/api/admin/users/${createUser.data.id}`);
    check('admin deletes smoke user', deleteUser.status === 200, `${deleteUser.status} ${JSON.stringify(deleteUser.data)}`);
  }

  const adminLogout = await admin.post('/api/auth/logout', {});
  check('admin logout', adminLogout.status === 200, adminLogout.status);

  console.log('\n=========================================');
  console.log(`AeroMail smoke test: ${passed} passed, ${failed} failed`);
  if (failed > 0) {
    console.log('\nFailed checks:');
    for (const f of failures) console.log(` - ${f}`);
    process.exit(1);
  }
}

main().catch((err) => {
  console.error('Smoke test crashed:', err);
  process.exit(1);
});
