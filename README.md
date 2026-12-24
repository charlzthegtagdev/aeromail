# AeroMail

A complete, self-hostable, Gmail-style email platform for Cloudflare Workers. AeroMail gives you a full webmail client, an administrator console, multi-user and multi-domain support, and private-by-design controls on one Cloudflare account.

- **Webmail** (`/mail`): inbox categories (Primary, Promotions, Social, Updates, Forums), threads, labels, stars, importance, snooze, archive, trash, spam, bulk actions, advanced search, drafts with autosave, scheduled send, attachments and inline images, signatures, contacts with groups and CSV import/export, calendar, tasks, notes, notifications, and desktop alerts.
- **Account settings** (`/settings`): profile and avatar, password, two-factor authentication (TOTP), sessions, signatures, inbox preferences, filters and forwarding, blocked senders, appearance (theme, accent, density, background), notifications, language, and storage.
- **Admin console** (`/admin`): Google Admin-style overview, users, domains and DNS (MX, SPF, DKIM, DMARC), email operations (logs, queue, bounces, retry), spam and rate limits, roles and permissions, system settings, and the audit log.
- **Security**: PBKDF2 password hashing, HttpOnly session cookies, CSRF tokens plus origin checks, TOTP 2FA, HTML sanitizing, parameterized SQL, rate limits, attachment type blocking, optional malware scanning, optional Cloudflare Access for `/admin`, and strict message-content privacy.

## Architecture

| Layer | Technology |
| --- | --- |
| Runtime | Cloudflare Workers (Hono) |
| Frontend | React 19, Vite 8, React Router 7, TanStack Query, lucide-react |
| Storage | D1 (SQLite), R2 (attachments, raw inbound mail), KV (2FA challenges, settings cache, rate limits) |
| Realtime | Durable Object `MailboxRoom` (WebSocket per user) |
| Async | Cloudflare Queues (`aeromail-email-jobs` + DLQ), Cron Trigger (`* * * * *`) |
| Inbound | Cloudflare Email Routing (`email` handler) or signed webhook |
| Outbound | `capture` (local/demo), `resend`, `postmark`, `smtp_bridge` adapter |

The Worker exports `fetch`, `queue`, `scheduled`, and `email`, plus the `MailboxRoom` Durable Object. Static files are served from `dist/client` through the `ASSETS` binding. API requests go to the Worker first (`/api/*`).

## Requirements

- Node.js 20 or newer
- A Cloudflare account (for deploy)
- Wrangler 4 (installed through `npm install`)

## Quick start (local demo)

```bash
npm install
npm run db:migrate:local
npm run dev
```

Open `http://127.0.0.1:8787`. On the first API request AeroMail seeds a demo workspace when `DEMO_MODE=true`. The sign-in page shows one-click demo buttons.

To reset all local state (D1, R2, KV, Durable Objects) and re-apply migrations:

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

[[r2_buckets]]
binding = "BUCKET"
bucket_name = "aeromail-attachments"

[[kv_namespaces]]
binding = "KV"
id = "<your KV namespace id>"
```

Create the resources with Wrangler:

```bash
npx wrangler d1 create aeromail-db
npx wrangler r2 bucket create aeromail-attachments
npx wrangler kv namespace create KV
npx wrangler queues create aeromail-email-jobs
npx wrangler queues create aeromail-email-jobs-dlq
```

Set `APP_URL` to your public origin (for example `https://mail.example.com`). Set `DEMO_MODE=false` for production so the demo seed never runs. Set `EMAIL_PROVIDER` to your default transport; the value stored in admin settings takes precedence.

### Secrets

Set secrets with `npx wrangler secret put <NAME>` (or in `.dev.vars` for local work; `.dev.vars` is git-ignored). Never commit secret values.

