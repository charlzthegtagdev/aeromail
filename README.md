# AeroMail

A complete, self-hostable, Gmail-style email platform for Cloudflare Workers. AeroMail gives you a full webmail client, an administrator console, unlimited mailboxes and domains, and private-by-design controls on one Cloudflare account. Everything runs on Cloudflare: DNS, MX, SPF, DKIM, DMARC, Email Routing, Email Sending, storage, queues, and realtime.

- **Webmail** (`/mail`): inbox categories (Primary, Promotions, Social, Updates, Forums), threads, labels, stars, importance, snooze, archive, trash, spam, bulk actions, advanced search, drafts with autosave, scheduled send, attachments and inline images, signatures, contacts with groups and CSV import/export, calendar, tasks, notes, notifications, and desktop alerts.
- **Account settings** (`/settings`): profile and avatar, password, two-factor authentication (TOTP), sessions, signatures, inbox preferences, filters and forwarding, blocked senders, appearance (theme, accent, density, background), notifications, language, and storage.
- **Admin console** (`/admin`): Google Admin-style overview, users, domains, Cloudflare connection, email operations (logs, queue, bounces, retry), spam and rate limits, roles and permissions, system settings, and the audit log.
- **Security**: PBKDF2 password hashing, HttpOnly session cookies, CSRF tokens plus origin checks, TOTP 2FA, HTML sanitizing, parameterized SQL, rate limits, attachment type blocking, optional malware scanning, optional Cloudflare Access for `/admin`, and strict message-content privacy.

## Architecture

| Layer | Technology |
| --- | --- |
| Runtime | Cloudflare Workers (Hono) |
| Frontend | React 19, Vite 8, React Router 7, TanStack Query, lucide-react |
| Storage | D1 (SQLite) for all data, including attachments, avatars, and raw inbound mail; KV for 2FA challenges, settings cache, and rate limits. No R2 bucket is needed. |
| Realtime | Durable Object `MailboxRoom` (WebSocket per user) |
| Async | Cloudflare Queues (`aeromail-email-jobs` + DLQ), Cron Trigger (`* * * * *`) |
| Inbound | Cloudflare Email Routing (`email` handler) or signed webhook |
| Outbound | Cloudflare Email Service (`cloudflare`) or `capture` (local/demo only) |
| DNS & routing | Cloudflare API token connected in Admin → Cloudflare |

The Worker exports `fetch`, `queue`, `scheduled`, and `email`, plus the `MailboxRoom` Durable Object. Static files are served from `dist/client` through the `ASSETS` binding. API requests go to the Worker first (`/api/*`).

## Requirements

- Node.js 20 or newer
- A Cloudflare account with your domains active (nameservers pointed to Cloudflare) for production use
- Wrangler 4 (installed through `npm install`)

## Quick start (local demo)

```bash
npm install
npm run db:migrate:local
npm run dev
```

Open `http://127.0.0.1:8787`. On the first API request AeroMail seeds a demo workspace when `DEMO_MODE=true`. The sign-in page shows one-click demo buttons.

To reset all local state (D1, KV, Durable Objects) and re-apply migrations:

```bash
npm run db:reset:local   # stop `npm run dev` first
```

### Demo accounts

| Role | Email | Password |
| --- | --- | --- |
| Mailbox user | `demo@aeromail.app` | `Demo1234!` |
| Super Administrator | `admin@aeromail.app` | `Admin123!` |
| Domain Administrator (`northstar.io`) | `dana@aeromail.app` | `Demo1234!` |
| Support Administrator | `sam@aeromail.app` | `Demo1234!` |
| Administrator | `jordan@aeromail.app` | `Demo1234!` |
| Read-only Administrator | `audrey@aeromail.app` | `Demo1234!` |
| Mailbox user (`northstar.io`) | `maya@northstar.io`, `liam@northstar.io` | `Demo1234!` |
| Suspended user | `sofia@northstar.io` | `Demo1234!` |
| Mailbox user | `noah@aeromail.app` | `Demo1234!` |

Seeded domains: `aeromail.app` (primary, verified), `northstar.io` (verified), `acme.test` (pending). The seed also creates labels, filters, contacts, events, tasks, notes, signatures, notifications, audit records, a failed outbound delivery, and a bounced delivery.

