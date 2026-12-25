import { useEffect, useState, type ReactNode } from 'react';
import { Link } from 'react-router-dom';
import {
  CircleAlert,
  Cloud,
  Database,
  Globe,
  HardDrive,
  Info,
  LoaderCircle,
  Lock,
  Mail,
  RefreshCw,
  Save,
  Server,
  ShieldCheck,
  TriangleAlert,
  Undo2,
  Users,
} from 'lucide-react';
import { api } from '../lib/api';
import { useAuth } from '../lib/auth';
import { useToast } from '../lib/toast';
import {
  ACCENT_COLORS,
  type AdminSettingsResponse,
  type RoleId,
  type SystemSettings,
} from '../../shared/types';
import { cx } from '../lib/format';
import {
  ErrorBlock,
  ForbiddenBlock,
  InlineNotice,
  LoadingBlock,
  PageHeader,
  StatusBadge,
  errorMessage,
  useAdminData,
} from './ui';

const PROVIDER_LABELS: Record<string, string> = {
  cloudflare: 'Cloudflare Email Service',
  capture: 'Sandbox capture',
};

const REGISTRATION_ROLES: { id: RoleId; label: string }[] = [
  { id: 'user', label: 'User (recommended)' },
  { id: 'read_only', label: 'Read-only Administrator' },
  { id: 'support_admin', label: 'Support Administrator' },
  { id: 'domain_admin', label: 'Domain Administrator' },
  { id: 'admin', label: 'Administrator' },
];

function Toggle({
  checked,
  onChange,
  disabled,
  label,
}: {
  checked: boolean;
  onChange: (next: boolean) => void;
  disabled?: boolean;
  label: string;
}) {
  return (
    <label className="switch">
      <input
        type="checkbox"
        checked={checked}
        onChange={(e) => onChange(e.target.checked)}
        disabled={disabled}
        aria-label={label}
      />
      <span className="switch-track" />
    </label>
  );
}

function Field({
  label,
  hint,
  children,
  wide,
}: {
  label: string;
  hint?: ReactNode;
  children: ReactNode;
  wide?: boolean;
}) {
  return (
    <label className={cx('field', wide && 'admin-form-span-2')}>
      <span className="field-label">{label}</span>
      {children}
      {hint && <span className="field-hint">{hint}</span>}
    </label>
  );
}

function ToggleRow({
  title,
  description,
  checked,
  onChange,
  disabled,
  label,
}: {
  title: string;
  description: ReactNode;
  checked: boolean;
  onChange: (next: boolean) => void;
  disabled?: boolean;
  label: string;
}) {
  return (
    <div className="admin-toggle-row">
      <div className="admin-toggle-text">
        <strong>{title}</strong>
        <p>{description}</p>
      </div>
      <Toggle checked={checked} onChange={onChange} disabled={disabled} label={label} />
    </div>
  );
}

function SettingCard({
  id,
  title,
  description,
  icon,
  children,
  wide,
  aside,
}: {
  id?: string;
  title: string;
  description?: string;
  icon: ReactNode;
  children: ReactNode;
  wide?: boolean;
  aside?: ReactNode;
}) {
  return (
    <section className={cx('admin-card admin-settings-card', wide && 'admin-settings-card--wide')} aria-labelledby={id}>
      <div className="admin-settings-card-head">
        <span className="admin-settings-card-icon" aria-hidden="true">
          {icon}
        </span>
        <div className="admin-settings-card-title">
          <h2 id={id}>{title}</h2>
          {description && <p>{description}</p>}
        </div>
        {aside && <div className="admin-settings-card-aside">{aside}</div>}
      </div>
      <div className="admin-settings-card-body">{children}</div>
    </section>
  );
}

