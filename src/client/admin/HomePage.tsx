import { useState } from 'react';
import { Link } from 'react-router-dom';
import {
  Activity,
  ArrowUpRight,
  CheckCircle2,
  CircleAlert,
  Clock,
  Database,
  Globe,
  HardDrive,
  Inbox,
  Mail,
  RefreshCw,
  Send,
  Server,
  ShieldCheck,
  TriangleAlert,
  Users,
  X,
} from 'lucide-react';
import { Modal } from '../components/Modal';
import {
  NEWS_FEED,
  type AdminOverviewResponse,
  type HealthComponent,
  type OverviewMetric,
  type QueueStatus,
} from '../../shared/types';
import { formatBytes, formatRelative, cx } from '../lib/format';
import {
  EmptyBlock,
  ErrorBlock,
  LoadingBlock,
  PageHeader,
  StatusBadge,
  formatInt,
  formatNewsDate,
  formatPercent,
  humanizeAction,
  statusTone,
  useAdminData,
} from './ui';

const DASHBOARD_ALERTS_KEY = 'am.admin.privacyBannerDismissed';

const DELIVERY_SERIES: { key: string; label: string }[] = [
  { key: 'delivered', label: 'Delivered' },
  { key: 'queued', label: 'Queued' },
  { key: 'deferred', label: 'Deferred' },
  { key: 'failed', label: 'Failed' },
  { key: 'bounced', label: 'Bounced' },
];

function readDismissed(): boolean {
  try {
    return window.localStorage.getItem(DASHBOARD_ALERTS_KEY) === '1';
  } catch {
    return false;
  }
}

function healthIcon(component: HealthComponent) {
  const name = component.name.toLowerCase();
  if (name.includes('d1') || name.includes('database')) return <Database size={16} />;
  if (name.includes('r2') || name.includes('bucket')) return <HardDrive size={16} />;
  if (name.includes('kv')) return <Server size={16} />;
  if (name.includes('queue')) return <Send size={16} />;
  if (name.includes('transport') || name.includes('email')) return <Mail size={16} />;
  return <Activity size={16} />;
}

function buildAlerts(data: AdminOverviewResponse): { tone: 'danger' | 'warn'; title: string; detail: string; to: string }[] {
  const alerts: { tone: 'danger' | 'warn'; title: string; detail: string; to: string }[] = [];
  for (const h of data.health) {
    if (h.status === 'down') {
      alerts.push({ tone: 'danger', title: `${h.name} is down`, detail: h.detail, to: '/admin' });
    } else if (h.status === 'degraded') {
      alerts.push({ tone: 'warn', title: `${h.name} is degraded`, detail: h.detail, to: '/admin' });
    }
  }
  if (data.queue.failed > 0) {
    alerts.push({
      tone: 'danger',
      title: `${formatInt(data.queue.failed)} failed ${data.queue.failed === 1 ? 'delivery' : 'deliveries'} in the queue`,
      detail: 'Review failed jobs and retry them after correcting the cause.',
      to: '/admin/email?tab=queue',
    });
  }
  if (data.queue.deferred > 0) {
    alerts.push({
      tone: 'warn',
      title: `${formatInt(data.queue.deferred)} ${data.queue.deferred === 1 ? 'delivery is' : 'deliveries are'} waiting to retry`,
      detail: 'The queue will retry these automatically. Check the queue if they stay deferred.',
      to: '/admin/email?tab=queue',
    });
  }
  if (data.queue.scheduled_due > 0) {
    alerts.push({
      tone: 'warn',
      title: `${formatInt(data.queue.scheduled_due)} scheduled ${data.queue.scheduled_due === 1 ? 'message is' : 'messages are'} due`,
      detail: 'Scheduled mail is processed by the cron trigger every minute.',
      to: '/admin/email?tab=queue',
    });
  }
  return alerts;
}