| Secret | Required | Purpose |
| --- | --- | --- |
| `SESSION_SECRET` | Recommended | Extra entropy for session and token handling. Use a long random value. |
| `ENCRYPTION_KEY` | Recommended | Encrypts DKIM private keys and TOTP secrets at rest. Falls back to `SESSION_SECRET`. Changing it makes stored secrets unreadable. |
| `TURNSTILE_SECRET_KEY` | Optional | Server key for Cloudflare Turnstile. Turnstile also needs `TURNSTILE_SITE_KEY`. |
| `TURNSTILE_SITE_KEY` | Optional | Public site key. Enable Turnstile in Admin → Settings only after both keys are set. |
| `RESEND_API_KEY` | Optional | API key for the `resend` outbound provider. |
| `POSTMARK_SERVER_TOKEN` | Optional | Server token for the `postmark` outbound provider. |
| `SMTP_RELAY_URL` | Optional | HTTPS endpoint of your SMTP bridge for the `smtp_bridge` provider. |
| `SMTP_RELAY_SECRET` | Optional | Bearer token sent to the SMTP bridge. `smtp_bridge` needs both values. |
| `EMAIL_WEBHOOK_SECRET` | Optional | HMAC secret for provider delivery-event webhooks and inbound webhooks. |
| `INBOUND_WEBHOOK_SECRET` | Optional | Alternate HMAC secret for inbound webhooks (used when `EMAIL_WEBHOOK_SECRET` is not set). |
| `MALWARE_SCAN_URL` | Optional | HTTPS scanner endpoint. When unset, attachments are stored with scan status `not_scanned`. |
| `MALWARE_SCAN_KEY` | Optional | Bearer token for the malware scanner. |
| `ACCESS_TEAM_DOMAIN` | Optional | Cloudflare Access team domain (for example `myteam.cloudflareaccess.com`) to protect `/admin` and `/api/admin`. |
| `ACCESS_AUD` | Optional | Cloudflare Access application audience (AUD) tag. |

### Non-secret vars

| Var | Default | Purpose |
| --- | --- | --- |
| `APP_NAME` | `AeroMail` | Default product name before admin branding is saved. |
| `APP_URL` | `http://localhost:8787` | Public origin used in links and emails. |
| `MAIL_HOSTNAME` | `mx.aeromail.app` | Default MX host shown in DNS instructions. |
| `DEMO_MODE` | `false` in production | Seeds demo data and allows unsigned demo webhooks. Never enable in production. |
| `EMAIL_PROVIDER` | `capture` | Default outbound transport (`capture`, `resend`, `postmark`, `smtp_bridge`). |
| `SPF_INCLUDE` | `_spf.aeromail.app` | Default SPF include shown in DNS instructions. |

### Settings precedence

Runtime system settings (branding, registration, limits, maintenance mode, security, provider) live in D1 and are edited in Admin → Settings. `loadSettings` merges environment defaults with the stored settings. Feature toggles that need secrets (Turnstile keys, provider keys, Access, scanner) are active only when the matching Worker secret is also present.

## First-run setup

With an empty database (`DEMO_MODE=false`), the public config reports `needs_setup: true` and the sign-in page opens the registration form in first-run mode. The first account created becomes the **Super Administrator**; a pending domain is created for its email domain. Add your domain, publish the DNS records, and verify it in Admin → Domains before creating more users.

## Domains and DNS

Admin → Domains shows the records each domain needs and checks them with DNS-over-HTTPS. After adding a domain, create these records at your DNS provider:

| Type | Host / Name | Value |
| --- | --- | --- |
| MX | `@` | `10 <mx_host>` (for example `10 mx.aeromail.app`) |
| TXT | `@` | `v=spf1 include:<spf_include> ~all` |
| TXT | `<dkim_selector>._domainkey` | `v=DKIM1; k=rsa; p=<DKIM public key>` |
| TXT | `_dmarc` | `v=DMARC1; p=<policy>; rua=mailto:dmarc@<domain>; pct=100` |

Then click **Verify DNS**. Verification passes when MX includes the mail hostname, SPF contains the include, DKIM contains the public key, and DMARC starts with `v=DMARC1`. In demo mode, **Simulate verification** marks all checks as passed. Rotating DKIM in the console creates a new key pair; update the DKIM TXT record afterwards and verify again.

Domain policies (Admin → Domains) control catch-all delivery, sending policy (`allow`, `authenticated_only`, `deny`), DMARC policy (`none`, `quarantine`, `reject`), daily send limit, MX host, and SPF include. Sending is limited per domain and per user (`daily_send_limit`).

## Inbound email

Choose one of these paths:

