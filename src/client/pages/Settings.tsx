import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Navigate, useNavigate } from 'react-router-dom';
import DOMPurify from 'dompurify';
import QRCode from 'qrcode';
import {
  AlertTriangle,
  Archive,
  ArrowLeft,
  Ban,
  Bell,
  Check,
  ChevronRight,
  Copy,
  CornerDownRight,
  Eye,
  FileText,
  Filter as FilterIcon,
  Forward,
  Globe,
  HardDrive,
  Image as ImageIcon,
  Inbox,
  KeyRound,
  Languages,
  Laptop,
  Link2,
  Lock,
  LogOut,
  Mail,
  Monitor,
  Palette,
  Pencil,
  PenLine,
  Plus,
  QrCode,
  RefreshCw,
  RotateCcw,
  Save,
  ShieldAlert,
  ShieldCheck,
  Smartphone,
  Sparkles,
  Star,
  Sun,
  Moon,
  Trash2,
  Upload,
  User,
  X,
} from 'lucide-react';
import { api } from '../lib/api';
import { applyPreferences, useAuth } from '../lib/auth';
import { useToast } from '../lib/toast';
import Modal from '../components/Modal';
import Avatar from '../components/Avatar';
import Spinner from '../components/Spinner';
import {
  formatAdminDate,
  formatBytes,
  formatDateTimeShort,
  formatRelative,
  formatStoragePercent,
  cx,
  pluralize,
} from '../lib/format';
import {
  ACCENT_COLORS,
  BACKGROUND_THEMES,
  DEFAULT_PREFERENCES,
  INBOX_CATEGORIES,
  LANGUAGE_OPTIONS,
  RIGHT_APP_META,
  type AuthUser,
  type FilterActions,
  type FilterField,
  type FilterOperator,
  type MailFilter,
  type RightApp,
  type SessionInfo,
  type Signature,
  type StorageInfo,
  type UserPreferences,
  type UserSettingsResponse,
} from '../../shared/types';
import '../styles/settings.css';

type SectionId =
  | 'profile'
  | 'security'
  | 'signatures'
  | 'inbox'
  | 'filters'
  | 'blocked'
  | 'appearance'
  | 'notifications'
  | 'language'
  | 'storage';

type IconType = typeof User;
type ToastApi = ReturnType<typeof useToast>;

const SECTIONS: { id: SectionId; label: string; icon: IconType }[] = [
  { id: 'profile', label: 'Profile', icon: User },
  { id: 'security', label: 'Security', icon: ShieldCheck },
  { id: 'signatures', label: 'Signatures', icon: PenLine },
  { id: 'inbox', label: 'Inbox', icon: Inbox },
  { id: 'filters', label: 'Filters & forwarding', icon: FilterIcon },
  { id: 'blocked', label: 'Blocked senders', icon: Ban },
  { id: 'appearance', label: 'Appearance', icon: Palette },
  { id: 'notifications', label: 'Notifications', icon: Bell },
  { id: 'language', label: 'Language', icon: Languages },
  { id: 'storage', label: 'Storage', icon: HardDrive },
];

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function errorMessage(err: unknown, fallback = 'Something went wrong. Please try again.'): string {
  return err instanceof Error && err.message ? err.message : fallback;
}