function UsersCard({ metrics }: { metrics: OverviewMetric }) {
  return (
    <section className="admin-dash-card admin-kpi-card" aria-labelledby="home-users-title">
      <div className="admin-dash-card-head">
        <div>
          <h2 id="home-users-title">Users</h2>
          <p>Add or manage users</p>
        </div>
        <Link to="/admin/users" className="admin-card-link">
          View all
        </Link>
      </div>
      <div className="admin-kpi-label">Active</div>
      <div className="admin-kpi-big">{formatInt(metrics.active_users)}</div>
      <div className="admin-kpi-split">
        <div>
          <span>Suspended</span>
          <strong>{formatInt(metrics.suspended_users)}</strong>
        </div>
        <div>
          <span>Administrators</span>
          <strong>{formatInt(metrics.admin_users)}</strong>
        </div>
        <div>
          <span>Registered</span>
          <strong>{formatInt(metrics.total_users)}</strong>
        </div>
      </div>
      <div className="admin-kpi-foot">
        <Users size={15} aria-hidden="true" />
        <span>{metrics.active_users > 0 ? `${formatInt(metrics.active_users)} of ${formatInt(metrics.total_users)} accounts active` : 'No active accounts yet'}</span>
      </div>
    </section>
  );
}

function EmailProcessingCard({ metrics, queue }: { metrics: OverviewMetric; queue: QueueStatus }) {
  return (
    <section className="admin-dash-card admin-kpi-card" aria-labelledby="home-email-title">
      <div className="admin-dash-card-head">
        <div>
          <h2 id="home-email-title">Email processing</h2>
          <p>Incoming, outgoing, and queue health</p>
        </div>
        <Link to="/admin/email" className="admin-card-link">
          Email logs
        </Link>
      </div>
      <div className="admin-kpi-label">Total processed</div>
      <div className="admin-kpi-big">{formatInt(metrics.total_emails)}</div>
      <div className="admin-direction-split">
        <div className="admin-direction-pill">
          <span className="admin-direction-icon admin-direction-icon--in">
            <Inbox size={16} aria-hidden="true" />
          </span>
          <span>
            <small>Incoming</small>
            <strong>{formatInt(metrics.incoming_emails)}</strong>
          </span>
        </div>
        <div className="admin-direction-pill">
          <span className="admin-direction-icon admin-direction-icon--out">
            <Send size={16} aria-hidden="true" />
          </span>
          <span>
            <small>Outgoing</small>
            <strong>{formatInt(metrics.outgoing_emails)}</strong>
          </span>
        </div>
      </div>
      <div className="admin-kpi-foot admin-kpi-foot--wrap">
        <span className="admin-mini-pill admin-mini-pill--warn">Queued {formatInt(queue.queued)}</span>
        <span className="admin-mini-pill admin-mini-pill--danger">Failed {formatInt(queue.failed)}</span>
        <span className="admin-mini-pill">Scheduled {formatInt(queue.scheduled_pending)}</span>
      </div>
    </section>
  );
}

function StorageCard({ metrics }: { metrics: OverviewMetric }) {
  return (
    <section className="admin-dash-card admin-kpi-card" aria-labelledby="home-storage-title">
      <div className="admin-dash-card-head">
        <div>
          <h2 id="home-storage-title">Storage</h2>
          <p>Mailbox and attachment usage</p>
        </div>
        <Link to="/admin/settings" className="admin-card-link">
          Settings
        </Link>
      </div>
      <div className="admin-kpi-label">Storage used</div>
      <div className="admin-kpi-big admin-kpi-big--storage">{formatBytes(metrics.storage_used_bytes)}</div>
      <div className="admin-kpi-split">
        <div>
          <span>Attachments</span>
          <strong>{formatBytes(metrics.attachment_used_bytes)}</strong>
        </div>
        <div>
          <span>Files</span>
          <strong>{formatInt(metrics.attachment_count)}</strong>
        </div>
        <div>
          <span>Spam ratio</span>
          <strong>{formatPercent(metrics.spam_ratio)}</strong>
        </div>
      </div>
      <div className="admin-kpi-foot">
        <ShieldCheck size={15} aria-hidden="true" />
        <span>
          {formatInt(metrics.spam_messages)} spam messages · {formatInt(metrics.rate_limit_hits_24h)} rate-limit hits (24h)
        </span>
      </div>
    </section>
  );
}

