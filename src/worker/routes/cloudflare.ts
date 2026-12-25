// Admin endpoints for the Cloudflare integration: save/check/remove the API token
// and run Email Routing + DNS + Email Sending setup for domains.

import { Hono } from 'hono';
import { z } from 'zod';
import type { AppEnv } from '../env';
import type {
  CloudflareDomainSetupResponse,
  CloudflareStatusResponse,
  SystemSettings,
} from '../../shared/types';
import { assertDomainInScope, requireAdmin } from '../lib/auth';
import { fail, parseBody, writeAudit } from '../lib/http';
import { loadSettings } from '../lib/settings';
import { isValidDomain } from '../../shared/text';
import {
  CLOUDFLARE_REQUIRED_PERMISSIONS,
  CLOUDFLARE_TOKEN_URL,
  connectCloudflare,
  disconnectCloudflare,
  getCloudflareAuth,
  getCloudflareStatus,
  recheckCloudflare,
  runCloudflareDomainSetup,
  setupCloudflareDomain,
} from '../lib/cloudflare';
import { loadDomainRow, mapDomainRow } from './admin';

export const cloudflareRoutes = new Hono<AppEnv>();

const connectSchema = z.object({
  token: z.string().trim().min(20).max(300),
  worker_name: z.string().trim().max(63).optional(),
});

const domainSchema = z.object({
  name: z.string().trim().min(1).max(300),
});

