import { useEffect, useState, type ReactNode } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import {
  Activity,
  ArrowRight,
  CheckCircle2,
  CircleAlert,
  Clock,
  Eye,
  FileWarning,
  Gauge,
  Inbox,
  LoaderCircle,
  LockKeyhole,
  Mail,
  RefreshCw,
  Search,
  Send,
  Server,
  ShieldAlert,
  ShieldCheck,
  TriangleAlert,
  XCircle,
} from 'lucide-react';
import { api, qs } from '../lib/api';
import { useAuth } from '../lib/auth';
import { useToast } from '../lib/toast';
import { Modal } from '../components/Modal';
import type {
  AdminEmailLogRow,
  AdminEmailLogsResponse,
  AdminQueueResponse,
  AdminSecurityResponse,
  Address,
} from '../../shared/types';
import { cx, formatAdminDate, formatBytes, formatRelative } from '../lib/format';
import {
  ConfirmModal,
  EmptyBlock,
  ErrorBlock,
  ForbiddenBlock,
  InlineNotice,
  LoadingBlock,
  PageHeader,
  Pagination,
  StatusBadge,
  errorMessage,
  formatInt,
  formatPercent,
  humanizeAction,
  humanizeStatus,
  useAdminData,
  useDebouncedValue,
} from './ui';

type EmailTab = 'logs' | 'queue' | 'bounces' | 'spam';

interface AccessedEmail {
  id: string;
  thread_id: string;
  from_name: string;
  from_email: string;
  to_json: string | Address[];
  cc_json: string | Address[];
  subject: string;
  body_html: string;
  body_text: string;
  created_at: string;
  folder: string;
}

interface ContentAccessResult {
  access_id: string;
  accessed_at: string;
  reason: string;
  email: AccessedEmail;
}

const STATUS_OPTIONS = [
  'queued',
  'scheduled',
  'received',
  'delivered',
  'deferred',
  'failed',
  'bounced',
  'spam',
  'filtered',
];

function providerLabel(provider: string | null | undefined): string {
  switch ((provider || '').toLowerCase()) {
    case 'capture':
      return 'Sandbox capture';
    case 'cloudflare':
      return 'Cloudflare Email Service';
    case 'resend':
      return 'Resend';
    case 'postmark':
      return 'Postmark';
    case 'smtp_bridge':
      return 'SMTP bridge';
    case '':
      return '—';
    default:
      return provider || '—';
  }
}

function parseAddresses(raw: unknown): Address[] {
  if (Array.isArray(raw)) {
    return raw
      .map((item) => {
        if (item && typeof item === 'object') {
          const obj = item as { name?: unknown; email?: unknown };
          return { name: typeof obj.name === 'string' ? obj.name : '', email: typeof obj.email === 'string' ? obj.email : '' };
        }
        return { name: '', email: String(item || '') };
      })
      .filter((a) => a.email);
  }
  if (typeof raw === 'string' && raw.trim()) {
    try {
      return parseAddresses(JSON.parse(raw));
    } catch {
      return [];
    }
  }
  return [];
}

function formatAddressList(list: Address[]): string {
  if (list.length === 0) return '—';
  return list.map((a) => (a.name ? `${a.name} <${a.email}>` : a.email)).join(', ');
}

function buildSrcdoc(html: string): string {
  return `<!doctype html><html><head><meta charset="utf-8"><base target="_blank"><style>
    html,body{margin:0;padding:0;background:#ffffff;color:#202124;}
    body{font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,Arial,sans-serif;font-size:14px;line-height:1.5;padding:16px;word-break:break-word;}
    img{max-width:100%;height:auto;} a{color:#0b57d0;} table{max-width:100%;} pre{white-space:pre-wrap;}
  </style></head><body>${html || '<p><em>This message has no HTML body.</em></p>'}</body></html>`;
}

function StatCard({
  icon,
  label,
  value,
  tone = 'neutral',
  hint,
}: {
  icon: ReactNode;
  label: string;
  value: string;
  tone?: 'neutral' | 'success' | 'danger' | 'warn' | 'info' | 'violet';
  hint?: string;
}) {
  return (
    <div className={cx('admin-stat-card', `admin-stat-card--${tone}`)}>
      <div className="admin-stat-top">
        <span className="admin-stat-icon" aria-hidden="true">
          {icon}
        </span>
        <span className="admin-stat-label">{label}</span>
      </div>
      <div className="admin-stat-value">{value}</div>
      {hint && <div className="admin-stat-hint">{hint}</div>}
    </div>
  );
}