1. **Cloudflare Email Routing** (native Worker handler). Route mail for your domain to the Worker via Email Routing. The Worker's `email()` handler stores the raw message in R2 and enqueues it for parsing with `postal-mime`. The envelope recipient is matched to a mailbox, catch-all target, or user. Spam scoring, filters, forwarding, labels, and realtime notifications run during ingestion.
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
| `capture` | `DEMO_MODE=true` | Local/demo transport. Local recipients get a real copy in their mailbox. External mail is recorded as accepted without a network call, except addresses starting with `bounce@` or ending with `@bounce.invalid`, which simulate a bounce. Outside demo mode `capture` fails with a clear error. |
| `resend` | `RESEND_API_KEY` | Sends JSON to `https://api.resend.com/emails` with HTML, text, headers, and base64 attachments (inline parts use `content_id`). |
| `postmark` | `POSTMARK_SERVER_TOKEN` | Sends to the Postmark API with HTML/text body, headers, and attachments. |
| `smtp_bridge` | `SMTP_RELAY_URL`, `SMTP_RELAY_SECRET` | POSTs a normalized JSON message to your own SMTP bridge over HTTPS. |

Retryable transport failures (network errors, HTTP 429, HTTP 5xx) are retried by the queue with backoff; permanent failures are marked `failed` and can be retried from Admin → Email operations.

### SMTP bridge contract (`smtp_bridge` provider)

When `EMAIL_PROVIDER=smtp_bridge`, AeroMail POSTs to `SMTP_RELAY_URL` with `Content-Type: application/json`, `Authorization: Bearer <SMTP_RELAY_SECRET>`, and `X-AeroMail-Relay: 1`. Both env values are required; if either is missing the delivery fails with a configuration error.

Request body:

```json
{
  "envelopeFrom": "demo@aeromail.app",
  "from": "Demo User <demo@aeromail.app>",
  "to": ["maya@example.com"],
  "cc": [],
  "bcc": [],
  "replyTo": ["demo@aeromail.app"],
  "subject": "Hello",
  "html": "<p>Hello</p>",
  "text": "Hello",
  "headers": { "Message-ID": "<...@aeromail.app>", "In-Reply-To": "..." },
  "attachments": [
    { "filename": "report.pdf", "contentType": "application/pdf", "contentBase64": "...", "inline": false, "contentId": null }
  ]
}
```