### Local commands

| Command | What it does |
| --- | --- |
| `npm run dev` | Build the client and start Wrangler on `127.0.0.1:8787` with scheduled testing |
| `npm run preview` | Start Wrangler without rebuilding |
| `npm run build` | Build the client into `dist/client` |
| `npm run typecheck` | Run `tsc --noEmit` |
| `npm run db:migrate:local` | Apply D1 migrations to local storage |
| `npm run db:reset:local` | Delete local Cloudflare state and re-apply migrations |
| `npm run smoke` | Run the API smoke test against a running local server |

The smoke test uses the seeded demo data, exercises auth, CSRF, mail, drafts, attachments, send/receive, scheduled send, labels, contacts, webhooks, admin RBAC and privacy, 2FA, and cleans up after itself where possible.

To trigger the Cron handler locally:

```bash
curl "http://127.0.0.1:8787/__scheduled?cron=*+*+*+*+*"
```

## Configuration

### `wrangler.toml`

Before a remote deploy, replace the placeholder resource IDs:

```toml
[[d1_databases]]
binding = "DB"
database_name = "aeromail-db"
database_id = "<your D1 database id>"
migrations_dir = "migrations"

[[kv_namespaces]]
binding = "KV"
id = "<your KV namespace id>"
```

Create the resources with Wrangler:

```bash
npx wrangler d1 create aeromail-db
npx wrangler kv namespace create KV
npx wrangler queues create aeromail-email-jobs
npx wrangler queues create aeromail-email-jobs-dlq
```

Set `APP_URL` to your public origin (for example `https://mail.example.com`). Set `DEMO_MODE=false` for production so the demo seed never runs. Set `EMAIL_PROVIDER=cloudflare` and `WORKER_NAME` to the name of your deployed Worker (the catch-all rule in Cloudflare Email Routing points to it).

### Secrets

Set secrets with `npx wrangler secret put <NAME>` (or in `.dev.vars` for local work; `.dev.vars` is git-ignored). Never commit secret values.

| Secret | Required | Purpose |
| --- | --- | --- |
| `SESSION_SECRET` | Recommended | Extra entropy for session and token handling. Use a long random value. |
| `ENCRYPTION_KEY` | Recommended | Encrypts DKIM private keys, TOTP secrets, and the Cloudflare API token at rest. Falls back to `SESSION_SECRET`. Changing it makes stored secrets unreadable. |
| `TURNSTILE_SECRET_KEY` | Optional | Server key for Cloudflare Turnstile. Turnstile also needs `TURNSTILE_SITE_KEY`. |
| `TURNSTILE_SITE_KEY` | Optional | Public site key. Enable Turnstile in Admin → Settings only after both keys are set. |
| `EMAIL_WEBHOOK_SECRET` | Optional | HMAC secret for delivery-event webhooks and inbound webhooks. |
| `INBOUND_WEBHOOK_SECRET` | Optional | Alternate HMAC secret for inbound webhooks (used when `EMAIL_WEBHOOK_SECRET` is not set). |
| `MALWARE_SCAN_URL` | Optional | HTTPS scanner endpoint. When unset, attachments are stored with scan status `not_scanned`. |
| `MALWARE_SCAN_KEY` | Optional | Bearer token for the malware scanner. |
| `ACCESS_TEAM_DOMAIN` | Optional | Cloudflare Access team domain (for example `myteam.cloudflareaccess.com`) to protect `/admin` and `/api/admin`. |
| `ACCESS_AUD` | Optional | Cloudflare Access application audience (AUD) tag. |

The Cloudflare API token is **not** an environment secret. A Super Administrator pastes it in Admin → Cloudflare. It is checked with Cloudflare, encrypted with `ENCRYPTION_KEY` (or `SESSION_SECRET`), and stored in the D1 table `cloudflare_integration`. It is never returned by the API.

### Non-secret vars

