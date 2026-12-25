import { useEffect, useMemo, useState, type FormEvent, type ReactNode } from 'react';
import { Link } from 'react-router-dom';
import {
  CheckCircle2,
  CircleAlert,
  Cloud,
  Copy,
  Globe,
  KeyRound,
  LoaderCircle,
  Plus,
  RefreshCw,
  Save,
  ShieldCheck,
  Trash2,
  TriangleAlert,
  XCircle,
} from 'lucide-react';
import { api } from '../lib/api';
import { useAuth } from '../lib/auth';
import { useToast } from '../lib/toast';
import { Modal } from '../components/Modal';
import type {
  AdminDomainRow,
  CloudflareDomainSetupResponse,
  CloudflareStatusResponse,
  CloudflareStep,
  DnsRecord,
  PublicConfig,
} from '../../shared/types';
import { cx, formatRelative } from '../lib/format';
import {
  ConfirmModal,
  CopyButton,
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

interface DomainsResponse {
  domains: AdminDomainRow[];
}

interface PolicyForm {
  sending_policy: AdminDomainRow['sending_policy'];
  dmarc_policy: AdminDomainRow['dmarc_policy'];
  daily_send_limit: string;
  catch_all: boolean;
  catch_all_target: string;
  spf_include: string;
  mx_host: string;
}

interface ConfirmState {
  title: string;
  body: ReactNode;
  confirmLabel: string;
  tone: 'primary' | 'danger';
  run: () => Promise<void>;
}

function policyLabel(policy: AdminDomainRow['sending_policy']): string {
  switch (policy) {
    case 'allow':
      return 'Allow sending';
    case 'authenticated_only':
      return 'Authenticated only';
    case 'deny':
      return 'Sending disabled';
    default:
      return policy;
  }
}

function policyTone(policy: AdminDomainRow['sending_policy']): 'success' | 'warn' | 'danger' {
  if (policy === 'allow') return 'success';
  if (policy === 'authenticated_only') return 'warn';
  return 'danger';
}

function toPolicyForm(domain: AdminDomainRow): PolicyForm {
  return {
    sending_policy: domain.sending_policy,
    dmarc_policy: domain.dmarc_policy,
    daily_send_limit: String(domain.daily_send_limit),
    catch_all: Boolean(domain.catch_all),
    catch_all_target: domain.catch_all_target || '',
    spf_include: domain.spf_include || '',
    mx_host: domain.mx_host || '',
  };
}

function DnsStatusIcon({ status }: { status: DnsRecord['status'] }) {
  if (status === 'pass') return <CheckCircle2 size={16} aria-hidden="true" />;
  if (status === 'fail') return <XCircle size={16} aria-hidden="true" />;
  return <CircleAlert size={16} aria-hidden="true" />;
}

export default function DomainsPage() {
  const { user, can } = useAuth();
  const toast = useToast();
  const { data, loading, error, reload } = useAdminData<DomainsResponse>('/api/admin/domains');
  const configState = useAdminData<PublicConfig>('/api/public/config');
  const cfState = useAdminData<CloudflareStatusResponse>('/api/admin/cloudflare');
  const demoMode = Boolean(configState.data?.demo_mode);
  const cfConnected = Boolean(cfState.data?.configured);

  const canManage = can('domains.manage');
  const isGlobalAdmin = user?.role === 'super_admin' || user?.role === 'admin';
  const canAdd = canManage && isGlobalAdmin;
  const domains = data?.domains || [];

  const [addOpen, setAddOpen] = useState(false);
  const [addName, setAddName] = useState('');
  const [addError, setAddError] = useState<string | null>(null);
  const [addSaving, setAddSaving] = useState(false);

  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [pendingOpenId, setPendingOpenId] = useState<string | null>(null);
  const [policy, setPolicy] = useState<PolicyForm | null>(null);
  const [policyError, setPolicyError] = useState<string | null>(null);
  const [policySaving, setPolicySaving] = useState(false);
  const [verifying, setVerifying] = useState<'dns' | 'simulate' | null>(null);
  const [setupSteps, setSetupSteps] = useState<{ domainId: string; steps: CloudflareStep[] } | null>(null);
  const [setupRunning, setSetupRunning] = useState(false);
  const [setupError, setSetupError] = useState<string | null>(null);

  const [confirm, setConfirm] = useState<ConfirmState | null>(null);
  const [confirmLoading, setConfirmLoading] = useState(false);

  const selected = useMemo(
    () => (selectedId ? domains.find((d) => d.id === selectedId) || null : null),
    [domains, selectedId],
  );

  // After adding a domain, wait for the refreshed list so the detail modal gets the full row.
  useEffect(() => {
    if (!pendingOpenId || !data) return;
    const created = data.domains.find((d) => d.id === pendingOpenId);
    if (created) {
      setSelectedId(created.id);
      setPolicy(toPolicyForm(created));
      setPolicyError(null);
      setSetupError(null);
      setPendingOpenId(null);
    }
  }, [data, pendingOpenId]);

  const stats = useMemo(() => {
    const verified = domains.filter((d) => d.status === 'verified').length;
    const pending = domains.filter((d) => d.status === 'pending').length;
    const mailboxes = domains.reduce((sum, d) => sum + Number(d.mailbox_count || 0), 0);
    return { total: domains.length, verified, pending, mailboxes };
  }, [domains]);

  const openDomain = (domain: AdminDomainRow) => {
    setSelectedId(domain.id);
    setPolicy(toPolicyForm(domain));
    setPolicyError(null);
    setSetupSteps(null);
    setSetupError(null);
  };

  const closeDomain = () => {
    if (policySaving || verifying || setupRunning) return;
    setSelectedId(null);
    setPolicy(null);
    setPolicyError(null);
    setSetupSteps(null);
    setSetupError(null);
  };

  const openAdd = () => {
    setAddName('');
    setAddError(null);
    setAddOpen(true);
  };

  const submitAdd = async (e: FormEvent) => {
    e.preventDefault();
    const name = addName.trim().toLowerCase().replace(/^https?:\/\//, '').replace(/\/.*$/, '').replace(/\.$/, '');
    if (!name) {
      setAddError('Enter a domain name, for example example.com.');
      return;
    }
    if (!/^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(name)) {
      setAddError('Enter a valid domain such as example.com. Do not include an @ sign, path, or port.');
      return;
    }
    setAddSaving(true);
    setAddError(null);
    try {
      const res = await api<CloudflareDomainSetupResponse>('/api/admin/domains', {
        method: 'POST',
        body: { name },
      });
      setAddOpen(false);
      if (res.steps?.length && res.domain?.id) {
        setSetupSteps({ domainId: res.domain.id, steps: res.steps });
        setSetupError(null);
        if (res.verified) {
          toast.success(`${name} was added. Cloudflare DNS, routing, and sending are set up.`);
        } else {
          toast.info(`${name} was added. Review the Cloudflare setup results.`);
        }
      } else {
        toast.success(`${name} was added. Publish its DNS records, then verify.`);
      }
      if (res.domain?.id) setPendingOpenId(res.domain.id);
      reload();
    } catch (err) {
      const message = errorMessage(err);
      setAddError(message);
      toast.error(message);
    } finally {
      setAddSaving(false);
    }
  };

  const runVerify = async (simulate: boolean) => {
    if (!selected) return;
    setVerifying(simulate ? 'simulate' : 'dns');
    try {
      const res = await api<{ domain: AdminDomainRow }>(`/api/admin/domains/${selected.id}/verify`, {
        method: 'POST',
        body: simulate ? { simulate: true } : {},
      });
      const updated = res.domain;
      const status = updated?.status || 'pending';
      if (status === 'verified') {
        toast.success(
          updated?.cloudflare
            ? `${selected.name} is verified. Cloudflare MX and SPF records pass.`
            : `${selected.name} is verified. MX, SPF, DKIM, and DMARC checks passed.`,
        );
      } else {
        const failed = Object.entries(updated?.dns_checks || {})
          .filter(([, check]) => check.status !== 'pass')
          .map(([key]) => key.toUpperCase());
        toast.info(
          failed.length > 0
            ? `${selected.name} is still pending. Checks not passing yet: ${failed.join(', ')}.`
            : `${selected.name} is still pending DNS verification.`,
        );
      }
      reload();
    } catch (err) {
      toast.error(errorMessage(err));
    } finally {
      setVerifying(null);
    }
  };

  const runCloudflareSetup = async () => {
    if (!selected) return;
    setSetupRunning(true);
    setSetupError(null);
    try {
      const res = await api<CloudflareDomainSetupResponse>(`/api/admin/cloudflare/domains/${selected.id}/setup`, {
        method: 'POST',
        body: {},
      });
      setSetupSteps({ domainId: selected.id, steps: res.steps || [] });
      if (res.verified) {
        toast.success(`Cloudflare setup finished for ${selected.name}.`);
      } else {
        toast.info(`Cloudflare setup ran for ${selected.name}. Review the results.`);
      }
      reload();
    } catch (err) {
      const message = errorMessage(err);
      setSetupError(message);
      toast.error(message);
    } finally {
      setSetupRunning(false);
    }
  };

  const submitPolicy = async (e: FormEvent) => {
    e.preventDefault();
    if (!selected || !policy) return;
    setPolicyError(null);
    const target = policy.catch_all_target.trim().toLowerCase();
    if (policy.catch_all && !target) {
      setPolicyError('Enter a catch-all destination mailbox before enabling catch-all.');
      return;
    }
    if (target && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(target)) {
      setPolicyError('Enter a valid email address for the catch-all destination.');
      return;
    }
    const limit = Number(policy.daily_send_limit);
    if (!Number.isFinite(limit) || limit < 0) {
      setPolicyError('Daily domain sending limit must be 0 (unlimited) or a positive number.');
      return;
    }
    setPolicySaving(true);
    try {
      await api<{ domain: AdminDomainRow }>(`/api/admin/domains/${selected.id}`, {
        method: 'PATCH',
        body: {
          sending_policy: policy.sending_policy,
          dmarc_policy: policy.dmarc_policy,
          daily_send_limit: Math.floor(limit),
          catch_all: policy.catch_all,
          catch_all_target: target || null,
          spf_include: policy.spf_include.trim(),
          mx_host: policy.mx_host.trim(),
        },
      });
      toast.success(`Sending policy for ${selected.name} saved.`);
      reload();
    } catch (err) {
      const message = errorMessage(err);
      setPolicyError(message);
      toast.error(message);
    } finally {
      setPolicySaving(false);
    }
  };

  const askRotateDkim = (domain: AdminDomainRow) => {
    setConfirm({
      title: 'Rotate DKIM keys?',
      confirmLabel: 'Rotate keys',
      tone: 'primary',
      body: (
        <p>
          AeroMail will generate a new DKIM key pair for <strong>{domain.name}</strong>. The domain returns to pending
          status until the new <code>{domain.dkim_selector}._domainkey</code> TXT record is published and verified. Mail
          signed with the old key may fail verification during propagation.
        </p>
      ),
      run: async () => {
        await api(`/api/admin/domains/${domain.id}/dkim/rotate`, { method: 'POST', body: {} });
        toast.success(`DKIM keys rotated for ${domain.name}. Publish the new TXT record and verify again.`);
        reload();
      },
    });
  };

  const askDeleteDomain = (domain: AdminDomainRow) => {
    setConfirm({
      title: 'Delete this domain?',
      confirmLabel: 'Delete domain',
      tone: 'danger',
      body: (
        <p>
          Remove <strong>{domain.name}</strong> from AeroMail? This is only allowed when the domain is not primary and has
          no mailboxes. DNS records at your DNS provider are not changed.
        </p>
      ),
      run: async () => {
        await api(`/api/admin/domains/${domain.id}`, { method: 'DELETE' });
        toast.success(`${domain.name} was removed.`);
        setSelectedId(null);
        setPolicy(null);
        reload();
      },
    });
  };

  const runConfirm = async () => {
    if (!confirm) return;
    setConfirmLoading(true);
    try {
      await confirm.run();
      setConfirm(null);
    } catch (err) {
      toast.error(errorMessage(err));
    } finally {
      setConfirmLoading(false);
    }
  };

  const dnsRecords = selected?.dns_records || [];
  const checks = selected?.dns_checks || {};
  const activeSetupSteps = setupSteps && selected && setupSteps.domainId === selected.id ? setupSteps.steps : null;

  return (
    <div className="admin-page">
      <PageHeader
        title="Domains"
        subtitle="Add domains, publish DNS authentication records, verify ownership, and set sending policies."
        actions={
          <>
            <button
              type="button"
              className="icon-btn"
              onClick={reload}
              title="Refresh domains"
              aria-label="Refresh domains"
              disabled={loading}
            >
              <RefreshCw size={18} className={loading ? 'admin-spin' : undefined} />
            </button>
            {canAdd && (
              <button type="button" className="btn btn-primary btn-sm" onClick={openAdd}>
                <Plus size={16} aria-hidden="true" /> Add domain
              </button>
            )}
          </>
        }
      />

      {data && (
        <div className="admin-mini-stats">
          <div className="admin-mini-stat">
            <span className="admin-mini-stat-icon admin-mini-stat-icon--blue">
              <Globe size={18} aria-hidden="true" />
            </span>
            <span>
              <small>Domains</small>
              <strong>{formatInt(stats.total)}</strong>
            </span>
          </div>
          <div className="admin-mini-stat">
            <span className="admin-mini-stat-icon admin-mini-stat-icon--green">
              <ShieldCheck size={18} aria-hidden="true" />
            </span>
            <span>
              <small>Verified</small>
              <strong>{formatInt(stats.verified)}</strong>
            </span>
          </div>
          <div className="admin-mini-stat">
            <span className="admin-mini-stat-icon admin-mini-stat-icon--amber">
              <CircleAlert size={18} aria-hidden="true" />
            </span>
            <span>
              <small>Pending DNS</small>
              <strong>{formatInt(stats.pending)}</strong>
            </span>
          </div>
          <div className="admin-mini-stat">
            <span className="admin-mini-stat-icon admin-mini-stat-icon--violet">
              <Copy size={18} aria-hidden="true" />
            </span>
            <span>
              <small>Mailboxes</small>
              <strong>{formatInt(stats.mailboxes)}</strong>
            </span>
          </div>
        </div>
      )}

      <div className="admin-domain-guide">
        <div className="admin-domain-guide-icon" aria-hidden="true">
          <ShieldCheck size={20} />
        </div>
        <div>
          <strong>{cfConnected ? 'Cloudflare sets up your DNS' : 'How domain verification works'}</strong>
          {cfConnected ? (
            <p>
              Your Cloudflare token is connected. Add a domain that is active in Cloudflare. AeroMail turns on Email
              Routing, points the catch-all rule to your Worker, adds DMARC, and enables Email Sending for the domain.
              Run setup again from a domain&apos;s details at any time. Manage the token on the{' '}
              <Link to="/admin/cloudflare">Cloudflare page</Link>.
            </p>
          ) : (
            <p>
              Add your domain, then create the four DNS records shown in its details: MX for inbound routing, SPF and DKIM
              for sender authentication, and DMARC for policy reporting. After DNS propagates, select <em>Verify DNS</em>.
              Sending stays restricted according to each domain&apos;s policy. {!demoMode && 'DNS checks use live DNS-over-HTTPS lookups.'}
              {demoMode && ' Demo mode also offers a simulated verification button so you can test the full flow locally.'}{' '}
              To let AeroMail set up MX, SPF, DMARC, and routing for you, connect a token on the{' '}
              <Link to="/admin/cloudflare">Cloudflare page</Link>.
            </p>
          )}
        </div>
      </div>

      {error && data && (
        <div className="admin-inline-error" role="alert">
          <CircleAlert size={16} aria-hidden="true" /> {error}
          <button type="button" className="btn btn-ghost btn-sm" onClick={reload}>
            Retry
          </button>
        </div>
      )}

      {loading && !data ? (
        <LoadingBlock label="Loading domains…" />
      ) : error && !data ? (
        <ErrorBlock message={error} onRetry={reload} />
      ) : data ? (
        <section className="admin-card admin-table-card" aria-label="Domains">
          <div className="admin-table-card-head">
            <div>
              <h2>Domain portfolio</h2>
              <p>
                {formatInt(domains.length)} {domains.length === 1 ? 'domain' : 'domains'} in your scope
                {user?.role === 'domain_admin' ? ' (assigned domains only)' : ''}
              </p>
            </div>
            {loading && <LoaderCircle size={18} className="admin-spin admin-muted-icon" aria-label="Refreshing" />}
          </div>

          {domains.length === 0 ? (
            <EmptyBlock
              icon={<Globe size={26} />}
              title="No domains yet"
              text={
                canAdd
                  ? 'Add the first domain you want to host email for. AeroMail generates DKIM keys and DNS instructions for you.'
                  : 'No domains are assigned to your account. Ask a Super Administrator to assign domains to your role.'
              }
              action={
                canAdd ? (
                  <button type="button" className="btn btn-primary btn-sm" onClick={openAdd}>
                    <Plus size={15} aria-hidden="true" /> Add domain
                  </button>
                ) : undefined
              }
            />
          ) : (
            <div className="admin-table-scroll">
              <table className="admin-table admin-domains-table">
                <thead>
                  <tr>
                    <th>Domain</th>
                    <th>Status</th>
                    <th>Mailboxes</th>
                    <th>Sending policy</th>
                    <th>DMARC</th>
                    <th>Catch-all</th>
                    <th>Last checked</th>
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
                            <div className="admin-domain-name">
                              {domain.name}
                              {domain.is_primary && <span className="badge badge-accent">Primary</span>}
                              {domain.cloudflare && <span className="admin-flag">Cloudflare</span>}
                            </div>
                            <div className="admin-cell-sub">
                              DKIM selector <code>{domain.dkim_selector}</code>
                            </div>
                          </div>
                        </div>
                      </td>
                      <td>
                        <StatusBadge status={domain.status} />
                        {domain.verified_at && (
                          <div className="admin-cell-sub">Verified {formatRelative(domain.verified_at)}</div>
                        )}
                      </td>
                      <td>
                        <strong>{formatInt(domain.mailbox_count)}</strong>
                      </td>
                      <td>
                        <span className={cx('admin-policy-badge', `admin-policy-badge--${policyTone(domain.sending_policy)}`)}>
                          {policyLabel(domain.sending_policy)}
                        </span>
                      </td>
                      <td>
                        <span className="admin-mono-pill">p={domain.dmarc_policy}</span>
                      </td>
                      <td>
                        {domain.cloudflare?.catch_all_worker ? (
                          <span className="admin-catchall-on">Cloudflare → Worker</span>
                        ) : domain.catch_all ? (
                          <span className="admin-catchall-on" title={domain.catch_all_target || ''}>
                            {domain.catch_all_target || 'Enabled'}
                          </span>
                        ) : (
                          <span className="muted">Off</span>
                        )}
                      </td>
                      <td className="nowrap">
                        {domain.last_checked_at ? formatRelative(domain.last_checked_at) : <span className="muted">Never</span>}
                      </td>
                      <td>
                        <div className="admin-row-actions">
                          <button type="button" className="btn btn-secondary btn-sm" onClick={() => openDomain(domain)}>
                            Manage
                          </button>
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>
      ) : null}

      {/* ---------- Add domain ---------- */}
      <Modal
        open={addOpen}
        onClose={() => {
          if (!addSaving) setAddOpen(false);
        }}
        title="Add a domain"
        subtitle={
          cfConnected
            ? 'AeroMail will add the domain and set up Cloudflare DNS, routing, and sending.'
            : 'AeroMail will generate DKIM keys and the DNS records you need to publish.'
        }
        size="md"
        footer={
          <>
            <button type="button" className="btn btn-ghost" onClick={() => setAddOpen(false)} disabled={addSaving}>
              Cancel
            </button>
            <button type="submit" form="admin-add-domain-form" className="btn btn-primary" disabled={addSaving}>
              {addSaving && <LoaderCircle size={15} className="admin-spin" aria-hidden="true" />}
              Add domain
            </button>
          </>
        }
      >
        <form id="admin-add-domain-form" className="stack" onSubmit={submitAdd}>
          {addError && <InlineNotice tone="danger">{addError}</InlineNotice>}
          <label className="field">
            <span className="field-label">Domain name</span>
            <input
              className="input"
              value={addName}
              onChange={(e) => setAddName(e.target.value)}
              placeholder="example.com"
              autoComplete="off"
              spellCheck={false}
              required
            />
            <span className="field-hint">
              Enter only the domain, without <code>@</code>, <code>https://</code>, or a path. You must control this
              domain&apos;s DNS to verify it.
            </span>
          </label>
          <InlineNotice tone="info">
            {cfConnected ? (
              <>
                The domain must already be active in your Cloudflare account. AeroMail will create MX, SPF, DKIM, and
                DMARC records, enable Email Routing, and onboard Email Sending automatically.
              </>
            ) : (
              <>
                New domains start in <strong>pending</strong> status. Mailboxes cannot be created on a domain until its
                MX, SPF, DKIM, and DMARC records pass verification.
              </>
            )}
          </InlineNotice>
        </form>
      </Modal>

      {/* ---------- Domain detail ---------- */}
      <Modal
        open={Boolean(selected)}
        onClose={closeDomain}
        title={
          selected ? (
            <span className="admin-domain-modal-title">
              {selected.name}
              <StatusBadge status={selected.status} />
              {selected.is_primary && <span className="badge badge-accent">Primary</span>}
            </span>
          ) : (
            'Domain'
          )
        }
        subtitle="DNS authentication, delivery routing, and domain-level sending policy"
        size="xl"
        footer={
          selected ? (
            <>
              <button type="button" className="btn btn-ghost" onClick={closeDomain} disabled={policySaving}>
                Close
              </button>
              {canManage ? (
                <button
                  type="submit"
                  form="admin-domain-policy-form"
                  className="btn btn-primary"
                  disabled={policySaving || !policy}
                >
                  {policySaving ? (
                    <LoaderCircle size={15} className="admin-spin" aria-hidden="true" />
                  ) : (
                    <Save size={15} aria-hidden="true" />
                  )}
                  Save policy
                </button>
              ) : (
                <span className="admin-readonly-note">Read-only access</span>
              )}
            </>
          ) : undefined
        }
      >
        {selected && policy && (
          <div className="admin-domain-detail">
            <div className="admin-domain-actions-bar">
              <div className="admin-domain-actions-status">
                {selected.last_checked_at ? (
                  <span>
                    Last DNS check {formatRelative(selected.last_checked_at)}
                    {selected.verified_at ? ` · Verified ${formatRelative(selected.verified_at)}` : ''}
                  </span>
                ) : (
                  <span>DNS has not been checked yet.</span>
                )}
              </div>
              <div className="admin-domain-actions-buttons">
                {canManage && selected.cloudflare && (
                  <button
                    type="button"
                    className="btn btn-secondary btn-sm"
                    onClick={() => void runCloudflareSetup()}
                    disabled={verifying !== null || policySaving || setupRunning}
                    title="Set up MX, SPF, DMARC, Email Routing, and Email Sending in Cloudflare"
                  >
                    {setupRunning ? (
                      <LoaderCircle size={15} className="admin-spin" aria-hidden="true" />
                    ) : (
                      <Cloud size={15} aria-hidden="true" />
                    )}
                    Run Cloudflare setup
                  </button>
                )}
                {canManage && (
                  <button
                    type="button"
                    className="btn btn-primary btn-sm"
                    onClick={() => runVerify(false)}
                    disabled={verifying !== null || policySaving}
                  >
                    {verifying === 'dns' ? (
                      <LoaderCircle size={15} className="admin-spin" aria-hidden="true" />
                    ) : (
                      <RefreshCw size={15} aria-hidden="true" />
                    )}
                    Verify DNS
                  </button>
                )}
                {canManage && demoMode && (
                  <button
                    type="button"
                    className="btn btn-soft btn-sm"
                    onClick={() => runVerify(true)}
                    disabled={verifying !== null || policySaving}
                    title="Demo mode: marks all DNS checks as passed without querying DNS"
                  >
                    {verifying === 'simulate' ? (
                      <LoaderCircle size={15} className="admin-spin" aria-hidden="true" />
                    ) : (
                      <ShieldCheck size={15} aria-hidden="true" />
                    )}
                    Simulate verification
                  </button>
                )}
                {canManage && !selected.cloudflare && (
                  <button
                    type="button"
                    className="btn btn-secondary btn-sm"
                    onClick={() => askRotateDkim(selected)}
                    disabled={verifying !== null || policySaving}
                  >
                    <KeyRound size={15} aria-hidden="true" /> Rotate DKIM
                  </button>
                )}
                {canManage && isGlobalAdmin && !selected.is_primary && selected.mailbox_count === 0 && (
                  <button
                    type="button"
                    className="btn btn-danger-soft btn-sm"
                    onClick={() => askDeleteDomain(selected)}
                    disabled={verifying !== null || policySaving}
                  >
                    <Trash2 size={15} aria-hidden="true" /> Delete
                  </button>
                )}
              </div>
            </div>

            {!canManage && (
              <InlineNotice tone="info">
                You can view this domain&apos;s DNS records and policies, but your role does not allow changes.
              </InlineNotice>
            )}

            {selected.status !== 'verified' && (
              <InlineNotice tone="warn">
                {selected.cloudflare ? (
                  <>
                    <strong>This domain is not verified yet.</strong> Run Cloudflare setup or wait for Cloudflare DNS to
                    update, then select <em>Verify DNS</em>
                    {demoMode ? ' or use the demo-only simulation button.' : '.'}
                  </>
                ) : (
                  <>
                    <strong>This domain is not verified yet.</strong> Publish all four DNS records below, wait for DNS
                    propagation, then select <em>Verify DNS</em>
                    {demoMode ? ' or use the demo-only simulation button.' : '.'}
                  </>
                )}
              </InlineNotice>
            )}

            {setupError && <InlineNotice tone="danger">{setupError}</InlineNotice>}

            <section className="admin-detail-section" aria-labelledby="dns-records-heading">
              <div className="admin-detail-section-head">
                <div>
                  <h3 id="dns-records-heading">{selected.cloudflare ? 'DNS records managed by Cloudflare' : 'DNS records to publish'}</h3>
                  <p>
                    {selected.cloudflare
                      ? `AeroMail manages these records in Cloudflare for ${selected.name}. Run Cloudflare setup again if a record is missing.`
                      : `Add these records at the DNS provider that hosts ${selected.name}. Keep the proxy/cloud setting off for MX.`}
                  </p>
                </div>
                <div className="admin-dns-checklist" aria-label="DNS verification summary">
                  {(['mx', 'spf', 'dkim', 'dmarc'] as const).map((key) => {
                    const status = checks[key]?.status || 'pending';
                    return (
                      <span key={key} className={cx('admin-dns-check', `admin-dns-check--${status}`)}>
                        <DnsStatusIcon status={status} />
                        {key.toUpperCase()}
                      </span>
                    );
                  })}
                </div>
              </div>

              {activeSetupSteps && activeSetupSteps.length > 0 && (
                <div className="admin-cf-stack">
                  {activeSetupSteps.map((step) => (
                    <div key={step.key} className="admin-cf-step">
                      <span
                        className={
                          step.ok
                            ? 'admin-cf-step-icon admin-cf-step-icon--ok'
                            : 'admin-cf-step-icon admin-cf-step-icon--bad'
                        }
                      >
                        {step.ok ? <CheckCircle2 size={18} aria-hidden="true" /> : <XCircle size={18} aria-hidden="true" />}
                      </span>
                      <div className="admin-cf-step-body">
                        <strong>{step.label}</strong>
                        <span>{step.detail}</span>
                      </div>
                    </div>
                  ))}
                </div>
              )}

              <ol className="admin-dns-steps">
                {selected.cloudflare ? (
                  <>
                    <li>Make sure {selected.name} is active in Cloudflare with Cloudflare nameservers.</li>
                    <li>Select Run Cloudflare setup to create or fix MX, SPF, DKIM, DMARC, and Email Routing.</li>
                    <li>Wait for Cloudflare DNS to update, then run Verify DNS.</li>
                  </>
                ) : (
                  <>
                    <li>Sign in to the DNS provider for {selected.name}.</li>
                    <li>Create each record below with the exact type, name/host, and value shown.</li>
                    <li>Wait for DNS propagation (often minutes, sometimes a few hours), then run Verify DNS.</li>
                  </>
                )}
              </ol>

              <div className="admin-table-scroll admin-dns-table-wrap">
                <table className="admin-table admin-dns-table">
                  <thead>
                    <tr>
                      <th>Type</th>
                      <th>Host / Name</th>
                      <th>Value</th>
                      <th>Priority</th>
                      <th>Status</th>
                      <th>Copy</th>
                    </tr>
                  </thead>
                  <tbody>
                    {dnsRecords.length === 0 ? (
                      <tr>
                        <td colSpan={6} className="muted">
                          DNS records are not available yet. Refresh or save the domain to generate them.
                        </td>
                      </tr>
                    ) : (
                      dnsRecords.map((rec) => (
                        <tr key={rec.key}>
                          <td>
                            <span className="admin-dns-type">{rec.type}</span>
                          </td>
                          <td>
                            <div className="admin-dns-cell">
                              <div>
                                <code className="admin-dns-host">{rec.host}</code>
                                <div className="admin-cell-sub">{rec.name}</div>
                              </div>
                              <CopyButton compact value={rec.host} label={`Copy ${rec.key.toUpperCase()} host`} />
                            </div>
                          </td>
                          <td>
                            <div className="admin-dns-cell">
                              <div>
                                <code className="admin-dns-value">{rec.value}</code>
                                {rec.status !== 'pass' && (
                                  <div className="admin-cell-sub">
                                    {rec.found ? `Found in DNS: ${rec.found}` : 'Not found in DNS yet'}
                                  </div>
                                )}
                                {checks[rec.key]?.detail && rec.status !== 'pass' && (
                                  <div className="admin-cell-sub">{checks[rec.key]?.detail}</div>
                                )}
                              </div>
                              <CopyButton compact value={rec.value} label={`Copy ${rec.key.toUpperCase()} value`} />
                            </div>
                          </td>
                          <td className="nowrap">
                            {rec.priority !== undefined ? rec.priority : '—'}
                            <div className="admin-cell-sub">TTL {rec.ttl}</div>
                          </td>
                          <td>
                            <span className={cx('admin-dns-status', `admin-dns-status--${rec.status}`)}>
                              <DnsStatusIcon status={rec.status} />
                              {rec.status === 'pass' ? 'Passing' : rec.status === 'fail' ? 'Not passing' : 'Pending'}
                            </span>
                          </td>
                          <td>
                            <CopyButton
                              compact
                              value={`${rec.type} ${rec.host} ${rec.value}`}
                              label={`Copy ${rec.key.toUpperCase()} record`}
                            />
                          </td>
                        </tr>
                      ))
                    )}
                  </tbody>
                </table>
              </div>
            </section>

            <section className="admin-detail-section" aria-labelledby="domain-policy-heading">
              <div className="admin-detail-section-head">
                <div>
                  <h3 id="domain-policy-heading">Sending policy &amp; routing</h3>
                  <p>Control who can send as this domain and where unresolved recipients are delivered.</p>
                </div>
              </div>

              {policyError && <InlineNotice tone="danger">{policyError}</InlineNotice>}

              <form id="admin-domain-policy-form" className="admin-form-grid" onSubmit={submitPolicy}>
                <label className="field">
                  <span className="field-label">Domain sending policy</span>
                  <select
                    className="select"
                    value={policy.sending_policy}
                    onChange={(e) => setPolicy({ ...policy, sending_policy: e.target.value as PolicyForm['sending_policy'] })}
                    disabled={!canManage}
                  >
                    <option value="allow">Allow sending</option>
                    <option value="authenticated_only">Authenticated only (verified domains)</option>
                    <option value="deny">Disable sending from this domain</option>
                  </select>
                  <span className="field-hint">Applies to every mailbox on this domain. Denied sends are rejected at the API.</span>
                </label>

                <label className="field">
                  <span className="field-label">DMARC policy</span>
                  <select
                    className="select"
                    value={policy.dmarc_policy}
                    onChange={(e) => setPolicy({ ...policy, dmarc_policy: e.target.value as PolicyForm['dmarc_policy'] })}
                    disabled={!canManage}
                  >
                    <option value="none">none — monitor only</option>
                    <option value="quarantine">quarantine — send to spam</option>
                    <option value="reject">reject — block failing mail</option>
                  </select>
                  <span className="field-hint">Changing this value updates the recommended DMARC TXT record below.</span>
                </label>

                <label className="field">
                  <span className="field-label">Daily domain send limit</span>
                  <input
                    className="input"
                    type="number"
                    min={0}
                    step={100}
                    value={policy.daily_send_limit}
                    onChange={(e) => setPolicy({ ...policy, daily_send_limit: e.target.value })}
                    disabled={!canManage}
                  />
                  <span className="field-hint">Maximum outbound messages per day across all mailboxes. Use 0 for no domain limit.</span>
                </label>

                <label className="field">
                  <span className="field-label">Catch-all destination</span>
                  <input
                    className="input"
                    type="email"
                    value={policy.catch_all_target}
                    onChange={(e) => setPolicy({ ...policy, catch_all_target: e.target.value })}
                    placeholder="admin@example.com"
                    disabled={!canManage}
                  />
                  <span className="field-hint">Mail for unknown addresses on this domain goes here when catch-all is enabled.</span>
                </label>

                <div className="field">
                  <span className="field-label">Catch-all delivery</span>
                  <label className="admin-switch-row">
                    <span className="switch">
                      <input
                        type="checkbox"
                        checked={policy.catch_all}
                        onChange={(e) => setPolicy({ ...policy, catch_all: e.target.checked })}
                        disabled={!canManage}
                        aria-label="Enable catch-all delivery"
                      />
                      <span className="switch-track" />
                    </span>
                    <span>
                      <strong>{policy.catch_all ? 'Enabled' : 'Disabled'}</strong>
                      <span className="field-hint">When enabled, a destination address is required.</span>
                    </span>
                  </label>
                </div>

                {selected.cloudflare ? (
                  <div className="field admin-form-span-2">
                    <InlineNotice tone="info">
                      Cloudflare Email Routing provides the MX host and Cloudflare Email Sending sets the SPF record for
                      this domain. AeroMail manages these records in Cloudflare for you.
                    </InlineNotice>
                  </div>
                ) : (
                  <>
                    <label className="field">
                      <span className="field-label">MX host</span>
                      <input
                        className="input"
                        value={policy.mx_host}
                        onChange={(e) => setPolicy({ ...policy, mx_host: e.target.value })}
                        placeholder="mx.aeromail.app"
                        spellCheck={false}
                        disabled={!canManage}
                      />
                      <span className="field-hint">Hostname that receives inbound mail for this domain. The MX record points to this host.</span>
                    </label>

                    <label className="field admin-form-span-2">
                      <span className="field-label">SPF include</span>
                      <input
                        className="input"
                        value={policy.spf_include}
                        onChange={(e) => setPolicy({ ...policy, spf_include: e.target.value })}
                        placeholder="_spf.aeromail.app"
                        spellCheck={false}
                        disabled={!canManage}
                      />
                      <span className="field-hint">
                        Domain included in the SPF TXT record: <code>v=spf1 include:{policy.spf_include || '_spf.aeromail.app'} ~all</code>
                      </span>
                    </label>
                  </>
                )}
              </form>
            </section>

            <section className="admin-domain-meta" aria-label="Domain details">
              <div>
                <span>DKIM selector</span>
                <strong>{selected.dkim_selector}</strong>
              </div>
              <div>
                <span>Mailboxes</span>
                <strong>{formatInt(selected.mailbox_count)}</strong>
              </div>
              <div>
                <span>Domain added</span>
                <strong>{formatRelative(selected.created_at)}</strong>
              </div>
              <div>
                <span>{selected.cloudflare ? 'DNS & routing' : 'DKIM key'}</span>
                <strong>
                  {selected.cloudflare ? 'Managed by Cloudflare' : selected.dkim_public_key ? 'Generated' : 'Not generated'}
                </strong>
              </div>
            </section>

            {!selected.dkim_public_key && !selected.cloudflare && (
              <InlineNotice tone="warn">
                <TriangleAlert size={16} aria-hidden="true" /> No DKIM public key exists for this domain yet. Use{' '}
                <strong>Rotate DKIM</strong> to generate one, or re-add the domain if key generation failed.
              </InlineNotice>
            )}
          </div>
        )}
      </Modal>

      <ConfirmModal
        open={Boolean(confirm)}
        title={confirm?.title || 'Confirm'}
        confirmLabel={confirm?.confirmLabel || 'Confirm'}
        tone={confirm?.tone || 'primary'}
        loading={confirmLoading}
        onClose={() => {
          if (!confirmLoading) setConfirm(null);
        }}
        onConfirm={runConfirm}
      >
        {confirm?.body}
      </ConfirmModal>
    </div>
  );
}