function DeliveryOverviewCard({ metrics, queue, deliveryStats }: { metrics: OverviewMetric; queue: QueueStatus; deliveryStats: Record<string, number> }) {
  const values = DELIVERY_SERIES.map((s) => ({ ...s, value: Number(deliveryStats[s.key] || 0) }));
  const max = Math.max(1, ...values.map((v) => v.value));
  const total = values.reduce((sum, v) => sum + v.value, 0);

  return (
    <section className="admin-dash-card admin-span-2" aria-labelledby="home-delivery-title">
      <div className="admin-dash-card-head">
        <div>
          <h2 id="home-delivery-title">Delivery overview</h2>
          <p>Outbound delivery states across all processed mail</p>
        </div>
        <Link to="/admin/email?tab=queue" className="admin-card-link">
          Open queue
        </Link>
      </div>

      {total === 0 ? (
        <EmptyBlock
          icon={<Send size={24} />}
          title="No outbound deliveries yet"
          text="Delivery states will appear here after the first message is sent from a mailbox."
        />
      ) : (
        <div className="admin-bars" role="list" aria-label="Outbound delivery states">
          {values.map((item) => (
            <div className="admin-bar-row" role="listitem" key={item.key}>
              <span className="admin-bar-label">{item.label}</span>
              <div className="admin-bar-track">
                <div className={cx('admin-bar-fill', `admin-bar-fill--${item.key}`)} style={{ width: `${Math.max(item.value > 0 ? 4 : 0, Math.round((item.value / max) * 100))}%` }} />
              </div>
              <span className="admin-bar-value">{formatInt(item.value)}</span>
            </div>
          ))}
        </div>
      )}

      <div className="admin-queue-strip">
        <div>
          <span>Delivered (24h)</span>
          <strong>{formatInt(queue.delivered_24h)}</strong>
        </div>
        <div>
          <span>Failed (24h)</span>
          <strong>{formatInt(queue.failed_24h)}</strong>
        </div>
        <div>
          <span>Scheduled due</span>
          <strong>{formatInt(queue.scheduled_due)}</strong>
        </div>
        <div>
          <span>Last queue activity</span>
          <strong>{queue.last_processed_at ? formatRelative(queue.last_processed_at) : 'No activity yet'}</strong>
        </div>
      </div>
    </section>
  );
}

function HealthCard({ health, queue }: { health: HealthComponent[]; queue: QueueStatus }) {
  const healthy = health.filter((h) => h.status === 'operational').length;
  const allOk = health.length > 0 && healthy === health.length;
  return (
    <section className="admin-dash-card" aria-labelledby="home-health-title">
      <div className="admin-dash-card-head">
        <div>
          <h2 id="home-health-title">System health</h2>
          <p>{allOk ? 'All components operational' : `${healthy} of ${health.length} components operational`}</p>
        </div>
        <span className={cx('admin-health-orb', allOk ? 'admin-health-orb--ok' : 'admin-health-orb--warn')} aria-hidden="true" />
      </div>
      <ul className="admin-health-list">
        {health.map((component) => (
          <li key={component.name} className="admin-health-row">
            <span className="admin-health-icon" aria-hidden="true">
              {healthIcon(component)}
            </span>
            <div className="admin-health-info">
              <div className="admin-health-name">{component.name}</div>
              <div className="admin-health-detail">{component.detail}</div>
            </div>
            <StatusBadge status={component.status} />
          </li>
        ))}
      </ul>
      <div className="admin-health-queue">
        <div className="row-between">
          <span className="admin-health-queue-title">
            <Clock size={15} aria-hidden="true" /> Queue consumer
          </span>
          <StatusBadge status={queue.failed > 0 ? 'degraded' : 'operational'} label={queue.failed > 0 ? 'Needs attention' : 'Operational'} />
        </div>
        <div className="admin-health-queue-meta">
          <span>Consumer: <code>{queue.consumer}</code></span>
          <span>Last cron: {queue.last_cron_at ? formatRelative(queue.last_cron_at) : 'Not run yet'}</span>
        </div>
      </div>
    </section>
  );
}