| Var | Default | Purpose |
| --- | --- | --- |
| `APP_NAME` | `AeroMail` | Default product name before admin branding is saved. |
| `APP_URL` | `http://localhost:8787` | Public origin used in links and emails. |
| `MAIL_HOSTNAME` | `mx.aeromail.app` | Default MX host shown in manual DNS instructions (demo mode). |
| `DEMO_MODE` | `false` in production | Seeds demo data, allows unsigned demo webhooks, and lets admins add domains without a Cloudflare token. Never enable in production. |
| `EMAIL_PROVIDER` | `capture` | Default outbound transport: `cloudflare` or `capture`. Use `cloudflare` in production. |
| `SPF_INCLUDE` | `_spf.aeromail.app` | Default SPF include shown in manual DNS instructions (demo mode). |
| `WORKER_NAME` | `aeromail` | Name of the Worker script. Used by the Cloudflare Email Routing catch-all rule. Change it if you deploy the Worker under a different name. |

### Settings precedence

Runtime system settings (branding, registration, limits, maintenance mode, security, provider) live in D1 and are edited in Admin → Settings. `loadSettings` merges environment defaults with the stored settings. Feature toggles that need secrets (Turnstile keys, Access, scanner) are active only when the matching Worker secret is also present.

## First-run setup

With an empty database (`DEMO_MODE=false`), the public config reports `needs_setup: true` and the sign-in page opens the registration form in first-run mode. The first account created becomes the **Super Administrator**; a pending domain is created for its email domain.

1. Sign in as the Super Administrator.
2. Open Admin → Cloudflare and paste your Cloudflare API token.
3. Open Admin → Domains (or Admin → Cloudflare) and add each domain. AeroMail sets up DNS, routing, and sending for you.
4. Verify the domain and create mailboxes in Admin → Users.

## Cloudflare connection and domains

AeroMail uses one Cloudflare API token for every domain you host. Until a token is connected, adding a domain and sending mail through Cloudflare are blocked in production.

### Token permissions

Create a custom API token at <https://dash.cloudflare.com/profile/api-tokens> with these Zone permissions for all zones you want to use:

- Zone · Zone: Read
- Zone · Zone Settings: Edit
- Zone · DNS: Edit
- Zone · Email Routing Rules: Edit
- Zone · Email Sending: Edit

Admin → Cloudflare shows the same list and a link to the token page. Only a Super Administrator can connect, check, replace, or disconnect the token.

### What setup does for each domain

Each zone must be active in Cloudflare (its nameservers point to Cloudflare). When you add a domain in Admin → Domains or Admin → Cloudflare, AeroMail:

1. Finds the matching Cloudflare zone and stores its zone ID.
2. Turns on **Email Routing** with the Cloudflare DNS records for the domain. Cloudflare provides the MX records and the SPF TXT record for inbound routing.
3. Sets the Email Routing **catch-all** rule to send mail to your Worker (`WORKER_NAME`).
4. Keeps an existing `_dmarc` record. If none exists, it creates `_dmarc.<domain>` with `v=DMARC1; p=none; rua=mailto:dmarc@<domain>`.
5. Onboards the domain for **Email Sending**. Cloudflare provides the DKIM key (`cf-bounce._domainkey`) and the return-path (`cf-bounce.<domain>`).
6. Reads the Cloudflare DNS records and runs MX, SPF, DKIM, and DMARC checks. The domain becomes **verified** when MX and SPF pass.

Cloudflare applies DNS changes quickly, but you can select **Verify DNS** after a few moments. If a step fails, select **Run Cloudflare setup** in the domain details (or **Run setup** on the Cloudflare page) to try again. The results show each step and its error.

Cloudflare manages MX, SPF, DKIM, and DMARC for these domains, so the manual MX host, SPF include, and DKIM rotation controls are hidden. Sending policies (allow, authenticated only, deny), DMARC policy, daily send limit, and catch-all settings still work as before.

### Manual DNS (demo only)

When `DEMO_MODE=true` and no Cloudflare token is connected, Admin → Domains keeps the manual path: AeroMail generates DKIM keys and shows four records to publish at any DNS provider.

| Type | Host / Name | Value |
| --- | --- | --- |
| MX | `@` | `10 <mx_host>` (for example `10 mx.aeromail.app`) |
| TXT | `@` | `v=spf1 include:<spf_include> ~all` |
| TXT | `<dkim_selector>._domainkey` | `v=DKIM1; k=rsa; p=<DKIM public key>` |
| TXT | `_dmarc` | `v=DMARC1; p=<policy>; rua=mailto:dmarc@<domain>; pct=100` |