function normalizeDomainName(raw: string): string {
  return raw.trim().toLowerCase().replace(/^https?:\/\//, '').replace(/\/.*$/, '').replace(/\.$/, '');
}

async function buildSetupResponse(
  env: AppEnv['Bindings'],
  domainId: string,
  result: { steps: CloudflareDomainSetupResponse['steps']; verified: boolean; workerName: string },
  created?: boolean,
): Promise<CloudflareDomainSetupResponse> {
  const settings: SystemSettings = await loadSettings(env);
  const row = await loadDomainRow(env, domainId);
  if (!row) fail(500, 'Domain could not be loaded after setup.', 'internal_error');
  return {
    domain: mapDomainRow(row, settings),
    ...(created !== undefined ? { created } : {}),
    steps: result.steps,
    verified: result.verified,
    worker_name: result.workerName,
  };
}

async function requireSuperAdmin(c: Parameters<typeof requireAdmin>[0], permission: string) {
  const scope = await requireAdmin(c, permission);
  if (!scope.isSuper) {
    fail(403, 'Only a Super Administrator can manage the Cloudflare connection.', 'forbidden');
  }
  return scope;
}

// Status: masked token, account, worker, zone list, and per-domain setup state.
cloudflareRoutes.get('/', async (c) => {
  await requireAdmin(c, 'domains.view');
  const status = await getCloudflareStatus(c.env);
  return c.json({
    ...status,
    token_url: CLOUDFLARE_TOKEN_URL,
    required_permissions: CLOUDFLARE_REQUIRED_PERMISSIONS,
  });
});

// Save (or replace) the API token. The token is checked with Cloudflare before it is stored.
cloudflareRoutes.post('/connect', async (c) => {
  const scope = await requireSuperAdmin(c, 'settings.manage');
  const body = await parseBody(c, connectSchema);
  const row = await connectCloudflare(c.env, {
    token: body.token,
    workerName: body.worker_name || null,
    connectedBy: scope.user.email,
  });
  await writeAudit(c.env, {
    actorUserId: scope.user.id,
    actorEmail: scope.user.email,
    action: 'admin.cloudflare.connect',
    targetType: 'cloudflare',
    targetId: 'integration',
    metadata: { worker_name: row.worker_name, account_name: row.account_name, token_hint: row.token_hint },
    ip: scope.ip,
  });
  const status = await getCloudflareStatus(c.env);
  return c.json(status);
});

// Re-check the stored token and refresh its status.
cloudflareRoutes.post('/check', async (c) => {
  const scope = await requireSuperAdmin(c, 'settings.manage');
  const result = await recheckCloudflare(c.env);
  await writeAudit(c.env, {
    actorUserId: scope.user.id,
    actorEmail: scope.user.email,
    action: 'admin.cloudflare.check',
    targetType: 'cloudflare',
    targetId: 'integration',
    metadata: { ok: result.ok },
    ip: scope.ip,
  });
  const status = await getCloudflareStatus(c.env);
  if (!result.ok) {
    return c.json(
      {
        ...status,
        error: `Cloudflare rejected the stored token: ${result.errors.join('; ')}`,
        code: 'cloudflare_token_invalid',
      },
      400,
    );
  }
  return c.json(status);
});

// Remove the stored token. Domains and DNS records stay as they are.
cloudflareRoutes.delete('/', async (c) => {
  const scope = await requireSuperAdmin(c, 'settings.manage');
  await disconnectCloudflare(c.env);
  await writeAudit(c.env, {
    actorUserId: scope.user.id,
    actorEmail: scope.user.email,
    action: 'admin.cloudflare.disconnect',
    targetType: 'cloudflare',
    targetId: 'integration',
    metadata: {},
    ip: scope.ip,
  });
  const status = await getCloudflareStatus(c.env);
  return c.json(status);
});

// Add a domain and set up Email Routing, MX, SPF, DMARC, and Email Sending on Cloudflare.
cloudflareRoutes.post('/domains', async (c) => {
  const scope = await requireAdmin(c, 'domains.manage');
  if (!scope.isSuper && scope.user.role !== 'admin') {
    fail(403, 'Only an Administrator or Super Administrator can add domains.', 'forbidden');
  }
  const body = await parseBody(c, domainSchema);
  const name = normalizeDomainName(body.name);
  if (!isValidDomain(name)) fail(400, 'Enter a valid domain name, for example example.com.', 'invalid_domain');
  const existing = await c.env.DB.prepare(`SELECT id, cf_zone_id FROM domains WHERE lower(name) = ?`)
    .bind(name)
    .first<{ id: string; cf_zone_id: string | null }>();
  if (existing?.cf_zone_id) {
    fail(409, 'That domain is already set up on Cloudflare. Use "Run setup" to refresh its records.', 'domain_exists');
  }
  const setup = await setupCloudflareDomain(c.env, { name, actor: { id: scope.user.id, email: scope.user.email } });
  await writeAudit(c.env, {
    actorUserId: scope.user.id,
    actorEmail: scope.user.email,
    action: 'admin.domain.cloudflare_setup',
    targetType: 'domain',
    targetId: setup.domainId,
    metadata: { name, zone_id: setup.zone.id, steps: setup.result.steps.map((s) => ({ key: s.key, ok: s.ok })) },
    ip: scope.ip,
  });
  const payload = await buildSetupResponse(c.env, setup.domainId, setup.result, setup.created);
  return c.json(payload, 201);
});

// Re-run the Cloudflare setup for a domain that is already linked to a zone.
cloudflareRoutes.post('/domains/:id/setup', async (c) => {
  const scope = await requireAdmin(c, 'domains.manage');
  const id = c.req.param('id');
  const domain = await c.env.DB.prepare(`SELECT id FROM domains WHERE id = ?`).bind(id).first<{ id: string }>();
  if (!domain) fail(404, 'Domain not found.', 'not_found');
  assertDomainInScope(scope, domain.id);
  const auth = await getCloudflareAuth(c.env);
  if (!auth) fail(400, 'Connect your Cloudflare API token first (Admin → Cloudflare).', 'cloudflare_not_connected');
  const result = await runCloudflareDomainSetup(c.env, domain.id, auth);
  await writeAudit(c.env, {
    actorUserId: scope.user.id,
    actorEmail: scope.user.email,
    action: 'admin.domain.cloudflare_setup',
    targetType: 'domain',
    targetId: domain.id,
    metadata: { steps: result.steps.map((s) => ({ key: s.key, ok: s.ok })), verified: result.verified },
    ip: scope.ip,
  });
  const payload = await buildSetupResponse(c.env, domain.id, result);
  return c.json(payload);
});