export default function EmailOpsPage() {
  const { user, can } = useAuth();
  const toast = useToast();
  const [searchParams, setSearchParams] = useSearchParams();

  const canLogs = can('email.logs.view');
  const canQueue = can('queue.manage');
  const canSecurity = can('security.manage');
  const canAuditedAccess = can('email.content.access') && user?.role === 'super_admin';

  const tabs: { id: EmailTab; label: string; icon: ReactNode }[] = [
    ...(canLogs ? [{ id: 'logs' as EmailTab, label: 'Delivery logs', icon: <Mail size={16} /> }] : []),
    ...(canQueue ? [{ id: 'queue' as EmailTab, label: 'Queue', icon: <Server size={16} /> }] : []),
    ...(canLogs ? [{ id: 'bounces' as EmailTab, label: 'Bounces', icon: <FileWarning size={16} /> }] : []),
    { id: 'spam', label: 'Spam & rate limits', icon: <ShieldAlert size={16} /> },
  ];
  const rawTab = searchParams.get('tab');
  const tab: EmailTab = tabs.some((t) => t.id === rawTab) ? (rawTab as EmailTab) : tabs[0]?.id || 'spam';

  const changeTab = (next: EmailTab) => {
    const p = new URLSearchParams(searchParams);
    if (next === 'logs') p.delete('tab');
    else p.set('tab', next);
    setSearchParams(p, { replace: true });
  };

  // ---------- Delivery logs ----------
  const [direction, setDirection] = useState('');
  const [statusFilter, setStatusFilter] = useState('');
  const [q, setQ] = useState('');
  const [page, setPage] = useState(1);
  const debouncedQ = useDebouncedValue(q.trim(), 300);
  useEffect(() => {
    setPage(1);
  }, [direction, statusFilter, debouncedQ]);

  const logsUrl = canLogs
    ? `/api/admin/email-logs${qs({
        direction: direction || undefined,
        status: statusFilter || undefined,
        q: debouncedQ || undefined,
        page,
        limit: 25,
      })}`
    : null;
  const logsState = useAdminData<AdminEmailLogsResponse>(logsUrl);

  // ---------- Queue ----------
  const queueState = useAdminData<AdminQueueResponse>(tab === 'queue' && canQueue ? '/api/admin/queue' : null);

  // ---------- Bounces ----------
  const bounceState = useAdminData<AdminEmailLogsResponse>(
    tab === 'bounces' && canLogs ? '/api/admin/email-logs?status=bounced&limit=25&page=1' : null,
  );

  // ---------- Security / spam ----------
  const securityState = useAdminData<AdminSecurityResponse>(tab === 'spam' && canSecurity ? '/api/admin/security' : null);

  // ---------- Retry actions ----------
  const [retryingId, setRetryingId] = useState<string | null>(null);
  const [retryAllOpen, setRetryAllOpen] = useState(false);
  const [retryAllLoading, setRetryAllLoading] = useState(false);

  const retryDelivery = async (deliveryId: string) => {
    setRetryingId(deliveryId);
    try {
      await api<{ ok: boolean; requeued: number }>('/api/admin/queue/retry', {
        method: 'POST',
        body: { delivery_id: deliveryId },
      });
      toast.success('Delivery queued for another attempt.');
      logsState.reload();
      queueState.reload();
    } catch (err) {
      toast.error(errorMessage(err));
    } finally {
      setRetryingId(null);
    }
  };

  const retryAllFailed = async () => {
    setRetryAllLoading(true);
    try {
      const res = await api<{ ok: boolean; requeued: number }>('/api/admin/queue/retry', {
        method: 'POST',
        body: { all_failed: true },
      });
      toast.success(
        res.requeued > 0
          ? `${formatInt(res.requeued)} failed ${res.requeued === 1 ? 'delivery was' : 'deliveries were'} queued for retry.`
          : 'There were no failed deliveries to retry.',
      );
      setRetryAllOpen(false);
      queueState.reload();
      logsState.reload();
    } catch (err) {
      toast.error(errorMessage(err));
    } finally {
      setRetryAllLoading(false);
    }
  };

  // ---------- Audited content access ----------
  const [accessRow, setAccessRow] = useState<AdminEmailLogRow | null>(null);
  const [accessReason, setAccessReason] = useState('');
  const [accessConfirmed, setAccessConfirmed] = useState(false);
  const [accessError, setAccessError] = useState<string | null>(null);
  const [accessLoading, setAccessLoading] = useState(false);
  const [accessResult, setAccessResult] = useState<ContentAccessResult | null>(null);

  const openAccessModal = (row: AdminEmailLogRow) => {
    setAccessRow(row);
    setAccessReason('');
    setAccessConfirmed(false);
    setAccessError(null);
    setAccessResult(null);
  };

  const closeAccessModal = () => {
    if (accessLoading) return;
    setAccessRow(null);
    setAccessResult(null);
    setAccessReason('');
    setAccessConfirmed(false);
    setAccessError(null);
  };

  const submitAccess = async () => {
    if (!accessRow?.email_id) return;
    const reason = accessReason.trim();
    if (reason.length < 10) {
      setAccessError('Enter a written reason of at least 10 characters. This reason is saved in the audit record.');
      return;
    }
    if (!accessConfirmed) {
      setAccessError('Confirm that you understand this access is recorded in the audit log.');
      return;
    }
    setAccessLoading(true);
    setAccessError(null);
    try {
      const res = await api<ContentAccessResult>('/api/admin/content-access', {
        method: 'POST',
        body: { email_id: accessRow.email_id, reason },
      });
      setAccessResult(res);
      toast.info('Content access recorded in the audit log.');
    } catch (err) {
      const message = errorMessage(err);
      setAccessError(message);
      toast.error(message);
    } finally {
      setAccessLoading(false);
    }
  };

  if (!canLogs && !canQueue && !canSecurity) {
    return (
      <div className="admin-page">
        <ForbiddenBlock
          title="Email operations are not available to your role"
          text="This area needs permission to view delivery logs, manage the queue, or view security monitoring."
        />
      </div>
    );
  }

  const loadingCurrent =
    tab === 'logs'
      ? logsState.loading
      : tab === 'queue'
        ? queueState.loading
        : tab === 'bounces'
          ? bounceState.loading
          : securityState.loading || logsState.loading;

  const refreshCurrent = () => {
    if (tab === 'logs') logsState.reload();
    else if (tab === 'queue') queueState.reload();
    else if (tab === 'bounces') bounceState.reload();
    else {
      if (canSecurity) securityState.reload();
      if (canLogs) logsState.reload();
    }
  };

  const logsData = logsState.data;
  const logsStats = logsData?.stats;

  const accessAddressesTo = accessResult ? parseAddresses(accessResult.email.to_json) : [];
  const accessAddressesCc = accessResult ? parseAddresses(accessResult.email.cc_json) : [];

  // ---------- Render helpers ----------
  const renderLogsTab = () => {
    if (logsState.loading && !logsData) return <LoadingBlock label="Loading delivery logs…" />;
    if (logsState.error && !logsData) return <ErrorBlock message={logsState.error} onRetry={logsState.reload} />;
    if (!logsData) return null;
    const hasFilters = Boolean(direction || statusFilter || q);
    return (
      <>
        <div className="admin-stats-grid admin-stats-grid--7">
          <StatCard icon={<Inbox size={17} />} label="Incoming" value={formatInt(logsStats?.incoming || 0)} tone="info" />
          <StatCard icon={<Send size={17} />} label="Outgoing" value={formatInt(logsStats?.outgoing || 0)} tone="violet" />
          <StatCard icon={<CheckCircle2 size={17} />} label="Delivered" value={formatInt(logsStats?.delivered || 0)} tone="success" />
          <StatCard icon={<XCircle size={17} />} label="Failed" value={formatInt(logsStats?.failed || 0)} tone="danger" />
          <StatCard icon={<FileWarning size={17} />} label="Bounced" value={formatInt(logsStats?.bounced || 0)} tone="warn" />
          <StatCard icon={<Clock size={17} />} label="Queued" value={formatInt(logsStats?.queued || 0)} tone="warn" />
          <StatCard icon={<ShieldAlert size={17} />} label="Spam" value={formatInt(logsStats?.spam || 0)} tone="danger" />
        </div>

        <div className="admin-toolbar-card">
          <div className="admin-search-field">
            <Search size={17} aria-hidden="true" />
            <input
              type="search"
              value={q}
              onChange={(e) => setQ(e.target.value)}
              placeholder="Search by sender or recipient address"
              aria-label="Search delivery logs by sender or recipient address"
            />
          </div>
          <div className="admin-toolbar-filters">
            <label className="admin-inline-select">
              <span>Direction</span>
              <select
                className="select input-sm"
                value={direction}
                onChange={(e) => setDirection(e.target.value)}
                aria-label="Filter by direction"
              >
                <option value="">All directions</option>
                <option value="inbound">Inbound</option>
                <option value="outbound">Outbound</option>
              </select>
            </label>
            <label className="admin-inline-select">
              <span>Status</span>
              <select
                className="select input-sm"
                value={statusFilter}
                onChange={(e) => setStatusFilter(e.target.value)}
                aria-label="Filter by delivery status"
              >
                <option value="">All statuses</option>
                {STATUS_OPTIONS.map((s) => (
                  <option key={s} value={s}>
                    {humanizeStatus(s)}
                  </option>
                ))}
              </select>
            </label>
            {hasFilters && (
              <button
                type="button"
                className="btn btn-ghost btn-sm"
                onClick={() => {
                  setDirection('');
                  setStatusFilter('');
                  setQ('');
                }}
              >
                Clear filters
              </button>
            )}
          </div>
        </div>

        {logsState.error && (
          <div className="admin-inline-error" role="alert">
            <CircleAlert size={16} aria-hidden="true" /> {logsState.error}
            <button type="button" className="btn btn-ghost btn-sm" onClick={logsState.reload}>
              Retry
            </button>
          </div>
        )}

        <section className="admin-card admin-table-card" aria-label="Delivery logs">
          <div className="admin-table-card-head">
            <div>
              <h2>Delivery logs</h2>
              <p>
                Metadata for {formatInt(logsData.total)} {logsData.total === 1 ? 'event' : 'events'}
                {logsData.logs.length > 0 && !logsState.loading ? ' on this page' : ''}. No subjects, snippets, or bodies are
                included.
              </p>
            </div>
            {logsState.loading && <LoaderCircle size={18} className="admin-spin admin-muted-icon" aria-label="Refreshing" />}
          </div>

          {logsData.logs.length === 0 ? (
            <EmptyBlock
              icon={<Mail size={26} />}
              title={hasFilters ? 'No delivery events match these filters' : 'No email delivery events yet'}
              text={
                hasFilters
                  ? 'Try another address, direction, or status. Clear the filters to see all events.'
                  : 'Inbound and outbound messages appear here as soon as the mail pipeline processes them.'
              }
              action={
                hasFilters ? (
                  <button
                    type="button"
                    className="btn btn-secondary btn-sm"
                    onClick={() => {
                      setDirection('');
                      setStatusFilter('');
                      setQ('');
                    }}
                  >
                    Clear filters
                  </button>
                ) : undefined
              }
            />
          ) : (
            <>
              <div className="admin-table-scroll">
                <table className="admin-table admin-logs-table">
                  <thead>
                    <tr>
                      <th>Time</th>
                      <th>Direction</th>
                      <th>From</th>
                      <th>To</th>
                      <th>Status</th>
                      <th>Provider</th>
                      <th>Size</th>
                      <th>Detail</th>
                      <th className="admin-th-actions">Actions</th>
                    </tr>
                  </thead>
                  <tbody>
                    {logsData.logs.map((row) => {
                      const canRetry = canQueue && Boolean(row.delivery_id) && (row.status === 'failed' || row.status === 'deferred');
                      const canAccess = canAuditedAccess && Boolean(row.email_id);
                      const isRetrying = retryingId === row.delivery_id;
                      return (
                        <tr key={row.id}>
                          <td className="nowrap" title={formatAdminDate(row.created_at)}>
                            {formatRelative(row.created_at)}
                          </td>
                          <td>
                            <span className={cx('admin-direction-badge', `admin-direction-badge--${row.direction}`)}>
                              {row.direction === 'inbound' ? <Inbox size={13} aria-hidden="true" /> : <Send size={13} aria-hidden="true" />}
                              {row.direction === 'inbound' ? 'Inbound' : 'Outbound'}
                            </span>
                          </td>
                          <td>
                            <span className="admin-address" title={row.from_address}>
                              {row.from_address || '—'}
                            </span>
                          </td>
                          <td>
                            <span className="admin-address" title={row.to_address}>
                              {row.to_address || '—'}
                            </span>
                            {row.recipient_kind && row.recipient_kind !== 'to' && (
                              <span className="admin-recipient-kind">{row.recipient_kind.toUpperCase()}</span>
                            )}
                          </td>
                          <td>
                            <StatusBadge status={row.status} />
                            {row.bounce_type && <div className="admin-cell-sub">Bounce: {row.bounce_type}</div>}
                          </td>
                          <td className="nowrap">{providerLabel(row.provider)}</td>
                          <td className="nowrap">{formatBytes(row.size_bytes || 0)}</td>
                          <td>
                            <span className="admin-detail-text" title={row.detail || ''}>
                              {row.detail || <span className="muted">—</span>}
                            </span>
                          </td>
                          <td>
                            <div className="admin-row-actions">
                              {canRetry && (
                                <button
                                  type="button"
                                  className="btn btn-secondary btn-sm admin-action-btn"
                                  onClick={() => row.delivery_id && retryDelivery(row.delivery_id)}
                                  disabled={isRetrying}
                                  title="Queue this delivery for another attempt"
                                >
                                  {isRetrying ? (
                                    <LoaderCircle size={14} className="admin-spin" aria-hidden="true" />
                                  ) : (
                                    <RefreshCw size={14} aria-hidden="true" />
                                  )}
                                  Retry
                                </button>
                              )}
                              {canAccess && (
                                <button
                                  type="button"
                                  className="btn btn-ghost btn-sm admin-action-btn admin-action-btn--access"
                                  onClick={() => openAccessModal(row)}
                                  title="Audited Super Administrator access to message content"
                                >
                                  <Eye size={14} aria-hidden="true" /> Audited access
                                </button>
                              )}
                              {!canRetry && !canAccess && <span className="muted small">—</span>}
                            </div>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
              <Pagination page={logsData.page} totalPages={logsData.total_pages} total={logsData.total} onPage={setPage} itemLabel="events" />
            </>
          )}
        </section>
      </>
    );
  };

  const renderQueueTab = () => {
    if (!canQueue) return <ForbiddenBlock title="Queue access is not available to your role" />;
    if (queueState.loading && !queueState.data) return <LoadingBlock label="Loading delivery queue…" />;
    if (queueState.error && !queueState.data) return <ErrorBlock message={queueState.error} onRetry={queueState.reload} />;
    const data = queueState.data;
    if (!data) return null;
    const qsData = data.queue;
    const retryable = data.jobs.filter((j) => j.status === 'failed' || j.status === 'deferred').length;
    return (
      <>
        <div className="admin-stats-grid admin-stats-grid--6">
          <StatCard icon={<Clock size={17} />} label="Queued" value={formatInt(qsData.queued)} tone="info" />
          <StatCard icon={<RefreshCw size={17} />} label="Deferred" value={formatInt(qsData.deferred)} tone="warn" />
          <StatCard icon={<XCircle size={17} />} label="Failed" value={formatInt(qsData.failed)} tone="danger" />
          <StatCard icon={<CheckCircle2 size={17} />} label="Delivered (24h)" value={formatInt(qsData.delivered_24h)} tone="success" />
          <StatCard icon={<TriangleAlert size={17} />} label="Failed (24h)" value={formatInt(qsData.failed_24h)} tone="danger" />
          <StatCard
            icon={<Clock size={17} />}
            label="Scheduled"
            value={formatInt(qsData.scheduled_pending)}
            tone="violet"
            hint={`${formatInt(qsData.scheduled_due)} due now`}
          />
        </div>

        <InlineNotice tone="info">
          <strong>Queue consumer:</strong> <code>{qsData.consumer}</code>
          {qsData.dead_letter_queue ? (
            <>
              {' '}· <strong>Dead-letter queue:</strong> <code>{qsData.dead_letter_queue}</code>
            </>
          ) : null}
          <br />
          <strong>Last processed:</strong> {qsData.last_processed_at ? formatAdminDate(qsData.last_processed_at) : 'No jobs processed yet'} ·{' '}
          <strong>Last cron:</strong> {qsData.last_cron_at ? formatAdminDate(qsData.last_cron_at) : 'Not run yet'}
        </InlineNotice>

        {queueState.error && (
          <div className="admin-inline-error" role="alert">
            <CircleAlert size={16} aria-hidden="true" /> {queueState.error}
            <button type="button" className="btn btn-ghost btn-sm" onClick={queueState.reload}>
              Retry
            </button>
          </div>
        )}

        <section className="admin-card admin-table-card" aria-label="Delivery queue">
          <div className="admin-table-card-head">
            <div>
              <h2>Recent delivery jobs</h2>
              <p>Latest outbound jobs, retry counts, and provider errors. Up to 100 jobs are shown.</p>
            </div>
            <div className="admin-table-head-actions">
              {queueState.loading && <LoaderCircle size={18} className="admin-spin admin-muted-icon" aria-label="Refreshing" />}
              {qsData.failed > 0 && (
                <button
                  type="button"
                  className="btn btn-danger-soft btn-sm"
                  onClick={() => setRetryAllOpen(true)}
                  disabled={retryAllLoading}
                >
                  <RefreshCw size={15} aria-hidden="true" /> Retry all failed
                </button>
              )}
            </div>
          </div>

          {data.jobs.length === 0 ? (
            <EmptyBlock
              icon={<Server size={26} />}
              title="No delivery jobs in the queue yet"
              text="Outbound messages appear here while they are queued, delivered, deferred, or failed."
            />
          ) : (
            <div className="admin-table-scroll">
              <table className="admin-table admin-queue-table">
                <thead>
                  <tr>
                    <th>Updated</th>
                    <th>Owner</th>
                    <th>From → To</th>
                    <th>Status</th>
                    <th>Provider</th>
                    <th>Attempts</th>
                    <th>Last error</th>
                    <th className="admin-th-actions">Actions</th>
                  </tr>
                </thead>
                <tbody>
                  {data.jobs.map((job) => {
                    const canRetryJob = job.status === 'failed' || job.status === 'deferred';
                    const isRetrying = retryingId === job.id;
                    return (
                      <tr key={job.id}>
                        <td className="nowrap" title={formatAdminDate(job.updated_at)}>
                          {formatRelative(job.updated_at)}
                        </td>
                        <td>
                          <span className="admin-address">{job.owner_email || '—'}</span>
                        </td>
                        <td>
                          <div className="admin-route-cell">
                            <span className="admin-address">{job.from_address || '—'}</span>
                            <ArrowRight size={13} aria-hidden="true" />
                            <span className="admin-address">{job.recipient_address || '—'}</span>
                          </div>
                          {job.recipient_kind && job.recipient_kind !== 'to' && (
                            <span className="admin-recipient-kind">{job.recipient_kind.toUpperCase()}</span>
                          )}
                        </td>
                        <td>
                          <StatusBadge status={job.status} />
                          {job.bounce_type && <div className="admin-cell-sub">Bounce: {job.bounce_type}</div>}
                        </td>
                        <td className="nowrap">{providerLabel(job.provider)}</td>
                        <td>{formatInt(job.attempts || 0)}</td>
                        <td>
                          <span className="admin-detail-text" title={job.last_error || ''}>
                            {job.last_error || <span className="muted">—</span>}
                          </span>
                        </td>
                        <td>
                          <div className="admin-row-actions">
                            {canRetryJob ? (
                              <button
                                type="button"
                                className="btn btn-secondary btn-sm admin-action-btn"
                                onClick={() => retryDelivery(job.id)}
                                disabled={isRetrying}
                              >
                                {isRetrying ? (
                                  <LoaderCircle size={14} className="admin-spin" aria-hidden="true" />
                                ) : (
                                  <RefreshCw size={14} aria-hidden="true" />
                                )}
                                Retry
                              </button>
                            ) : (
                              <span className="muted small">—</span>
                            )}
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
          {retryable > 0 && data.jobs.length > 0 && (
            <div className="admin-table-footnote">
              {formatInt(retryable)} {retryable === 1 ? 'job on this page can be retried' : 'jobs on this page can be retried'}.
            </div>
          )}
        </section>

        {data.recent_events.length > 0 && (
          <section className="admin-card" aria-label="Recent queue events">
            <div className="admin-table-card-head admin-table-card-head--plain">
              <div>
                <h2>Recent queue events</h2>
                <p>Administrator retries and queue audit records</p>
              </div>
            </div>
            <div className="admin-table-scroll">
              <table className="admin-table">
                <thead>
                  <tr>
                    <th>When</th>
                    <th>Actor</th>
                    <th>Action</th>
                    <th>Target</th>
                  </tr>
                </thead>
                <tbody>
                  {data.recent_events.map((ev) => (
                    <tr key={ev.id}>
                      <td className="nowrap">{formatRelative(ev.created_at)}</td>
                      <td>{ev.actor_email || 'System'}</td>
                      <td>
                        <span className="admin-action-human">{humanizeAction(ev.action)}</span>
                        <span className="admin-action-code">{ev.action}</span>
                      </td>
                      <td className="mono admin-ip">{ev.target_id || '—'}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </section>
        )}
      </>
    );
  };

  const renderBouncesTab = () => {
    if (!canLogs) return null;
    if (bounceState.loading && !bounceState.data) return <LoadingBlock label="Loading bounced messages…" />;
    if (bounceState.error && !bounceState.data) return <ErrorBlock message={bounceState.error} onRetry={bounceState.reload} />;
    const data = bounceState.data;
    if (!data) return null;
    const stats = data.stats || logsStats;
    return (
      <>
        <div className="admin-stats-grid admin-stats-grid--4">
          <StatCard icon={<FileWarning size={17} />} label="Bounced" value={formatInt(stats?.bounced || 0)} tone="warn" />
          <StatCard icon={<XCircle size={17} />} label="Failed" value={formatInt(stats?.failed || 0)} tone="danger" />
          <StatCard icon={<CheckCircle2 size={17} />} label="Delivered" value={formatInt(stats?.delivered || 0)} tone="success" />
          <StatCard icon={<Send size={17} />} label="Outgoing" value={formatInt(stats?.outgoing || 0)} tone="violet" />
        </div>
        <InlineNotice tone="info">
          A bounce means a message could not be delivered permanently. Check the recipient address, the domain&apos;s
          SPF/DKIM/DMARC records, and your sending reputation. Bounced jobs are not retried automatically because a retry
          usually bounces again.
        </InlineNotice>
        <section className="admin-card admin-table-card" aria-label="Bounced messages">
          <div className="admin-table-card-head">
            <div>
              <h2>Bounced messages</h2>
              <p>Latest delivery records with status <code>bounced</code>. Metadata only.</p>
            </div>
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              onClick={() => {
                setDirection('');
                setStatusFilter('bounced');
                setQ('');
                changeTab('logs');
              }}
            >
              View in delivery logs
            </button>
          </div>
          {data.logs.length === 0 ? (
            <EmptyBlock
              icon={<CheckCircle2 size={26} />}
              title="No bounced messages"
              text="No permanent delivery failures have been recorded in your scope. That is a good sign for sender reputation."
            />
          ) : (
            <div className="admin-table-scroll">
              <table className="admin-table">
                <thead>
                  <tr>
                    <th>Time</th>
                    <th>Direction</th>
                    <th>From</th>
                    <th>To</th>
                    <th>Status</th>
                    <th>Bounce type</th>
                    <th>Detail</th>
                    <th className="admin-th-actions">Actions</th>
                  </tr>
                </thead>
                <tbody>
                  {data.logs.map((row) => (
                    <tr key={row.id}>
                      <td className="nowrap" title={formatAdminDate(row.created_at)}>
                        {formatRelative(row.created_at)}
                      </td>
                      <td>
                        <span className={cx('admin-direction-badge', `admin-direction-badge--${row.direction}`)}>
                          {row.direction === 'inbound' ? <Inbox size={13} aria-hidden="true" /> : <Send size={13} aria-hidden="true" />}
                          {row.direction === 'inbound' ? 'Inbound' : 'Outbound'}
                        </span>
                      </td>
                      <td>
                        <span className="admin-address">{row.from_address || '—'}</span>
                      </td>
                      <td>
                        <span className="admin-address">{row.to_address || '—'}</span>
                      </td>
                      <td>
                        <StatusBadge status={row.status} />
                      </td>
                      <td>{row.bounce_type || <span className="muted">—</span>}</td>
                      <td>
                        <span className="admin-detail-text" title={row.detail || ''}>
                          {row.detail || <span className="muted">—</span>}
                        </span>
                      </td>
                      <td>
                        <div className="admin-row-actions">
                          {canAuditedAccess && row.email_id ? (
                            <button
                              type="button"
                              className="btn btn-ghost btn-sm admin-action-btn admin-action-btn--access"
                              onClick={() => openAccessModal(row)}
                            >
                              <Eye size={14} aria-hidden="true" /> Audited access
                            </button>
                          ) : (
                            <span className="muted small">—</span>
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
    );
  };

  const renderSpamTab = () => {
    if (canSecurity) {
      if (securityState.loading && !securityState.data) return <LoadingBlock label="Loading security metrics…" />;
      if (securityState.error && !securityState.data) return <ErrorBlock message={securityState.error} onRetry={securityState.reload} />;
      const sec = securityState.data;
      if (!sec) return null;
      const maxDomain = Math.max(1, ...sec.spam.top_sender_domains.map((d) => d.count));
      return (
        <>
          <div className="admin-stats-grid admin-stats-grid--6">
            <StatCard icon={<ShieldAlert size={17} />} label="Spam messages" value={formatInt(sec.spam.total_spam)} tone="danger" />
            <StatCard icon={<Gauge size={17} />} label="Spam ratio" value={formatPercent(sec.spam.spam_ratio)} tone="warn" hint="Of inbound mail in scope" />
            <StatCard icon={<FileWarning size={17} />} label="Reported (30d)" value={formatInt(sec.spam.reported_last_30d)} tone="warn" />
            <StatCard icon={<Inbox size={17} />} label="Inbound (30d)" value={formatInt(sec.spam.inbound_last_30d)} tone="info" />
            <StatCard icon={<Activity size={17} />} label="Rate-limit hits (24h)" value={formatInt(sec.rate_limits.hits_24h)} tone="info" />
            <StatCard icon={<Activity size={17} />} label="Rate-limit hits (7d)" value={formatInt(sec.rate_limits.hits_7d)} tone="violet" />
          </div>

          {securityState.error && (
            <div className="admin-inline-error" role="alert">
              <CircleAlert size={16} aria-hidden="true" /> {securityState.error}
              <button type="button" className="btn btn-ghost btn-sm" onClick={securityState.reload}>
                Retry
              </button>
            </div>
          )}

          <div className="admin-two-col">
            <section className="admin-card" aria-labelledby="top-spam-domains">
              <div className="admin-table-card-head admin-table-card-head--plain">
                <div>
                  <h2 id="top-spam-domains">Top spam sender domains</h2>
                  <p>Domains most often placed in user spam folders</p>
                </div>
              </div>
              {sec.spam.top_sender_domains.length === 0 ? (
                <EmptyBlock icon={<ShieldCheck size={24} />} title="No spam senders recorded" text="Spam statistics appear when messages are filtered or reported as spam." />
              ) : (
                <div className="admin-bars admin-bars--compact">
                  {sec.spam.top_sender_domains.map((item) => (
                    <div className="admin-bar-row" key={item.domain}>
                      <span className="admin-bar-label admin-bar-label--wide" title={item.domain}>
                        {item.domain || 'Unknown'}
                      </span>
                      <div className="admin-bar-track">
                        <div className="admin-bar-fill admin-bar-fill--failed" style={{ width: `${Math.max(4, Math.round((item.count / maxDomain) * 100))}%` }} />
                      </div>
                      <span className="admin-bar-value">{formatInt(item.count)}</span>
                    </div>
                  ))}
                </div>
              )}
            </section>

            <section className="admin-card" aria-labelledby="rate-limit-monitor">
              <div className="admin-table-card-head admin-table-card-head--plain">
                <div>
                  <h2 id="rate-limit-monitor">Rate-limit monitoring</h2>
                  <p>Recent requests blocked by login and abuse throttles</p>
                </div>
              </div>
              {sec.rate_limits.recent.length === 0 ? (
                <EmptyBlock icon={<Gauge size={24} />} title="No rate-limit events" text="Blocked sign-in and abuse attempts will be listed here." />
              ) : (
                <div className="admin-table-scroll admin-table-scroll--tall">
                  <table className="admin-table">
                    <thead>
                      <tr>
                        <th>When</th>
                        <th>Throttle key</th>
                        <th>Route</th>
                      </tr>
                    </thead>
                    <tbody>
                      {sec.rate_limits.recent.map((hit) => (
                        <tr key={hit.id}>
                          <td className="nowrap">{formatRelative(hit.created_at)}</td>
                          <td>
                            <code className="admin-throttle-key" title={hit.bucket_key}>
                              {hit.bucket_key}
                            </code>
                          </td>
                          <td>{hit.route || '—'}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </section>
          </div>

          <div className="admin-two-col">
            <section className="admin-card" aria-labelledby="content-access-register">
              <div className="admin-table-card-head admin-table-card-head--plain">
                <div>
                  <h2 id="content-access-register">Content access register</h2>
                  <p>Every Super Administrator content request, with its written reason</p>
                </div>
              </div>
              {sec.content_access.length === 0 ? (
                <EmptyBlock icon={<LockKeyhole size={24} />} title="No content access requests" text="No administrator has requested access to message content." />
              ) : (
                <div className="admin-table-scroll admin-table-scroll--tall">
                  <table className="admin-table">
                    <thead>
                      <tr>
                        <th>When</th>
                        <th>Administrator</th>
                        <th>Message</th>
                        <th>Reason</th>
                      </tr>
                    </thead>
                    <tbody>
                      {sec.content_access.map((entry) => (
                        <tr key={entry.id}>
                          <td className="nowrap">{formatRelative(entry.created_at)}</td>
                          <td>{entry.admin_email}</td>
                          <td>
                            <code className="admin-target-id">{entry.email_id}</code>
                          </td>
                          <td>{entry.reason}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </section>

            <section className="admin-card" aria-labelledby="recent-security-audit">
              <div className="admin-table-card-head admin-table-card-head--plain">
                <div>
                  <h2 id="recent-security-audit">Recent security audit</h2>
                  <p>Latest administrative and authentication events</p>
                </div>
                <Link to="/admin/security" className="admin-card-link">
                  Open Security <ArrowRight size={13} aria-hidden="true" />
                </Link>
              </div>
              {sec.recent_audit.length === 0 ? (
                <EmptyBlock icon={<ShieldCheck size={24} />} title="No security events yet" text="Sign-ins and administrative actions will appear here." />
              ) : (
                <div className="admin-table-scroll admin-table-scroll--tall">
                  <table className="admin-table">
                    <thead>
                      <tr>
                        <th>When</th>
                        <th>Actor</th>
                        <th>Action</th>
                        <th>Target</th>
                      </tr>
                    </thead>
                    <tbody>
                      {sec.recent_audit.slice(0, 25).map((ev) => (
                        <tr key={ev.id}>
                          <td className="nowrap">{formatRelative(ev.created_at)}</td>
                          <td>{ev.actor_email || 'System'}</td>
                          <td>
                            <span className="admin-action-human">{humanizeAction(ev.action)}</span>
                            <span className="admin-action-code">{ev.action}</span>
                          </td>
                          <td className="mono admin-ip">{ev.target_id || '—'}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </section>
          </div>
        </>
      );
    }

    // Read-only fallback when Security permission is not granted.
    return (
      <>
        <InlineNotice tone="info">
          Your role can see spam totals from delivery metadata. Rate-limit monitoring, the content access register, and the
          security audit need the <strong>Security</strong> permission.
        </InlineNotice>
        {logsData ? (
          <div className="admin-stats-grid admin-stats-grid--4">
            <StatCard icon={<ShieldAlert size={17} />} label="Spam events" value={formatInt(logsStats?.spam || 0)} tone="danger" />
            <StatCard icon={<Inbox size={17} />} label="Incoming" value={formatInt(logsStats?.incoming || 0)} tone="info" />
            <StatCard icon={<Clock size={17} />} label="Queued" value={formatInt(logsStats?.queued || 0)} tone="warn" />
            <StatCard icon={<XCircle size={17} />} label="Failed" value={formatInt(logsStats?.failed || 0)} tone="danger" />
          </div>
        ) : (
          <EmptyBlock icon={<ShieldAlert size={24} />} title="No spam data available" text="Spam statistics are not available for your role." />
        )}
      </>
    );
  };

  return (
    <div className="admin-page">
      <PageHeader
        title="Email operations"
        subtitle="Delivery metadata, queue health, bounces, spam statistics, and abuse monitoring."
        actions={
          <button
            type="button"
            className="icon-btn"
            onClick={refreshCurrent}
            title="Refresh this view"
            aria-label="Refresh this view"
            disabled={loadingCurrent}
          >
            <RefreshCw size={18} className={loadingCurrent ? 'admin-spin' : undefined} />
          </button>
        }
      />

      <InlineNotice tone="info" className="admin-privacy-note">
        <strong>Privacy by design:</strong> Administrators see delivery metadata only. Message content is never included in
        logs.
        {canAuditedAccess
          ? ' As Super Administrator, you can request audited access to a message with a written reason. Each request is recorded.'
          : ' Content access is limited to a Super Administrator and always requires a written reason and an audit record.'}
      </InlineNotice>

      <div className="admin-tabs" role="tablist" aria-label="Email operations sections">
        {tabs.map((t) => (
          <button
            key={t.id}
            type="button"
            role="tab"
            aria-selected={tab === t.id}
            className={cx('admin-tab', tab === t.id && 'admin-tab--active')}
            onClick={() => changeTab(t.id)}
          >
            {t.icon}
            {t.label}
          </button>
        ))}
      </div>

      {tab === 'logs' && renderLogsTab()}
      {tab === 'queue' && renderQueueTab()}
      {tab === 'bounces' && renderBouncesTab()}
      {tab === 'spam' && renderSpamTab()}

      {/* ---------- Retry all failed ---------- */}
      <ConfirmModal
        open={retryAllOpen}
        title="Retry all failed deliveries?"
        tone="primary"
        confirmLabel="Queue retries"
        loading={retryAllLoading}
        onClose={() => setRetryAllOpen(false)}
        onConfirm={retryAllFailed}
      >
        <p>
          AeroMail will queue up to 50 failed or deferred deliveries for another attempt. Repeated failures usually mean a
          bad recipient address, missing DNS authentication, or a provider problem. Fix the cause first when possible.
        </p>
      </ConfirmModal>

      {/* ---------- Audited content access ---------- */}
      <Modal
        open={Boolean(accessRow)}
        onClose={closeAccessModal}
        title="Audited content access"
        subtitle={accessRow ? `Delivery log entry ${accessRow.id}` : undefined}
        size="lg"
        footer={
          accessResult ? (
            <button type="button" className="btn btn-primary" onClick={closeAccessModal}>
              Close
            </button>
          ) : (
            <>
              <button type="button" className="btn btn-ghost" onClick={closeAccessModal} disabled={accessLoading}>
                Cancel
              </button>
              <button
                type="button"
                className="btn btn-danger"
                onClick={submitAccess}
                disabled={accessLoading || accessReason.trim().length < 10 || !accessConfirmed}
              >
                {accessLoading ? (
                  <LoaderCircle size={15} className="admin-spin" aria-hidden="true" />
                ) : (
                  <Eye size={15} aria-hidden="true" />
                )}
                Record reason &amp; view content
              </button>
            </>
          )
        }
      >
        {accessRow && !accessResult && (
          <div className="admin-access-form">
            <InlineNotice tone="danger">
              <strong>Restricted, audited action.</strong> You are about to view the private content of a user&apos;s
              message. Use this only when operationally or legally necessary. Your identity, the time, the message ID, and
              your written reason are saved in the content access register and audit log.
            </InlineNotice>

            <div className="admin-access-target">
              <div>
                <span>Direction</span>
                <strong>{humanizeStatus(accessRow.direction)}</strong>
              </div>
              <div>
                <span>From</span>
                <strong>{accessRow.from_address || '—'}</strong>
              </div>
              <div>
                <span>To</span>
                <strong>{accessRow.to_address || '—'}</strong>
              </div>
              <div>
                <span>Message ID</span>
                <strong className="mono">{accessRow.email_id || '—'}</strong>
              </div>
            </div>

            {accessError && <InlineNotice tone="danger">{accessError}</InlineNotice>}

            <label className="field">
              <span className="field-label">Reason for access (required)</span>
              <textarea
                className="textarea"
                rows={4}
                value={accessReason}
                onChange={(e) => setAccessReason(e.target.value)}
                maxLength={500}
                placeholder="Explain the operational or legal need, including a ticket or case reference."
                aria-label="Reason for accessing message content"
              />
              <span className="field-hint">
                {accessReason.trim().length}/500 characters · At least 10 characters are required. This text is stored with
                the access record.
              </span>
            </label>

            <label className="admin-check-option admin-access-confirm">
              <input
                type="checkbox"
                className="checkbox"
                checked={accessConfirmed}
                onChange={(e) => setAccessConfirmed(e.target.checked)}
              />
              <span>
                I understand this access is recorded in the content access register and the administrative audit log, and I
                will handle the content according to my organization&apos;s policy.
              </span>
            </label>
          </div>
        )}

        {accessRow && accessResult && (
          <div className="admin-access-result">
            <InlineNotice tone="warn">
              <strong>Access recorded.</strong> Access ID <code>{accessResult.access_id}</code> ·{' '}
              {formatAdminDate(accessResult.accessed_at)}
              <br />
              Reason: “{accessResult.reason}”
            </InlineNotice>

            <div className="admin-accessed-header">
              <h3>{accessResult.email.subject || '(No subject)'}</h3>
              <div className="admin-accessed-meta">
                <div>
                  <span>From</span>
                  <strong>
                    {accessResult.email.from_name
                      ? `${accessResult.email.from_name} <${accessResult.email.from_email}>`
                      : accessResult.email.from_email || '—'}
                  </strong>
                </div>
                <div>
                  <span>To</span>
                  <strong>{formatAddressList(accessAddressesTo)}</strong>
                </div>
                {accessAddressesCc.length > 0 && (
                  <div>
                    <span>Cc</span>
                    <strong>{formatAddressList(accessAddressesCc)}</strong>
                  </div>
                )}
                <div>
                  <span>Date</span>
                  <strong>{formatAdminDate(accessResult.email.created_at)}</strong>
                </div>
                <div>
                  <span>Folder</span>
                  <strong>{humanizeStatus(accessResult.email.folder)}</strong>
                </div>
                <div>
                  <span>Message ID</span>
                  <strong className="mono">{accessResult.email.id}</strong>
                </div>
              </div>
            </div>

            {accessResult.email.body_html ? (
              <iframe
                className="admin-accessed-body"
                title="Accessed message content"
                sandbox=""
                referrerPolicy="no-referrer"
                srcDoc={buildSrcdoc(accessResult.email.body_html)}
              />
            ) : (
              <pre className="admin-accessed-text">{accessResult.email.body_text || 'This message has no body.'}</pre>
            )}

            {accessResult.email.body_text && accessResult.email.body_html && (
              <details className="admin-accessed-plain">
                <summary>Plain-text version</summary>
                <pre>{accessResult.email.body_text}</pre>
              </details>
            )}
          </div>
        )}
      </Modal>
    </div>
  );
}