In demo mode, **Simulate verification** marks all checks as passed.

## Free plan and limits

AeroMail does not limit the number of accounts or domains. The defaults are **unlimited**: `default_storage_quota_mb = 0` and `default_daily_send_limit = 0`, where `0` means no AeroMail limit. Cloudflare account limits still apply. In short, on the Cloudflare free plan:

- **Email Routing (inbound)** is free and unlimited for your domains. Mail is delivered to the Worker, stored in D1, and queued.
- **Queues** include 10,000 operations per day on the free plan.
- **D1** includes 5 million rows read per day, 100,000 rows written per day, and 5 GB total storage on the free plan. Attachments, avatars, and raw inbound mail use D1 storage. Each attachment uses base64 chunks in `storage_blobs` and `storage_chunks`; large mail uses more rows.
- **Workers** include 100,000 requests per day on the free plan.
- **Email Sending**: Workers Free can send only to **verified destination addresses** (addresses you verify in Cloudflare Email Sending). To send to arbitrary recipients, Workers Paid ($5/month) is required. Check the current Cloudflare limits before you rely on them for production volume.
- **No R2**: AeroMail does not use R2, so no R2 bucket or R2 billing is needed.

Admins can still set a per-user or per-domain quota or daily send limit to a positive number. Leaving it at 0 removes that limit.

## Inbound email

Choose one of these paths:

1. **Cloudflare Email Routing** (native Worker handler). AeroMail sets up the routing rules for your domains. The Worker's `email()` handler stores the raw message in the D1 blob store and enqueues it for parsing with `postal-mime`. The envelope recipient is matched to a mailbox, catch-all target, or user. Spam scoring, filters, forwarding, labels, and realtime notifications run during ingestion.
2. **Signed webhook** (`POST /api/inbound/email`). Any inbound mail provider or SMTP bridge can POST parsed JSON.

### Inbound webhook

- URL: `POST https://<your-origin>/api/inbound/email`
- Signature header: `X-AeroMail-Signature: sha256=<hex>` (or `X-Webhook-Signature`). The value is the lowercase hex HMAC-SHA256 of the **raw request body** using `EMAIL_WEBHOOK_SECRET` (or `INBOUND_WEBHOOK_SECRET`).
- Body limit: 36 MB. Attachments limit: 30 MB total.
- In `DEMO_MODE=true` only, an unsigned request is accepted when no signature header is present. If a signature header is present it must still match; there is no bypass when a bad signature is sent. In production a missing secret returns `503` and a missing or wrong signature returns `401`.

Example payload:

```json
{
  "from": { "name": "Maya Chen", "email": "maya@northstar.io" },
  "to": [{ "name": "Demo User", "email": "demo@aeromail.app" }],
  "cc": [],
  "bcc": [],
  "reply_to": [],
  "subject": "Hello from the webhook",
  "html": "<p>Hello</p>",
  "text": "Hello",
  "message_id": "<abc123@northstar.io>",
  "in_reply_to": null,
  "references": [],
  "date": "2026-12-24T10:00:00Z",
  "auth_results": "spf=pass dkim=pass",
  "spam_score": 0,
  "attachments": [
    {
      "filename": "report.pdf",
      "content_type": "application/pdf",
      "content_base64": "JVBERi0xLjQK...",
      "content_id": null
    }
  ]
}
```

Accepted address forms: `"Name <user@domain>"` strings or `{ "name", "email" }` objects. Attachment fields accept `content_base64`, `data_base64`, or `data`; `content_id` marks inline parts. `envelope_to` (string or array) can be used when the recipient is not in the `to`/`cc` headers. Inline images referenced as `cid:` in HTML are matched to attachments by `content_id`.

### Delivery-event webhook

- URL: `POST https://<your-origin>/api/webhooks/email-provider`
- Signature: same HMAC scheme with `EMAIL_WEBHOOK_SECRET` (or `INBOUND_WEBHOOK_SECRET`).
- Body: one event object, or `{ "events": [ ... ] }` (up to 100 events).
- Events: `delivered`, `bounce` / `bounced` (`hard_bounce`, `soft_bounce`), `deferred` / `delay`, `failed` / `rejected`, `complaint`.

