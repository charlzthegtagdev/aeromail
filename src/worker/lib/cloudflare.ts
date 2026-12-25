// Cloudflare API integration: one API token stored (encrypted) in D1 is used to
// configure Email Routing (MX, SPF, catch-all to this Worker), DMARC, and the
// Email Sending domain for each zone. It is also used to send outbound mail
// through Cloudflare Email Service.

import type { Bindings } from '../env';
import type {
  CloudflareDomainStatus,
  CloudflareStatusResponse,
  CloudflareStep,
  CloudflareZoneInfo,
} from '../../shared/types';
import { decryptSecret, encryptSecret, newId, nowIso } from './crypto';
import { fail, safeJsonParse } from './http';

const CF_API_BASE = 'https://api.cloudflare.com/client/v4';
const SECRET_FALLBACK = 'aeromail-development-secret';
const WORKER_NAME_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

export const CLOUDFLARE_TOKEN_URL = 'https://dash.cloudflare.com/profile/api-tokens';
export const CLOUDFLARE_REQUIRED_PERMISSIONS = [
  'Zone · Zone: Read',
  'Zone · Zone Settings: Edit',
  'Zone · DNS: Edit',
  'Zone · Email Routing Rules: Edit',
  'Zone · Email Sending: Edit',
];

export function cloudflareSecretKey(env: Bindings): string {
  return env.ENCRYPTION_KEY || env.SESSION_SECRET || SECRET_FALLBACK;
}

export interface CloudflareIntegrationRow {
  id: number;
  token_encrypted: string;
  token_hint: string;
  account_id: string | null;
  account_name: string | null;
  worker_name: string;
  token_status: string;
  connected_by: string | null;
  connected_at: string;
  last_checked_at: string | null;
  last_error: string | null;
}

export interface CloudflareAuth {
  token: string;
  row: CloudflareIntegrationRow;
  workerName: string;
  accountId: string | null;
  accountName: string | null;
}

export interface CfApiResult<T = unknown> {
  ok: boolean;
  status: number;
  result: T | null;
  errors: string[];
}

export interface CfZone {
  id: string;
  name: string;
  status: string;
  account?: { id?: string; name?: string };
}

interface CfDnsRecord {
  id?: string;
  type?: string;
  name?: string;
  content?: string;
  priority?: number;
}

interface CfEmailRoutingSettings {
  enabled?: boolean;
  status?: string;
  name?: string;
}

export interface DnsCheckState {
  status: 'pass' | 'fail' | 'pending';
  found?: string;
  detail?: string;
}

export type DnsCheckMap = Record<string, DnsCheckState>;

export interface CloudflareSetupResult {
  domainId: string;
  steps: CloudflareStep[];
  checks: DnsCheckMap;
  status: 'pending' | 'verified' | 'failed' | 'disabled';
  verified: boolean;
  workerName: string;
}

// ---------------------------------------------------------------------------
// Low-level API helper
// ---------------------------------------------------------------------------

export async function cfApi<T = unknown>(
  token: string,
  path: string,
  options: { method?: string; body?: unknown; timeoutMs?: number } = {},
): Promise<CfApiResult<T>> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? 15_000);
  try {
    const res = await fetch(`${CF_API_BASE}${path}`, {
      method: options.method || 'GET',
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: 'application/json',
        ...(options.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      },
      body: options.body === undefined ? undefined : JSON.stringify(options.body),
      signal: controller.signal,
    });
    const json = (await res.json().catch(() => null)) as
      | { success?: boolean; result?: T; errors?: { code?: number; message?: string }[] }
      | null;
    const errors = Array.isArray(json?.errors)
      ? json!.errors.map((e) => `${e.code ? `[${e.code}] ` : ''}${e.message || 'Unknown Cloudflare API error'}`)
      : [];
    if (!res.ok || json?.success === false) {
      if (errors.length === 0) errors.push(`Cloudflare API returned HTTP ${res.status}`);
      return { ok: false, status: res.status, result: (json?.result as T) ?? null, errors };
    }
    return { ok: true, status: res.status, result: (json?.result as T) ?? null, errors: [] };
  } catch (err) {
    const aborted = (err as Error)?.name === 'AbortError';
    return {
      ok: false,
      status: 0,
      result: null,
      errors: [aborted ? 'Cloudflare API request timed out.' : `Cloudflare API request failed: ${String((err as Error)?.message || err)}`],
    };
  } finally {
    clearTimeout(timer);
  }
}

