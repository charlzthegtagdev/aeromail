import { Link } from 'react-router-dom';
import {
  Activity,
  ArrowRight,
  CircleAlert,
  FileWarning,
  Gauge,
  Inbox,
  LockKeyhole,
  RefreshCw,
  ShieldAlert,
  ShieldCheck,
} from 'lucide-react';
import { useAuth } from '../lib/auth';
import type { AdminSecurityResponse } from '../../shared/types';
import { cx, formatAdminDate, formatRelative } from '../lib/format';
import {
  EmptyBlock,
  ErrorBlock,
  ForbiddenBlock,
  InlineNotice,
  LoadingBlock,
  PageHeader,
  StatusBadge,
  formatInt,
  formatPercent,
  humanizeAction,
  useAdminData,
} from './ui';

export default function SecurityPage() {
  const { can } = useAuth();
  const allowed = can('security.manage');
  const { data, loading, error, reload } = useAdminData<AdminSecurityResponse>(allowed ? '/api/admin/security' : null);

  if (!allowed) {
    return (
      <div className="admin-page">
        <ForbiddenBlock
          title="Security monitoring is restricted"
          text="Spam statistics, rate-limit monitoring, and the content access register need the Security permission, which is held by Super Administrators and Administrators."
        />
      </div>
    );
  }

  const sec = data;
  const maxDomain = Math.max(1, ...(sec?.spam.top_sender_domains.map((d) => d.count) || [1]));

  return (
    <div className="admin-page">
      <PageHeader
        title="Security"
        subtitle="Abuse prevention, spam trends, rate-limit monitoring, and privacy access records."
        actions={
          <>
            <button
              type="button"
              className="icon-btn"
              onClick={reload}
              title="Refresh security data"
              aria-label="Refresh security data"
              disabled={loading}
            >
              <RefreshCw size={18} className={loading ? 'admin-spin' : undefined} />
            </button>
            <Link to="/admin/email?tab=spam" className="btn btn-secondary btn-sm">
              Spam &amp; rate limits <ArrowRight size={14} aria-hidden="true" />
            </Link>
          </>
        }
      />

      <InlineNotice tone="info">
        <strong>Privacy reminder:</strong> Security monitoring uses delivery metadata, counters, and audit records. It does
        not expose message subjects, bodies, or attachments. Content access is logged in the register below and can only be
        requested by a Super Administrator with a written reason.
      </InlineNotice>

      {loading && !sec ? (
        <LoadingBlock label="Loading security metrics…" />
      ) : error && !sec ? (
        <ErrorBlock message={error} onRetry={reload} />
      ) : sec ? (
        <>
          {error && (
            <div className="admin-inline-error" role="alert">
              <CircleAlert size={16} aria-hidden="true" /> {error}
              <button type="button" className="btn btn-ghost btn-sm" onClick={reload}>
                Retry
              </button>
            </div>
          )}

          <div className="admin-stats-grid admin-stats-grid--6">
            <div className="admin-stat-card admin-stat-card--danger">
              <div className="admin-stat-top">
                <span className="admin-stat-icon" aria-hidden="true">
                  <ShieldAlert size={17} />
                </span>
                <span className="admin-stat-label">Spam messages</span>
              </div>
              <div className="admin-stat-value">{formatInt(sec.spam.total_spam)}</div>
              <div className="admin-stat-hint">Currently in spam folders</div>
            </div>
            <div className="admin-stat-card admin-stat-card--warn">
              <div className="admin-stat-top">
                <span className="admin-stat-icon" aria-hidden="true">
                  <Gauge size={17} />
                </span>
                <span className="admin-stat-label">Spam ratio</span>
              </div>
              <div className="admin-stat-value">{formatPercent(sec.spam.spam_ratio)}</div>
              <div className="admin-stat-hint">Of inbound mail in the last 30 days</div>
            </div>
            <div className="admin-stat-card admin-stat-card--warn">
              <div className="admin-stat-top">
                <span className="admin-stat-icon" aria-hidden="true">
                  <FileWarning size={17} />
                </span>
                <span className="admin-stat-label">Reported spam (30d)</span>
              </div>
              <div className="admin-stat-value">{formatInt(sec.spam.reported_last_30d)}</div>
              <div className="admin-stat-hint">Spam messages updated in 30 days</div>
            </div>
            <div className="admin-stat-card admin-stat-card--info">
              <div className="admin-stat-top">
                <span className="admin-stat-icon" aria-hidden="true">
                  <Inbox size={17} />
                </span>
                <span className="admin-stat-label">Inbound (30d)</span>
              </div>
              <div className="admin-stat-value">{formatInt(sec.spam.inbound_last_30d)}</div>
              <div className="admin-stat-hint">Inbound delivery events</div>
            </div>
            <div className="admin-stat-card admin-stat-card--info">
              <div className="admin-stat-top">
                <span className="admin-stat-icon" aria-hidden="true">
                  <Activity size={17} />
                </span>
                <span className="admin-stat-label">Rate-limit hits (24h)</span>
              </div>
              <div className="admin-stat-value">{formatInt(sec.rate_limits.hits_24h)}</div>
              <div className="admin-stat-hint">Blocked abusive requests</div>
            </div>
            <div className="admin-stat-card admin-stat-card--violet">
              <div className="admin-stat-top">
                <span className="admin-stat-icon" aria-hidden="true">
                  <Activity size={17} />
                </span>
                <span className="admin-stat-label">Rate-limit hits (7d)</span>
              </div>
              <div className="admin-stat-value">{formatInt(sec.rate_limits.hits_7d)}</div>
              <div className="admin-stat-hint">Last seven days</div>
            </div>
          </div>

          <div className="admin-two-col">
            <section className="admin-card" aria-labelledby="security-spam-domains">
              <div className="admin-table-card-head admin-table-card-head--plain">
                <div>
                  <h2 id="security-spam-domains">Top spam sender domains</h2>
                  <p>Where spam in user spam folders comes from</p>
                </div>
              </div>
              {sec.spam.top_sender_domains.length === 0 ? (
                <EmptyBlock
                  icon={<ShieldCheck size={24} />}
                  title="No spam senders recorded"
                  text="Spam senders appear when incoming messages are classified as spam or reported by users."
                />
              ) : (
                <div className="admin-bars admin-bars--compact">
                  {sec.spam.top_sender_domains.map((item) => (
                    <div className="admin-bar-row" key={item.domain}>
                      <span className="admin-bar-label admin-bar-label--wide" title={item.domain || 'Unknown'}>
                        {item.domain || 'Unknown'}
                      </span>
                      <div className="admin-bar-track">
                        <div
                          className="admin-bar-fill admin-bar-fill--failed"
                          style={{ width: `${Math.max(4, Math.round((item.count / maxDomain) * 100))}%` }}
                        />
                      </div>
                      <span className="admin-bar-value">{formatInt(item.count)}</span>
                    </div>
                  ))}
                </div>
              )}
            </section>

            <section className="admin-card" aria-labelledby="security-rate-limits">
              <div className="admin-table-card-head admin-table-card-head--plain">
                <div>
                  <h2 id="security-rate-limits">Rate-limit events</h2>
                  <p>Recent requests stopped by login and abuse throttles</p>
                </div>
              </div>
              {sec.rate_limits.recent.length === 0 ? (
                <EmptyBlock
                  icon={<Gauge size={24} />}
                  title="No rate-limit events"
                  text="Blocked sign-in brute-force and abuse attempts will be listed here."
                />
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
                          <td className="nowrap" title={formatAdminDate(hit.created_at)}>
                            {formatRelative(hit.created_at)}
                          </td>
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
            <section className="admin-card" aria-labelledby="security-content-access">
              <div className="admin-table-card-head admin-table-card-head--plain">
                <div>
                  <h2 id="security-content-access">Content access register</h2>
                  <p>Audited Super Administrator requests to view message content</p>
                </div>
              </div>
              {sec.content_access.length === 0 ? (
                <EmptyBlock
                  icon={<LockKeyhole size={24} />}
                  title="No content access requests"
                  text="No administrator has requested access to private message content. Every request, if made, is recorded here with its reason."
                />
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
                          <td className="nowrap" title={formatAdminDate(entry.created_at)}>
                            {formatRelative(entry.created_at)}
                          </td>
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
              <div className="admin-card-footnote">
                <LockKeyhole size={14} aria-hidden="true" /> Content access is limited to Super Administrators and always
                creates an audit record.
              </div>
            </section>

            <section className="admin-card" aria-labelledby="security-recent-audit">
              <div className="admin-table-card-head admin-table-card-head--plain">
                <div>
                  <h2 id="security-recent-audit">Recent security audit</h2>
                  <p>Authentication and administrative events</p>
                </div>
                <Link to="/admin/audit" className="admin-card-link">
                  Full audit log <ArrowRight size={13} aria-hidden="true" />
                </Link>
              </div>
              {sec.recent_audit.length === 0 ? (
                <EmptyBlock
                  icon={<ShieldCheck size={24} />}
                  title="No security events yet"
                  text="Sign-ins, password changes, and administrative actions will be listed here."
                />
              ) : (
                <div className="admin-table-scroll admin-table-scroll--tall">
                  <table className="admin-table">
                    <thead>
                      <tr>
                        <th>When</th>
                        <th>Actor</th>
                        <th>Action</th>
                        <th>Status</th>
                      </tr>
                    </thead>
                    <tbody>
                      {sec.recent_audit.map((ev) => (
                        <tr key={ev.id}>
                          <td className="nowrap" title={formatAdminDate(ev.created_at)}>
                            {formatRelative(ev.created_at)}
                          </td>
                          <td>{ev.actor_email || 'System'}</td>
                          <td>
                            <span className="admin-action-human">{humanizeAction(ev.action)}</span>
                            <span className="admin-action-code">{ev.action}</span>
                          </td>
                          <td>
                            <StatusBadge
                              status={ev.action.includes('failed') ? 'failed' : 'ok'}
                              label={ev.action.includes('failed') ? 'Failed' : 'Recorded'}
                            />
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </section>
          </div>

          <div className={cx('admin-security-footnote')}>
            <ShieldCheck size={15} aria-hidden="true" /> All checks above are computed on the server. Counters reflect only
            the data your role is allowed to see.
          </div>
        </>
      ) : null}
    </div>
  );
}