```json
{
  "events": [
    { "event": "delivered", "delivery_id": "dlv_...", "provider_message_id": "abc", "reason": "" },
    { "event": "bounce", "delivery_id": "dlv_...", "bounce_type": "hard", "reason": "550 User unknown" }
  ]
}
```

Match a delivery by `delivery_id` or `provider_message_id`. Bounces, failures, and complaints create user notifications and include mailbox delivery status in the sender's Sent view.

## Outbound providers

Configure the provider in Admin → Settings (or through `EMAIL_PROVIDER`). Only the selected provider is used.

| Provider | Needs | Behavior |
| --- | --- | --- |
| `cloudflare` | Connected Cloudflare token for the domain's account | Sends through the Cloudflare Email Service API (`POST /accounts/{account_id}/email/sending/send`) with the stored token. Attachments are read from the D1 blob store. The response `message_id` is stored on the delivery. |
| `capture` | `DEMO_MODE=true` | Local/demo transport. Local recipients get a real copy in their mailbox. External mail is recorded as accepted without a network call, except addresses starting with `bounce@` or ending with `@bounce.invalid`, which simulate a bounce. Outside demo mode `capture` fails with a clear error. |

Retryable transport failures (network errors, HTTP 429, HTTP 5xx) are retried by the queue with backoff; permanent failures are marked `failed` and can be retried from Admin → Email operations.

Cloudflare Email Sending limits messages to 25 MiB. On the Workers Free plan, Cloudflare accepts mail only for verified destination addresses. If you send to an unverified address on the free plan, Cloudflare rejects the delivery and the error appears in Admin → Email operations. For arbitrary recipients, upgrade the Workers plan to Paid.

## Cloudflare Access, Turnstile, and limits

- **Cloudflare Access** (optional): Set `ACCESS_TEAM_DOMAIN` and `ACCESS_AUD`, then protect `/admin` and `/api/admin` with a Cloudflare Access application. Every admin API request verifies the `Cf-Access-Jwt-Assertion` header (issuer and audience). Mailbox users are unaffected.
- **Turnstile** (optional): Set `TURNSTILE_SITE_KEY` and `TURNSTILE_SECRET_KEY`, then enable Turnstile in Admin → Settings → Security. The sign-in and registration forms show the widget; the server verifies each token with `siteverify`. If the keys are not set, the toggle has no effect.
- **Limits**: Admin → Settings controls `max_attachment_mb` (default 25), `max_recipients` (default 50), password minimum length, maximum login attempts, session lifetime, spam threshold, default quotas, and default daily send limit. Per-user and per-domain limits override defaults. A quota or daily send limit of `0` means unlimited. Attachments are additionally limited by the user's storage quota when one is set. Inline images are capped at 5 MB and must be PNG, JPEG, GIF, or WebP. Blocked extensions (scripts, executables, HTML, SVG, and similar) are rejected. Login, registration, and 2FA attempts are rate-limited through KV.
- **Malware scanning** (optional): Set `MALWARE_SCAN_URL` (and optionally `MALWARE_SCAN_KEY`). For every non-inline attachment AeroMail POSTs multipart form data with the file in the `file` field, plus `Authorization: Bearer <MALWARE_SCAN_KEY>` when the key is set. The scanner must answer with JSON: `{ "clean": true }` or `{ "status": "clean" }` (also `ok`) accepts the file; `{ "clean": false }` or `{ "status": "infected" | "malicious" }` rejects it with `422`; any other response or an HTTP error returns `502` and the upload is not stored. Without `MALWARE_SCAN_URL`, files are stored and marked `not_scanned`.

## Privacy model

- Ordinary administrators see delivery metadata only (sender, recipient, subject is **not** included, status, size, provider, timestamps).
- Only a **Super Administrator** can open message content, through `POST /api/admin/content-access`, with a written reason of 10 to 500 characters. Every access is stored in `admin_content_access` and the audit log.
- Domain Administrators are restricted to users, logs, deliveries, and domains assigned to them.
- Administrators cannot read password hashes, 2FA secrets, or the Cloudflare API token. API responses never include them.

## Roles