function normalizeZone(raw: CfZone): CloudflareZoneInfo {
  return {
    id: String(raw.id || ''),
    name: String(raw.name || '').toLowerCase(),
    status: String(raw.status || 'unknown'),
    account_id: raw.account?.id || '',
    account_name: raw.account?.name || '',
  };
}

/** Lists zones visible to the token (first 100, for the setup picker). */
export async function listCloudflareZones(token: string): Promise<{ ok: boolean; zones: CloudflareZoneInfo[]; errors: string[] }> {
  const zones: CloudflareZoneInfo[] = [];
  let lastErrors: string[] = [];
  for (let page = 1; page <= 2; page += 1) {
    const res = await cfApi<CfZone[]>(token, `/zones?per_page=50&page=${page}`);
    if (!res.ok) return { ok: false, zones, errors: res.errors };
    const list = Array.isArray(res.result) ? res.result : [];
    for (const zone of list) {
      if (zone?.id && zone?.name) zones.push(normalizeZone(zone));
    }
    if (list.length < 50) break;
  }
  lastErrors = [];
  return { ok: true, zones, errors: lastErrors };
}

/** Finds one zone by exact domain name. */
export async function findCloudflareZone(
  token: string,
  domainName: string,
): Promise<{ ok: boolean; zone: CloudflareZoneInfo | null; errors: string[] }> {
  const res = await cfApi<CfZone[]>(token, `/zones?name=${encodeURIComponent(domainName)}&per_page=50`);
  if (!res.ok) return { ok: false, zone: null, errors: res.errors };
  const list = Array.isArray(res.result) ? res.result : [];
  const match = list.find((z) => String(z?.name || '').toLowerCase() === domainName.toLowerCase());
  return { ok: true, zone: match ? normalizeZone(match) : null, errors: [] };
}

/** Verifies that the token is valid and can list zones. */
export async function verifyCloudflareToken(
  token: string,
): Promise<{ ok: boolean; tokenId: string | null; tokenStatus: string; errors: string[] }> {
  const verify = await cfApi<{ id?: string; status?: string }>(token, '/user/tokens/verify');
  const zones = await cfApi<CfZone[]>(token, '/zones?per_page=1');
  if (!zones.ok) {
    return {
      ok: false,
      tokenId: null,
      tokenStatus: 'invalid',
      errors: zones.errors.length > 0 ? zones.errors : verify.errors,
    };
  }
  return {
    ok: true,
    tokenId: verify.ok ? verify.result?.id || null : null,
    tokenStatus: verify.ok ? verify.result?.status || 'active' : 'active',
    errors: [],
  };
}

// ---------------------------------------------------------------------------
// Stored integration
// ---------------------------------------------------------------------------

export async function getCloudflareIntegration(env: Bindings): Promise<CloudflareIntegrationRow | null> {
  try {
    return await env.DB.prepare(
      `SELECT id, token_encrypted, token_hint, account_id, account_name, worker_name, token_status, connected_by,
              connected_at, last_checked_at, last_error
       FROM cloudflare_integration WHERE id = 1`,
    ).first<CloudflareIntegrationRow>();
  } catch (err) {
    console.error('cloudflare integration read failed', err);
    return null;
  }
}

export async function getCloudflareAuth(env: Bindings): Promise<CloudflareAuth | null> {
  const row = await getCloudflareIntegration(env);
  if (!row) return null;
  try {
    const token = await decryptSecret(row.token_encrypted, cloudflareSecretKey(env));
    if (!token) return null;
    return {
      token,
      row,
      workerName: row.worker_name || env.WORKER_NAME || 'aeromail',
      accountId: row.account_id,
      accountName: row.account_name,
    };
  } catch (err) {
    console.error('cloudflare token decrypt failed (was ENCRYPTION_KEY changed?)', err);
    return null;
  }
}

