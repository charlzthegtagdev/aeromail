import { useEffect, useState, type FormEvent } from 'react';
import {
  CheckCircle2,
  CircleAlert,
  Cloud,
  ExternalLink,
  Globe,
  LoaderCircle,
  Plus,
  RefreshCw,
  ShieldCheck,
  Trash2,
  XCircle,
} from 'lucide-react';
import { api } from '../lib/api';
import { useAuth } from '../lib/auth';
import { useToast } from '../lib/toast';
import { formatRelative } from '../lib/format';
import type {
  CloudflareDomainSetupResponse,
  CloudflareDomainStatus,
  CloudflareStatusResponse,
  CloudflareStep,
} from '../../shared/types';
import {
  ConfirmModal,
  EmptyBlock,
  ErrorBlock,
  InlineNotice,
  LoadingBlock,
  PageHeader,
  StatusBadge,
  errorMessage,
  formatInt,
  useAdminData,
} from './ui';

interface CloudflareStatusPayload extends CloudflareStatusResponse {
  token_url?: string;
  required_permissions?: string[];
  error?: string;
}

interface SetupResult {
  title: string;
  steps: CloudflareStep[];
  verified: boolean;
  workerName: string;
}

const DEFAULT_PERMISSIONS = [
  'Zone · Zone: Read',
  'Zone · Zone Settings: Edit',
  'Zone · DNS: Edit',
  'Zone · Email Routing Rules: Edit',
  'Zone · Email Sending: Edit',
];
const TOKEN_URL = 'https://dash.cloudflare.com/profile/api-tokens';

const DNS_KEYS = ['mx', 'spf', 'dkim', 'dmarc'] as const;

function StepList({ steps }: { steps: CloudflareStep[] }) {
  return (
    <div className="admin-cf-stack">
      {steps.map((step) => (
        <div key={step.key} className="admin-cf-step">
          <span className={step.ok ? 'admin-cf-step-icon admin-cf-step-icon--ok' : 'admin-cf-step-icon admin-cf-step-icon--bad'}>
            {step.ok ? <CheckCircle2 size={18} aria-hidden="true" /> : <XCircle size={18} aria-hidden="true" />}
          </span>
          <div className="admin-cf-step-body">
            <strong>{step.label}</strong>
            <span>{step.detail}</span>
          </div>
        </div>
      ))}
    </div>
  );
}