function escapeHtmlText(value: string): string {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function getTimezones(current?: string): string[] {
  let zones: string[] = [];
  try {
    const intl = Intl as unknown as { supportedValuesOf?: (key: string) => string[] };
    zones = intl.supportedValuesOf ? intl.supportedValuesOf('timeZone') : [];
  } catch {
    zones = [];
  }
  if (zones.length === 0) {
    zones = [
      'UTC',
      'Europe/London',
      'Europe/Dublin',
      'Europe/Paris',
      'Europe/Berlin',
      'Europe/Madrid',
      'Africa/Johannesburg',
      'Asia/Dubai',
      'Asia/Kolkata',
      'Asia/Singapore',
      'Asia/Tokyo',
      'Australia/Sydney',
      'America/New_York',
      'America/Chicago',
      'America/Denver',
      'America/Los_Angeles',
      'America/Sao_Paulo',
    ];
  }
  const set = new Set(['UTC', ...zones]);
  if (current) set.add(current);
  return Array.from(set).sort((a, b) => a.localeCompare(b));
}

function describeDevice(userAgent: string): { browser: string; os: string; kind: 'mobile' | 'desktop' } {
  const ua = userAgent || '';
  let browser = 'Unknown browser';
  if (/Edg\//i.test(ua)) browser = 'Microsoft Edge';
  else if (/OPR\//i.test(ua)) browser = 'Opera';
  else if (/Firefox\//i.test(ua)) browser = 'Firefox';
  else if (/Chrome\//i.test(ua) && !/Chromium/i.test(ua)) browser = 'Chrome';
  else if (/Safari\//i.test(ua) && !/Chrome/i.test(ua)) browser = 'Safari';
  else if (/curl\//i.test(ua)) browser = 'Command line client';
  else if (ua) browser = ua.slice(0, 28);

  let os = 'Unknown system';
  if (/Android/i.test(ua)) os = 'Android';
  else if (/iPhone|iPad|iPod/i.test(ua)) os = 'iOS';
  else if (/Windows/i.test(ua)) os = 'Windows';
  else if (/Mac OS X|Macintosh/i.test(ua)) os = 'macOS';
  else if (/CrOS/i.test(ua)) os = 'ChromeOS';
  else if (/Linux/i.test(ua)) os = 'Linux';

  const kind: 'mobile' | 'desktop' = /Mobi|Android|iPhone|iPad/i.test(ua) ? 'mobile' : 'desktop';
  return { browser, os, kind };
}

// ---------------------------------------------------------------------------
// Shared bits
// ---------------------------------------------------------------------------

function SectionHeading({ icon: Icon, title, subtitle, action }: { icon: IconType; title: string; subtitle: string; action?: ReactNode }) {
  return (
    <div className="settings-section-head">
      <span className="settings-section-head-icon" aria-hidden="true">
        <Icon size={21} />
      </span>
      <div className="settings-section-head-text">
        <h2>{title}</h2>
        <p>{subtitle}</p>
      </div>
      {action && <div className="settings-section-head-action">{action}</div>}
    </div>
  );
}

function ConfirmDialog({
  open,
  title,
  message,
  confirmLabel = 'Delete',
  danger = true,
  busy = false,
  onConfirm,
  onCancel,
}: {
  open: boolean;
  title: string;
  message: string;
  confirmLabel?: string;
  danger?: boolean;
  busy?: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  return (
    <Modal
      open={open}
      onClose={() => {
        if (!busy) onCancel();
      }}
      title={title}
      size="sm"
      footer={
        <>
          <button type="button" className="btn btn-ghost" onClick={onCancel} disabled={busy}>
            Cancel
          </button>
          <button type="button" className={cx('btn', danger ? 'btn-danger' : 'btn-primary')} onClick={onConfirm} disabled={busy}>
            {busy ? 'Working…' : confirmLabel}
          </button>
        </>
      }
    >
      <p className="settings-confirm-text">{message}</p>
    </Modal>
  );
}

function SaveBar({ dirty, saving, onSave, onDiscard, label = 'Save changes' }: { dirty: boolean; saving: boolean; onSave: () => void; onDiscard?: () => void; label?: string }) {
  return (
    <div className="settings-savebar">
      {dirty ? <span className="settings-unsaved">Unsaved changes</span> : <span className="settings-saved">All changes saved</span>}
      <div className="settings-savebar-actions">
        {onDiscard && (
          <button type="button" className="btn btn-ghost" onClick={onDiscard} disabled={!dirty || saving}>
            Discard
          </button>
        )}
        <button type="button" className="btn btn-primary" onClick={onSave} disabled={!dirty || saving}>
          {saving ? <RefreshCw size={16} className="settings-spin" /> : <Save size={16} />}
          {saving ? 'Saving…' : label}
        </button>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// 1. Profile
// ---------------------------------------------------------------------------

function ProfileSection({ user, refresh, toast }: { user: AuthUser; refresh: () => Promise<AuthUser | null>; toast: ToastApi }) {
  const [displayName, setDisplayName] = useState(user.display_name);
  const [timezone, setTimezone] = useState(user.timezone || 'UTC');
  const [saving, setSaving] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [avatarBust, setAvatarBust] = useState(0);
  const fileRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    setDisplayName(user.display_name);
    setTimezone(user.timezone || 'UTC');
  }, [user.display_name, user.timezone]);

  const zones = useMemo(() => getTimezones(user.timezone), [user.timezone]);
  const dirty = displayName.trim() !== user.display_name || timezone !== (user.timezone || 'UTC');

  async function saveProfile() {
    const name = displayName.trim();
    if (!name) {
      toast.error('Display name cannot be empty.');
      return;
    }
    if (name.length > 80) {
      toast.error('Display name must be 80 characters or fewer.');
      return;
    }
    setSaving(true);
    try {
      await api('/api/me', { method: 'PATCH', body: { display_name: name, timezone } });
      await refresh();
      toast.success('Profile updated.');
    } catch (err) {
      toast.error(errorMessage(err));
    } finally {
      setSaving(false);
    }
  }

  async function uploadAvatar(file: File | undefined) {
    if (!file) return;
    if (!['image/png', 'image/jpeg', 'image/webp', 'image/gif'].includes(file.type)) {
      toast.error('Use a PNG, JPG, WebP, or GIF image.');
      if (fileRef.current) fileRef.current.value = '';
      return;
    }
    if (file.size > 2 * 1024 * 1024) {
      toast.error('Profile pictures must be 2 MB or smaller.');
      if (fileRef.current) fileRef.current.value = '';
      return;
    }
    setUploading(true);
    try {
      const fd = new FormData();
      fd.append('avatar', file);
      await api('/api/me/avatar', { method: 'POST', body: fd });
      await refresh();
      setAvatarBust((n) => n + 1);
      toast.success('Profile picture updated.');
    } catch (err) {
      toast.error(errorMessage(err));
    } finally {
      setUploading(false);
      if (fileRef.current) fileRef.current.value = '';
    }
  }

  async function removeAvatar() {
    setUploading(true);
    try {
      await api('/api/me/avatar', { method: 'DELETE' });
      await refresh();
      setAvatarBust((n) => n + 1);
      toast.success('Profile picture removed.');
    } catch (err) {
      toast.error(errorMessage(err));
    } finally {
      setUploading(false);
    }
  }

  const avatarSrc = user.avatar_url ? `${user.avatar_url}?v=${avatarBust}` : null;

  return (
    <div className="settings-section">
      <SectionHeading icon={User} title="Profile" subtitle="Choose how you appear to people you email and how your account is displayed." />

      <div className="settings-card">
        <div className="settings-avatar-row">
          <Avatar name={user.display_name} email={user.email} src={avatarSrc} size={76} />
          <div className="settings-avatar-info">
            <h3 className="settings-card-title">Profile picture</h3>
            <p className="settings-help">PNG, JPG, WebP, or GIF. Maximum size 2 MB.</p>
            <div className="settings-inline-actions">
              <button type="button" className="btn btn-secondary btn-sm" onClick={() => fileRef.current?.click()} disabled={uploading}>
                {uploading ? <RefreshCw size={15} className="settings-spin" /> : <Upload size={15} />}
                {uploading ? 'Uploading…' : user.avatar_url ? 'Change picture' : 'Upload picture'}
              </button>
              {user.avatar_url && (
                <button type="button" className="btn btn-ghost btn-sm" onClick={removeAvatar} disabled={uploading}>
                  Remove
                </button>
              )}
            </div>
            <input
              ref={fileRef}
              type="file"
              accept="image/png,image/jpeg,image/webp,image/gif"
              className="sr-only"
              aria-label="Upload profile picture"
              onChange={(e) => uploadAvatar(e.target.files?.[0])}
            />
          </div>
        </div>
      </div>

      <div className="settings-card">
        <h3 className="settings-card-title">Personal information</h3>
        <p className="settings-help settings-card-intro">This information appears on messages you send and in the people directory.</p>
        <div className="settings-form-grid">
          <div className="field">
            <label className="field-label" htmlFor="profile-name">
              Display name
            </label>
            <input
              id="profile-name"
              className="input"
              value={displayName}
              maxLength={80}
              autoComplete="name"
              onChange={(e) => setDisplayName(e.target.value)}
              placeholder="Your name"
            />
            <span className="field-hint">Shown next to your email address in the From field.</span>
          </div>
          <div className="field">
            <label className="field-label" htmlFor="profile-email">
              Email address
            </label>
            <input id="profile-email" className="input" value={user.email} readOnly disabled />
            <span className="field-hint">This is your sign-in address. An administrator can change your account domain.</span>
          </div>
          <div className="field">
            <label className="field-label" htmlFor="profile-timezone">
              Time zone
            </label>
            <select id="profile-timezone" className="select" value={timezone} onChange={(e) => setTimezone(e.target.value)}>
              {zones.map((zone) => (
                <option key={zone} value={zone}>
                  {zone.replace(/_/g, ' ')}
                </option>
              ))}
            </select>
            <span className="field-hint">Used for calendar events and scheduled send times.</span>
          </div>
          <div className="field">
            <span className="field-label">Account role</span>
            <div className="settings-readonly-box">
              <ShieldCheck size={16} />
              <span>{user.role_name}</span>
              <span className={cx('badge', user.role === 'user' ? 'badge-neutral' : 'badge-accent')}>{user.role === 'user' ? 'Mailbox user' : 'Administrator'}</span>
            </div>
            <span className="field-hint">Member since {formatAdminDate(user.created_at)}.</span>
          </div>
        </div>
        <SaveBar
          dirty={dirty}
          saving={saving}
          onSave={saveProfile}
          onDiscard={() => {
            setDisplayName(user.display_name);
            setTimezone(user.timezone || 'UTC');
          }}
        />
      </div>

      <div className="settings-card">
        <h3 className="settings-card-title">Email addresses</h3>
        <p className="settings-help settings-card-intro">Mail sent to any of these addresses arrives in your mailbox.</p>
        <ul className="settings-address-list">
          {user.mailboxes.map((mailbox) => (
            <li key={mailbox.id} className="settings-address-item">
              <span className="settings-address-icon">
                <Mail size={17} />
              </span>
              <div className="grow">
                <div className="settings-address-value">{mailbox.address}</div>
                <div className="settings-address-meta">
                  {mailbox.domain_name}
                  {mailbox.is_primary ? ' · Primary address' : ' · Alias'}
                </div>
              </div>
              {mailbox.is_primary && <span className="badge badge-accent">Primary</span>}
            </li>
          ))}
          {user.mailboxes.length === 0 && <li className="settings-address-meta">No mailboxes are assigned to this account.</li>}
        </ul>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// 2. Security
// ---------------------------------------------------------------------------

function SecuritySection({ user, refresh, toast }: { user: AuthUser; refresh: () => Promise<AuthUser | null>; toast: ToastApi }) {
  const [currentPassword, setCurrentPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [changingPassword, setChangingPassword] = useState(false);

  const [sessions, setSessions] = useState<SessionInfo[]>([]);
  const [sessionsLoading, setSessionsLoading] = useState(true);
  const [revokingId, setRevokingId] = useState<string | null>(null);
  const [revokingOthers, setRevokingOthers] = useState(false);

  const [setup, setSetup] = useState<{ secret: string; otpauth_url: string; qr: string } | null>(null);
  const [setupBusy, setSetupBusy] = useState(false);
  const [totpCode, setTotpCode] = useState('');
  const [enableBusy, setEnableBusy] = useState(false);
  const [disablePassword, setDisablePassword] = useState('');
  const [disableBusy, setDisableBusy] = useState(false);
  const [copiedSecret, setCopiedSecret] = useState(false);

  const loadSessions = useCallback(
    async (silent = false) => {
      if (!silent) setSessionsLoading(true);
      try {
        const res = await api<{ sessions: SessionInfo[] }>('/api/me/sessions');
        setSessions(res.sessions || []);
      } catch (err) {
        if (!silent) toast.error(errorMessage(err, 'Could not load your sessions.'));
      } finally {
        if (!silent) setSessionsLoading(false);
      }
    },
    [toast],
  );

  useEffect(() => {
    void loadSessions();
  }, [loadSessions]);

  async function changePassword() {
    if (!currentPassword || !newPassword) {
      toast.error('Enter your current password and a new password.');
      return;
    }
    if (newPassword !== confirmPassword) {
      toast.error('The new passwords do not match.');
      return;
    }
    if (newPassword.length < 8) {
      toast.error('The new password must be at least 8 characters long.');
      return;
    }
    if (newPassword === currentPassword) {
      toast.error('Choose a new password that is different from your current password.');
      return;
    }
    setChangingPassword(true);
    try {
      await api('/api/me/password', { method: 'POST', body: { current_password: currentPassword, new_password: newPassword } });
      setCurrentPassword('');
      setNewPassword('');
      setConfirmPassword('');
      await refresh();
      await loadSessions(true);
      toast.success('Password updated. Other sessions were signed out.');
    } catch (err) {
      toast.error(errorMessage(err));
    } finally {
      setChangingPassword(false);
    }
  }

  async function startTwoFactorSetup() {
    setSetupBusy(true);
    try {
      const res = await api<{ secret: string; otpauth_url: string }>('/api/me/2fa/setup', { method: 'POST', body: {} });
      const qr = await QRCode.toDataURL(res.otpauth_url, {
        width: 196,
        margin: 1,
        color: { dark: '#0f172a', light: '#ffffff' },
      });
      setSetup({ secret: res.secret, otpauth_url: res.otpauth_url, qr });
      setTotpCode('');
      setCopiedSecret(false);
    } catch (err) {
      toast.error(errorMessage(err, 'Could not start two-factor setup.'));
    } finally {
      setSetupBusy(false);
    }
  }

  async function enableTwoFactor() {
    const code = totpCode.replace(/\s+/g, '');
    if (!/^\d{6}$/.test(code)) {
      toast.error('Enter the 6-digit code from your authenticator app.');
      return;
    }
    setEnableBusy(true);
    try {
      await api('/api/me/2fa/enable', { method: 'POST', body: { code } });
      await refresh();
      setSetup(null);
      setTotpCode('');
      toast.success('Two-factor authentication is now enabled.');
    } catch (err) {
      toast.error(errorMessage(err, 'That code was not accepted. Try again.'));
    } finally {
      setEnableBusy(false);
    }
  }

  async function disableTwoFactor() {
    if (!disablePassword) {
      toast.error('Enter your password to turn off two-factor authentication.');
      return;
    }
    setDisableBusy(true);
    try {
      await api('/api/me/2fa/disable', { method: 'POST', body: { password: disablePassword } });
      await refresh();
      setDisablePassword('');
      toast.success('Two-factor authentication is turned off.');
    } catch (err) {
      toast.error(errorMessage(err));
    } finally {
      setDisableBusy(false);
    }
  }

  async function copySecret() {
    if (!setup) return;
    try {
      await navigator.clipboard.writeText(setup.secret);
      setCopiedSecret(true);
      window.setTimeout(() => setCopiedSecret(false), 1800);
    } catch {
      toast.error('Copy failed. Select the key and copy it manually.');
    }
  }

  async function revokeSession(id: string) {
    setRevokingId(id);
    try {
      await api(`/api/me/sessions/${id}`, { method: 'DELETE' });
      await loadSessions(true);
      toast.success('Session signed out.');
    } catch (err) {
      toast.error(errorMessage(err));
    } finally {
      setRevokingId(null);
    }
  }

  async function revokeOthers() {
    setRevokingOthers(true);
    try {
      const res = await api<{ revoked: number }>('/api/me/sessions/revoke-others', { method: 'POST', body: {} });
      await loadSessions(true);
      toast.success(res.revoked > 0 ? `Signed out ${pluralize(res.revoked, 'other session')}.` : 'There were no other sessions to sign out.');
    } catch (err) {
      toast.error(errorMessage(err));
    } finally {
      setRevokingOthers(false);
    }
  }

  const hasOtherSessions = sessions.some((s) => !s.current);

  return (
    <div className="settings-section">
      <SectionHeading icon={ShieldCheck} title="Security" subtitle="Protect your account with a strong password, two-factor authentication, and session controls." />

      {user.must_change_password && (
        <div className="settings-alert settings-alert-warn" role="alert">
          <AlertTriangle size={19} />
          <div>
            <strong>You are using a temporary password.</strong>
            <p>Change your password below before you continue using AeroMail.</p>
          </div>
        </div>
      )}

      <div className="settings-grid-2">
        <div className="settings-card">
          <div className="settings-card-head-row">
            <div className="settings-card-head-title">
              <span className="settings-mini-icon">
                <KeyRound size={18} />
              </span>
              <div>
                <h3 className="settings-card-title">Change password</h3>
                <p className="settings-help">Use at least 8 characters with a mix of letters and numbers.</p>
              </div>
            </div>
          </div>
          <div className="settings-form-stack">
            <div className="field">
              <label className="field-label" htmlFor="sec-current">
                Current password
              </label>
              <input
                id="sec-current"
                type="password"
                className="input"
                autoComplete="current-password"
                value={currentPassword}
                onChange={(e) => setCurrentPassword(e.target.value)}
              />
            </div>
            <div className="field">
              <label className="field-label" htmlFor="sec-new">
                New password
              </label>
              <input
                id="sec-new"
                type="password"
                className="input"
                autoComplete="new-password"
                value={newPassword}
                onChange={(e) => setNewPassword(e.target.value)}
              />
            </div>
            <div className="field">
              <label className="field-label" htmlFor="sec-confirm">
                Confirm new password
              </label>
              <input
                id="sec-confirm"
                type="password"
                className="input"
                autoComplete="new-password"
                value={confirmPassword}
                onChange={(e) => setConfirmPassword(e.target.value)}
              />
              {confirmPassword.length > 0 && newPassword !== confirmPassword && <span className="field-error">Passwords do not match.</span>}
            </div>
          </div>
          <div className="settings-card-actions">
            <button type="button" className="btn btn-primary" onClick={changePassword} disabled={changingPassword || !currentPassword || !newPassword || !confirmPassword}>
              {changingPassword ? <RefreshCw size={16} className="settings-spin" /> : <Lock size={16} />}
              {changingPassword ? 'Updating…' : 'Update password'}
            </button>
          </div>
        </div>

        <div className="settings-card">
          <div className="settings-card-head-row">
            <div className="settings-card-head-title">
              <span className="settings-mini-icon">
                <QrCode size={18} />
              </span>
              <div>
                <h3 className="settings-card-title">
                  Two-factor authentication{' '}
                  <span className={cx('badge', user.two_factor_enabled ? 'badge-success' : 'badge-neutral')}>{user.two_factor_enabled ? 'On' : 'Off'}</span>
                </h3>
                <p className="settings-help">Add a 6-digit code from an authenticator app when you sign in.</p>
              </div>
            </div>
          </div>

          {user.two_factor_enabled ? (
            <div className="settings-form-stack">
              <div className="settings-alert settings-alert-success settings-alert-compact">
                <ShieldCheck size={18} />
                <p>Two-factor authentication protects your account. You will be asked for a code after your password.</p>
              </div>
              <div className="field">
                <label className="field-label" htmlFor="sec-disable-password">
                  Confirm your password to turn it off
                </label>
                <input
                  id="sec-disable-password"
                  type="password"
                  className="input"
                  autoComplete="current-password"
                  value={disablePassword}
                  onChange={(e) => setDisablePassword(e.target.value)}
                  placeholder="Current password"
                />
              </div>
              <div className="settings-card-actions">
                <button type="button" className="btn btn-danger-soft" onClick={disableTwoFactor} disabled={disableBusy || !disablePassword}>
                  {disableBusy ? <RefreshCw size={16} className="settings-spin" /> : <ShieldAlert size={16} />}
                  {disableBusy ? 'Turning off…' : 'Turn off two-factor authentication'}
                </button>
              </div>
            </div>
          ) : setup ? (
            <div className="settings-2fa-setup">
              <ol className="settings-steps">
                <li>Scan this QR code with your authenticator app, or enter the setup key manually.</li>
                <li>Enter the 6-digit code shown in the app to finish.</li>
              </ol>
              <div className="settings-qr-box">
                <img src={setup.qr} alt="QR code for two-factor authentication setup" width={196} height={196} />
              </div>
              <div className="settings-secret-row">
                <div className="grow">
                  <div className="field-label">Setup key</div>
                  <code className="settings-secret-code">{setup.secret}</code>
                </div>
                <button type="button" className="icon-btn sm" onClick={copySecret} aria-label="Copy setup key" title="Copy setup key">
                  {copiedSecret ? <Check size={17} /> : <Copy size={17} />}
                </button>
              </div>
              <div className="field">
                <label className="field-label" htmlFor="sec-totp">
                  Verification code
                </label>
                <input
                  id="sec-totp"
                  className="input settings-code-input"
                  inputMode="numeric"
                  autoComplete="one-time-code"
                  maxLength={6}
                  placeholder="000000"
                  value={totpCode}
                  onChange={(e) => setTotpCode(e.target.value.replace(/[^\d]/g, '').slice(0, 6))}
                />
              </div>
              <div className="settings-card-actions settings-card-actions-split">
                <button
                  type="button"
                  className="btn btn-ghost"
                  onClick={() => {
                    setSetup(null);
                    setTotpCode('');
                  }}
                  disabled={enableBusy}
                >
                  Cancel
                </button>
                <button type="button" className="btn btn-primary" onClick={enableTwoFactor} disabled={enableBusy || totpCode.length !== 6}>
                  {enableBusy ? <RefreshCw size={16} className="settings-spin" /> : <ShieldCheck size={16} />}
                  {enableBusy ? 'Verifying…' : 'Verify and enable'}
                </button>
              </div>
            </div>
          ) : (
            <div className="settings-form-stack">
              <p className="settings-help">
                Use any TOTP authenticator app. Setup takes about a minute. If you lose access to your app, an administrator can help you recover your account.
              </p>
              <div className="settings-card-actions">
                <button type="button" className="btn btn-primary" onClick={startTwoFactorSetup} disabled={setupBusy}>
                  {setupBusy ? <RefreshCw size={16} className="settings-spin" /> : <QrCode size={16} />}
                  {setupBusy ? 'Preparing…' : 'Set up two-factor authentication'}
                </button>
              </div>
            </div>
          )}
        </div>
      </div>

      <div className="settings-card">
        <div className="settings-card-head-row">
          <div className="settings-card-head-title">
            <span className="settings-mini-icon">
              <Laptop size={18} />
            </span>
            <div>
              <h3 className="settings-card-title">Connected devices and sessions</h3>
              <p className="settings-help">Devices where your account is currently signed in. Sign out any session you do not recognize.</p>
            </div>
          </div>
          <button type="button" className="btn btn-secondary btn-sm" onClick={revokeOthers} disabled={!hasOtherSessions || revokingOthers || sessionsLoading}>
            {revokingOthers ? <RefreshCw size={15} className="settings-spin" /> : <LogOut size={15} />}
            Sign out other sessions
          </button>
        </div>

        {sessionsLoading ? (
          <div className="settings-inline-loading">
            <Spinner size={20} /> Loading sessions…
          </div>
        ) : sessions.length === 0 ? (
          <p className="settings-help">No active sessions were found.</p>
        ) : (
          <ul className="settings-session-list">
            {sessions.map((session) => {
              const device = describeDevice(session.user_agent);
              return (
                <li key={session.id} className="settings-session-item">
                  <span className="settings-device-icon" aria-hidden="true">
                    {device.kind === 'mobile' ? <Smartphone size={20} /> : <Monitor size={20} />}
                  </span>
                  <div className="grow">
                    <div className="settings-session-title">
                      {device.browser} on {device.os}
                      {session.current && <span className="badge badge-success">This device</span>}
                    </div>
                    <div className="settings-session-meta">
                      IP {session.ip || 'unknown'} · Last active {formatRelative(session.last_seen_at)} · Signed in {formatDateTimeShort(session.created_at)}
                    </div>
                    <div className="settings-session-meta">Session expires {formatAdminDate(session.expires_at)}.</div>
                  </div>
                  {!session.current && (
                    <button
                      type="button"
                      className="btn btn-danger-soft btn-sm"
                      onClick={() => revokeSession(session.id)}
                      disabled={revokingId === session.id}
                    >
                      {revokingId === session.id ? 'Signing out…' : 'Sign out'}
                    </button>
                  )}
                </li>
              );
            })}
          </ul>
        )}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// 3. Signatures
// ---------------------------------------------------------------------------

function SignaturesSection({
  user,
  signatures,
  onReload,
  toast,
}: {
  user: AuthUser;
  signatures: Signature[];
  onReload: () => Promise<void>;
  toast: ToastApi;
}) {
  const [modalOpen, setModalOpen] = useState(false);
  const [editing, setEditing] = useState<Signature | null>(null);
  const [name, setName] = useState('');
  const [bodyHtml, setBodyHtml] = useState('');
  const [isDefault, setIsDefault] = useState(false);
  const [saving, setSaving] = useState(false);
  const [deleteTarget, setDeleteTarget] = useState<Signature | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [defaultingId, setDefaultingId] = useState<string | null>(null);
  const editorRef = useRef<HTMLDivElement>(null);

  function openModal(sig: Signature | null) {
    setEditing(sig);
    setName(sig?.name || '');
    const initialHtml = sig?.body_html || `<div>Best regards,<br><strong>${escapeHtmlText(user.display_name)}</strong></div>`;
    setBodyHtml(initialHtml);
    setIsDefault(sig?.is_default ?? signatures.length === 0);
    setModalOpen(true);
  }

  useEffect(() => {
    if (modalOpen && editorRef.current) {
      editorRef.current.innerHTML = bodyHtml;
    }
    // Only set editor content when a different signature is opened.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [modalOpen, editing?.id]);

  function syncEditor() {
    if (editorRef.current) setBodyHtml(editorRef.current.innerHTML);
  }

  function exec(command: string, value?: string) {
    editorRef.current?.focus();
    try {
      document.execCommand(command, false, value);
    } catch {
      // execCommand is best-effort across browsers; users can still type HTML in the source area.
    }
    syncEditor();
  }

  function addLink() {
    const url = window.prompt('Link URL (starts with https:// or http://)');
    if (!url) return;
    if (!/^https?:\/\//i.test(url.trim())) {
      toast.error('Links must start with http:// or https://.');
      return;
    }
    exec('createLink', url.trim());
  }

  async function saveSignature() {
    const trimmed = name.trim();
    if (!trimmed) {
      toast.error('Give this signature a name.');
      return;
    }
    const html = editorRef.current ? editorRef.current.innerHTML : bodyHtml;
    if (!html.replace(/<[^>]*>/g, '').trim() && !/<img\b/i.test(html)) {
      toast.error('Add some content to the signature.');
      return;
    }
    setSaving(true);
    try {
      const body = { name: trimmed, body_html: html, is_default: isDefault };
      if (editing) {
        await api(`/api/settings/signatures/${editing.id}`, { method: 'PATCH', body });
        toast.success('Signature updated.');
      } else {
        await api('/api/settings/signatures', { method: 'POST', body });
        toast.success('Signature created.');
      }
      await onReload();
      setModalOpen(false);
      setEditing(null);
    } catch (err) {
      toast.error(errorMessage(err));
    } finally {
      setSaving(false);
    }
  }

  async function makeDefault(sig: Signature) {
    setDefaultingId(sig.id);
    try {
      await api(`/api/settings/signatures/${sig.id}`, { method: 'PATCH', body: { is_default: true } });
      await onReload();
      toast.success(`“${sig.name}” is now the default signature.`);
    } catch (err) {
      toast.error(errorMessage(err));
    } finally {
      setDefaultingId(null);
    }
  }

  async function deleteSignature() {
    if (!deleteTarget) return;
    setDeleting(true);
    try {
      await api(`/api/settings/signatures/${deleteTarget.id}`, { method: 'DELETE' });
      await onReload();
      toast.success('Signature deleted.');
      setDeleteTarget(null);
    } catch (err) {
      toast.error(errorMessage(err));
    } finally {
      setDeleting(false);
    }
  }

  return (
    <div className="settings-section">
      <SectionHeading
        icon={PenLine}
        title="Signatures"
        subtitle="Create signatures that are added to the messages you compose. The default signature is inserted automatically."
        action={
          <button type="button" className="btn btn-primary" onClick={() => openModal(null)}>
            <Plus size={16} /> New signature
          </button>
        }
      />

      {signatures.length === 0 ? (
        <div className="settings-card settings-empty-card">
          <span className="settings-empty-icon">
            <PenLine size={26} />
          </span>
          <h3>No signatures yet</h3>
          <p>Add a name, title, or contact details so people know who sent the message.</p>
          <button type="button" className="btn btn-primary" onClick={() => openModal(null)}>
            <Plus size={16} /> Create a signature
          </button>
        </div>
      ) : (
        <div className="settings-signature-list">
          {signatures.map((sig) => (
            <div key={sig.id} className="settings-card settings-signature-card">
              <div className="settings-signature-head">
                <div className="row">
                  <h3 className="settings-card-title">{sig.name}</h3>
                  {sig.is_default && <span className="badge badge-accent">Default</span>}
                </div>
                <div className="settings-inline-actions">
                  {!sig.is_default && (
                    <button type="button" className="btn btn-ghost btn-sm" onClick={() => makeDefault(sig)} disabled={defaultingId === sig.id}>
                      <Star size={15} /> {defaultingId === sig.id ? 'Setting…' : 'Make default'}
                    </button>
                  )}
                  <button type="button" className="icon-btn sm" onClick={() => openModal(sig)} aria-label={`Edit ${sig.name}`} title="Edit signature">
                    <Pencil size={17} />
                  </button>
                  <button
                    type="button"
                    className="icon-btn sm danger"
                    onClick={() => setDeleteTarget(sig)}
                    aria-label={`Delete ${sig.name}`}
                    title="Delete signature"
                  >
                    <Trash2 size={17} />
                  </button>
                </div>
              </div>
              <div
                className="settings-signature-preview"
                dangerouslySetInnerHTML={{ __html: DOMPurify.sanitize(sig.body_html || '<p class="muted">Empty signature</p>', { USE_PROFILES: { html: true } }) }}
              />
              <div className="settings-signature-foot">Updated {formatDateTimeShort(sig.updated_at)}</div>
            </div>
          ))}
        </div>
      )}

      <Modal
        open={modalOpen}
        onClose={() => {
          if (!saving) setModalOpen(false);
        }}
        title={editing ? 'Edit signature' : 'New signature'}
        subtitle="Format text, add a link, or edit the HTML source. Unsafe code is removed when you save."
        size="lg"
        footer={
          <>
            <button type="button" className="btn btn-ghost" onClick={() => setModalOpen(false)} disabled={saving}>
              Cancel
            </button>
            <button type="button" className="btn btn-primary" onClick={saveSignature} disabled={saving}>
              {saving ? <RefreshCw size={16} className="settings-spin" /> : <Save size={16} />}
              {saving ? 'Saving…' : editing ? 'Save signature' : 'Create signature'}
            </button>
          </>
        }
      >
        <div className="settings-form-stack">
          <div className="field">
            <label className="field-label" htmlFor="sig-name">
              Signature name
            </label>
            <input
              id="sig-name"
              className="input"
              value={name}
              maxLength={80}
              placeholder="e.g. Work, Personal, Support"
              onChange={(e) => setName(e.target.value)}
            />
          </div>
          <div className="field">
            <span className="field-label">Signature content</span>
            <div className="settings-editor">
              <div className="settings-editor-toolbar" role="toolbar" aria-label="Signature formatting">
                <button type="button" className="settings-format-btn" onMouseDown={(e) => e.preventDefault()} onClick={() => exec('bold')} aria-label="Bold" title="Bold">
                  <strong>B</strong>
                </button>
                <button type="button" className="settings-format-btn" onMouseDown={(e) => e.preventDefault()} onClick={() => exec('italic')} aria-label="Italic" title="Italic">
                  <em>I</em>
                </button>
                <button
                  type="button"
                  className="settings-format-btn"
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => exec('underline')}
                  aria-label="Underline"
                  title="Underline"
                >
                  <u>U</u>
                </button>
                <span className="settings-editor-sep" />
                <button type="button" className="settings-format-btn" onMouseDown={(e) => e.preventDefault()} onClick={addLink} aria-label="Insert link" title="Insert link">
                  <Link2 size={16} />
                </button>
                <button
                  type="button"
                  className="settings-format-btn"
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => exec('insertUnorderedList')}
                  aria-label="Bulleted list"
                  title="Bulleted list"
                >
                  • List
                </button>
                <button
                  type="button"
                  className="settings-format-btn"
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => exec('removeFormat')}
                  aria-label="Clear formatting"
                  title="Clear formatting"
                >
                  Clear
                </button>
              </div>
              <div
                ref={editorRef}
                className="settings-editor-area"
                contentEditable
                suppressContentEditableWarning
                role="textbox"
                aria-multiline="true"
                aria-label="Signature content"
                onInput={syncEditor}
              />
            </div>
          </div>
          <div className="field">
            <span className="field-label">Preview</span>
            <div
              className="settings-signature-preview settings-signature-preview-box"
              dangerouslySetInnerHTML={{ __html: DOMPurify.sanitize(bodyHtml || '<p class="muted">Nothing to preview yet.</p>', { USE_PROFILES: { html: true } }) }}
            />
          </div>
          <label className="settings-check-row">
            <input type="checkbox" className="checkbox" checked={isDefault} onChange={(e) => setIsDefault(e.target.checked)} />
            <span>
              <strong>Use as default signature</strong>
              <small>Automatically add this signature to new messages and replies.</small>
            </span>
          </label>
        </div>
      </Modal>

      <ConfirmDialog
        open={!!deleteTarget}
        title="Delete signature?"
        message={`“${deleteTarget?.name || ''}” will be removed from your account. Messages that already contain it will not change.`}
        confirmLabel="Delete signature"
        busy={deleting}
        onCancel={() => setDeleteTarget(null)}
        onConfirm={deleteSignature}
      />
    </div>
  );
}

// ---------------------------------------------------------------------------
// 4. Inbox
// ---------------------------------------------------------------------------

function InboxSection({ preferences, onSavePrefs, toast }: { preferences: UserPreferences; onSavePrefs: (patch: Partial<UserPreferences>) => Promise<UserPreferences>; toast: ToastApi }) {
  const [draft, setDraft] = useState({
    density: preferences.density,
    conversation_view: preferences.conversation_view,
    show_images: preferences.show_images,
    inbox_categories: preferences.inbox_categories,
  });
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    setDraft({
      density: preferences.density,
      conversation_view: preferences.conversation_view,
      show_images: preferences.show_images,
      inbox_categories: preferences.inbox_categories,
    });
  }, [preferences.density, preferences.conversation_view, preferences.show_images, preferences.inbox_categories]);

  const dirty =
    draft.density !== preferences.density ||
    draft.conversation_view !== preferences.conversation_view ||
    draft.show_images !== preferences.show_images ||
    JSON.stringify(draft.inbox_categories) !== JSON.stringify(preferences.inbox_categories);

  function toggleCategory(id: UserPreferences['inbox_categories'][number]) {
    if (id === 'primary') return;
    const set = new Set(draft.inbox_categories);
    if (set.has(id)) set.delete(id);
    else set.add(id);
    const ordered = INBOX_CATEGORIES.filter((c) => c.id === 'primary' || set.has(c.id)).map((c) => c.id);
    setDraft({ ...draft, inbox_categories: ordered });
  }

  async function save() {
    setSaving(true);
    try {
      await onSavePrefs({
        density: draft.density,
        conversation_view: draft.conversation_view,
        show_images: draft.show_images,
        inbox_categories: draft.inbox_categories,
      });
      toast.success('Inbox preferences saved.');
    } catch (err) {
      toast.error(errorMessage(err));
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="settings-section">
      <SectionHeading icon={Inbox} title="Inbox" subtitle="Choose how your mailbox is organized, how dense message rows are, and which categories appear in your inbox." />

      <div className="settings-card">
        <h3 className="settings-card-title">Inbox categories</h3>
        <p className="settings-help settings-card-intro">Tabs help separate messages into Primary, Promotions, Social, Updates, and Forums. Primary is always shown.</p>
        <div className="settings-category-list">
          {INBOX_CATEGORIES.map((cat) => {
            const enabled = cat.id === 'primary' || draft.inbox_categories.includes(cat.id);
            return (
              <label key={cat.id} className={cx('settings-toggle-row', cat.id === 'primary' && 'is-locked')}>
                <span className="settings-category-dot" style={{ background: cat.color }} aria-hidden="true" />
                <span className="settings-toggle-text">
                  <strong>
                    {cat.label} {cat.id === 'primary' && <span className="badge badge-neutral">Always on</span>}
                  </strong>
                  <small>{cat.description}</small>
                </span>
                <span className="switch">
                  <input type="checkbox" checked={enabled} disabled={cat.id === 'primary'} onChange={() => toggleCategory(cat.id)} aria-label={`Show ${cat.label} tab`} />
                  <span className="switch-track" />
                </span>
              </label>
            );
          })}
        </div>
      </div>

      <div className="settings-card">
        <h3 className="settings-card-title">Message list density</h3>
        <p className="settings-help settings-card-intro">Choose how much space each conversation takes in your message list.</p>
        <div className="settings-density-grid" role="group" aria-label="Message list density">
          {[
            { id: 'default' as const, label: 'Default', hint: 'Balanced spacing' },
            { id: 'compact' as const, label: 'Compact', hint: 'More messages on screen' },
            { id: 'comfortable' as const, label: 'Comfortable', hint: 'Extra breathing room' },
          ].map((opt) => (
            <button
              key={opt.id}
              type="button"
              className={cx('settings-density-card', draft.density === opt.id && 'is-active')}
              aria-pressed={draft.density === opt.id}
              onClick={() => setDraft({ ...draft, density: opt.id })}
            >
              <span className={`settings-density-preview settings-density-preview-${opt.id}`} aria-hidden="true">
                <i />
                <i />
                <i />
              </span>
              <span className="settings-choice-label">
                {opt.label}
                {draft.density === opt.id && <Check size={16} />}
              </span>
              <small>{opt.hint}</small>
            </button>
          ))}
        </div>
      </div>

      <div className="settings-card">
        <h3 className="settings-card-title">Conversation and image settings</h3>
        <div className="settings-toggle-list">
          <label className="settings-toggle-row">
            <span className="settings-toggle-text">
              <strong>Conversation view</strong>
              <small>Group replies with the original message so threads stay together.</small>
            </span>
            <span className="switch">
              <input
                type="checkbox"
                checked={draft.conversation_view}
                onChange={(e) => setDraft({ ...draft, conversation_view: e.target.checked })}
                aria-label="Conversation view"
              />
              <span className="switch-track" />
            </span>
          </label>
        </div>
        <div className="settings-choice-group" role="group" aria-label="External images">
          <span className="field-label">Images in emails</span>
          <label className="settings-radio-row">
            <input
              type="radio"
              name="show-images"
              checked={draft.show_images === 'ask'}
              onChange={() => setDraft({ ...draft, show_images: 'ask' })}
            />
            <span>
              <strong>Ask before showing external images</strong>
              <small>Protects your privacy from tracking pixels. You can load images for a message when you need them.</small>
            </span>
          </label>
          <label className="settings-radio-row">
            <input
              type="radio"
              name="show-images"
              checked={draft.show_images === 'always'}
              onChange={() => setDraft({ ...draft, show_images: 'always' })}
            />
            <span>
              <strong>Always show external images</strong>
              <small>Images load automatically. Senders may be able to see when you opened a message.</small>
            </span>
          </label>
        </div>
        <SaveBar
          dirty={dirty}
          saving={saving}
          onSave={save}
          onDiscard={() =>
            setDraft({
              density: preferences.density,
              conversation_view: preferences.conversation_view,
              show_images: preferences.show_images,
              inbox_categories: preferences.inbox_categories,
            })
          }
        />
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// 5. Filters & forwarding
// ---------------------------------------------------------------------------

const FIELD_LABELS: Record<FilterField, string> = {
  from: 'From',
  to: 'To',
  subject: 'Subject',
  body: 'Message body',
  any: 'From, to, subject, or body',
  has_attachment: 'Has attachment',
};

const OPERATOR_LABELS: Record<FilterOperator, string> = {
  contains: 'contains',
  equals: 'is exactly',
  not_contains: 'does not contain',
};

interface FilterFormState {
  name: string;
  enabled: boolean;
  match_field: FilterField;
  operator: FilterOperator;
  value: string;
  label_ids: string[];
  archive: boolean;
  mark_read: boolean;
  star: boolean;
  important: boolean;
  trash: boolean;
  spam: boolean;
  forward: string;
}

const EMPTY_FILTER_FORM: FilterFormState = {
  name: '',
  enabled: true,
  match_field: 'from',
  operator: 'contains',
  value: '',
  label_ids: [],
  archive: false,
  mark_read: false,
  star: false,
  important: false,
  trash: false,
  spam: false,
  forward: '',
};

function filterToForm(f: MailFilter): FilterFormState {
  const a = f.actions || {};
  return {
    name: f.name || '',
    enabled: !!f.enabled,
    match_field: f.match_field,
    operator: f.operator,
    value: f.value || '',
    label_ids: Array.isArray(a.label_ids) ? a.label_ids : [],
    archive: !!a.archive,
    mark_read: !!a.mark_read,
    star: !!a.star,
    important: !!a.important,
    trash: !!a.trash,
    spam: !!a.spam,
    forward: a.forward || '',
  };
}

function formActions(f: FilterFormState): FilterActions {
  const actions: FilterActions = {};
  if (f.label_ids.length > 0) actions.label_ids = f.label_ids;
  if (f.archive) actions.archive = true;
  if (f.mark_read) actions.mark_read = true;
  if (f.star) actions.star = true;
  if (f.important) actions.important = true;
  if (f.trash) actions.trash = true;
  if (f.spam) actions.spam = true;
  if (f.forward.trim()) actions.forward = f.forward.trim();
  return actions;
}

function hasAnyAction(f: FilterFormState): boolean {
  return !!(f.archive || f.mark_read || f.star || f.important || f.trash || f.spam || f.forward.trim() || f.label_ids.length > 0);
}

function describeFilter(f: MailFilter, labels: { id: string; name: string }[]): { condition: string; actions: string[] } {
  const condition =
    f.match_field === 'has_attachment'
      ? 'Messages with an attachment'
      : `Messages where ${FIELD_LABELS[f.match_field].toLowerCase()} ${OPERATOR_LABELS[f.operator]} “${f.value}”`;
  const a = f.actions || {};
  const actions: string[] = [];
  if (a.archive) actions.push('Skip the Inbox (Archive it)');
  if (a.mark_read) actions.push('Mark as read');
  if (a.star) actions.push('Star it');
  if (a.important) actions.push('Mark as important');
  if (a.label_ids?.length) {
    const names = a.label_ids.map((id) => labels.find((l) => l.id === id)?.name).filter(Boolean) as string[];
    if (names.length > 0) actions.push(`Apply label${names.length > 1 ? 's' : ''}: ${names.join(', ')}`);
  }
  if (a.forward) actions.push(`Forward to ${a.forward}`);
  if (a.trash) actions.push('Move to Trash');
  if (a.spam) actions.push('Mark as spam');
  return { condition, actions };
}

function FiltersSection({ data, onReload, toast }: { data: UserSettingsResponse; onReload: () => Promise<void>; toast: ToastApi }) {
  const { filters, labels, forwarding } = data;
  const [modalOpen, setModalOpen] = useState(false);
  const [editing, setEditing] = useState<MailFilter | null>(null);
  const [form, setForm] = useState<FilterFormState>(EMPTY_FILTER_FORM);
  const [saving, setSaving] = useState(false);
  const [togglingId, setTogglingId] = useState<string | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<MailFilter | null>(null);
  const [deleting, setDeleting] = useState(false);

  const [fwd, setFwd] = useState(forwarding);
  const [savingFwd, setSavingFwd] = useState(false);
  useEffect(() => {
    setFwd(forwarding);
  }, [forwarding.enabled, forwarding.email, forwarding.keep_copy]);

  const fwdDirty = fwd.enabled !== forwarding.enabled || fwd.email.trim() !== (forwarding.email || '') || fwd.keep_copy !== forwarding.keep_copy;

  function openFilterModal(filter: MailFilter | null) {
    setEditing(filter);
    setForm(filter ? filterToForm(filter) : { ...EMPTY_FILTER_FORM, label_ids: [] });
    setModalOpen(true);
  }

  function toggleLabel(id: string) {
    setForm((f) => ({ ...f, label_ids: f.label_ids.includes(id) ? f.label_ids.filter((x) => x !== id) : [...f.label_ids, id] }));
  }

  async function saveFilter() {
    if (form.match_field !== 'has_attachment' && !form.value.trim()) {
      toast.error('Enter a value to match, or choose “Has attachment”.');
      return;
    }
    if (!hasAnyAction(form)) {
      toast.error('Choose at least one action for this filter.');
      return;
    }
    if (form.forward.trim() && !EMAIL_RE.test(form.forward.trim())) {
      toast.error('Enter a valid forwarding email address, or leave it blank.');
      return;
    }
    setSaving(true);
    try {
      const payload = {
        name: form.name.trim(),
        enabled: form.enabled,
        match_field: form.match_field,
        operator: form.match_field === 'has_attachment' ? 'contains' : form.operator,
        value: form.match_field === 'has_attachment' ? '' : form.value.trim(),
        actions: formActions(form),
        sort_order: editing ? editing.sort_order : filters.length,
      };
      if (editing) {
        await api(`/api/settings/filters/${editing.id}`, { method: 'PATCH', body: payload });
        toast.success('Filter updated.');
      } else {
        await api('/api/settings/filters', { method: 'POST', body: payload });
        toast.success('Filter created.');
      }
      await onReload();
      setModalOpen(false);
      setEditing(null);
    } catch (err) {
      toast.error(errorMessage(err));
    } finally {
      setSaving(false);
    }
  }

  async function toggleFilter(filter: MailFilter) {
    setTogglingId(filter.id);
    try {
      await api(`/api/settings/filters/${filter.id}`, { method: 'PATCH', body: { enabled: !filter.enabled } });
      await onReload();
    } catch (err) {
      toast.error(errorMessage(err));
    } finally {
      setTogglingId(null);
    }
  }

  async function deleteFilter() {
    if (!deleteTarget) return;
    setDeleting(true);
    try {
      await api(`/api/settings/filters/${deleteTarget.id}`, { method: 'DELETE' });
      await onReload();
      toast.success('Filter deleted.');
      setDeleteTarget(null);
    } catch (err) {
      toast.error(errorMessage(err));
    } finally {
      setDeleting(false);
    }
  }

  async function saveForwarding() {
    const email = fwd.email.trim();
    if (fwd.enabled && !email) {
      toast.error('Enter the email address that should receive forwarded messages.');
      return;
    }
    if (email && !EMAIL_RE.test(email)) {
      toast.error('Enter a valid forwarding email address.');
      return;
    }
    setSavingFwd(true);
    try {
      await api('/api/settings/forwarding', { method: 'PATCH', body: { enabled: fwd.enabled, email, keep_copy: fwd.keep_copy } });
      await onReload();
      toast.success('Forwarding settings saved.');
    } catch (err) {
      toast.error(errorMessage(err));
    } finally {
      setSavingFwd(false);
    }
  }

  const hasAttach = form.match_field === 'has_attachment';

  return (
    <div className="settings-section">
      <SectionHeading
        icon={FilterIcon}
        title="Filters and forwarding"
        subtitle="Sort incoming mail automatically with rules, and forward copies to another address."
        action={
          <button type="button" className="btn btn-primary" onClick={() => openFilterModal(null)}>
            <Plus size={16} /> New filter
          </button>
        }
      />

      {filters.length === 0 ? (
        <div className="settings-card settings-empty-card">
          <span className="settings-empty-icon">
            <FilterIcon size={26} />
          </span>
          <h3>No filters yet</h3>
          <p>Create rules to label, archive, star, forward, or delete messages as they arrive.</p>
          <button type="button" className="btn btn-primary" onClick={() => openFilterModal(null)}>
            <Plus size={16} /> Create a filter
          </button>
        </div>
      ) : (
        <div className="settings-filter-list">
          {filters.map((filter) => {
            const desc = describeFilter(filter, labels);
            return (
              <div key={filter.id} className={cx('settings-card settings-filter-card', !filter.enabled && 'is-disabled')}>
                <div className="settings-filter-main">
                  <div className="settings-filter-head">
                    <span className={cx('badge', filter.enabled ? 'badge-accent' : 'badge-neutral')}>{filter.enabled ? 'Active' : 'Paused'}</span>
                    <h3 className="settings-card-title">{filter.name || desc.condition}</h3>
                  </div>
                  {filter.name && <p className="settings-filter-condition">{desc.condition}</p>}
                  <div className="settings-filter-actions">
                    {desc.actions.map((label) => (
                      <span key={label} className="settings-action-chip">
                        <CornerDownRight size={13} /> {label}
                      </span>
                    ))}
                  </div>
                </div>
                <div className="settings-filter-controls">
                  <label className="settings-switch-only" title={filter.enabled ? 'Pause filter' : 'Enable filter'}>
                    <span className="switch">
                      <input
                        type="checkbox"
                        checked={!!filter.enabled}
                        disabled={togglingId === filter.id}
                        onChange={() => toggleFilter(filter)}
                        aria-label={`${filter.enabled ? 'Pause' : 'Enable'} filter ${filter.name || desc.condition}`}
                      />
                      <span className="switch-track" />
                    </span>
                  </label>
                  <button type="button" className="icon-btn sm" onClick={() => openFilterModal(filter)} aria-label="Edit filter" title="Edit filter">
                    <Pencil size={17} />
                  </button>
                  <button type="button" className="icon-btn sm danger" onClick={() => setDeleteTarget(filter)} aria-label="Delete filter" title="Delete filter">
                    <Trash2 size={17} />
                  </button>
                </div>
              </div>
            );
          })}
        </div>
      )}

      <div className="settings-card">
        <div className="settings-card-head-row">
          <div className="settings-card-head-title">
            <span className="settings-mini-icon">
              <Forward size={18} />
            </span>
            <div>
              <h3 className="settings-card-title">Forwarding</h3>
              <p className="settings-help">Send a copy of incoming messages to another email address.</p>
            </div>
          </div>
          <label className="settings-switch-only">
            <span className="switch">
              <input type="checkbox" checked={fwd.enabled} onChange={(e) => setFwd({ ...fwd, enabled: e.target.checked })} aria-label="Enable forwarding" />
              <span className="switch-track" />
            </span>
          </label>
        </div>
        <div className={cx('settings-form-grid', !fwd.enabled && 'settings-faded')}>
          <div className="field">
            <label className="field-label" htmlFor="fwd-email">
              Forwarding address
            </label>
            <input
              id="fwd-email"
              type="email"
              className="input"
              placeholder="name@example.com"
              value={fwd.email}
              onChange={(e) => setFwd({ ...fwd, email: e.target.value })}
            />
            <span className="field-hint">Messages are forwarded from your primary address. Avoid forwarding loops.</span>
          </div>
          <div className="field">
            <span className="field-label">Keep a copy</span>
            <label className="settings-check-row settings-check-row-box">
              <input type="checkbox" className="checkbox" checked={fwd.keep_copy} onChange={(e) => setFwd({ ...fwd, keep_copy: e.target.checked })} />
              <span>
                <strong>Keep AeroMail&apos;s copy in my inbox</strong>
                <small>When off, forwarded messages are archived after they arrive.</small>
              </span>
            </label>
          </div>
        </div>
        <SaveBar
          dirty={fwdDirty}
          saving={savingFwd}
          onSave={saveForwarding}
          onDiscard={() => setFwd(forwarding)}
          label="Save forwarding"
        />
      </div>

      <Modal
        open={modalOpen}
        onClose={() => {
          if (!saving) setModalOpen(false);
        }}
        title={editing ? 'Edit filter' : 'New filter'}
        subtitle="Choose what to match, then pick one or more actions. Filters run when a message arrives."
        size="lg"
        footer={
          <>
            <button type="button" className="btn btn-ghost" onClick={() => setModalOpen(false)} disabled={saving}>
              Cancel
            </button>
            <button type="button" className="btn btn-primary" onClick={saveFilter} disabled={saving}>
              {saving ? <RefreshCw size={16} className="settings-spin" /> : <Save size={16} />}
              {saving ? 'Saving…' : editing ? 'Save filter' : 'Create filter'}
            </button>
          </>
        }
      >
        <div className="settings-form-stack">
          <div className="settings-form-grid">
            <div className="field">
              <label className="field-label" htmlFor="filter-name">
                Filter name <span className="settings-optional">(optional)</span>
              </label>
              <input
                id="filter-name"
                className="input"
                maxLength={80}
                placeholder="e.g. Newsletters, Invoices"
                value={form.name}
                onChange={(e) => setForm({ ...form, name: e.target.value })}
              />
            </div>
            <div className="field">
              <span className="field-label">Status</span>
              <label className="settings-check-row settings-check-row-box">
                <input type="checkbox" className="checkbox" checked={form.enabled} onChange={(e) => setForm({ ...form, enabled: e.target.checked })} />
                <span>
                  <strong>Filter is active</strong>
                  <small>Paused filters stay saved but do not run.</small>
                </span>
              </label>
            </div>
          </div>

          <div className="settings-subsection">
            <h4 className="settings-subsection-title">When a message arrives</h4>
            <div className="settings-filter-builder">
              <div className="field">
                <label className="field-label" htmlFor="filter-field">
                  Match
                </label>
                <select
                  id="filter-field"
                  className="select"
                  value={form.match_field}
                  onChange={(e) => setForm({ ...form, match_field: e.target.value as FilterField })}
                >
                  {(Object.keys(FIELD_LABELS) as FilterField[]).map((field) => (
                    <option key={field} value={field}>
                      {FIELD_LABELS[field]}
                    </option>
                  ))}
                </select>
              </div>
              <div className="field">
                <label className="field-label" htmlFor="filter-operator">
                  Condition
                </label>
                <select
                  id="filter-operator"
                  className="select"
                  value={hasAttach ? 'contains' : form.operator}
                  disabled={hasAttach}
                  onChange={(e) => setForm({ ...form, operator: e.target.value as FilterOperator })}
                >
                  {hasAttach ? (
                    <option value="contains">Has an attachment</option>
                  ) : (
                    (Object.keys(OPERATOR_LABELS) as FilterOperator[]).map((op) => (
                      <option key={op} value={op}>
                        {op === 'contains' ? 'Contains' : op === 'equals' ? 'Is exactly' : 'Does not contain'}
                      </option>
                    ))
                  )}
                </select>
              </div>
              <div className="field settings-filter-value-field">
                <label className="field-label" htmlFor="filter-value">
                  Value
                </label>
                <input
                  id="filter-value"
                  className="input"
                  placeholder={hasAttach ? 'Any attachment' : form.match_field === 'from' || form.match_field === 'to' ? 'name@example.com or domain' : 'Words to match'}
                  value={hasAttach ? '' : form.value}
                  disabled={hasAttach}
                  onChange={(e) => setForm({ ...form, value: e.target.value })}
                />
              </div>
            </div>
            {hasAttach && <p className="field-hint">This condition matches any incoming message that includes at least one attachment.</p>}
          </div>

          <div className="settings-subsection">
            <h4 className="settings-subsection-title">Do these actions</h4>
            <div className="settings-action-grid">
              {[
                { key: 'archive' as const, label: 'Skip the Inbox', hint: 'Archive it', icon: Archive, checked: form.archive },
                { key: 'mark_read' as const, label: 'Mark as read', hint: 'No unread badge', icon: Eye, checked: form.mark_read },
                { key: 'star' as const, label: 'Star it', hint: 'Add a star', icon: Star, checked: form.star },
                { key: 'important' as const, label: 'Mark as important', hint: 'Show important marker', icon: Sparkles, checked: form.important },
                { key: 'trash' as const, label: 'Delete it', hint: 'Move to Trash', icon: Trash2, checked: form.trash },
                { key: 'spam' as const, label: 'Mark as spam', hint: 'Move to Spam', icon: ShieldAlert, checked: form.spam },
              ].map((item) => (
                <label key={item.key} className={cx('settings-action-option', item.checked && 'is-checked')}>
                  <input
                    type="checkbox"
                    className="checkbox"
                    checked={item.checked}
                    onChange={(e) => setForm({ ...form, [item.key]: e.target.checked })}
                  />
                  <item.icon size={17} />
                  <span>
                    <strong>{item.label}</strong>
                    <small>{item.hint}</small>
                  </span>
                </label>
              ))}
            </div>

            <div className="field settings-filter-extra">
              <span className="field-label">Apply label</span>
              {labels.length === 0 ? (
                <p className="field-hint">You have no labels yet. Create labels from the mailbox sidebar, then edit this filter to apply them.</p>
              ) : (
                <div className="settings-label-picks">
                  {labels.map((label) => {
                    const checked = form.label_ids.includes(label.id);
                    return (
                      <label key={label.id} className={cx('settings-label-pick', checked && 'is-checked')}>
                        <input type="checkbox" className="checkbox" checked={checked} onChange={() => toggleLabel(label.id)} />
                        <span className="settings-label-dot" style={{ background: label.color || 'var(--accent)' }} aria-hidden="true" />
                        <span>{label.name}</span>
                      </label>
                    );
                  })}
                </div>
              )}
            </div>

            <div className="field">
              <label className="field-label" htmlFor="filter-forward">
                Also forward to <span className="settings-optional">(optional)</span>
              </label>
              <input
                id="filter-forward"
                type="email"
                className="input"
                placeholder="name@example.com"
                value={form.forward}
                onChange={(e) => setForm({ ...form, forward: e.target.value })}
              />
              <span className="field-hint">A copy will be sent to this address when the filter matches.</span>
            </div>
          </div>
        </div>
      </Modal>

      <ConfirmDialog
        open={!!deleteTarget}
        title="Delete filter?"
        message={`“${deleteTarget?.name || (deleteTarget ? describeFilter(deleteTarget, labels).condition : '')}” will stop running and be removed. Messages already sorted by it will not change.`}
        confirmLabel="Delete filter"
        busy={deleting}
        onCancel={() => setDeleteTarget(null)}
        onConfirm={deleteFilter}
      />
    </div>
  );
}

// ---------------------------------------------------------------------------
// 6. Blocked senders
// ---------------------------------------------------------------------------

function BlockedSendersSection({ data, onReload, toast }: { data: UserSettingsResponse; onReload: () => Promise<void>; toast: ToastApi }) {
  const [email, setEmail] = useState('');
  const [adding, setAdding] = useState(false);
  const [removingId, setRemovingId] = useState<string | null>(null);

  async function addSender() {
    const value = email.trim().toLowerCase();
    if (!value) {
      toast.error('Enter an email address to block.');
      return;
    }
    if (!EMAIL_RE.test(value)) {
      toast.error('Enter a valid email address.');
      return;
    }
    setAdding(true);
    try {
      await api('/api/settings/blocked-senders', { method: 'POST', body: { email: value } });
      setEmail('');
      await onReload();
      toast.success(`${value} is now blocked.`);
    } catch (err) {
      toast.error(errorMessage(err));
    } finally {
      setAdding(false);
    }
  }

  async function removeSender(id: string, address: string) {
    setRemovingId(id);
    try {
      await api(`/api/settings/blocked-senders/${id}`, { method: 'DELETE' });
      await onReload();
      toast.success(`${address} was unblocked.`);
    } catch (err) {
      toast.error(errorMessage(err));
    } finally {
      setRemovingId(null);
    }
  }

  return (
    <div className="settings-section">
      <SectionHeading icon={Ban} title="Blocked senders" subtitle="Messages from blocked addresses are sent to Spam. You can unblock a sender at any time." />

      <div className="settings-card">
        <h3 className="settings-card-title">Block a new sender</h3>
        <p className="settings-help settings-card-intro">Enter the full email address you want to block.</p>
        <div className="settings-inline-form">
          <input
            className="input"
            type="email"
            placeholder="name@example.com"
            aria-label="Email address to block"
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault();
                void addSender();
              }
            }}
          />
          <button type="button" className="btn btn-primary" onClick={addSender} disabled={adding || !email.trim()}>
            {adding ? <RefreshCw size={16} className="settings-spin" /> : <Ban size={16} />}
            {adding ? 'Blocking…' : 'Block'}
          </button>
        </div>
      </div>

      <div className="settings-card">
        <div className="settings-card-head-row">
          <div>
            <h3 className="settings-card-title">Blocked addresses</h3>
            <p className="settings-help">{pluralize(data.blocked_senders.length, 'address')} blocked.</p>
          </div>
        </div>
        {data.blocked_senders.length === 0 ? (
          <div className="settings-empty-inline">
            <span className="settings-empty-icon">
              <ShieldCheck size={24} />
            </span>
            <div>
              <strong>No blocked senders</strong>
              <p>When you block someone, their address appears here.</p>
            </div>
          </div>
        ) : (
          <ul className="settings-blocked-list">
            {data.blocked_senders.map((sender) => (
              <li key={sender.id} className="settings-blocked-item">
                <Avatar name={sender.email} email={sender.email} size={34} />
                <div className="grow">
                  <div className="settings-blocked-email">{sender.email}</div>
                  <div className="settings-blocked-meta">Blocked {formatDateTimeShort(sender.created_at)}</div>
                </div>
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  onClick={() => removeSender(sender.id, sender.email)}
                  disabled={removingId === sender.id}
                >
                  {removingId === sender.id ? 'Unblocking…' : 'Unblock'}
                </button>
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// 7. Appearance
// ---------------------------------------------------------------------------

type AppearanceDraft = Pick<UserPreferences, 'theme' | 'accent' | 'background' | 'density' | 'right_sidebar_apps'>;

function appearanceFromPrefs(prefs: UserPreferences): AppearanceDraft {
  return {
    theme: prefs.theme,
    accent: prefs.accent,
    background: prefs.background,
    density: prefs.density,
    right_sidebar_apps: [...prefs.right_sidebar_apps],
  };
}

function AppearanceSection({
  preferences,
  onSavePrefs,
  toast,
}: {
  preferences: UserPreferences;
  onSavePrefs: (patch: Partial<UserPreferences>) => Promise<UserPreferences>;
  toast: ToastApi;
}) {
  const savedRef = useRef<AppearanceDraft>(appearanceFromPrefs(preferences));
  savedRef.current = appearanceFromPrefs(preferences);
  const [draft, setDraft] = useState<AppearanceDraft>(() => appearanceFromPrefs(preferences));
  const [saving, setSaving] = useState(false);

  // Preview changes live; when leaving the section, restore the saved appearance.
  useEffect(() => {
    applyPreferences(draft);
  }, [draft]);
  useEffect(() => {
    return () => {
      applyPreferences(savedRef.current);
    };
  }, []);

  const saved = appearanceFromPrefs(preferences);
  const dirty =
    draft.theme !== saved.theme ||
    draft.accent !== saved.accent ||
    draft.background !== saved.background ||
    draft.density !== saved.density ||
    JSON.stringify(draft.right_sidebar_apps) !== JSON.stringify(saved.right_sidebar_apps);

  function toggleApp(id: RightApp) {
    const set = new Set(draft.right_sidebar_apps);
    if (set.has(id)) set.delete(id);
    else set.add(id);
    const ordered = RIGHT_APP_META.filter((a) => set.has(a.id)).map((a) => a.id);
    setDraft({ ...draft, right_sidebar_apps: ordered });
  }

  function resetToDefaults() {
    setDraft({
      theme: DEFAULT_PREFERENCES.theme,
      accent: DEFAULT_PREFERENCES.accent,
      background: DEFAULT_PREFERENCES.background,
      density: DEFAULT_PREFERENCES.density,
      right_sidebar_apps: [...DEFAULT_PREFERENCES.right_sidebar_apps],
    });
    toast.info('Defaults restored in the preview. Select Save to keep them.');
  }

  async function saveAppearance() {
    setSaving(true);
    try {
      const normalized = await onSavePrefs(draft);
      setDraft(appearanceFromPrefs(normalized));
      toast.success('Appearance saved.');
    } catch (err) {
      toast.error(errorMessage(err));
    } finally {
      setSaving(false);
    }
  }

  const themeOptions: { id: UserPreferences['theme']; label: string; icon: IconType }[] = [
    { id: 'light', label: 'Light', icon: Sun },
    { id: 'dark', label: 'Dark', icon: Moon },
    { id: 'system', label: 'System', icon: Monitor },
  ];

  return (
    <div className="settings-section">
      <SectionHeading icon={Palette} title="Appearance" subtitle="Make AeroMail feel like yours. Changes preview live on this page and are saved when you choose Save." />

      <div className="settings-live-banner">
        <span className="settings-live-dot" aria-hidden="true" />
        <div>
          <strong>Live preview is active</strong>
          <p>Your draft theme, accent, background, and density are applied to this page now. Leaving without saving restores your current look.</p>
        </div>
      </div>

      <div className="settings-card">
        <h3 className="settings-card-title">Theme</h3>
        <p className="settings-help settings-card-intro">Pick a light or dark interface, or match your device setting.</p>
        <div className="settings-theme-grid" role="group" aria-label="Theme">
          {themeOptions.map((opt) => {
            const active = draft.theme === opt.id;
            return (
              <button
                key={opt.id}
                type="button"
                className={cx('settings-theme-card', active && 'is-active')}
                aria-pressed={active}
                onClick={() => setDraft({ ...draft, theme: opt.id })}
              >
                <span className={`settings-theme-preview settings-theme-preview-${opt.id}`} aria-hidden="true">
                  <span className="stp-top" />
                  <span className="stp-body">
                    <span className="stp-side" />
                    <span className="stp-main">
                      <i />
                      <i />
                      <i />
                    </span>
                  </span>
                </span>
                <span className="settings-choice-label">
                  <span className="row" style={{ gap: 6 }}>
                    <opt.icon size={16} /> {opt.label}
                  </span>
                  {active && <Check size={17} />}
                </span>
              </button>
            );
          })}
        </div>
      </div>

      <div className="settings-card">
        <h3 className="settings-card-title">Accent colour</h3>
        <p className="settings-help settings-card-intro">Used for buttons, active folders, links, and focus rings.</p>
        <div className="settings-accent-grid" role="group" aria-label="Accent colour">
          {ACCENT_COLORS.map((color) => {
            const active = draft.accent === color.id;
            return (
              <button
                key={color.id}
                type="button"
                className={cx('settings-accent-swatch', active && 'is-active')}
                aria-pressed={active}
                aria-label={color.label}
                title={color.label}
                onClick={() => setDraft({ ...draft, accent: color.id })}
              >
                <span className="settings-accent-dot" style={{ background: color.value }}>
                  {active && <Check size={18} color="#fff" />}
                </span>
                <span>{color.label}</span>
              </button>
            );
          })}
        </div>
      </div>

      <div className="settings-card">
        <h3 className="settings-card-title">Background theme</h3>
        <p className="settings-help settings-card-intro">Sets the soft background behind your sidebar and panels.</p>
        <div className="settings-bg-grid" role="group" aria-label="Background theme">
          {BACKGROUND_THEMES.map((bg) => {
            const active = draft.background === bg.id;
            return (
              <button
                key={bg.id}
                type="button"
                className={cx('settings-bg-card', active && 'is-active')}
                aria-pressed={active}
                onClick={() => setDraft({ ...draft, background: bg.id })}
              >
                <span className="settings-bg-swatch" style={{ background: `linear-gradient(135deg, ${bg.light} 0 50%, ${bg.dark} 50% 100%)` }}>
                  {active && (
                    <span className="settings-bg-check">
                      <Check size={15} />
                    </span>
                  )}
                </span>
                <span className="settings-bg-label">{bg.label}</span>
              </button>
            );
          })}
        </div>
      </div>

      <div className="settings-card">
        <h3 className="settings-card-title">Display density</h3>
        <p className="settings-help settings-card-intro">Control how tightly emails are packed in your list.</p>
        <div className="settings-density-grid" role="group" aria-label="Display density">
          {[
            { id: 'default' as const, label: 'Default', hint: 'Standard Gmail-like rows' },
            { id: 'compact' as const, label: 'Compact', hint: 'See more at a glance' },
            { id: 'comfortable' as const, label: 'Comfortable', hint: 'More space per row' },
          ].map((opt) => (
            <button
              key={opt.id}
              type="button"
              className={cx('settings-density-card', draft.density === opt.id && 'is-active')}
              aria-pressed={draft.density === opt.id}
              onClick={() => setDraft({ ...draft, density: opt.id })}
            >
              <span className={`settings-density-preview settings-density-preview-${opt.id}`} aria-hidden="true">
                <i />
                <i />
                <i />
              </span>
              <span className="settings-choice-label">
                {opt.label}
                {draft.density === opt.id && <Check size={16} />}
              </span>
              <small>{opt.hint}</small>
            </button>
          ))}
        </div>
      </div>

      <div className="settings-card">
        <h3 className="settings-card-title">Side panel apps</h3>
        <p className="settings-help settings-card-intro">Choose which shortcuts appear in the right sidebar of your mailbox.</p>
        <div className="settings-app-list">
          {RIGHT_APP_META.map((app) => {
            const enabled = draft.right_sidebar_apps.includes(app.id);
            return (
              <label key={app.id} className="settings-toggle-row">
                <span className="settings-toggle-text">
                  <strong>{app.label}</strong>
                  <small>{app.description}</small>
                </span>
                <span className="switch">
                  <input type="checkbox" checked={enabled} onChange={() => toggleApp(app.id)} aria-label={`Show ${app.label} in side panel`} />
                  <span className="switch-track" />
                </span>
              </label>
            );
          })}
        </div>
        <SaveBar
          dirty={dirty}
          saving={saving}
          onSave={saveAppearance}
          onDiscard={() => setDraft(appearanceFromPrefs(preferences))}
          label="Save appearance"
        />
        <div className="settings-appearance-extra">
          <button type="button" className="btn btn-ghost btn-sm" onClick={resetToDefaults} disabled={saving}>
            <RotateCcw size={15} /> Reset to defaults
          </button>
        </div>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// 8. Notifications
// ---------------------------------------------------------------------------

function NotificationsSection({ preferences, onSavePrefs, toast }: { preferences: UserPreferences; onSavePrefs: (patch: Partial<UserPreferences>) => Promise<UserPreferences>; toast: ToastApi }) {
  const [draft, setDraft] = useState({ ...preferences.notifications });
  const [saving, setSaving] = useState(false);
  const [permission, setPermission] = useState<NotificationPermission | 'unsupported'>(() =>
    typeof Notification === 'undefined' ? 'unsupported' : Notification.permission,
  );

  useEffect(() => {
    setDraft({ ...preferences.notifications });
  }, [preferences.notifications.desktop, preferences.notifications.new_mail]);

  const dirty = draft.desktop !== preferences.notifications.desktop || draft.new_mail !== preferences.notifications.new_mail;

  async function requestPermission() {
    if (typeof Notification === 'undefined') {
      toast.error('This browser does not support desktop notifications.');
      return;
    }
    try {
      const result = await Notification.requestPermission();
      setPermission(result);
      if (result === 'granted') toast.success('Desktop notifications are allowed in this browser.');
      else if (result === 'denied') toast.info('Notifications are blocked in your browser settings.');
      else toast.info('Notification permission was not granted.');
    } catch (err) {
      toast.error(errorMessage(err, 'Could not request notification permission.'));
    }
  }

  function sendTest() {
    if (typeof Notification === 'undefined') return;
    try {
      new Notification('AeroMail', { body: 'Desktop notifications are working for this device.' });
    } catch (err) {
      toast.error(errorMessage(err, 'Could not show a test notification.'));
    }
  }

  async function save() {
    setSaving(true);
    try {
      await onSavePrefs({ notifications: { desktop: draft.desktop, new_mail: draft.new_mail } });
      toast.success('Notification preferences saved.');
    } catch (err) {
      toast.error(errorMessage(err));
    } finally {
      setSaving(false);
    }
  }

  const permissionLabel =
    permission === 'granted'
      ? 'Allowed in this browser'
      : permission === 'denied'
        ? 'Blocked in browser settings'
        : permission === 'unsupported'
          ? 'Not supported by this browser'
          : 'Not requested yet';

  return (
    <div className="settings-section">
      <SectionHeading icon={Bell} title="Notifications" subtitle="Choose when AeroMail should alert you about new mail and account activity." />

      <div className="settings-card">
        <div className="settings-card-head-row">
          <div className="settings-card-head-title">
            <span className="settings-mini-icon">
              <Bell size={18} />
            </span>
            <div>
              <h3 className="settings-card-title">Desktop notifications</h3>
              <p className="settings-help">Browser permission: {permissionLabel}.</p>
            </div>
          </div>
          <span className={cx('badge', permission === 'granted' ? 'badge-success' : permission === 'denied' ? 'badge-danger' : 'badge-neutral')}>{permissionLabel}</span>
        </div>
        <div className="settings-inline-actions">
          <button type="button" className="btn btn-secondary btn-sm" onClick={requestPermission} disabled={permission === 'unsupported' || permission === 'denied'}>
            <Bell size={15} /> {permission === 'granted' ? 'Permission granted' : 'Allow notifications in this browser'}
          </button>
          {permission === 'granted' && (
            <button type="button" className="btn btn-ghost btn-sm" onClick={sendTest}>
              Send test notification
            </button>
          )}
        </div>
        {permission === 'denied' && (
          <p className="field-hint settings-inline-hint">Notifications are blocked by your browser. Allow them for this site in your browser&apos;s site settings, then reload this page.</p>
        )}
        {preferences.notifications.desktop && permission !== 'granted' && permission !== 'unsupported' && (
          <p className="field-hint settings-inline-hint">Desktop alerts are turned on in AeroMail, but your browser has not allowed them yet.</p>
        )}
      </div>

      <div className="settings-card">
        <h3 className="settings-card-title">Email notifications</h3>
        <p className="settings-help settings-card-intro">These preferences apply to alerts shown in AeroMail.</p>
        <div className="settings-toggle-list">
          <label className="settings-toggle-row">
            <span className="settings-toggle-text">
              <strong>Desktop alerts</strong>
              <small>Show browser notifications when new messages arrive.</small>
            </span>
            <span className="switch">
              <input type="checkbox" checked={draft.desktop} onChange={(e) => setDraft({ ...draft, desktop: e.target.checked })} aria-label="Desktop alerts" />
              <span className="switch-track" />
            </span>
          </label>
          <label className="settings-toggle-row">
            <span className="settings-toggle-text">
              <strong>New mail notifications</strong>
              <small>Show an in-app alert for new messages in your inbox.</small>
            </span>
            <span className="switch">
              <input type="checkbox" checked={draft.new_mail} onChange={(e) => setDraft({ ...draft, new_mail: e.target.checked })} aria-label="New mail notifications" />
              <span className="switch-track" />
            </span>
          </label>
        </div>
        <SaveBar dirty={dirty} saving={saving} onSave={save} onDiscard={() => setDraft({ ...preferences.notifications })} label="Save notifications" />
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// 9. Language
// ---------------------------------------------------------------------------

function LanguageSection({
  preferences,
  onReload,
  toast,
}: {
  preferences: UserPreferences;
  onReload: () => Promise<void>;
  toast: ToastApi;
}) {
  const { user } = useAuth();
  const [language, setLanguage] = useState(preferences.language || user?.language || 'en');
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    setLanguage(preferences.language || user?.language || 'en');
  }, [preferences.language, user?.language]);

  const dirty = language !== (preferences.language || user?.language || 'en');

  async function saveLanguage() {
    setSaving(true);
    try {
      await api('/api/me', { method: 'PATCH', body: { language, preferences: { ...preferences, language } } });
      await onReload();
      toast.success('Language preference saved.');
    } catch (err) {
      toast.error(errorMessage(err));
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="settings-section">
      <SectionHeading icon={Languages} title="Language" subtitle="Choose the language you prefer for AeroMail. Your choice is saved to your account." />

      <div className="settings-card">
        <h3 className="settings-card-title">Display language</h3>
        <p className="settings-help settings-card-intro">Select your preferred language from the list.</p>
        <div className="settings-form-grid">
          <div className="field">
            <label className="field-label" htmlFor="language-select">
              Language
            </label>
            <select id="language-select" className="select" value={language} onChange={(e) => setLanguage(e.target.value)}>
              {LANGUAGE_OPTIONS.map((lang) => (
                <option key={lang.id} value={lang.id}>
                  {lang.label}
                </option>
              ))}
            </select>
            <span className="field-hint">Date and time formats follow your browser and time zone settings.</span>
          </div>
          <div className="field">
            <span className="field-label">Current preference</span>
            <div className="settings-readonly-box">
              <Globe size={16} />
              <span>{LANGUAGE_OPTIONS.find((l) => l.id === (preferences.language || user?.language || 'en'))?.label || 'English'}</span>
            </div>
            <span className="field-hint">This preference is stored now. Translated interface text is being prepared; AeroMail currently displays its controls in English.</span>
          </div>
        </div>
        <div className="settings-info-box">
          <Globe size={17} />
          <p>
            <strong>About language support.</strong> Email content is always shown in the language it was sent in. Right-to-left layouts and translated labels will follow as interface language packs become available.
          </p>
        </div>
        <SaveBar dirty={dirty} saving={saving} onSave={saveLanguage} onDiscard={() => setLanguage(preferences.language || user?.language || 'en')} label="Save language" />
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// 10. Storage
// ---------------------------------------------------------------------------

function StorageSection({ storage, user }: { storage: StorageInfo; user: AuthUser }) {
  const used = storage?.used_bytes || 0;
  const quota = storage?.quota_bytes ?? user.storage_quota_mb * 1024 * 1024;
  const unlimited = quota <= 0;
  const percent = unlimited ? 0 : (storage?.percent ?? formatStoragePercent(used, quota));
  const barWidth = Math.min(100, Math.max(0, percent));
  const nearLimit = !unlimited && percent >= 90;
  const remaining = Math.max(0, quota - used);

  return (
    <div className="settings-section">
      <SectionHeading icon={HardDrive} title="Storage" subtitle="See how much space your mailbox and attachments use." />

      <div className="settings-card">
        <div className="settings-storage-head">
          <div>
            <h3 className="settings-card-title">Storage usage</h3>
            <p className="settings-help">
              {unlimited
                ? `${formatBytes(used)} used · Unlimited storage`
                : `${formatBytes(used)} of ${formatBytes(quota)} used (${percent}%).`}
            </p>
          </div>
          <span className={cx('badge', nearLimit ? 'badge-danger' : percent > 75 ? 'badge-warn' : 'badge-success')}>
            {unlimited ? 'Unlimited storage' : nearLimit ? 'Almost full' : percent > 75 ? 'Getting full' : 'Plenty of space'}
          </span>
        </div>

        <div
          className="settings-storage-bar"
          role="progressbar"
          aria-label="Storage used"
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={percent}
        >
          <span className={cx('settings-storage-fill', nearLimit && 'is-danger', percent > 75 && !nearLimit && 'is-warn')} style={{ width: `${barWidth}%` }} />
        </div>

        <div className="settings-storage-stats">
          <div className="settings-storage-stat">
            <span className="settings-storage-stat-icon">
              <HardDrive size={18} />
            </span>
            <div>
              <div className="settings-storage-stat-label">Used</div>
              <div className="settings-storage-stat-value">{formatBytes(used)}</div>
            </div>
          </div>
          <div className="settings-storage-stat">
            <span className="settings-storage-stat-icon">
              <ImageIcon size={18} />
            </span>
            <div>
              <div className="settings-storage-stat-label">Attachments</div>
              <div className="settings-storage-stat-value">{pluralize(storage?.attachment_count || 0, 'file')}</div>
            </div>
          </div>
          <div className="settings-storage-stat">
            <span className="settings-storage-stat-icon">
              <Sparkles size={18} />
            </span>
            <div>
              <div className="settings-storage-stat-label">Available</div>
              <div className="settings-storage-stat-value">{unlimited ? 'Unlimited' : formatBytes(remaining)}</div>
            </div>
          </div>
          <div className="settings-storage-stat">
            <span className="settings-storage-stat-icon">
              <ShieldCheck size={18} />
            </span>
            <div>
              <div className="settings-storage-stat-label">Quota</div>
              <div className="settings-storage-stat-value">{unlimited ? 'Unlimited' : formatBytes(quota)}</div>
            </div>
          </div>
        </div>

        {nearLimit && (
          <div className="settings-alert settings-alert-warn" role="status">
            <AlertTriangle size={19} />
            <div>
              <strong>Your storage is almost full.</strong>
              <p>Delete large messages with attachments or empty your Trash. Ask an administrator if you need a larger quota.</p>
            </div>
          </div>
        )}

        <div className="settings-info-box">
          <FileText size={17} />
          <p>
            <strong>How storage works.</strong> AeroMail counts attachments in your mailbox, including sent messages and files in Trash.{' '}
            {unlimited
              ? 'Your storage quota is unlimited.'
              : `Your quota is ${user.storage_quota_mb.toLocaleString()} MB and is managed by a platform administrator. Contact your administrator to request more space.`}
          </p>
        </div>
      </div>

      <div className="settings-card settings-storage-tips">
        <h3 className="settings-card-title">Ways to free up space</h3>
        <ul className="settings-tip-list">
          <li>
            <span className="settings-tip-check">
              <Check size={15} />
            </span>
            Empty Trash and Spam after checking for messages you still need.
          </li>
          <li>
            <span className="settings-tip-check">
              <Check size={15} />
            </span>
            Remove large attachments from drafts you no longer plan to send.
          </li>
          <li>
            <span className="settings-tip-check">
              <Check size={15} />
            </span>
            Download important files to your device, then delete the original message.
          </li>
        </ul>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Settings shell
// ---------------------------------------------------------------------------

export default function Settings() {
  const navigate = useNavigate();
  const { user, loading: authLoading, refresh } = useAuth();
  const toast = useToast();
  const userId = user?.id;

  const initialSection = (() => {
    if (typeof window === 'undefined') return 'profile' as SectionId;
    const hash = window.location.hash.replace(/^#/, '') as SectionId;
    return SECTIONS.some((s) => s.id === hash) ? hash : 'profile';
  })();

  const [section, setSection] = useState<SectionId>(initialSection);
  const [data, setData] = useState<UserSettingsResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState('');

  const loadSettings = useCallback(
    async (silent = false) => {
      if (!silent) setLoading(true);
      try {
        const res = await api<UserSettingsResponse>('/api/settings');
        setData(res);
        setLoadError('');
      } catch (err) {
        if (!silent) setLoadError(errorMessage(err, 'Could not load your settings.'));
        else toast.error(errorMessage(err));
      } finally {
        if (!silent) setLoading(false);
      }
    },
    [toast],
  );

  useEffect(() => {
    if (userId) void loadSettings();
  }, [userId, loadSettings]);

  const reload = useCallback(async () => {
    try {
      const res = await api<UserSettingsResponse>('/api/settings');
      setData(res);
      setLoadError('');
      await refresh();
    } catch (err) {
      toast.error(errorMessage(err));
    }
  }, [refresh, toast]);

  const savePreferences = useCallback(
    async (patch: Partial<UserPreferences>) => {
      const res = await api<{ preferences: UserPreferences }>('/api/settings/preferences', { method: 'PATCH', body: patch });
      setData((prev) => (prev ? { ...prev, preferences: res.preferences } : prev));
      await refresh();
      return res.preferences;
    },
    [refresh],
  );

  const goToSection = (id: SectionId) => {
    setSection(id);
    if (typeof window !== 'undefined' && window.history?.replaceState) {
      window.history.replaceState(null, '', `${window.location.pathname}${window.location.search}#${id}`);
    }
    window.scrollTo({ top: 0, behavior: 'auto' });
  };

  if (authLoading) {
    return (
      <div className="settings-page settings-center">
        <Spinner size={28} />
      </div>
    );
  }
  if (!user) {
    return <Navigate to="/login" replace state={{ from: '/settings' }} />;
  }

  const navBadge = (id: SectionId): string | number | null => {
    if (!data) return null;
    if (id === 'signatures' && data.signatures.length > 0) return data.signatures.length;
    if (id === 'filters' && data.filters.length > 0) return data.filters.length;
    if (id === 'blocked' && data.blocked_senders.length > 0) return data.blocked_senders.length;
    return null;
  };

  return (
    <div className="settings-page">
      <header className="settings-topbar">
        <button type="button" className="icon-btn settings-back" onClick={() => navigate('/')} aria-label="Back to Mail" title="Back to Mail">
          <ArrowLeft size={22} />
        </button>
        <div className="settings-topbar-title">
          <span className="settings-topbar-mark" aria-hidden="true">
            <Mail size={19} />
          </span>
          <div>
            <h1>Settings</h1>
            <p>AeroMail account and mailbox preferences</p>
          </div>
        </div>
        <div className="settings-topbar-right">
          <span className="settings-user-chip">
            <Avatar name={user.display_name} email={user.email} src={user.avatar_url} size={28} />
            <span className="settings-user-chip-text">
              <strong>{user.display_name}</strong>
              <small>{user.email}</small>
            </span>
          </span>
          <button type="button" className="btn btn-secondary btn-sm settings-back-mail" onClick={() => navigate('/')}>
            Back to Mail
          </button>
        </div>
      </header>

      <div className="settings-layout">
        <aside className="settings-nav" aria-label="Settings sections">
          <div className="settings-nav-inner">
            {SECTIONS.map((item) => {
              const Icon = item.icon;
              const active = section === item.id;
              const badge = navBadge(item.id);
              return (
                <button
                  key={item.id}
                  type="button"
                  className={cx('settings-nav-item', active && 'is-active')}
                  aria-current={active ? 'page' : undefined}
                  onClick={() => goToSection(item.id)}
                >
                  <Icon size={18} />
                  <span className="settings-nav-label">{item.label}</span>
                  {badge !== null && <span className="settings-nav-count">{badge}</span>}
                  <ChevronRight size={15} className="settings-nav-chevron" aria-hidden="true" />
                </button>
              );
            })}
          </div>
          <div className="settings-nav-foot">
            <ShieldCheck size={15} />
            <span>Your changes are saved to your account only.</span>
          </div>
        </aside>

        <main className="settings-main" id="settings-main">
          {user.must_change_password && (
            <div className="settings-alert settings-alert-warn settings-must-change" role="alert">
              <AlertTriangle size={19} />
              <div className="grow">
                <strong>Password change required</strong>
                <p>An administrator reset your password. Choose a new password before you continue.</p>
              </div>
              {section !== 'security' && (
                <button type="button" className="btn btn-secondary btn-sm" onClick={() => goToSection('security')}>
                  Change password
                </button>
              )}
            </div>
          )}

          {loading && !data ? (
            <div className="settings-state">
              <Spinner size={30} />
              <p>Loading your settings…</p>
            </div>
          ) : loadError && !data ? (
            <div className="settings-state">
              <span className="settings-empty-icon">
                <AlertTriangle size={26} />
              </span>
              <h2>We couldn&apos;t load your settings</h2>
              <p>{loadError}</p>
              <button type="button" className="btn btn-primary" onClick={() => loadSettings()}>
                <RefreshCw size={16} /> Try again
              </button>
            </div>
          ) : data ? (
            <>
              {section === 'profile' && <ProfileSection user={user} refresh={refresh} toast={toast} />}
              {section === 'security' && <SecuritySection user={user} refresh={refresh} toast={toast} />}
              {section === 'signatures' && <SignaturesSection user={user} signatures={data.signatures} onReload={reload} toast={toast} />}
              {section === 'inbox' && <InboxSection preferences={data.preferences} onSavePrefs={savePreferences} toast={toast} />}
              {section === 'filters' && <FiltersSection data={data} onReload={reload} toast={toast} />}
              {section === 'blocked' && <BlockedSendersSection data={data} onReload={reload} toast={toast} />}
              {section === 'appearance' && <AppearanceSection preferences={data.preferences} onSavePrefs={savePreferences} toast={toast} />}
              {section === 'notifications' && <NotificationsSection preferences={data.preferences} onSavePrefs={savePreferences} toast={toast} />}
              {section === 'language' && <LanguageSection preferences={data.preferences} onReload={reload} toast={toast} />}
              {section === 'storage' && <StorageSection storage={data.storage} user={user} />}
            </>
          ) : null}
        </main>
      </div>
    </div>
  );
}