export function resolveWorkerName(env: Bindings, raw: string | undefined | null): string {
  const candidate = String(raw || '').trim().toLowerCase() || env.WORKER_NAME || 'aeromail';
  if (!WORKER_NAME_RE.test(candidate)) {
    fail(400, 'Worker name must use lowercase letters, numbers, and hyphens (maximum 63 characters).', 'invalid_worker_name');
  }
  return candidate;
}

export async function connectCloudflare(
  env: Bindings,
  input: { token: string; workerName?: string | null; connectedBy?: string | null },
): Promise<CloudflareIntegrationRow> {
  const token = input.token.trim();
  const workerName = resolveWorkerName(env, input.workerName);
  const verified = await verifyCloudflareToken(token);
  if (!verified.ok) {
    fail(400, `Cloudflare rejected the API token: ${verified.errors.join('; ')}`, 'cloudflare_token_invalid');
  }
  const zoneList = await listCloudflareZones(token);
  const first = zoneList.zones[0];
  const accountId = first?.account_id || null;
  const accountName = first?.account_name || null;
  const now = nowIso();
  const encrypted = await encryptSecret(token, cloudflareSecretKey(env));
  const hint = token.length > 4 ? token.slice(-4) : '';
  await env.DB.prepare(
    `INSERT INTO cloudflare_integration (id, token_encrypted, token_hint, account_id, account_name, worker_name, token_status,
       connected_by, connected_at, last_checked_at, last_error)
     VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)
     ON CONFLICT(id) DO UPDATE SET token_encrypted = excluded.token_encrypted, token_hint = excluded.token_hint,
       account_id = excluded.account_id, account_name = excluded.account_name, worker_name = excluded.worker_name,
       token_status = excluded.token_status, connected_by = excluded.connected_by, connected_at = excluded.connected_at,
       last_checked_at = excluded.last_checked_at, last_error = NULL`,
  )
    .bind(encrypted, hint, accountId, accountName, workerName, verified.tokenStatus || 'active', input.connectedBy || null, now, now)
    .run();
  const row = await getCloudflareIntegration(env);
  if (!row) fail(500, 'Cloudflare settings could not be saved.', 'cloudflare_save_failed');
  return row;
}

export async function disconnectCloudflare(env: Bindings): Promise<void> {
  await env.DB.prepare(`DELETE FROM cloudflare_integration WHERE id = 1`).run();
}

/** Re-checks the stored token and refreshes its status. */
export async function recheckCloudflare(env: Bindings): Promise<{ ok: boolean; errors: string[] }> {
  const auth = await getCloudflareAuth(env);
  if (!auth) {
    fail(400, 'Cloudflare is not connected.', 'cloudflare_not_connected');
  }
  const verified = await verifyCloudflareToken(auth.token);
  const now = nowIso();
  const zoneList = verified.ok ? await listCloudflareZones(auth.token) : { ok: false, zones: [], errors: verified.errors };
  const first = zoneList.zones[0];
  const accountId = first?.account_id || auth.row.account_id;
  const accountName = first?.account_name || auth.row.account_name;
  await env.DB.prepare(
    `UPDATE cloudflare_integration SET token_status = ?, account_id = ?, account_name = ?, last_checked_at = ?, last_error = ? WHERE id = 1`,
  )
    .bind(verified.ok ? verified.tokenStatus || 'active' : 'invalid', accountId, accountName, now, verified.ok ? null : verified.errors.join('; ').slice(0, 500))
    .run();
  if (accountId && accountName && (!auth.row.account_id || !auth.row.account_name)) {
    await env.DB.prepare(`UPDATE domains SET cf_account_id = ? WHERE cf_account_id IS NULL AND cf_zone_id IS NOT NULL`).bind(accountId).run();
  }
  return { ok: verified.ok, errors: verified.errors };
}

// ---------------------------------------------------------------------------
// Status for the admin page
// ---------------------------------------------------------------------------