| Role | Summary |
| --- | --- |
| `super_admin` | Full access, including content access, Cloudflare token, roles and permissions, and system settings. |
| `admin` | Managing users, domains, email operations, security, settings, audit; cannot manage `super_admin` accounts, the Cloudflare token, or content access. |
| `support_admin` | User support tasks within granted permissions; only manages mailbox users. |
| `domain_admin` | Scoped to assigned domains; sees only users and logs in those domains. |
| `read_only` | Read-only views of admin areas granted by permissions. |
| `user` | Mailbox only; no admin console access. |

Permissions are defined in the `permissions` and `role_permissions` tables and edited in Admin → Roles by a Super Administrator. Roles `super_admin` and `user` are fixed.

## Deploying to Cloudflare

1. Create D1, KV, and Queue resources (see Configuration) and put their IDs in `wrangler.toml`. No R2 bucket is needed.
2. Set secrets: `npx wrangler secret put SESSION_SECRET`, `ENCRYPTION_KEY`, and any optional secrets you need.
3. Set `DEMO_MODE=false`, `EMAIL_PROVIDER=cloudflare`, `APP_URL=https://<your-domain>`, and `WORKER_NAME=<your worker name>` in `wrangler.toml`.
4. Apply migrations to the remote database: `npm run db:migrate:remote`.
5. Deploy: `npm run deploy` (builds the client and runs `wrangler deploy`).
6. Add a custom domain or route for the Worker.
7. Sign in and complete first-run setup: the first account becomes the Super Administrator.
8. Open Admin → Cloudflare, paste your Cloudflare API token, and save it.
9. Open Admin → Domains and add each domain. AeroMail enables Email Routing, sets catch-all to your Worker, adds DMARC, onboards Email Sending, and verifies MX and SPF.
10. Set the outbound provider to `cloudflare` in Admin → Settings if it is not already selected.

The Cron Trigger runs every minute to release scheduled sends, wake snoozes, requeue deferred deliveries, apply retention rules, and run maintenance. Ensure the queue consumer and DLQ from `wrangler.toml` exist in the target account.

## Project structure

```
src/
  shared/        Shared types and text helpers (used by Worker and client)
  worker/
    index.ts     Worker entry, security headers, auth/CSRF/maintenance middleware, route mounting
    routes/      auth, account, mail, admin, cloudflare, webhooks
    mail/        seed, listing, search, outbound, inbound, transport, deliver, shared, runner
    durable/     MailboxRoom Durable Object (per-user WebSocket hub)
    lib/         crypto, auth, http, settings, sanitize, storage (D1 blobs), cloudflare (API client)
  client/
    pages/       Login, Settings
    mail/        MailApp shell, MailboxList, ThreadView, ComposeWindow, dialogs, AddressField, utils
    admin/       AdminApp and pages (Home, Users, Domains, Cloudflare, Email ops, Security, Roles, Audit, Settings)
    components/  Logo, Avatar, Modal, Spinner, SideApps (calendar, contacts, tasks, notes)
    lib/         api, auth context, toast, format
    styles/      base, mail, login, admin, settings, sideapps
migrations/      D1 migrations (0001 schema, 0002 settings, 0003 mail extras, 0004 D1 storage + Cloudflare)
public/          favicon and `_headers` (CSP and security headers for static assets)
scripts/         smoke.mjs (API smoke test), reset-local.mjs (local reset)
docs/            CONTRACT.md (internal build contract)
```

## Notes and limits

- UI text is English. The language preference is stored per user and can be used by future translations.
- Theme, accent color, background, and density apply live and are saved per user.
- One compose window is open at a time; you can minimize it to a bar and keep working.
- Remote images in messages are blocked by default; users can load them for one message or choose "always show images" in Settings.
- Inline images created in compose are converted to `cid:` references when stored and sent; they render through authenticated attachment URLs.
- Forwarding quotes the message body. Original attachments are not re-attached automatically; attach them again before you send.
- Replying or forwarding quotes the plain text of the message. Inline images from the original message are not copied into the quoted body.
- Disconnecting the Cloudflare token in Admin → Cloudflare does not delete domains, mailboxes, or DNS records in Cloudflare.
- The client bundle is a single chunk (about 225 KB gzipped) and Vite prints a size warning during build. This is informational.
- `docs/CONTRACT.md` describes the internal API and ownership contract used while building; the README is the user-facing guide.

## License

No license file is included. Add one before distributing.