The bridge must accept the message (send it over SMTP with STARTTLS, DKIM-sign it using the domain's DKIM key if it manages keys, or relay to a smarthost) and reply with HTTP 2xx JSON. It may return `{ "ok": true, "messageId": "..." }`; `ok: false` with HTTP 2xx is treated as a failure. Include the provider message ID in `messageId` or `id` if available. Reply with HTTP 429, 408, or 5xx for temporary failures (AeroMail retries) and other 4xx codes for permanent failures (AeroMail marks the delivery failed). The bridge should POST bounces, deferrals, deliveries, and complaints back to `/api/webhooks/email-provider` using the delivery ID it received.

## Cloudflare Access, Turnstile, and limits

- **Cloudflare Access** (optional): Set `ACCESS_TEAM_DOMAIN` and `ACCESS_AUD`, then protect `/admin` and `/api/admin` with a Cloudflare Access application. Every admin API request verifies the `Cf-Access-Jwt-Assertion` header (issuer and audience). Mailbox users are unaffected.
- **Turnstile** (optional): Set `TURNSTILE_SITE_KEY` and `TURNSTILE_SECRET_KEY`, then enable Turnstile in Admin → Settings → Security. The sign-in and registration forms show the widget; the server verifies each token with `siteverify`. If the keys are not set, the toggle has no effect.
- **Limits**: Admin → Settings controls `max_attachment_mb` (default 25), `max_recipients` (default 50), password minimum length, maximum login attempts, session lifetime, spam threshold, default quotas, and default daily send limit. Per-user and per-domain limits override defaults. Attachments are additionally limited by the user's storage quota. Inline images are capped at 5 MB and must be PNG, JPEG, GIF, or WebP. Blocked extensions (scripts, executables, HTML, SVG, and similar) are rejected. Login, registration, and 2FA attempts are rate-limited through KV.
- **Malware scanning** (optional): Set `MALWARE_SCAN_URL` (and optionally `MALWARE_SCAN_KEY`). For every non-inline attachment AeroMail POSTs multipart form data with the file in the `file` field, plus `Authorization: Bearer <MALWARE_SCAN_KEY>` when the key is set. The scanner must answer with JSON: `{ "clean": true }` or `{ "status": "clean" }` (also `ok`) accepts the file; `{ "clean": false }` or `{ "status": "infected" | "malicious" }` rejects it with `422`; any other response or an HTTP error returns `502` and the upload is not stored. Without `MALWARE_SCAN_URL`, files are stored and marked `not_scanned`.

## Privacy model

- Ordinary administrators see delivery metadata only (sender, recipient, subject is **not** included, status, size, provider, timestamps).
- Only a **Super Administrator** can open message content, through `POST /api/admin/content-access`, with a written reason of 10 to 500 characters. Every access is stored in `admin_content_access` and the audit log.
- Domain Administrators are restricted to users, logs, deliveries, and domains assigned to them.
- Administrators cannot read password hashes or 2FA secrets. API responses never include them.

## Roles

| Role | Summary |
| --- | --- |
| `super_admin` | Full access, including content access, roles and permissions, and system settings. |
| `admin` | Managing users, domains, email operations, security, settings, audit; cannot manage `super_admin` accounts or content access. |
| `support_admin` | User support tasks within granted permissions; only manages mailbox users. |
| `domain_admin` | Scoped to assigned domains; sees only users and logs in those domains. |
| `read_only` | Read-only views of admin areas granted by permissions. |
| `user` | Mailbox only; no admin console access. |

Permissions are defined in the `permissions` and `role_permissions` tables and edited in Admin → Roles by a Super Administrator. Roles `super_admin` and `user` are fixed.

## Deploying to Cloudflare

1. Create D1, R2, KV, and Queue resources (see Configuration) and put their IDs in `wrangler.toml`.
2. Set secrets: `npx wrangler secret put SESSION_SECRET`, `ENCRYPTION_KEY`, and any optional secrets you need.
3. Set `DEMO_MODE=false` and `APP_URL=https://<your-domain>` in `wrangler.toml`.
4. Apply migrations to the remote database: `npm run db:migrate:remote`.
5. Deploy: `npm run deploy` (builds the client and runs `wrangler deploy`).
6. Add a custom domain or route for the Worker. Point DNS for your mail domains at the Worker and publish the MX, SPF, DKIM, and DMARC records from Admin → Domains.
7. For inbound mail, configure Cloudflare Email Routing to send mail for your domains to this Worker, or configure your inbound provider to call the signed webhook.
8. Sign in and complete first-run setup: the first account becomes the Super Administrator.

The Cron Trigger runs every minute to release scheduled sends, wake snoozes, requeue deferred deliveries, apply retention rules, and run maintenance. Ensure the queue consumer and DLQ from `wrangler.toml` exist in the target account.

## Project structure

```
src/
  shared/        Shared types and text helpers (used by Worker and client)
  worker/
    index.ts     Worker entry, security headers, auth/CSRF/maintenance middleware, route mounting
    routes/      auth, account, mail, admin, webhooks
    mail/        seed, listing, search, outbound, inbound, transport, deliver, shared, runner
    durable/     MailboxRoom Durable Object (per-user WebSocket hub)
    lib/         crypto, auth, http, settings, sanitize
  client/
    pages/       Login, Settings
    mail/        MailApp shell, MailboxList, ThreadView, ComposeWindow, dialogs, AddressField, utils
    admin/       AdminApp and pages (Home, Users, Domains, Email ops, Security, Roles, Audit, Settings)
    components/  Logo, Avatar, Modal, Spinner, SideApps (calendar, contacts, tasks, notes)
    lib/         api, auth context, toast, format
    styles/      base, mail, login, admin, settings, sideapps
migrations/      D1 migrations (0001 schema, 0002 settings, 0003 mail extras)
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
- The client bundle is a single chunk (about 220 KB gzipped) and Vite prints a size warning during build. This is informational.
- `docs/CONTRACT.md` describes the internal API and ownership contract used while building; the README is the user-facing guide.

## License

No license file is included. Add one before distributing.