interface CfDomainRow {
  id: string;
  name: string;
  status: 'pending' | 'verified' | 'failed' | 'disabled';
  cf_zone_id: string | null;
  cf_account_id: string | null;
  cf_routing_enabled: number;
  cf_catch_all_worker: number;
  cf_sending_enabled: number;
  cf_return_path: string | null;
  cf_last_setup_at: string | null;
  cf_last_error: string | null;
  dns_checks: string | null;
  mailbox_count: number;
}

export async function getCloudflareStatus(env: Bindings): Promise<CloudflareStatusResponse> {
  const workerDefault = env.WORKER_NAME || 'aeromail';
  const row = await getCloudflareIntegration(env);
  const domainRows = await env.DB.prepare(
    `SELECT d.id, d.name, d.status, d.cf_zone_id, d.cf_account_id, d.cf_routing_enabled, d.cf_catch_all_worker,
            d.cf_sending_enabled, d.cf_return_path, d.cf_last_setup_at, d.cf_last_error, d.dns_checks,
            (SELECT COUNT(*) FROM mailboxes m WHERE m.domain_id = d.id) AS mailbox_count
     FROM domains d ORDER BY d.name ASC`,
  ).all<CfDomainRow>();
  const domains: CloudflareDomainStatus[] = domainRows.results.map((d) => ({
    id: d.id,
    name: d.name,
    status: d.status,
    cf_zone_id: d.cf_zone_id,
    cf_account_id: d.cf_account_id,
    cf_routing_enabled: Boolean(d.cf_routing_enabled),
    cf_catch_all_worker: Boolean(d.cf_catch_all_worker),
    cf_sending_enabled: Boolean(d.cf_sending_enabled),
    cf_return_path: d.cf_return_path,
    cf_last_setup_at: d.cf_last_setup_at,
    cf_last_error: d.cf_last_error,
    dns_checks: safeJsonParse<Record<string, DnsCheckState>>(d.dns_checks, {}),
    mailbox_count: Number(d.mailbox_count || 0),
  }));

  let zones: CloudflareZoneInfo[] = [];
  let zonesError: string | null = null;
  if (row) {
    const auth = await getCloudflareAuth(env);
    if (!auth) {
      zonesError = 'The stored Cloudflare token could not be decrypted. Check ENCRYPTION_KEY, or replace the token.';
    } else {
      const list = await listCloudflareZones(auth.token);
      if (list.ok) zones = list.zones;
      else zonesError = list.errors.join('; ');
    }
  }

  return {
    configured: Boolean(row),
    token_hint: row?.token_hint || '',
    account_id: row?.account_id || null,
    account_name: row?.account_name || null,
    worker_name: row?.worker_name || workerDefault,
    worker_default: workerDefault,
    token_status: row?.token_status || 'none',
    connected_at: row?.connected_at || null,
    connected_by: row?.connected_by || null,
    last_checked_at: row?.last_checked_at || null,
    last_error: row?.last_error || null,
    zones,
    zones_error: zonesError,
    domains,
  };
}

// ---------------------------------------------------------------------------
// Domain setup on Cloudflare
// ---------------------------------------------------------------------------

