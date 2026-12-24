import { useEffect, useMemo, useState } from 'react';
import {
  ChevronDown,
  ChevronRight,
  CircleAlert,
  Copy,
  RefreshCw,
  ScrollText,
  Search,
} from 'lucide-react';
import { qs } from '../lib/api';
import { useAuth } from '../lib/auth';
import type { AdminAuditResponse } from '../../shared/types';
import { cx, formatAdminDate, formatRelative } from '../lib/format';
import {
  CopyButton,
  EmptyBlock,
  ErrorBlock,
  ForbiddenBlock,
  LoadingBlock,
  PageHeader,
  Pagination,
  errorMessage,
  formatInt,
  humanizeAction,
  useAdminData,
  useDebouncedValue,
} from './ui';

export default function AuditPage() {
  const { can } = useAuth();
  const allowed = can('audit.view');

  const [search, setSearch] = useState('');
  const [actionFilter, setActionFilter] = useState('');
  const [page, setPage] = useState(1);
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const debouncedSearch = useDebouncedValue(search.trim(), 300);

  useEffect(() => {
    setPage(1);
  }, [debouncedSearch, actionFilter]);

  const url = useMemo(
    () =>
      allowed
        ? `/api/admin/audit${qs({
            q: debouncedSearch || undefined,
            action: actionFilter || undefined,
            page,
            limit: 25,
          })}`
        : null,
    [allowed, debouncedSearch, actionFilter, page],
  );
  const { data, loading, error, reload } = useAdminData<AdminAuditResponse>(url);

  if (!allowed) {
    return (
      <div className="admin-page">
        <ForbiddenBlock
          title="The audit log is not available to your role"
          text="Viewing administrative audit records requires the Audit permission. Ask a Super Administrator if you need this access."
        />
      </div>
    );
  }

  const hasFilters = Boolean(search || actionFilter);
  const clearFilters = () => {
    setSearch('');
    setActionFilter('');
  };

  const toggleExpanded = (id: string) => {
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const metadataString = (value: unknown): string => {
    try {
      if (value === undefined || value === null) return '';
      return JSON.stringify(value, null, 2);
    } catch {
      return String(value);
    }
  };

  return (
    <div className="admin-page">
      <PageHeader
        title="Audit log"
        subtitle="An append-only record of administrative changes, security events, and sign-ins. Domain Administrators only see their own actions."
        actions={
          <button
            type="button"
            className="icon-btn"
            onClick={reload}
            title="Refresh audit log"
            aria-label="Refresh audit log"
            disabled={loading}
          >
            <RefreshCw size={18} className={loading ? 'admin-spin' : undefined} />
          </button>
        }
      />

      <div className="admin-toolbar-card">
        <div className="admin-search-field">
          <Search size={17} aria-hidden="true" />
          <input
            type="search"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Search by actor, action, or target"
            aria-label="Search audit log by actor, action, or target"
          />
        </div>
        <div className="admin-toolbar-filters">
          <label className="admin-inline-select">
            <span>Action</span>
            <select
              className="select input-sm admin-action-select"
              value={actionFilter}
              onChange={(e) => setActionFilter(e.target.value)}
              aria-label="Filter audit log by action"
            >
              <option value="">All actions</option>
              {(data?.actions || []).map((action) => (
                <option key={action} value={action}>
                  {humanizeAction(action)} ({action})
                </option>
              ))}
            </select>
          </label>
          {hasFilters && (
            <button type="button" className="btn btn-ghost btn-sm" onClick={clearFilters}>
              Clear filters
            </button>
          )}
        </div>
      </div>

      {loading && !data ? (
        <LoadingBlock label="Loading audit log…" />
      ) : error && !data ? (
        <ErrorBlock message={error} onRetry={reload} />
      ) : data ? (
        <>
          {error && (
            <div className="admin-inline-error" role="alert">
              <CircleAlert size={16} aria-hidden="true" /> {error}
              <button type="button" className="btn btn-ghost btn-sm" onClick={reload}>
                Retry
              </button>
            </div>
          )}

          <section className="admin-card admin-table-card" aria-label="Audit log entries">
            <div className="admin-table-card-head">
              <div>
                <h2>Recorded events</h2>
                <p>
                  {formatInt(data.total)} {data.total === 1 ? 'entry' : 'entries'} in your scope
                  {data.logs.length > 0 && !loading ? ' · expand a row to inspect its metadata' : ''}
                </p>
              </div>
              {loading && <RefreshCw size={18} className="admin-spin admin-muted-icon" aria-label="Refreshing" />}
            </div>

            {data.logs.length === 0 ? (
              <EmptyBlock
                icon={<ScrollText size={26} />}
                title={hasFilters ? 'No audit entries match these filters' : 'No audit entries yet'}
                text={
                  hasFilters
                    ? 'Try another actor, action, or target. Clear the filters to see every recorded event.'
                    : 'Sign-ins, account changes, domain verification, and settings updates will be recorded here.'
                }
                action={
                  hasFilters ? (
                    <button type="button" className="btn btn-secondary btn-sm" onClick={clearFilters}>
                      Clear filters
                    </button>
                  ) : undefined
                }
              />
            ) : (
              <>
                <div className="admin-table-scroll">
                  <table className="admin-table admin-audit-table">
                    <thead>
                      <tr>
                        <th className="admin-th-narrow" aria-label="Expand" />
                        <th>When</th>
                        <th>Actor</th>
                        <th>Action</th>
                        <th>Target</th>
                        <th>IP address</th>
                      </tr>
                    </thead>
                    <tbody>
                      {data.logs.map((row) => {
                        const isOpen = expanded.has(row.id);
                        const meta = metadataString(row.metadata);
                        const hasMeta = Boolean(meta && meta !== '{}' && meta !== '[]');
                        return (
                          <FragmentRow
                            key={row.id}
                            row={row}
                            isOpen={isOpen}
                            hasMeta={hasMeta}
                            meta={meta}
                            onToggle={() => toggleExpanded(row.id)}
                          />
                        );
                      })}
                    </tbody>
                  </table>
                </div>
                <Pagination page={data.page} totalPages={data.total_pages} total={data.total} onPage={setPage} itemLabel="entries" />
              </>
            )}
          </section>

          <div className="admin-card-footnote admin-audit-footnote">
            <ScrollText size={14} aria-hidden="true" /> Audit entries are written by the Worker on every privileged action.
            Passwords, temporary passwords, API keys, and message content are never written to the audit log.
          </div>
        </>
      ) : null}
    </div>
  );
}

function FragmentRow({
  row,
  isOpen,
  hasMeta,
  meta,
  onToggle,
}: {
  row: AdminAuditResponse['logs'][number];
  isOpen: boolean;
  hasMeta: boolean;
  meta: string;
  onToggle: () => void;
}) {
  return (
    <>
      <tr className={cx(isOpen && 'admin-audit-row--open')}>
        <td>
          <button
            type="button"
            className="icon-btn xs"
            onClick={onToggle}
            aria-expanded={isOpen}
            aria-label={isOpen ? 'Hide event metadata' : 'Show event metadata'}
            title={isOpen ? 'Hide metadata' : 'Show metadata'}
            disabled={!hasMeta}
          >
            {isOpen ? <ChevronDown size={16} /> : <ChevronRight size={16} />}
          </button>
        </td>
        <td className="nowrap" title={formatAdminDate(row.created_at)}>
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
          {row.target_type || row.target_id ? (
            <>
              {row.target_type && <span className="admin-target-type">{row.target_type}</span>}
              {row.target_id && (
                <span className="admin-target-id" title={row.target_id}>
                  {' '}
                  {row.target_id}
                </span>
              )}
            </>
          ) : (
            <span className="muted">—</span>
          )}
        </td>
        <td className="mono admin-ip">{row.ip || '—'}</td>
      </tr>
      {isOpen && (
        <tr className="admin-audit-meta-row">
          <td />
          <td colSpan={5}>
            {hasMeta ? (
              <div className="admin-audit-meta">
                <div className="admin-audit-meta-head">
                  <span>Event metadata</span>
                  <CopyButton compact value={meta} label="Copy metadata" />
                </div>
                <pre>{meta}</pre>
              </div>
            ) : (
              <span className="muted small">This event has no additional metadata.</span>
            )}
          </td>
        </tr>
      )}
    </>
  );
}