export default function AdminSettingsPage() {
  const { can } = useAuth();
  const toast = useToast();
  const allowed = can('settings.view');
  const editable = can('settings.manage');
  const { data, loading, error, reload, setData } = useAdminData<AdminSettingsResponse>(
    allowed ? '/api/admin/settings' : null,
  );

  const [form, setForm] = useState<SystemSettings | null>(null);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);

  useEffect(() => {
    if (data?.settings) setForm(data.settings);
  }, [data]);

  if (!allowed) {
    return (
      <div className="admin-page">
        <ForbiddenBlock
          title="System settings are not available to your role"
          text="Viewing or changing platform settings requires the Settings permission. Domain Administrators and Support Administrators do not have this permission by default."
        />
      </div>
    );
  }

  const update = <K extends keyof SystemSettings>(key: K, value: SystemSettings[K]) => {
    setForm((prev) => (prev ? { ...prev, [key]: value } : prev));
  };

  const updateNumber = (key: keyof SystemSettings, raw: string) => {
    const n = raw === '' ? 0 : Number(raw);
    setForm((prev) => (prev ? { ...prev, [key]: Number.isFinite(n) ? Math.floor(n) : 0 } : prev));
  };

  const dirty = Boolean(form && data && JSON.stringify(form) !== JSON.stringify(data.settings));

  const discard = () => {
    if (data) {
      setForm(data.settings);
      setSaveError(null);
    }
  };

  const save = async () => {
    if (!form || !data || !editable || !dirty) return;
    setSaveError(null);
    const patch: Record<string, unknown> = {};
    for (const key of Object.keys(form) as (keyof SystemSettings)[]) {
      if (form[key] !== data.settings[key]) patch[key] = form[key];
    }
    if (Object.keys(patch).length === 0) return;
    setSaving(true);
    try {
      const res = await api<AdminSettingsResponse>('/api/admin/settings', {
        method: 'PATCH',
        body: patch,
      });
      if (res && res.settings) {
        setData(res);
      } else {
        reload();
      }
      toast.success('System settings saved.');
    } catch (err) {
      const message = errorMessage(err);
      setSaveError(message);
      toast.error(message);
    } finally {
      setSaving(false);
    }
  };

  const selectedProviderName = form?.email_provider || 'cloudflare';
  const selectedProvider = data?.providers.find((p) => p.name === selectedProviderName);
  const runtime = data?.runtime;

  return (
    <div className="admin-page">
      <PageHeader
        title="System settings"
        subtitle="Branding, registration, limits, security policies, maintenance mode, and Cloudflare email delivery."
        actions={
          <>
            <button
              type="button"
              className="icon-btn"
              onClick={reload}
              title="Reload settings"
              aria-label="Reload settings"
              disabled={loading || saving}
            >
              <RefreshCw size={18} className={loading ? 'admin-spin' : undefined} />
            </button>
            {editable && (
              <>
                {dirty && (
                  <button type="button" className="btn btn-ghost btn-sm" onClick={discard} disabled={saving}>
                    <Undo2 size={15} aria-hidden="true" /> Discard
                  </button>
                )}
                <button type="button" className="btn btn-primary btn-sm" onClick={save} disabled={!dirty || saving || !form}>
                  {saving ? <LoaderCircle size={15} className="admin-spin" aria-hidden="true" /> : <Save size={15} aria-hidden="true" />}
                  Save changes
                </button>
              </>
            )}
          </>
        }
      />

      {!editable && (
        <InlineNotice tone="info">
          <strong>Read-only access.</strong> Your role can view system settings but cannot change them. A Super Administrator
          or Administrator can make changes.
        </InlineNotice>
      )}
      {editable && (
        <InlineNotice tone="info">
          Changes apply to the platform immediately after saving. Turnstile keys, Access settings, scanner keys, and
          encryption keys are stored only as Worker secrets. The Cloudflare API token is stored encrypted in the database
          and is never shown again.
        </InlineNotice>
      )}

      {saveError && <InlineNotice tone="danger">{saveError}</InlineNotice>}

      {loading && !data ? (
        <LoadingBlock label="Loading system settings…" />
      ) : error && !data ? (
        <ErrorBlock message={error} onRetry={reload} />
      ) : data && form ? (
        <>
          {error && (
            <div className="admin-inline-error" role="alert">
              <CircleAlert size={16} aria-hidden="true" /> {error}
              <button type="button" className="btn btn-ghost btn-sm" onClick={reload}>
                Retry
              </button>
            </div>
          )}

          <div className="admin-settings-grid">
            {/* Branding */}
            <SettingCard
              id="settings-branding"
              title="Branding"
              description="Name, logo, tagline, and default look for every mailbox."
              icon={<Globe size={19} />}
            >
              <div className="admin-form-grid">
                <Field label="Platform name" wide>
                  <input
                    className="input"
                    value={form.platform_name}
                    onChange={(e) => update('platform_name', e.target.value)}
                    disabled={!editable}
                    maxLength={60}
                  />
                </Field>
                <Field label="Tagline" wide>
                  <input
                    className="input"
                    value={form.tagline}
                    onChange={(e) => update('tagline', e.target.value)}
                    disabled={!editable}
                    maxLength={120}
                  />
                </Field>
                <Field label="Logo URL" wide hint="Optional HTTPS image URL. Leave blank to use the built-in AeroMail mark.">
                  <input
                    className="input"
                    value={form.logo_url}
                    onChange={(e) => update('logo_url', e.target.value)}
                    disabled={!editable}
                    placeholder="https://example.com/logo.svg"
                    spellCheck={false}
                  />
                </Field>
                <Field label="Footer text" wide>
                  <input
                    className="input"
                    value={form.footer_text}
                    onChange={(e) => update('footer_text', e.target.value)}
                    disabled={!editable}
                    maxLength={200}
                  />
                </Field>
                <Field label="Default theme">
                  <select
                    className="select"
                    value={form.default_theme}
                    onChange={(e) => update('default_theme', e.target.value as SystemSettings['default_theme'])}
                    disabled={!editable}
                  >
                    <option value="light">Light</option>
                    <option value="dark">Dark</option>
                    <option value="system">Follow system</option>
                  </select>
                </Field>
                <Field label="Default accent">
                  <div className="admin-accent-field">
                    <span
                      className="admin-accent-swatch"
                      style={{ background: ACCENT_COLORS.find((a) => a.id === form.default_accent)?.value || '#0b57d0' }}
                      aria-hidden="true"
                    />
                    <select
                      className="select"
                      value={form.default_accent}
                      onChange={(e) => update('default_accent', e.target.value)}
                      disabled={!editable}
                    >
                      {ACCENT_COLORS.map((accent) => (
                        <option key={accent.id} value={accent.id}>
                          {accent.label}
                        </option>
                      ))}
                    </select>
                  </div>
                </Field>
              </div>
            </SettingCard>

            {/* Registration */}
            <SettingCard
              id="settings-registration"
              title="Registration"
              description="Control who can create a mailbox on this platform."
              icon={<Users size={19} />}
              aside={<StatusBadge status={form.allow_registration ? 'active' : 'disabled'} label={form.allow_registration ? 'Open' : 'Closed'} />}
            >
              <div className="stack">
                <ToggleRow
                  title="Allow self-registration"
                  description="When enabled, people with an address on a verified domain can register. The very first account always becomes the Super Administrator."
                  checked={form.allow_registration}
                  onChange={(next) => update('allow_registration', next)}
                  disabled={!editable}
                  label="Allow self-registration"
                />
                <Field label="Default role for new registrations" hint="Use the least privilege needed. Most public sign-ups should stay standard users.">
                  <select
                    className="select"
                    value={form.default_role}
                    onChange={(e) => update('default_role', e.target.value as RoleId)}
                    disabled={!editable}
                  >
                    {REGISTRATION_ROLES.map((role) => (
                      <option key={role.id} value={role.id}>
                        {role.label}
                      </option>
                    ))}
                  </select>
                </Field>
                {!form.allow_registration && (
                  <InlineNotice tone="info">
                    Self-registration is closed. Administrators can still create accounts from the Directory page.
                  </InlineNotice>
                )}
              </div>
            </SettingCard>

            {/* Maintenance */}
            <SettingCard
              id="settings-maintenance"
              title="Maintenance mode"
              description="Pause mailbox access for users while you perform upgrades."
              icon={<TriangleAlert size={19} />}
              aside={
                <StatusBadge
                  status={form.maintenance_mode ? 'degraded' : 'operational'}
                  label={form.maintenance_mode ? 'Enabled' : 'Off'}
                />
              }
            >
              <div className="stack">
                <ToggleRow
                  title="Enable maintenance mode"
                  description="Non-admin users see the maintenance message and cannot use mail or API calls. Administrators keep access to this console. Sign-in remains available for administrators."
                  checked={form.maintenance_mode}
                  onChange={(next) => update('maintenance_mode', next)}
                  disabled={!editable}
                  label="Enable maintenance mode"
                />
                <Field label="Maintenance message" hint="Shown to users on the sign-in page and in the mailbox while maintenance mode is active.">
                  <textarea
                    className="textarea"
                    rows={3}
                    value={form.maintenance_message}
                    onChange={(e) => update('maintenance_message', e.target.value)}
                    disabled={!editable}
                    maxLength={500}
                  />
                </Field>
                {form.maintenance_mode && (
                  <InlineNotice tone="warn">
                    Mailbox access is paused for all non-admin users while maintenance mode is enabled.
                  </InlineNotice>
                )}
              </div>
            </SettingCard>

            {/* Limits */}
            <SettingCard
              id="settings-limits"
              title="Mail & storage limits"
              description="Default quotas and abuse thresholds for mailboxes."
              icon={<HardDrive size={19} />}
            >
              <div className="admin-form-grid">
                <Field label="Max attachment size (MB)" hint="1–50 MB per file. Inbound mail above this limit is rejected.">
                  <input
                    className="input"
                    type="number"
                    min={1}
                    max={50}
                    value={form.max_attachment_mb}
                    onChange={(e) => updateNumber('max_attachment_mb', e.target.value)}
                    disabled={!editable}
                  />
                </Field>
                <Field label="Max recipients per message" hint="Combined To, Cc, and Bcc addresses (1–200).">
                  <input
                    className="input"
                    type="number"
                    min={1}
                    max={200}
                    value={form.max_recipients}
                    onChange={(e) => updateNumber('max_recipients', e.target.value)}
                    disabled={!editable}
                  />
                </Field>
                <Field label="Default storage quota (MB)" hint="Applied to new users. Use 0 for unlimited storage. Existing users keep their own quota.">
                  <input
                    className="input"
                    type="number"
                    min={0}
                    step={64}
                    value={form.default_storage_quota_mb}
                    onChange={(e) => updateNumber('default_storage_quota_mb', e.target.value)}
                    disabled={!editable}
                  />
                </Field>
                <Field label="Default daily send limit" hint="Maximum outbound messages per user per day. Use 0 for unlimited.">
                  <input
                    className="input"
                    type="number"
                    min={0}
                    step={1}
                    value={form.default_daily_send_limit}
                    onChange={(e) => updateNumber('default_daily_send_limit', e.target.value)}
                    disabled={!editable}
                  />
                </Field>
                <Field label="Spam score threshold" hint="Inbound mail scoring at or above this value is placed in Spam. Range 1–20." wide>
                  <input
                    className="input"
                    type="number"
                    min={1}
                    max={20}
                    step={1}
                    value={form.spam_threshold}
                    onChange={(e) => updateNumber('spam_threshold', e.target.value)}
                    disabled={!editable}
                  />
                </Field>
              </div>
            </SettingCard>

            {/* Security policy */}
            <SettingCard
              id="settings-security"
              title="Security policies"
              description="Sessions, passwords, sign-in throttling, and bot protection."
              icon={<ShieldCheck size={19} />}
            >
              <div className="stack">
                <div className="admin-form-grid">
                  <Field label="Session lifetime (hours)" hint="1–2,160 hours (up to 90 days).">
                    <input
                      className="input"
                      type="number"
                      min={1}
                      max={2160}
                      value={form.session_ttl_hours}
                      onChange={(e) => updateNumber('session_ttl_hours', e.target.value)}
                      disabled={!editable}
                    />
                  </Field>
                  <Field label="Minimum password length" hint="8–128 characters. Passwords also need a letter and a number.">
                    <input
                      className="input"
                      type="number"
                      min={8}
                      max={128}
                      value={form.password_min_length}
                      onChange={(e) => updateNumber('password_min_length', e.target.value)}
                      disabled={!editable}
                    />
                  </Field>
                  <Field label="Max sign-in attempts" hint="Per IP and account in a 15-minute window (3–100).">
                    <input
                      className="input"
                      type="number"
                      min={3}
                      max={100}
                      value={form.max_login_attempts}
                      onChange={(e) => updateNumber('max_login_attempts', e.target.value)}
                      disabled={!editable}
                    />
                  </Field>
                </div>
                <ToggleRow
                  title="Require Cloudflare Turnstile"
                  description="Adds bot protection to sign-in and registration. Requires both TURNSTILE_SITE_KEY and TURNSTILE_SECRET_KEY Worker secrets."
                  checked={form.turnstile_enabled}
                  onChange={(next) => update('turnstile_enabled', next)}
                  disabled={!editable}
                  label="Require Cloudflare Turnstile"
                />
                <div className="admin-settings-flags">
                  <span className={cx('admin-flag', runtime?.turnstile_secret_set ? 'admin-flag--ok' : 'admin-flag--warn')}>
                    Turnstile secret {runtime?.turnstile_secret_set ? 'set' : 'not set'}
                  </span>
                  <span className={cx('admin-flag', runtime?.inbound_webhook_secret_set ? 'admin-flag--ok' : 'admin-flag--warn')}>
                    Inbound webhook secret {runtime?.inbound_webhook_secret_set ? 'set' : 'not set'}
                  </span>
                  <span className={cx('admin-flag', runtime?.malware_scan_configured ? 'admin-flag--ok' : 'admin-flag--warn')}>
                    Malware scanning {runtime?.malware_scan_configured ? 'configured' : 'not configured'}
                  </span>
                  <span className={cx('admin-flag', runtime?.cloudflare_access_configured ? 'admin-flag--ok' : 'admin-flag--warn')}>
                    Cloudflare Access {runtime?.cloudflare_access_configured ? 'configured' : 'not configured'}
                  </span>
                </div>
                {form.turnstile_enabled && runtime && !runtime.turnstile_secret_set && (
                  <InlineNotice tone="warn">
                    Turnstile is switched on, but its secret is missing. Sign-in and registration will skip the challenge
                    until you set <code>TURNSTILE_SECRET_KEY</code> and <code>TURNSTILE_SITE_KEY</code> as Worker secrets.
                  </InlineNotice>
                )}
                {!form.turnstile_enabled && runtime?.turnstile_secret_set && (
                  <div className="field-hint">Turnstile secrets are present and ready. Enable the switch above to turn on challenges.</div>
                )}
              </div>
            </SettingCard>

            {/* Runtime */}
            <SettingCard
              id="settings-runtime"
              title="Runtime & integrations"
              description="Read-only environment details reported by the Worker."
              icon={<Server size={19} />}
            >
              <div className="stack">
                <div className="admin-kv-grid">
                  <div>
                    <span>Version</span>
                    <strong>AeroMail {runtime?.version || '1.0.0'}</strong>
                  </div>
                  <div>
                    <span>Environment</span>
                    <strong>{runtime?.demo_mode ? 'Demo mode' : 'Production'}</strong>
                  </div>
                  <div>
                    <span>Platform URL</span>
                    <strong className="truncate" title={runtime?.app_url || ''}>
                      {runtime?.app_url || '—'}
                    </strong>
                  </div>
                  <div>
                    <span>Mail hostname</span>
                    <strong className="truncate" title={runtime?.mail_hostname || ''}>
                      {runtime?.mail_hostname || '—'}
                    </strong>
                  </div>
                  <div>
                    <span>Queue</span>
                    <strong className="truncate" title={runtime?.queue_name || ''}>
                      {runtime?.queue_name || 'aeromail-email-jobs'}
                    </strong>
                  </div>
                  <div>
                    <span>Admin protection</span>
                    <strong>{runtime?.cloudflare_access_configured ? 'App login + Cloudflare Access' : 'App login (RBAC + CSRF)'}</strong>
                  </div>
                </div>
                <div className="admin-binding-list" aria-label="Cloudflare bindings">
                  {runtime &&
                    (
                      [
                        ['D1 database', runtime.bindings.d1, <Database size={14} key="d1" />],
                        ['KV namespace', runtime.bindings.kv, <Server size={14} key="kv" />],
                        ['Durable Objects', runtime.bindings.durable_objects, <Cloud size={14} key="do" />],
                        ['Queues', runtime.bindings.queues, <Mail size={14} key="q" />],
                      ] as [string, boolean, ReactNode][]
                    ).map(([label, ready, icon]) => (
                      <span key={label} className={cx('admin-binding-chip', ready ? 'admin-binding-chip--ok' : 'admin-binding-chip--bad')}>
                        {icon}
                        {label}
                        <StatusBadge status={ready ? 'ok' : 'failed'} label={ready ? 'Ready' : 'Missing'} />
                      </span>
                    ))}
                </div>
                {runtime?.demo_mode && (
                  <InlineNotice tone="warn">
                    Demo mode is enabled. Seeded demo accounts exist. External mail is recorded locally while the active
                    provider is the sandbox capture transport. Connect a Cloudflare API token to send real mail. Set{' '}
                    <code>DEMO_MODE=false</code> in production.
                  </InlineNotice>
                )}
              </div>
            </SettingCard>

            {/* Email provider */}
            <SettingCard
              id="settings-provider"
              title="Email provider & delivery"
              description="Choose how outbound mail leaves Cloudflare Workers. Cloudflare Email Service uses the API token from the Cloudflare page."
              icon={<Mail size={19} />}
              wide
              aside={
                selectedProvider ? (
                  <StatusBadge
                    status={selectedProvider.configured ? 'operational' : 'degraded'}
                    label={selectedProvider.configured ? 'Provider ready' : 'Not configured'}
                  />
                ) : undefined
              }
            >
              <div className="stack">
                <div className="admin-form-grid admin-form-grid--3">
                  <Field label="Active provider">
                    <select
                      className="select"
                      value={form.email_provider}
                      onChange={(e) => update('email_provider', e.target.value as SystemSettings['email_provider'])}
                      disabled={!editable}
                    >
                      <option value="cloudflare">Cloudflare Email Service (connected API token)</option>
                      <option value="capture">Sandbox capture (demo / testing)</option>
                    </select>
                  </Field>
                  <Field label="Default sender name">
                    <input
                      className="input"
                      value={form.provider_from_name}
                      onChange={(e) => update('provider_from_name', e.target.value)}
                      disabled={!editable}
                      maxLength={80}
                    />
                  </Field>
                  <Field label="API base URL" hint="Public URL of this Worker. Used in links and email assets.">
                    <input
                      className="input"
                      value={form.api_base_url}
                      onChange={(e) => update('api_base_url', e.target.value)}
                      disabled={!editable}
                      placeholder="https://mail.example.com"
                      spellCheck={false}
                    />
                  </Field>
                  <Field label="Inbound MX host" hint="Hostname for manually added domains. Cloudflare-managed domains use Cloudflare Email Routing.">
                    <input
                      className="input"
                      value={form.mx_host}
                      onChange={(e) => update('mx_host', e.target.value)}
                      disabled={!editable}
                      spellCheck={false}
                    />
                  </Field>
                  <Field
                    label="SPF include"
                    hint="Default SPF include for manually added domains. Cloudflare-managed domains use _spf.mx.cloudflare.net."
                    wide
                  >
                    <input
                      className="input"
                      value={form.spf_include}
                      onChange={(e) => update('spf_include', e.target.value)}
                      disabled={!editable}
                      spellCheck={false}
                    />
                  </Field>
                </div>

                {selectedProviderName === 'capture' ? (
                  <InlineNotice tone="warn">
                    <strong>Sandbox capture is for demos and tests.</strong> Messages to local mailboxes are delivered inside
                    AeroMail, while external messages are recorded as delivered without leaving the platform. Choose a real
                    provider before production use.
                  </InlineNotice>
                ) : selectedProvider && !selectedProvider.configured ? (
                  <InlineNotice tone="warn">
                    <strong>Cloudflare Email Service is selected but not connected.</strong> A Super Administrator must
                    connect a Cloudflare API token on the <Link to="/admin/cloudflare">Cloudflare page</Link>. Until then,
                    external deliveries cannot be sent.
                  </InlineNotice>
                ) : (
                  <InlineNotice tone="success">
                    <strong>{PROVIDER_LABELS[selectedProviderName] || selectedProviderName} is configured.</strong> External
                    deliveries use this provider. Local recipients on hosted domains are still delivered directly inside
                    AeroMail.
                  </InlineNotice>
                )}

                <div className="admin-provider-grid">
                  {data.providers.map((provider) => {
                    const active = provider.name === selectedProviderName;
                    return (
                      <article
                        key={provider.name}
                        className={cx('admin-provider-card', active && 'admin-provider-card--active', provider.configured && 'admin-provider-card--ready')}
                      >
                        <div className="admin-provider-head">
                          <div>
                            <h3>{PROVIDER_LABELS[provider.name] || provider.name}</h3>
                            <code>{provider.name}</code>
                          </div>
                          <StatusBadge
                            status={provider.configured ? 'operational' : 'pending'}
                            label={provider.configured ? 'Configured' : 'Not configured'}
                          />
                        </div>
                        <p>{provider.detail}</p>
                        <div className="admin-provider-env">
                          {provider.env_vars.length === 0 ? (
                            <span className="admin-flag">No secrets required</span>
                          ) : (
                            provider.env_vars.map((envVar) => (
                              <code key={envVar} className="admin-env-chip">
                                {envVar}
                              </code>
                            ))
                          )}
                        </div>
                        {active && (
                          <div className="admin-provider-active-tag">
                            <Info size={13} aria-hidden="true" /> Active provider
                          </div>
                        )}
                      </article>
                    );
                  })}
                </div>
                <div className="field-hint">
                  <Lock size={13} aria-hidden="true" /> The Cloudflare API token is stored encrypted in D1 from the
                  Cloudflare page. It is never returned by the API or rendered on this page. Domains set up through
                  Cloudflare use Cloudflare Email Routing and Cloudflare Email Sending records.
                </div>
              </div>
            </SettingCard>
          </div>

          {editable && (
            <div className={cx('admin-save-bar', dirty && 'admin-save-bar--dirty')}>
              <div className="admin-save-bar-text">
                {dirty ? (
                  <>
                    <span className="admin-unsaved-dot" /> You have unsaved changes.
                  </>
                ) : (
                  <>
                    <ShieldCheck size={15} aria-hidden="true" /> All settings are saved.
                  </>
                )}
              </div>
              <div className="admin-save-bar-actions">
                {dirty && (
                  <button type="button" className="btn btn-ghost btn-sm" onClick={discard} disabled={saving}>
                    Discard
                  </button>
                )}
                <button type="button" className="btn btn-primary btn-sm" onClick={save} disabled={!dirty || saving}>
                  {saving ? <LoaderCircle size={15} className="admin-spin" aria-hidden="true" /> : <Save size={15} aria-hidden="true" />}
                  Save changes
                </button>
              </div>
            </div>
          )}
        </>
      ) : null}
    </div>
  );
}