function cleanTxt(raw: string | undefined): string {
  return String(raw || '')
    .trim()
    .replace(/^"|"$/g, '')
    .replace(/"\s+"/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function normalizeDnsName(raw: string | undefined): string {
  return String(raw || '').trim().toLowerCase().replace(/\.$/, '');
}

function truncateFound(value: string, max = 300): string {
  return value.length > max ? `${value.slice(0, max - 1)}…` : value;
}

async function listAllDnsRecords(
  token: string,
  zoneId: string,
): Promise<{ ok: boolean; records: CfDnsRecord[]; errors: string[] }> {
  const records: CfDnsRecord[] = [];
  for (let page = 1; page <= 5; page += 1) {
    const res = await cfApi<CfDnsRecord[]>(token, `/zones/${zoneId}/dns_records?per_page=100&page=${page}`);
    if (!res.ok) return { ok: false, records, errors: res.errors };
    const list = Array.isArray(res.result) ? res.result : [];
    records.push(...list);
    if (list.length < 100) break;
  }
  return { ok: true, records, errors: [] };
}

/** Builds MX/SPF/DKIM/DMARC checks from the authoritative Cloudflare DNS records. */
function buildChecksFromRecords(domainName: string, records: CfDnsRecord[]): DnsCheckMap {
  const domain = domainName.toLowerCase();
  const mxRecords = records.filter((r) => (r.type || '').toUpperCase() === 'MX' && normalizeDnsName(r.name) === domain);
  const mxPass = mxRecords.some((r) => /\.mx\.cloudflare\.net$/i.test(normalizeDnsName(r.content)));
  const mxFound = truncateFound(mxRecords.map((r) => `${r.priority !== undefined ? `${r.priority} ` : ''}${normalizeDnsName(r.content)}`).join('; '));
  const mx: DnsCheckState = {
    status: mxPass ? 'pass' : 'fail',
    found: mxFound,
    ...(mxPass
      ? {}
      : { detail: 'Expected Cloudflare Email Routing MX records (route1.mx.cloudflare.net, route2.mx.cloudflare.net, route3.mx.cloudflare.net).' }),
  };

  const txtAtDomain = records
    .filter((r) => (r.type || '').toUpperCase() === 'TXT' && normalizeDnsName(r.name) === domain)
    .map((r) => cleanTxt(r.content));
  const spfRecords = txtAtDomain.filter((r) => r.toLowerCase().startsWith('v=spf1'));
  const spfPass = spfRecords.some((r) => r.toLowerCase().includes('_spf.mx.cloudflare.net'));
  const spf: DnsCheckState = {
    status: spfPass ? 'pass' : 'fail',
    found: truncateFound(spfRecords.join('; ')),
    ...(spfPass
      ? {}
      : { detail: 'Expected an SPF TXT record that includes _spf.mx.cloudflare.net (v=spf1 include:_spf.mx.cloudflare.net ~all). Merge it into any existing SPF record.' }),
  };

  const dkimName = `cf-bounce._domainkey.${domain}`;
  const dkimRecords = records
    .filter((r) => (r.type || '').toUpperCase() === 'TXT' && normalizeDnsName(r.name) === dkimName)
    .map((r) => cleanTxt(r.content));
  const dkimPass = dkimRecords.some((r) => r.toLowerCase().startsWith('v=dkim1'));
  const dkim: DnsCheckState = {
    status: dkimPass ? 'pass' : 'fail',
    found: truncateFound(dkimRecords.join('; '), 140),
    ...(dkimPass
      ? {}
      : { detail: `Expected the Cloudflare Email Sending DKIM record at ${dkimName}. It is added when the sending domain is onboarded.` }),
  };

  const dmarcName = `_dmarc.${domain}`;
  const dmarcRecords = records
    .filter((r) => (r.type || '').toUpperCase() === 'TXT' && normalizeDnsName(r.name) === dmarcName)
    .map((r) => cleanTxt(r.content));
  const dmarcPass = dmarcRecords.some((r) => r.toLowerCase().startsWith('v=dmarc1'));
  const dmarc: DnsCheckState = {
    status: dmarcPass ? 'pass' : 'fail',
    found: truncateFound(dmarcRecords.join('; ')),
    ...(dmarcPass ? {} : { detail: `Expected a DMARC TXT record at ${dmarcName} (v=DMARC1; p=none; ...).` }),
  };

  return { mx, spf, dkim, dmarc };
}

function summarizeChecks(checks: DnsCheckMap): string {
  const labels: Record<string, string> = { mx: 'MX', spf: 'SPF', dkim: 'DKIM', dmarc: 'DMARC' };
  return (['mx', 'spf', 'dkim', 'dmarc'] as const)
    .map((key) => `${labels[key]} ${checks[key]?.status === 'pass' ? 'pass' : checks[key]?.status === 'fail' ? 'fail' : 'pending'}`)
    .join(' · ');
}

/**
 * Runs the full Cloudflare setup for a domain that has cf_zone_id set:
 * Email Routing (MX + SPF), catch-all to this Worker, DMARC, Email Sending
 * (DKIM + return-path), then refreshes the stored DNS checks.
 */
export async function runCloudflareDomainSetup(
  env: Bindings,
  domainId: string,
  authIn?: CloudflareAuth | null,
): Promise<CloudflareSetupResult> {
  const auth = authIn === undefined ? await getCloudflareAuth(env) : authIn;
  if (!auth) {
    fail(400, 'Connect your Cloudflare API token first (Admin → Cloudflare).', 'cloudflare_not_connected');
  }
  const domain = await env.DB.prepare(
    `SELECT id, name, status, dmarc_policy, cf_zone_id, cf_account_id, cf_return_path FROM domains WHERE id = ?`,
  )
    .bind(domainId)
    .first<{
      id: string;
      name: string;
      status: 'pending' | 'verified' | 'failed' | 'disabled';
      dmarc_policy: string;
      cf_zone_id: string | null;
      cf_account_id: string | null;
      cf_return_path: string | null;
    }>();
  if (!domain) fail(404, 'Domain not found.', 'not_found');
  const zoneId = domain.cf_zone_id;
  if (!zoneId) {
    fail(400, 'This domain is not linked to a Cloudflare zone yet.', 'cloudflare_zone_missing');
  }

  const token = auth.token;
  const workerName = auth.workerName;
  const steps: CloudflareStep[] = [];

  // 1. Email Routing: adds and locks the Cloudflare MX and SPF records.
  let routingOk = false;
  const enable = await cfApi<unknown>(token, `/zones/${zoneId}/email/routing/dns`, {
    method: 'POST',
    body: { name: domain.name },
  });
  if (enable.ok) {
    const settings = await cfApi<CfEmailRoutingSettings>(token, `/zones/${zoneId}/email/routing`);
    routingOk = settings.ok ? settings.result?.enabled !== false : true;
    steps.push({
      key: 'routing',
      label: 'Email Routing (MX + SPF)',
      ok: routingOk,
      detail: routingOk
        ? 'Cloudflare Email Routing is enabled. Cloudflare added and locked the MX and SPF records.'
        : `Cloudflare Email Routing is not ready yet${settings.result?.status ? ` (status: ${settings.result.status})` : ''}. Run setup again in a few minutes.`,
    });
  } else {
    steps.push({
      key: 'routing',
      label: 'Email Routing (MX + SPF)',
      ok: false,
      detail: enable.errors.join('; ') || 'Could not enable Cloudflare Email Routing.',
    });
  }

  // 2. Catch-all rule: every unmatched address on the domain goes to this Worker.
  let catchAllOk = false;
  const catchAll = await cfApi<unknown>(token, `/zones/${zoneId}/email/routing/rules/catch_all`, {
    method: 'PUT',
    body: {
      actions: [{ type: 'worker', value: [workerName] }],
      matchers: [{ type: 'all' }],
      enabled: true,
      name: 'AeroMail',
    },
  });
  catchAllOk = catchAll.ok;
  steps.push({
    key: 'catch_all',
    label: 'Email Routing catch-all → Worker',
    ok: catchAllOk,
    detail: catchAllOk
      ? `All addresses on ${domain.name} are routed to the ${workerName} Worker. Existing named rules still take priority.`
      : catchAll.errors.join('; ') || 'Could not create the catch-all Worker rule.',
  });

  // 3. DMARC: keep an existing DMARC record; otherwise add a monitor-only policy.
  let dmarcOk = false;
  let dmarcDetail = '';
  const dmarcLookup = await cfApi<CfDnsRecord[]>(
    token,
    `/zones/${zoneId}/dns_records?type=TXT&name=${encodeURIComponent(`_dmarc.${domain.name}`)}&per_page=50`,
  );
  if (!dmarcLookup.ok) {
    dmarcDetail = dmarcLookup.errors.join('; ');
  } else {
    const existing = (dmarcLookup.result || []).find((r) => cleanTxt(r.content).toLowerCase().startsWith('v=dmarc1'));
    if (existing) {
      dmarcOk = true;
      dmarcDetail = 'An existing DMARC record was found and left unchanged.';
    } else {
      const create = await cfApi<CfDnsRecord>(token, `/zones/${zoneId}/dns_records`, {
        method: 'POST',
        body: {
          type: 'TXT',
          name: `_dmarc.${domain.name}`,
          content: `v=DMARC1; p=none; rua=mailto:dmarc@${domain.name}`,
          ttl: 1,
        },
      });
      dmarcOk = create.ok;
      dmarcDetail = create.ok
        ? `Cloudflare added a DMARC record (p=none, reports to dmarc@${domain.name}). Tighten it in Cloudflare DNS when ready.`
        : create.errors.join('; ');
    }
  }
  steps.push({ key: 'dmarc', label: 'DMARC record', ok: dmarcOk, detail: dmarcDetail });

  // 4. Email Sending: onboard the domain (adds return-path SPF/MX, DKIM, and DMARC if missing).
  let sendingOk = false;
  let returnPath = domain.cf_return_path;
  let sendingDetail = '';
  const onboard = await cfApi<{ id?: string; return_path_domain?: string; dkim_selector?: string }>(
    token,
    `/zones/${zoneId}/email/sending/subdomains`,
    { method: 'POST', body: { name: domain.name } },
  );
  if (onboard.ok) {
    sendingOk = true;
    returnPath = onboard.result?.return_path_domain || `cf-bounce.${domain.name}`;
    sendingDetail = `Cloudflare Email Sending is onboarded for ${domain.name}. Cloudflare added DKIM and return-path records for ${returnPath}.`;
  } else if (onboard.errors.some((e) => /already/i.test(e))) {
    sendingOk = true;
    returnPath = returnPath || `cf-bounce.${domain.name}`;
    sendingDetail = 'Cloudflare Email Sending was already onboarded for this domain.';
  } else {
    sendingDetail = onboard.errors.join('; ') || 'Could not onboard the domain for Cloudflare Email Sending.';
  }
  steps.push({ key: 'sending', label: 'Email Sending domain (DKIM + return-path)', ok: sendingOk, detail: sendingDetail });

  // 5. Refresh DNS checks from Cloudflare's authoritative DNS records.
  const recordsRes = await listAllDnsRecords(token, zoneId);
  let checks: DnsCheckMap = {};
  if (recordsRes.ok) {
    checks = buildChecksFromRecords(domain.name, recordsRes.records);
    const checksPassing = ['mx', 'spf', 'dkim', 'dmarc'].every((key) => checks[key]?.status === 'pass');
    steps.push({
      key: 'dns',
      label: 'DNS checks (MX, SPF, DKIM, DMARC)',
      ok: checksPassing,
      detail: checksPassing ? 'All four DNS checks pass.' : summarizeChecks(checks),
    });
  } else {
    steps.push({
      key: 'dns',
      label: 'DNS checks (MX, SPF, DKIM, DMARC)',
      ok: false,
      detail: recordsRes.errors.join('; ') || 'Could not read DNS records from Cloudflare.',
    });
  }

  const routingReady = checks.mx?.status === 'pass' && checks.spf?.status === 'pass';
  const nextStatus: CloudflareSetupResult['status'] =
    domain.status === 'disabled' ? 'disabled' : routingReady ? 'verified' : 'pending';
  const now = nowIso();
  const verifiedAt =
    nextStatus === 'verified'
      ? (await env.DB.prepare(`SELECT verified_at FROM domains WHERE id = ?`).bind(domain.id).first<{ verified_at: string | null }>())?.verified_at || now
      : null;
  const failedSteps = steps.filter((s) => !s.ok);
  const lastError = failedSteps.length > 0 ? failedSteps.map((s) => `${s.label}: ${s.detail}`).join(' | ').slice(0, 500) : null;

  await env.DB.prepare(
    `UPDATE domains SET status = ?, dns_checks = ?, verified_at = ?, last_checked_at = ?,
       cf_routing_enabled = ?, cf_catch_all_worker = ?, cf_sending_enabled = ?, cf_return_path = ?,
       cf_last_setup_at = ?, cf_last_error = ?, dkim_selector = CASE WHEN ? = 1 THEN 'cf-bounce' ELSE dkim_selector END,
       updated_at = ? WHERE id = ?`,
  )
    .bind(
      nextStatus,
      JSON.stringify(checks),
      verifiedAt,
      now,
      routingOk ? 1 : 0,
      catchAllOk ? 1 : 0,
      sendingOk ? 1 : 0,
      returnPath,
      now,
      lastError,
      sendingOk ? 1 : 0,
      now,
      domain.id,
    )
    .run();

  return {
    domainId: domain.id,
    steps,
    checks,
    status: nextStatus,
    verified: nextStatus === 'verified',
    workerName,
  };
}

/**
 * Adds (or links) a domain to AeroMail using the connected Cloudflare account and
 * runs the full routing/sending setup. Throws an HttpError when Cloudflare is
 * not connected or the zone is missing/inactive.
 */
export async function setupCloudflareDomain(
  env: Bindings,
  input: { name: string; actor?: { id?: string | null; email?: string | null } },
): Promise<{ domainId: string; created: boolean; result: CloudflareSetupResult; zone: CloudflareZoneInfo }> {
  const auth = await getCloudflareAuth(env);
  if (!auth) {
    fail(400, 'Connect your Cloudflare API token first (Admin → Cloudflare).', 'cloudflare_not_connected');
  }
  const name = input.name.trim().toLowerCase().replace(/\.$/, '');
  const zoneLookup = await findCloudflareZone(auth.token, name);
  if (!zoneLookup.ok) {
    fail(502, `Cloudflare API error: ${zoneLookup.errors.join('; ')}`, 'cloudflare_api_error');
  }
  const zone = zoneLookup.zone;
  if (!zone) {
    fail(400, `The domain ${name} is not in the connected Cloudflare account. Add it to Cloudflare first.`, 'cloudflare_zone_missing');
  }
  if (zone.status !== 'active') {
    fail(
      400,
      `The Cloudflare zone ${name} is ${zone.status}. Point the domain's nameservers to Cloudflare and wait until the zone is active.`,
      'cloudflare_zone_inactive',
    );
  }

  const now = nowIso();
  const existing = await env.DB.prepare(`SELECT id FROM domains WHERE lower(name) = ?`).bind(name).first<{ id: string }>();
  let domainId: string;
  let created = false;
  if (!existing) {
    domainId = newId('dom');
    await env.DB.prepare(
      `INSERT INTO domains (id, name, status, is_primary, catch_all, catch_all_target, dkim_selector, dkim_public_key, dkim_private_key,
         spf_include, mx_host, dmarc_policy, sending_policy, daily_send_limit, dns_checks,
         cf_zone_id, cf_account_id, created_at, updated_at)
       VALUES (?, ?, 'pending', 0, 0, NULL, 'cf-bounce', NULL, NULL, '_spf.mx.cloudflare.net', 'route1.mx.cloudflare.net',
         'none', 'allow', 0, '{}', ?, ?, ?, ?)`,
    )
      .bind(domainId, name, zone.id, zone.account_id || auth.accountId || null, now, now)
      .run();
    created = true;
  } else {
    domainId = existing.id;
    await env.DB.prepare(
      `UPDATE domains SET cf_zone_id = ?, cf_account_id = COALESCE(cf_account_id, ?), updated_at = ? WHERE id = ?`,
    )
      .bind(zone.id, zone.account_id || auth.accountId || null, now, domainId)
      .run();
  }

  if (!auth.row.account_id && zone.account_id) {
    await env.DB.prepare(`UPDATE cloudflare_integration SET account_id = ?, account_name = COALESCE(?, account_name) WHERE id = 1`)
      .bind(zone.account_id, zone.account_name || null)
      .run();
  }

  const result = await runCloudflareDomainSetup(env, domainId, auth);
  void input.actor;
  return { domainId, created, result, zone };
}