function SideCards({ data }: { data: AdminOverviewResponse }) {
  const alerts = buildAlerts(data);
  return (
    <div className="admin-side-stack">
      <section className="admin-dash-card" aria-labelledby="home-updates-title">
        <div className="admin-dash-card-head">
          <div>
            <h2 id="home-updates-title">Product updates</h2>
            <p>Latest changes in AeroMail</p>
          </div>
        </div>
        <div className="admin-news-list">
          {NEWS_FEED.map((item) => (
            <article className="admin-news-item" key={item.id}>
              <div className="admin-news-title">{item.title}</div>
              <div className="admin-news-meta">
                <span className="admin-news-tag">{item.tag}</span>
                <span>{formatNewsDate(item.date)}</span>
              </div>
              <p>{item.body}</p>
            </article>
          ))}
        </div>
      </section>

      <section className="admin-dash-card" aria-labelledby="home-alerts-title">
        <div className="admin-dash-card-head">
          <div>
            <h2 id="home-alerts-title">Alerts</h2>
            <p>Notifications about potential issues</p>
          </div>
          <Link to="/admin/security" className="admin-card-link">
            Review
          </Link>
        </div>
        {alerts.length === 0 ? (
          <div className="admin-alerts-empty">
            <span className="admin-alerts-empty-icon" aria-hidden="true">
              <CheckCircle2 size={26} />
            </span>
            <strong>You don&apos;t have any open alerts</strong>
            <p>Delivery, queue, and system checks are clear. To review account security, open the Security page.</p>
            <Link to="/admin/security" className="admin-card-link">
              Open security
            </Link>
          </div>
        ) : (
          <ul className="admin-alert-list">
            {alerts.map((alert, idx) => (
              <li key={`${alert.title}-${idx}`} className={cx('admin-alert-item', `admin-alert-item--${alert.tone}`)}>
                <span className="admin-alert-icon" aria-hidden="true">
                  {alert.tone === 'danger' ? <CircleAlert size={18} /> : <TriangleAlert size={18} />}
                </span>
                <div className="admin-alert-text">
                  <strong>{alert.title}</strong>
                  <span>{alert.detail}</span>
                  <Link to={alert.to} className="admin-card-link">
                    Review <ArrowUpRight size={13} aria-hidden="true" />
                  </Link>
                </div>
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  );
}

function RecentActivityCard({ data }: { data: AdminOverviewResponse }) {
  return (
    <section className="admin-dash-card admin-span-2" aria-labelledby="home-activity-title">
      <div className="admin-dash-card-head">
        <div>
          <h2 id="home-activity-title">Recent administrative activity</h2>
          <p>Audited actions from administrators and the system</p>
        </div>
        <Link to="/admin/audit" className="admin-card-link">
          View audit log
        </Link>
      </div>
      {data.recent_activity.length === 0 ? (
        <EmptyBlock
          icon={<Activity size={24} />}
          title="No administrative activity yet"
          text="Actions such as user changes, domain verification, and settings updates will appear here."
        />
      ) : (
        <div className="admin-table-scroll">
          <table className="admin-table">
            <thead>
              <tr>
                <th>When</th>
                <th>Actor</th>
                <th>Action</th>
                <th>Target</th>
                <th>IP address</th>
              </tr>
            </thead>
            <tbody>
              {data.recent_activity.map((row) => (
                <tr key={row.id}>
                  <td className="nowrap" title={row.created_at}>
                    {formatRelative(row.created_at)}
                  </td>
                  <td>
                    <span className="admin-actor">{row.actor_email || 'System'}</span>
                  </td>
                  <td>
                    <span className="admin-action-human">{humanizeAction(row.action)}</span>
                    <span className="admin-action-code">{row.action}</span>
                  </td>
                  <td>
                    {row.target_type ? (
                      <>
                        <span className="admin-target-type">{row.target_type}</span>
                        {row.target_id && <span className="admin-target-id"> {row.target_id}</span>}
                      </>
                    ) : (
                      <span className="muted">—</span>
                    )}
                  </td>
                  <td className="mono admin-ip">{row.ip || '—'}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}

export default function HomePage() {
  const { data, loading, error, reload } = useAdminData<AdminOverviewResponse>('/api/admin/overview');
  const [bannerDismissed, setBannerDismissed] = useState<boolean>(readDismissed);
  const [privacyOpen, setPrivacyOpen] = useState(false);

  const dismissBanner = () => {
    setBannerDismissed(true);
    try {
      window.localStorage.setItem(DASHBOARD_ALERTS_KEY, '1');
    } catch {
      // Local storage can be unavailable in locked-down browsers.
    }
  };

  return (
    <div className="admin-page">
      <PageHeader
        title="Home"
        subtitle={
          data ? (
            <>
              Workspace overview for <strong>{data.scope.domain_admin ? 'your assigned domains' : 'AeroMail'}</strong>
            </>
          ) : (
            'Overview of users, mail delivery, domains, and system health'
          )
        }
        actions={
          <>
            <button type="button" className="icon-btn" onClick={reload} title="Refresh overview" aria-label="Refresh overview" disabled={loading}>
              <RefreshCw size={18} className={loading ? 'admin-spin' : undefined} />
            </button>
            <Link to="/admin/domains" className="btn btn-secondary btn-sm">
              <Globe size={15} aria-hidden="true" /> Domains
            </Link>
          </>
        }
      />

      {!bannerDismissed && (
        <div className="admin-privacy-banner" role="note">
          <span className="admin-privacy-icon" aria-hidden="true">
            <TriangleAlert size={18} />
          </span>
          <p>
            Your admin account can view delivery metadata and activity records. Message content stays private: only a
            Super Administrator can request it, with a written reason, and every request is logged.
          </p>
          <div className="admin-privacy-actions">
            <button type="button" className="admin-banner-btn" onClick={dismissBanner}>
              Dismiss
            </button>
            <button type="button" className="admin-banner-btn" onClick={() => setPrivacyOpen(true)}>
              Learn more
            </button>
            <button type="button" className="icon-btn xs admin-banner-close" onClick={dismissBanner} aria-label="Dismiss privacy notice">
              <X size={15} />
            </button>
          </div>
        </div>
      )}

      {loading && !data ? (
        <LoadingBlock label="Loading workspace overview…" />
      ) : error && !data ? (
        <ErrorBlock message={error} onRetry={reload} />
      ) : data ? (
        <>
          {error && (
            <div className="admin-inline-error" role="alert">
              <CircleAlert size={16} aria-hidden="true" /> {error}
            </div>
          )}
          <div className="admin-dash-grid">
            <UsersCard metrics={data.metrics} />
            <EmailProcessingCard metrics={data.metrics} queue={data.queue} />
            <StorageCard metrics={data.metrics} />
            <DeliveryOverviewCard metrics={data.metrics} queue={data.queue} deliveryStats={data.delivery_stats} />
            <HealthCard health={data.health} queue={data.queue} />
            <RecentActivityCard data={data} />
            <SideCards data={data} />
          </div>
        </>
      ) : null}

      <Modal
        open={privacyOpen}
        onClose={() => setPrivacyOpen(false)}
        title="Privacy and administrative access"
        subtitle="How AeroMail protects message content"
        footer={
          <button type="button" className="btn btn-primary" onClick={() => setPrivacyOpen(false)}>
            Got it
          </button>
        }
      >
        <div className="admin-modal-copy">
          <p>
            Administrators can see the metadata needed to run the mail platform: sender and recipient addresses, delivery
            status, message size, timestamps, provider responses, and error details. Subjects, previews, bodies, and
            attachments are excluded from those lists.
          </p>
          <p>
            Access to message content is limited to the <strong>Super Administrator</strong> role. A request needs a written
            reason of at least 10 characters and creates two records: an entry in the content access register and an entry
            in the audit log. Other administrator roles cannot call this action, even if they can view delivery logs.
          </p>
          <p>
            Use the narrowest role that fits each person&apos;s work. Support and Domain Administrators can help users without
            seeing message content. Domain Administrators only see data for the domains assigned to them.
          </p>
        </div>
      </Modal>
    </div>
  );
}
