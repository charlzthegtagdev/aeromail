import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { Link } from 'react-router-dom';
import {
  Check,
  ChevronLeft,
  ChevronRight,
  CircleAlert,
  Copy,
  Inbox,
  LoaderCircle,
  RefreshCw,
  ShieldAlert,
  TriangleAlert,
} from 'lucide-react';
import { api } from '../lib/api';
import { useToast } from '../lib/toast';
import { Modal } from '../components/Modal';
import { cx } from '../lib/format';
import type { RoleId } from '../../shared/types';

export function errorMessage(err: unknown): string {
  if (err && typeof err === 'object' && 'message' in err && typeof (err as { message?: unknown }).message === 'string') {
    return (err as { message: string }).message;
  }
  return 'Something went wrong. Please try again.';
}

export interface AdminDataState<T> {
  data: T | null;
  loading: boolean;
  error: string | null;
  reload: () => void;
  setData: (next: T | null) => void;
}

/** Small fetch hook for admin pages. Keeps stale data on manual reloads; clears on URL change. */
export function useAdminData<T>(url: string | null): AdminDataState<T> {
  const [data, setData] = useState<T | null>(null);
  const [loading, setLoading] = useState<boolean>(Boolean(url));
  const [error, setError] = useState<string | null>(null);
  const [tick, setTick] = useState(0);
  const lastUrl = useRef<string | null>(null);

  useEffect(() => {
    let active = true;
    if (!url) {
      lastUrl.current = null;
      setData(null);
      setError(null);
      setLoading(false);
      return () => {
        active = false;
      };
    }
    if (lastUrl.current !== url) {
      lastUrl.current = url;
      setData(null);
    }
    setLoading(true);
    setError(null);
    api<T>(url)
      .then((res) => {
        if (active) setData(res);
      })
      .catch((err) => {
        if (active) setError(errorMessage(err));
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [url, tick]);

  const reload = useCallback(() => setTick((t) => t + 1), []);
  return { data, loading, error, reload, setData };
}

export function useDebouncedValue<T>(value: T, delayMs = 300): T {
  const [debounced, setDebounced] = useState(value);
  useEffect(() => {
    const id = window.setTimeout(() => setDebounced(value), delayMs);
    return () => window.clearTimeout(id);
  }, [value, delayMs]);
  return debounced;
}

export function formatInt(value: number | null | undefined): string {
  if (!Number.isFinite(Number(value))) return '0';
  return new Intl.NumberFormat('en-US').format(Number(value));
}

export function formatPercent(ratio: number | null | undefined, digits = 1): string {
  const n = Number(ratio);
  if (!Number.isFinite(n)) return '0%';
  return `${(n * 100).toFixed(digits)}%`;
}

const ACTION_LABELS: Record<string, string> = {
  'auth.login': 'Signed in',
  'auth.login_failed': 'Failed sign-in attempt',
  'auth.register': 'Registered account',
  'user.password_change': 'Changed password',
  'user.2fa_enable': 'Enabled two-factor authentication',
  'user.2fa_disable': 'Disabled two-factor authentication',
  'admin.user.create': 'Created user',
  'admin.user.update': 'Updated user',
  'admin.user.delete': 'Deleted user',
  'admin.user.suspend': 'Suspended user',
  'admin.user.reactivate': 'Reactivated user',
  'admin.user.reset_password': 'Reset user password',
  'admin.user.role_change': 'Changed user role',
  'admin.user.domain_change': 'Changed account domain',
  'admin.domain.create': 'Added domain',
  'admin.domain.cloudflare_setup': 'Ran Cloudflare domain setup',
  'admin.cloudflare.connect': 'Connected Cloudflare API token',
  'admin.cloudflare.check': 'Checked Cloudflare API token',
  'admin.cloudflare.disconnect': 'Disconnected Cloudflare API token',
  'admin.domain.update': 'Updated domain policy',
  'admin.domain.verify': 'Verified domain DNS',
  'admin.domain.delete': 'Deleted domain',
  'admin.domain.dkim_rotate': 'Rotated DKIM keys',
  'admin.queue.retry': 'Retried failed delivery',
  'admin.settings.update': 'Updated system settings',
  'admin.role.update': 'Updated role permissions',
  'admin.email.content_access': 'Accessed message content (audited)',
};

export function humanizeAction(action: string): string {
  if (ACTION_LABELS[action]) return ACTION_LABELS[action];
  const text = String(action || '')
    .replace(/[._-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return text ? text.charAt(0).toUpperCase() + text.slice(1) : 'Activity';
}

export function humanizeStatus(status: string): string {
  const s = String(status || '').replace(/_/g, ' ');
  return s ? s.charAt(0).toUpperCase() + s.slice(1) : 'Unknown';
}

export type StatusTone = 'success' | 'danger' | 'warn' | 'info' | 'neutral' | 'violet';

export function statusTone(status: string): StatusTone {
  switch (String(status || '').toLowerCase()) {
    case 'active':
    case 'verified':
    case 'operational':
    case 'delivered':
    case 'pass':
    case 'sent':
    case 'captured':
    case 'ok':
    case 'enabled':
      return 'success';
    case 'suspended':
    case 'failed':
    case 'bounced':
    case 'down':
    case 'fail':
    case 'denied':
    case 'error':
      return 'danger';
    case 'pending':
    case 'queued':
    case 'deferred':
    case 'degraded':
    case 'scheduled':
    case 'warning':
    case 'received':
      return 'warn';
    case 'spam':
    case 'filtered':
    case 'disabled':
      return 'info';
    default:
      return 'neutral';
  }
}

export function StatusBadge({ status, label, tone }: { status: string; label?: ReactNode; tone?: StatusTone }) {
  return (
    <span className={cx('admin-status', `admin-status--${tone || statusTone(status)}`)}>
      <span className="admin-status-dot" aria-hidden="true" />
      {label ?? humanizeStatus(status)}
    </span>
  );
}

export function roleLabel(role: RoleId | string): string {
  switch (role) {
    case 'super_admin':
      return 'Super Administrator';
    case 'admin':
      return 'Administrator';
    case 'support_admin':
      return 'Support Administrator';
    case 'domain_admin':
      return 'Domain Administrator';
    case 'read_only':
      return 'Read-only Administrator';
    case 'user':
      return 'User';
    default:
      return String(role);
  }
}

export function roleTone(role: RoleId | string): StatusTone {
  switch (role) {
    case 'super_admin':
      return 'violet';
    case 'admin':
      return 'info';
    case 'support_admin':
      return 'success';
    case 'domain_admin':
      return 'warn';
    default:
      return 'neutral';
  }
}

export function RoleBadge({ role, label }: { role: RoleId | string; label?: ReactNode }) {
  return <span className={cx('admin-role', `admin-role--${role}`)}>{label ?? roleLabel(role)}</span>;
}

export function LoadingBlock({ label = 'Loading…', compact = false }: { label?: string; compact?: boolean }) {
  return (
    <div className={cx('admin-loading', compact && 'admin-loading--compact')} role="status">
      <LoaderCircle size={compact ? 18 : 26} className="admin-spin" aria-hidden="true" />
      <span>{label}</span>
    </div>
  );
}

export function ErrorBlock({ message, onRetry }: { message: string; onRetry?: () => void }) {
  return (
    <div className="admin-error-block" role="alert">
      <div className="admin-error-icon">
        <TriangleAlert size={24} aria-hidden="true" />
      </div>
      <div>
        <div className="admin-error-title">We couldn’t load this information</div>
        <div className="admin-error-text">{message}</div>
        {onRetry && (
          <button type="button" className="btn btn-secondary btn-sm admin-mt-10" onClick={onRetry}>
            <RefreshCw size={14} aria-hidden="true" /> Try again
          </button>
        )}
      </div>
    </div>
  );
}

export function EmptyBlock({
  icon,
  title,
  text,
  action,
}: {
  icon?: ReactNode;
  title: string;
  text?: string;
  action?: ReactNode;
}) {
  return (
    <div className="admin-empty">
      <div className="admin-empty-icon" aria-hidden="true">
        {icon ?? <Inbox size={26} />}
      </div>
      <div className="admin-empty-title">{title}</div>
      {text && <div className="admin-empty-text">{text}</div>}
      {action && <div className="admin-empty-action">{action}</div>}
    </div>
  );
}

export function ForbiddenBlock({
  title = 'You don’t have access to this page',
  text = 'Your administrator role does not include the permission needed for this area. Ask a Super Administrator if you need access.',
}: {
  title?: string;
  text?: string;
}) {
  return (
    <div className="admin-forbidden">
      <div className="admin-forbidden-icon" aria-hidden="true">
        <ShieldAlert size={32} />
      </div>
      <h1>{title}</h1>
      <p>{text}</p>
      <Link to="/admin" className="btn btn-primary">
        Back to Admin Home
      </Link>
    </div>
  );
}

export function PageHeader({
  title,
  subtitle,
  actions,
}: {
  title: string;
  subtitle?: ReactNode;
  actions?: ReactNode;
}) {
  return (
    <div className="admin-page-header">
      <div className="admin-page-heading">
        <h1>{title}</h1>
        {subtitle && <div className="admin-page-subtitle">{subtitle}</div>}
      </div>
      {actions && <div className="admin-page-actions">{actions}</div>}
    </div>
  );
}

export function Pagination({
  page,
  totalPages,
  total,
  onPage,
  itemLabel = 'items',
}: {
  page: number;
  totalPages: number;
  total: number;
  onPage: (page: number) => void;
  itemLabel?: string;
}) {
  const pages = Math.max(1, totalPages || 1);
  const current = Math.min(Math.max(1, page), pages);
  return (
    <div className="admin-pagination">
      <span className="admin-pagination-info">
        {formatInt(total)} {itemLabel} · Page {current} of {pages}
      </span>
      <div className="admin-pagination-buttons">
        <button
          type="button"
          className="icon-btn sm"
          onClick={() => onPage(current - 1)}
          disabled={current <= 1}
          aria-label="Previous page"
          title="Previous page"
        >
          <ChevronLeft size={18} />
        </button>
        <button
          type="button"
          className="icon-btn sm"
          onClick={() => onPage(current + 1)}
          disabled={current >= pages}
          aria-label="Next page"
          title="Next page"
        >
          <ChevronRight size={18} />
        </button>
      </div>
    </div>
  );
}

async function writeClipboard(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Fall through to the legacy path.
  }
  try {
    const area = document.createElement('textarea');
    area.value = text;
    area.setAttribute('readonly', 'readonly');
    area.style.position = 'fixed';
    area.style.left = '-9999px';
    document.body.appendChild(area);
    area.select();
    const ok = document.execCommand('copy');
    document.body.removeChild(area);
    return ok;
  } catch {
    return false;
  }
}

export function CopyButton({
  value,
  label = 'Copy',
  compact = false,
  className,
}: {
  value: string;
  label?: string;
  compact?: boolean;
  className?: string;
}) {
  const toast = useToast();
  const [copied, setCopied] = useState(false);

  const onCopy = async () => {
    const ok = await writeClipboard(value);
    if (ok) {
      setCopied(true);
      toast.success(compact ? 'Copied to clipboard' : `${label === 'Copy' ? 'Value' : label} copied`);
      window.setTimeout(() => setCopied(false), 1600);
    } else {
      toast.error('Could not copy automatically. Select the value and copy it manually.');
    }
  };

  if (compact) {
    return (
      <button
        type="button"
        className={cx('icon-btn xs admin-copy-icon', className)}
        onClick={onCopy}
        title={copied ? 'Copied' : label}
        aria-label={copied ? 'Copied' : label}
      >
        {copied ? <Check size={14} /> : <Copy size={14} />}
      </button>
    );
  }

  return (
    <button type="button" className={cx('btn btn-secondary btn-sm admin-copy-btn', className)} onClick={onCopy}>
      {copied ? <Check size={14} aria-hidden="true" /> : <Copy size={14} aria-hidden="true" />}
      {copied ? 'Copied' : label}
    </button>
  );
}

export function ConfirmModal({
  open,
  title,
  children,
  confirmLabel = 'Confirm',
  cancelLabel = 'Cancel',
  tone = 'primary',
  loading = false,
  onConfirm,
  onClose,
}: {
  open: boolean;
  title: string;
  children: ReactNode;
  confirmLabel?: string;
  cancelLabel?: string;
  tone?: 'primary' | 'danger';
  loading?: boolean;
  onConfirm: () => void;
  onClose: () => void;
}) {
  return (
    <Modal
      open={open}
      onClose={() => {
        if (!loading) onClose();
      }}
      title={title}
      size="sm"
      footer={
        <>
          <button type="button" className="btn btn-ghost" onClick={onClose} disabled={loading}>
            {cancelLabel}
          </button>
          <button
            type="button"
            className={cx('btn', tone === 'danger' ? 'btn-danger' : 'btn-primary')}
            onClick={onConfirm}
            disabled={loading}
          >
            {loading && <LoaderCircle size={15} className="admin-spin" aria-hidden="true" />}
            {confirmLabel}
          </button>
        </>
      }
    >
      <div className="admin-confirm-body">{children}</div>
    </Modal>
  );
}

export function InlineNotice({
  tone = 'info',
  children,
  className,
}: {
  tone?: 'info' | 'warn' | 'danger' | 'success';
  children: ReactNode;
  className?: string;
}) {
  return (
    <div className={cx('admin-notice', `admin-notice--${tone}`, className)} role={tone === 'danger' ? 'alert' : undefined}>
      {tone === 'warn' || tone === 'danger' ? (
        <TriangleAlert size={18} aria-hidden="true" />
      ) : tone === 'success' ? (
        <Check size={18} aria-hidden="true" />
      ) : (
        <CircleAlert size={18} aria-hidden="true" />
      )}
      <div className="admin-notice-text">{children}</div>
    </div>
  );
}

/** Formats a YYYY-MM-DD date (e.g. NEWS_FEED) without timezone drift. */
export function formatNewsDate(value: string): string {
  const d = new Date(`${value}T00:00:00`);
  if (Number.isNaN(d.getTime())) return value;
  return new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric' }).format(d);
}