export default function CloudflarePage() {
  const { user, can } = useAuth();
  const toast = useToast();
  const allowed = can('domains.view');
  const isSuper = user?.role === 'super_admin';
  const canConnect = isSuper && can('settings.manage');
  const canAddDomains = can('domains.manage') && (isSuper || user?.role === 'admin');
  const canRunSetup = can('domains.manage');

  const { data, loading, error, reload, setData } = useAdminData<CloudflareStatusPayload>(
    allowed ? '/api/admin/cloudflare' : null,
  );

  const [showConnect, setShowConnect] = useState(false);
  const [token, setToken] = useState('');
  const [workerName, setWorkerName] = useState('');
  const [connecting, setConnecting] = useState(false);
  const [connectError, setConnectError] = useState<string | null>(null);
  const [checking, setChecking] = useState(false);
  const [confirmDisconnect, setConfirmDisconnect] = useState(false);
  const [disconnecting, setDisconnecting] = useState(false);

  const [domainName, setDomainName] = useState('');
  const [domainError, setDomainError] = useState<string | null>(null);
  const [addingDomain, setAddingDomain] = useState(false);
  const [runningId, setRunningId] = useState<string | null>(null);
  const [setupResult, setSetupResult] = useState<SetupResult | null>(null);

  useEffect(() => {
    if (!data) return;
    setShowConnect(!data.configured);
    setWorkerName((prev) => prev || data.worker_name || data.worker_default || 'aeromail');
  }, [data]);

  if (!allowed) {
    return (
      <div className="admin-page">
        <ErrorBlock message="Your role does not allow viewing domains or the Cloudflare connection." />
      </div>
    );
  }

  const submitConnect = async (e: FormEvent) => {
    e.preventDefault();
    const raw = token.trim();
    if (raw.length < 20) {
      setConnectError('Paste a full Cloudflare API token (at least 20 characters).');
      return;
    }
    setConnecting(true);
    setConnectError(null);
    try {
      const res = await api<CloudflareStatusPayload>('/api/admin/cloudflare/connect', {
        method: 'POST',
        body: { token: raw, worker_name: workerName.trim() || undefined },
      });
      setData(res);
      setToken('');
      toast.success('Cloudflare token saved. AeroMail can now set up domains and send mail.');
    } catch (err) {
      const message = errorMessage(err);
      setConnectError(message);
      toast.error(message);
    } finally {
      setConnecting(false);
    }
  };

  const runCheck = async () => {
    setChecking(true);
    try {
      const res = await api<CloudflareStatusPayload>('/api/admin/cloudflare/check', { method: 'POST', body: {} });
      setData(res);
      toast.success('Cloudflare token is valid.');
    } catch (err) {
      toast.error(errorMessage(err));
      reload();
    } finally {
      setChecking(false);
    }
  };

  const runDisconnect = async () => {
    setDisconnecting(true);
    try {
      const res = await api<CloudflareStatusPayload>('/api/admin/cloudflare', { method: 'DELETE' });
      setData(res);
      setSetupResult(null);
      setConfirmDisconnect(false);
      toast.success('Cloudflare token removed. Domains and DNS records were not changed.');
    } catch (err) {
      toast.error(errorMessage(err));
    } finally {
      setDisconnecting(false);
    }
  };

  const applySetupResponse = (res: CloudflareDomainSetupResponse, title: string, wasNew: boolean) => {
    setSetupResult({ title, steps: res.steps, verified: res.verified, workerName: res.worker_name });
    if (wasNew) {
      toast.success(
        res.verified
          ? `${title} is set up and verified on Cloudflare.`
          : `${title} was added. Review the setup steps below.`,
      );
    } else {
      toast.success(res.verified ? `${title} is verified. Setup refreshed.` : `Setup ran for ${title}. Review the steps below.`);
    }
    reload();
  };

  const submitAddDomain = async (e: FormEvent) => {
    e.preventDefault();
    const name = domainName.trim().toLowerCase().replace(/^https?:\/\//, '').replace(/\/.*$/, '').replace(/\.$/, '');
    if (!name) {
      setDomainError('Enter a domain name, for example example.com.');
      return;
    }
    if (!/^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(name)) {
      setDomainError('Enter a valid domain such as example.com. Do not include an @ sign, path, or port.');
      return;
    }
    setAddingDomain(true);
    setDomainError(null);
    try {
      const res = await api<CloudflareDomainSetupResponse>('/api/admin/cloudflare/domains', {
        method: 'POST',
        body: { name },
      });
      setDomainName('');
      applySetupResponse(res, name, true);
    } catch (err) {
      const message = errorMessage(err);
      setDomainError(message);
      toast.error(message);
    } finally {
      setAddingDomain(false);
    }
  };

  const runSetup = async (domain: CloudflareDomainStatus) => {
    setRunningId(domain.id);
    setDomainError(null);
    try {
      let res: CloudflareDomainSetupResponse;
      if (domain.cf_zone_id) {
        res = await api<CloudflareDomainSetupResponse>(`/api/admin/cloudflare/domains/${domain.id}/setup`, {
          method: 'POST',
          body: {},
        });
      } else {
        // Not linked yet: adding by name links the existing domain to its Cloudflare zone and runs setup.
        res = await api<CloudflareDomainSetupResponse>('/api/admin/cloudflare/domains', {
          method: 'POST',
          body: { name: domain.name },
        });
      }
      applySetupResponse(res, domain.name, false);
    } catch (err) {
      toast.error(errorMessage(err));
    } finally {
      setRunningId(null);
    }
  };

  const configured = Boolean(data?.configured);
  const zones = data?.zones || [];
  const domains = data?.domains || [];
  const permissions = data?.required_permissions?.length ? data.required_permissions : DEFAULT_PERMISSIONS;
  const tokenUrl = data?.token_url || TOKEN_URL;
  const linkedCount = domains.filter((d) => d.cf_zone_id).length;

  return (
    <div className="admin-page">
      <PageHeader
        title="Cloudflare"
        subtitle="Connect one Cloudflare API token. AeroMail uses it to set up MX, SPF, DMARC, Email Routing, and Email Sending for your domains, and to send outbound mail. No R2 bucket is needed."
        actions={
          <button
            type="button"
            className="icon-btn"
            onClick={reload}
            title="Refresh Cloudflare status"
            aria-label="Refresh Cloudflare status"
            disabled={loading}
          >
            <RefreshCw size={18} className={loading ? 'admin-spin' : undefined} />
          </button>
        }
      />

      {loading && !data ? (
        <LoadingBlock label="Loading Cloudflare connection…" />
      ) : error && !data ? (
        <ErrorBlock message={error} onRetry={reload} />
      ) : data ? (
        <>
          {data.last_error && (
            <InlineNotice tone="danger">
              <strong>The stored token has a problem:</strong> {data.last_error}
            </InlineNotice>
          )}
          {data.zones_error && configured && (
            <InlineNotice tone="warn">
              <strong>Zones could not be listed:</strong> {data.zones_error}
            </InlineNotice>
          )}

          {/* Connection status + token form */}
          <section className="admin-card admin-settings-card admin-settings-card--wide" aria-label="Cloudflare connection">
            <div className="admin-settings-card-head">
              <span className="admin-settings-card-icon" aria-hidden="true">
                <Cloud size={18} />
              </span>
              <div className="admin-settings-card-title">
                <h2>Cloudflare connection</h2>
                <p>One API token for domain setup, DNS authentication, inbound routing, and outbound sending.</p>
              </div>
              <div className="admin-settings-card-aside">
                {configured ? (
                  <StatusBadge
                    status={data.token_status === 'active' || !data.token_status ? 'operational' : 'failed'}
                    label={data.token_status === 'active' || !data.token_status ? 'Connected' : `Token ${data.token_status}`}
                  />
                ) : (
                  <StatusBadge status="pending" label="Not connected" />
                )}
              </div>
            </div>
            <div className="admin-settings-card-body stack">
              {configured && (
                <>
                  <div className="admin-kv-grid">
                    <div>
                      <span>Cloudflare account</span>
                      <strong>{data.account_name || data.account_id || '—'}</strong>
                    </div>
                    <div>
                      <span>Account ID</span>
                      <strong title={data.account_id || ''}>{data.account_id || '—'}</strong>
                    </div>
                    <div>
                      <span>Token</span>
                      <strong>{data.token_hint ? `••••••••${data.token_hint}` : 'Stored (encrypted)'}</strong>
                    </div>
                    <div>
                      <span>Catch-all Worker</span>
                      <strong>{data.worker_name}</strong>
                    </div>
                    <div>
                      <span>Connected</span>
                      <strong>
                        {data.connected_at ? formatRelative(data.connected_at) : '—'}
                        {data.connected_by ? ` by ${data.connected_by}` : ''}
                      </strong>
                    </div>
                    <div>
                      <span>Last checked</span>
                      <strong>{data.last_checked_at ? formatRelative(data.last_checked_at) : 'Never'}</strong>
                    </div>
                  </div>
                  <div className="admin-domain-actions-buttons">
                    {canConnect && (
                      <button type="button" className="btn btn-secondary btn-sm" onClick={runCheck} disabled={checking || disconnecting}>
                        {checking ? <LoaderCircle size={15} className="admin-spin" aria-hidden="true" /> : <RefreshCw size={15} aria-hidden="true" />}
                        Check token
                      </button>
                    )}
                    {canConnect && (
                      <button
                        type="button"
                        className="btn btn-secondary btn-sm"
                        onClick={() => {
                          setShowConnect((v) => !v);
                          setConnectError(null);
                        }}
                        disabled={connecting}
                      >
                        {showConnect ? 'Keep current token' : 'Replace token'}
                      </button>
                    )}
                    {canConnect && (
                      <button
                        type="button"
                        className="btn btn-danger-soft btn-sm"
                        onClick={() => setConfirmDisconnect(true)}
                        disabled={disconnecting || checking}
                      >
                        <Trash2 size={15} aria-hidden="true" /> Disconnect
                      </button>
                    )}
                  </div>
                </>
              )}

              {!configured && (
                <InlineNotice tone="info">
                  Connect your Cloudflare API token to start. AeroMail stores it encrypted in the platform database and
                  never shows it again. It uses the token to enable Email Routing (MX and SPF), point the catch-all rule
                  at your Worker, add DMARC, onboard Email Sending (DKIM and return-path), and send outbound mail.
                </InlineNotice>
              )}

              {showConnect && canConnect && (
                <form className="stack" onSubmit={submitConnect}>
                  {connectError && <InlineNotice tone="danger">{connectError}</InlineNotice>}
                  <div className="admin-form-grid">
                    <label className="field">
                      <span className="field-label">Cloudflare API token</span>
                      <input
                        className="input"
                        type="password"
                        value={token}
                        onChange={(e) => setToken(e.target.value)}
                        placeholder="Paste your Cloudflare API token"
                        autoComplete="off"
                        spellCheck={false}
                        required
                      />
                      <span className="field-hint">
                        A token with the permissions below. It is checked with Cloudflare before it is saved.
                      </span>
                    </label>
                    <label className="field">
                      <span className="field-label">Worker name</span>
                      <input
                        className="input"
                        value={workerName}
                        onChange={(e) => setWorkerName(e.target.value)}
                        placeholder={data.worker_default || 'aeromail'}
                        spellCheck={false}
                      />
                      <span className="field-hint">
                        The Worker that receives mail from the Email Routing catch-all rule. Default: <code>{data.worker_default}</code>.
                      </span>
                    </label>
                  </div>
                  <div className="field">
                    <span className="field-label">Token permissions (Zone)</span>
                    <div className="admin-cf-zone-list">
                      {permissions.map((perm) => (
                        <span key={perm} className="admin-flag">{perm}</span>
                      ))}
                    </div>
                    <span className="field-hint">
                      Create a custom token in Cloudflare with these permissions for all zones you want to use.
                    </span>
                  </div>
                  <div className="admin-domain-actions-buttons">
                    <a className="btn btn-secondary btn-sm" href={tokenUrl} target="_blank" rel="noreferrer">
                      Create a Cloudflare API token <ExternalLink size={14} aria-hidden="true" />
                    </a>
                    <button type="submit" className="btn btn-primary btn-sm" disabled={connecting}>
                      {connecting ? <LoaderCircle size={15} className="admin-spin" aria-hidden="true" /> : <ShieldCheck size={15} aria-hidden="true" />}
                      {configured ? 'Save new token' : 'Save token & connect'}
                    </button>
                    {configured && (
                      <button
                        type="button"
                        className="btn btn-ghost btn-sm"
                        onClick={() => {
                          setShowConnect(false);
                          setConnectError(null);
                          setToken('');
                        }}
                        disabled={connecting}
                      >
                        Cancel
                      </button>
                    )}
                  </div>
                </form>
              )}

              {!canConnect && !configured && (
                <InlineNotice tone="info">
                  Only a Super Administrator can connect or change the Cloudflare API token.
                </InlineNotice>
              )}
            </div>
          </section>

          {configured && (
            <>
              {/* Add domain */}
              {canAddDomains && (
                <section className="admin-card admin-settings-card admin-settings-card--wide" aria-label="Add a domain">
                  <div className="admin-settings-card-head">
                    <span className="admin-settings-card-icon" aria-hidden="true">
                      <Globe size={18} />
                    </span>
                    <div className="admin-settings-card-title">
                      <h2>Add a domain</h2>
                      <p>Pick an active Cloudflare zone. AeroMail sets up routing, MX, SPF, DKIM, and DMARC for it.</p>
                    </div>
                  </div>
                  <div className="admin-settings-card-body stack">
                    {domainError && <InlineNotice tone="danger">{domainError}</InlineNotice>}
                    <form className="stack" onSubmit={submitAddDomain}>
                      <div className="admin-cf-inline-form">
                        <label className="field">
                          <span className="field-label">Domain name</span>
                          <input
                            className="input"
                            value={domainName}
                            onChange={(e) => setDomainName(e.target.value)}
                            placeholder="example.com"
                            list="cf-zone-options"
                            autoComplete="off"
                            spellCheck={false}
                            required
                          />
                          <datalist id="cf-zone-options">
                            {zones.map((zone) => (
                              <option key={zone.id} value={zone.name} />
                            ))}
                          </datalist>
                        </label>
                        <button type="submit" className="btn btn-primary btn-sm" disabled={addingDomain}>
                          {addingDomain ? <LoaderCircle size={15} className="admin-spin" aria-hidden="true" /> : <Plus size={15} aria-hidden="true" />}
                          Set up domain
                        </button>
                      </div>
                      {zones.length > 0 && (
                        <div className="field">
                          <span className="field-label">Zones in this Cloudflare account</span>
                          <div className="admin-cf-zone-list">
                            {zones.map((zone) => (
                              <button
                                key={zone.id}
                                type="button"
                                className="btn btn-soft btn-sm"
                                onClick={() => setDomainName(zone.name)}
                                title={`Zone status: ${zone.status}`}
                              >
                                {zone.name}
                                <span className="muted small">· {zone.status}</span>
                              </button>
                            ))}
                          </div>
                          <span className="field-hint">
                            A zone must be active in Cloudflare first (nameservers pointed to Cloudflare). You can also
                            type the name of an existing AeroMail domain to link it to Cloudflare.
                          </span>
                        </div>
                      )}
                      {zones.length === 0 && (
                        <span className="field-hint">
                          No zones were returned for this token. Add the domain in Cloudflare and make sure the zone is
                          active, then refresh this page.
                        </span>
                      )}
                    </form>
                  </div>
                </section>
              )}

              {/* Setup results */}
              {setupResult && (
                <section className="admin-card admin-settings-card admin-settings-card--wide" aria-label="Setup results">
                  <div className="admin-settings-card-head">
                    <span className="admin-settings-card-icon" aria-hidden="true">
                      <ShieldCheck size={18} />
                    </span>
                    <div className="admin-settings-card-title">
                      <h2>Setup results for {setupResult.title}</h2>
                      <p>
                        Worker <code>{setupResult.workerName || data.worker_name}</code> ·{' '}
                        {setupResult.verified ? 'Domain is verified for inbound mail.' : 'Domain is not fully verified yet.'}
                      </p>
                    </div>
                    <div className="admin-settings-card-aside">
                      <StatusBadge
                        status={setupResult.steps.every((s) => s.ok) ? 'operational' : setupResult.verified ? 'degraded' : 'failed'}
                        label={setupResult.steps.every((s) => s.ok) ? 'All steps passed' : setupResult.verified ? 'Needs attention' : 'Incomplete'}
                      />
                    </div>
                  </div>
                  <div className="admin-settings-card-body">
                    <StepList steps={setupResult.steps} />
                  </div>
                </section>
              )}

              {/* Domains */}
              <section className="admin-card admin-table-card" aria-label="Cloudflare domains">
                <div className="admin-table-card-head">
                  <div>
                    <h2>Domain routing &amp; sending</h2>
                    <p>
                      {formatInt(domains.length)} {domains.length === 1 ? 'domain' : 'domains'} total · {formatInt(linkedCount)} linked to
                      Cloudflare. MX, SPF, DKIM, and DMARC are managed in Cloudflare.
                    </p>
                  </div>
                  {loading && <LoaderCircle size={18} className="admin-spin admin-muted-icon" aria-label="Refreshing" />}
                </div>

                {domains.length === 0 ? (
                  <EmptyBlock
                    icon={<Globe size={26} />}
                    title="No domains yet"
                    text={
                      canAddDomains
                        ? 'Add an active Cloudflare zone above. AeroMail enables Email Routing, points catch-all to your Worker, adds DMARC, and onboards Email Sending.'
                        : 'An Administrator or Super Administrator can add a domain from this page.'
                    }
                  />
                ) : (
                  <div className="admin-table-scroll">
                    <table className="admin-table">
                      <thead>
                        <tr>
                          <th>Domain</th>
                          <th>Status</th>
                          <th>DNS checks</th>
                          <th>Email Routing</th>
                          <th>Catch-all → Worker</th>
                          <th>Email Sending</th>
                          <th>Last setup</th>
                          <th className="admin-th-actions">Actions</th>
                        </tr>
                      </thead>
                      <tbody>
                        {domains.map((domain) => (
                          <tr key={domain.id}>
                            <td>
                              <div className="admin-domain-name-cell">
                                <span className="admin-domain-avatar" aria-hidden="true">
                                  {domain.name.slice(0, 1).toUpperCase()}
                                </span>
                                <div>
                                  <div className="admin-domain-name">{domain.name}</div>
                                  <div className="admin-cell-sub">
                                    {domain.cf_zone_id ? (
                                      <>Zone <code>{domain.cf_zone_id}</code></>
                                    ) : (
                                      'Not linked to Cloudflare'
                                    )}
                                  </div>
                                </div>
                              </div>
                            </td>
                            <td>
                              <StatusBadge status={domain.status} />
                            </td>
                            <td>
                              <div className="admin-dns-checklist" aria-label="DNS verification summary">
                                {DNS_KEYS.map((key) => {
                                  const status = domain.dns_checks?.[key]?.status || 'pending';
                                  return (
                                    <span key={key} className={`admin-dns-check admin-dns-check--${status}`}>
                                      {key.toUpperCase()}
                                    </span>
                                  );
                                })}
                              </div>
                            </td>
                            <td>
                              {domain.cf_routing_enabled ? (
                                <StatusBadge status="ok" label="Enabled" />
                              ) : (
                                <StatusBadge status="pending" label="Not enabled" />
                              )}
                            </td>
                            <td>
                              {domain.cf_catch_all_worker ? (
                                <StatusBadge status="ok" label={`→ ${data.worker_name}`} />
                              ) : (
                                <StatusBadge status="pending" label="Not set" />
                              )}
                            </td>
                            <td>
                              {domain.cf_sending_enabled ? (
                                <>
                                  <StatusBadge status="ok" label="Onboarded" />
                                  {domain.cf_return_path && <div className="admin-cell-sub">{domain.cf_return_path}</div>}
                                </>
                              ) : (
                                <StatusBadge status="pending" label="Not onboarded" />
                              )}
                            </td>
                            <td className="nowrap">
                              {domain.cf_last_setup_at ? formatRelative(domain.cf_last_setup_at) : <span className="muted">Never</span>}
                              {domain.cf_last_error && (
                                <div className="admin-cell-sub" title={domain.cf_last_error}>
                                  <CircleAlert size={12} aria-hidden="true" /> Needs attention
                                </div>
                              )}
                            </td>
                            <td>
                              <div className="admin-row-actions">
                                {canRunSetup ? (
                                  <button
                                    type="button"
                                    className="btn btn-secondary btn-sm"
                                    onClick={() => void runSetup(domain)}
                                    disabled={runningId !== null || addingDomain}
                                  >
                                    {runningId === domain.id ? (
                                      <LoaderCircle size={14} className="admin-spin" aria-hidden="true" />
                                    ) : (
                                      <RefreshCw size={14} aria-hidden="true" />
                                    )}
                                    {domain.cf_zone_id ? 'Run setup' : 'Link & set up'}
                                  </button>
                                ) : (
                                  <span className="muted small">View only</span>
                                )}
                              </div>
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </section>
            </>
          )}
        </>
      ) : null}

      <ConfirmModal
        open={confirmDisconnect}
        title="Disconnect Cloudflare?"
        confirmLabel="Disconnect"
        tone="danger"
        loading={disconnecting}
        onClose={() => {
          if (!disconnecting) setConfirmDisconnect(false);
        }}
        onConfirm={() => void runDisconnect()}
      >
        <p>
          Remove the stored Cloudflare API token from AeroMail? Domains, mailboxes, and DNS records in Cloudflare stay as
          they are. Until a token is connected again, AeroMail cannot set up domains or send outbound mail through
          Cloudflare Email Service.
        </p>
      </ConfirmModal>
    </div>
  );
}
