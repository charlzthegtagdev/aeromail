import { useEffect, useMemo, useState, type FormEvent } from 'react';
import { useSearchParams } from 'react-router-dom';
import {
  Ban,
  CircleAlert,
  Copy,
  KeyRound,
  LoaderCircle,
  Pencil,
  Plus,
  Power,
  RefreshCw,
  Search,
  Trash2,
  TriangleAlert,
  UserPlus,
  Users,
} from 'lucide-react';
import { api, qs } from '../lib/api';
import { useAuth } from '../lib/auth';
import { useToast } from '../lib/toast';
import { Modal } from '../components/Modal';
import { Avatar } from '../components/Avatar';
import {
  type AdminUserRow,
  type AdminUserUpdateInput,
  type AdminUsersResponse,
  type RoleId,
} from '../../shared/types';
import { cx, formatBytes, formatRelative, formatStoragePercent } from '../lib/format';
import {
  ConfirmModal,
  CopyButton,
  EmptyBlock,
  ErrorBlock,
  InlineNotice,
  LoadingBlock,
  PageHeader,
  Pagination,
  RoleBadge,
  StatusBadge,
  errorMessage,
  formatInt,
  roleLabel,
  useAdminData,
  useDebouncedValue,
} from './ui';

const ALL_ROLES: RoleId[] = ['super_admin', 'admin', 'support_admin', 'domain_admin', 'read_only', 'user'];
// 0 means unlimited for both storage and daily sending.
const DEFAULT_QUOTA_MB = 0;
const DEFAULT_DAILY_LIMIT = 0;

interface CreateForm {
  display_name: string;
  local_part: string;
  domain_id: string;
  role_id: RoleId;
  storage_quota_mb: string;
  daily_send_limit: string;
  password: string;
}

interface EditForm {
  display_name: string;
  role_id: RoleId;
  status: 'active' | 'suspended';
  storage_quota_mb: string;
  daily_send_limit: string;
  domain_id: string;
  assigned_domain_ids: string[];
}

interface TempCreds {
  mode: 'created' | 'reset';
  email: string;
  password: string;
}

export default function UsersPage() {
  const { user, can } = useAuth();
  const toast = useToast();
  const [searchParams] = useSearchParams();

  const [search, setSearch] = useState(() => searchParams.get('q') || '');
  const [roleFilter, setRoleFilter] = useState('');
  const [statusFilter, setStatusFilter] = useState('');
  const [page, setPage] = useState(1);
  const debouncedSearch = useDebouncedValue(search.trim(), 300);

  useEffect(() => {
    const qp = searchParams.get('q');
    if (qp !== null) {
      setSearch(qp);
      setPage(1);
    }
  }, [searchParams]);

  useEffect(() => {
    setPage(1);
  }, [debouncedSearch, roleFilter, statusFilter]);

  const listUrl = useMemo(
    () =>
      `/api/admin/users${qs({
        q: debouncedSearch || undefined,
        role: roleFilter || undefined,
        status: statusFilter || undefined,
        page,
        limit: 20,
      })}`,
    [debouncedSearch, roleFilter, statusFilter, page],
  );
  const { data, loading, error, reload } = useAdminData<AdminUsersResponse>(listUrl);

  const [createOpen, setCreateOpen] = useState(false);
  const [createForm, setCreateForm] = useState<CreateForm | null>(null);
  const [createError, setCreateError] = useState<string | null>(null);
  const [createSaving, setCreateSaving] = useState(false);

  const [editTarget, setEditTarget] = useState<AdminUserRow | null>(null);
  const [editForm, setEditForm] = useState<EditForm | null>(null);
  const [editOriginalDomain, setEditOriginalDomain] = useState('');
  const [editError, setEditError] = useState<string | null>(null);
  const [editSaving, setEditSaving] = useState(false);

  const [suspendTarget, setSuspendTarget] = useState<AdminUserRow | null>(null);
  const [resetTarget, setResetTarget] = useState<AdminUserRow | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<AdminUserRow | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [tempCreds, setTempCreds] = useState<TempCreds | null>(null);

  const currentUserId = user?.id || '';
  const isGlobalManager = user?.role === 'super_admin' || user?.role === 'admin';
  const canManage = can('users.manage');
  const canDelete = can('users.delete');

  const verifiedDomains = useMemo(
    () => (data?.all_domains || []).filter((d) => d.status === 'verified'),
    [data],
  );

  const canEditTarget = (row: AdminUserRow): boolean => {
    if (!canManage || !user) return false;
    if (row.id === user.id) return true;
    if (!isGlobalManager) return row.role === 'user';
    if (user.role === 'admin' && row.role === 'super_admin') return false;
    return true;
  };

  const canResetTarget = (row: AdminUserRow): boolean => canEditTarget(row) && row.id !== user?.id;

  const canDeleteTarget = (row: AdminUserRow): boolean => {
    if (!canDelete || !user || row.id === user.id) return false;
    if (row.role === 'super_admin' && user.role !== 'super_admin') return false;
    if (!isGlobalManager && row.role !== 'user') return false;
    return true;
  };

  const openCreate = () => {
    if (!data) return;
    const defaultRole =
      data.available_roles.find((r) => r.id === 'user')?.id || data.available_roles[0]?.id || 'user';
    const firstDomain = verifiedDomains[0]?.id || data.all_domains[0]?.id || '';
    setCreateForm({
      display_name: '',
      local_part: '',
      domain_id: firstDomain,
      role_id: defaultRole,
      storage_quota_mb: String(DEFAULT_QUOTA_MB),
      daily_send_limit: String(DEFAULT_DAILY_LIMIT),
      password: '',
    });
    setCreateError(null);
    setCreateOpen(true);
  };

  const submitCreate = async (e: FormEvent) => {
    e.preventDefault();
    if (!createForm) return;
    setCreateError(null);
    const displayName = createForm.display_name.trim();
    const local = createForm.local_part.trim().toLowerCase();
    if (!displayName) {
      setCreateError('Enter a display name.');
      return;
    }
    if (!/^[a-z0-9][a-z0-9._-]{0,63}$/.test(local)) {
      setCreateError('Use a valid email local part: lowercase letters, numbers, dots, hyphens, or underscores.');
      return;
    }
    if (!createForm.domain_id) {
      setCreateError('Choose a verified domain for this account.');
      return;
    }
    const quota = Number(createForm.storage_quota_mb);
    const limit = Number(createForm.daily_send_limit);
    if (!Number.isFinite(quota) || quota < 0) {
      setCreateError('Storage quota must be 0 (unlimited) or a positive number.');
      return;
    }
    if (!Number.isFinite(limit) || limit < 0) {
      setCreateError('Daily send limit must be 0 (unlimited) or a positive number.');
      return;
    }
    if (createForm.password && createForm.password.length < 8) {
      setCreateError('The optional password must be at least 8 characters. Leave it blank to generate a temporary password.');
      return;
    }

    const domain = data?.all_domains.find((d) => d.id === createForm.domain_id);
    if (!domain) {
      setCreateError('The selected domain is no longer available.');
      return;
    }
    if (domain.status !== 'verified') {
      setCreateError('This domain is not verified yet. Verify its DNS records on the Domains page before creating mailboxes on it.');
      return;
    }

    setCreateSaving(true);
    try {
      const res = await api<{ id: string; email: string; temporary_password: string | null }>('/api/admin/users', {
        method: 'POST',
        body: {
          display_name: displayName,
          email: `${local}@${domain.name}`,
          password: createForm.password ? createForm.password : undefined,
          role_id: createForm.role_id,
          storage_quota_mb: Math.floor(quota),
          daily_send_limit: Math.floor(limit),
        },
      });
      setCreateOpen(false);
      setCreateForm(null);
      if (res.temporary_password) {
        setTempCreds({ mode: 'created', email: res.email, password: res.temporary_password });
      } else {
        toast.success(`Created ${res.email}`);
      }
      reload();
    } catch (err) {
      const message = errorMessage(err);
      setCreateError(message);
      toast.error(message);
    } finally {
      setCreateSaving(false);
    }
  };

  const openEdit = (row: AdminUserRow) => {
    const primary = row.domains.find((d) => d.is_primary) || row.domains[0];
    const domainId = primary?.id || '';
    setEditTarget(row);
    setEditForm({
      display_name: row.display_name,
      role_id: row.role,
      status: row.status,
      storage_quota_mb: String(row.storage_quota_mb),
      daily_send_limit: String(row.daily_send_limit),
      domain_id: domainId,
      assigned_domain_ids: row.assigned_domain_ids || [],
    });
    setEditOriginalDomain(domainId);
    setEditError(null);
  };

  const submitEdit = async (e: FormEvent) => {
    e.preventDefault();
    if (!editTarget || !editForm || !user) return;
    setEditError(null);
    const displayName = editForm.display_name.trim();
    if (!displayName) {
      setEditError('Display name cannot be empty.');
      return;
    }
    const quota = Number(editForm.storage_quota_mb);
    const limit = Number(editForm.daily_send_limit);
    if (!Number.isFinite(quota) || quota < 0) {
      setEditError('Storage quota must be 0 (unlimited) or a positive number.');
      return;
    }
    if (!Number.isFinite(limit) || limit < 0) {
      setEditError('Daily send limit must be 0 (unlimited) or a positive number.');
      return;
    }

    const isSelf = editTarget.id === user.id;
    const canChangeRole = isGlobalManager && !isSelf && !(user.role === 'admin' && editTarget.role === 'super_admin');
    const canChangeStatus = !isSelf;
    const canChangeDomain = !isSelf && editForm.domain_id !== editOriginalDomain;

    const body: AdminUserUpdateInput = {
      display_name: displayName,
      storage_quota_mb: Math.floor(quota),
      daily_send_limit: Math.floor(limit),
    };
    if (canChangeRole && editForm.role_id !== editTarget.role) body.role_id = editForm.role_id;
    if (canChangeStatus && editForm.status !== editTarget.status) body.status = editForm.status;
    if (canChangeDomain && editForm.domain_id) body.domain_id = editForm.domain_id;
    if (isGlobalManager && editForm.role_id === 'domain_admin') {
      body.assigned_domain_ids = editForm.assigned_domain_ids;
    }

    setEditSaving(true);
    try {
      const res = await api<{ ok: boolean; user?: AdminUserRow }>(`/api/admin/users/${editTarget.id}`, {
        method: 'PATCH',
        body,
      });
      setEditTarget(null);
      setEditForm(null);
      const newEmail = res.user?.email && res.user.email !== editTarget.email ? ` Email is now ${res.user.email}.` : '';
      toast.success(`${displayName} updated.${newEmail}`);
      reload();
    } catch (err) {
      const message = errorMessage(err);
      setEditError(message);
      toast.error(message);
    } finally {
      setEditSaving(false);
    }
  };

  const doReactivate = async (row: AdminUserRow) => {
    setBusyId(row.id);
    try {
      await api(`/api/admin/users/${row.id}`, { method: 'PATCH', body: { status: 'active' } });
      toast.success(`${row.display_name} can sign in again.`);
      reload();
    } catch (err) {
      toast.error(errorMessage(err));
    } finally {
      setBusyId(null);
    }
  };

  const confirmSuspend = async () => {
    if (!suspendTarget) return;
    setBusyId(suspendTarget.id);
    try {
      await api(`/api/admin/users/${suspendTarget.id}`, { method: 'PATCH', body: { status: 'suspended' } });
      toast.success(`${suspendTarget.display_name} was suspended and signed out everywhere.`);
      setSuspendTarget(null);
      reload();
    } catch (err) {
      toast.error(errorMessage(err));
    } finally {
      setBusyId(null);
    }
  };

  const confirmReset = async () => {
    if (!resetTarget) return;
    setBusyId(resetTarget.id);
    try {
      const res = await api<{ email: string; temporary_password: string }>(
        `/api/admin/users/${resetTarget.id}/reset-password`,
        { method: 'POST', body: {} },
      );
      setResetTarget(null);
      setTempCreds({ mode: 'reset', email: res.email, password: res.temporary_password });
      reload();
    } catch (err) {
      toast.error(errorMessage(err));
    } finally {
      setBusyId(null);
    }
  };

  const confirmDelete = async () => {
    if (!deleteTarget) return;
    setBusyId(deleteTarget.id);
    try {
      await api(`/api/admin/users/${deleteTarget.id}`, { method: 'DELETE' });
      toast.success(`${deleteTarget.email} was deleted.`);
      setDeleteTarget(null);
      if (data && data.users.length === 1 && page > 1) setPage(page - 1);
      else reload();
    } catch (err) {
      toast.error(errorMessage(err));
    } finally {
      setBusyId(null);
    }
  };

  const clearFilters = () => {
    setSearch('');
    setRoleFilter('');
    setStatusFilter('');
  };

  const primaryDomainForEdit = editTarget?.domains.find((d) => d.is_primary)?.id || editTarget?.domains[0]?.id || '';

  const editDomainOptions = useMemo(() => {
    const map = new Map<string, { id: string; name: string; verified: boolean }>();
    for (const d of data?.all_domains || []) {
      map.set(d.id, { id: d.id, name: d.name, verified: d.status === 'verified' });
    }
    if (editTarget) {
      const primary = editTarget.domains.find((d) => d.is_primary) || editTarget.domains[0];
      if (primary && !map.has(primary.id)) {
        map.set(primary.id, { id: primary.id, name: primary.name, verified: true });
      }
    }
    return Array.from(map.values()).filter((d) => d.verified || d.id === editOriginalDomain);
  }, [data, editTarget, editOriginalDomain]);

  const hasFilters = Boolean(search || roleFilter || statusFilter);

  return (
    <div className="admin-page">
      <PageHeader
        title="Directory"
        subtitle="Create accounts, manage roles and domains, set quotas, and control access."
        actions={
          <>
            <button
              type="button"
              className="icon-btn"
              onClick={reload}
              title="Refresh users"
              aria-label="Refresh users"
              disabled={loading}
            >
              <RefreshCw size={18} className={loading ? 'admin-spin' : undefined} />
            </button>
            {canManage && (
              <button type="button" className="btn btn-primary btn-sm" onClick={openCreate} disabled={!data}>
                <UserPlus size={16} aria-hidden="true" /> Add user
              </button>
            )}
          </>
        }
      />

      <div className="admin-toolbar-card">
        <div className="admin-search-field">
          <Search size={17} aria-hidden="true" />
          <input
            type="search"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Search by name or email"
            aria-label="Search users by name or email"
          />
        </div>
        <div className="admin-toolbar-filters">
          <label className="admin-inline-select">
            <span>Role</span>
            <select className="select input-sm" value={roleFilter} onChange={(e) => setRoleFilter(e.target.value)} aria-label="Filter by role">
              <option value="">All roles</option>
              {ALL_ROLES.map((role) => (
                <option key={role} value={role}>
                  {roleLabel(role)}
                </option>
              ))}
            </select>
          </label>
          <label className="admin-inline-select">
            <span>Status</span>
            <select className="select input-sm" value={statusFilter} onChange={(e) => setStatusFilter(e.target.value)} aria-label="Filter by status">
              <option value="">All statuses</option>
              <option value="active">Active</option>
              <option value="suspended">Suspended</option>
            </select>
          </label>
          {hasFilters && (
            <button type="button" className="btn btn-ghost btn-sm" onClick={clearFilters}>
              Clear filters
            </button>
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
        <LoadingBlock label="Loading directory…" />
      ) : error && !data ? (
        <ErrorBlock message={error} onRetry={reload} />
      ) : data ? (
        <section className="admin-card admin-table-card" aria-label="Users">
          <div className="admin-table-card-head">
            <div>
              <h2>Users</h2>
              <p>
                {formatInt(data.total)} {data.total === 1 ? 'account' : 'accounts'}
                {data.users.length > 0 && !loading ? ' on this page' : ''}
              </p>
            </div>
            {loading && <LoaderCircle size={18} className="admin-spin admin-muted-icon" aria-label="Refreshing" />}
          </div>

          {data.users.length === 0 ? (
            <EmptyBlock
              icon={<Users size={26} />}
              title={hasFilters ? 'No users match these filters' : 'No user accounts yet'}
              text={
                hasFilters
                  ? 'Try a different search, role, or status filter.'
                  : 'Create the first mailbox account for one of your verified domains.'
              }
              action={
                hasFilters ? (
                  <button type="button" className="btn btn-secondary btn-sm" onClick={clearFilters}>
                    Clear filters
                  </button>
                ) : canManage ? (
                  <button type="button" className="btn btn-primary btn-sm" onClick={openCreate}>
                    <Plus size={15} aria-hidden="true" /> Add user
                  </button>
                ) : undefined
              }
            />
          ) : (
            <>
              <div className="admin-table-scroll">
                <table className="admin-table admin-users-table">
                  <thead>
                    <tr>
                      <th>User</th>
                      <th>Role</th>
                      <th>Status</th>
                      <th>Domains</th>
                      <th>Storage</th>
                      <th>Sending today</th>
                      <th>Last sign-in</th>
                      <th className="admin-th-actions">Actions</th>
                    </tr>
                  </thead>
                  <tbody>
                    {data.users.map((row) => {
                      const used = Number(row.storage_used_bytes || 0);
                      const quotaBytes = row.storage_quota_mb * 1024 * 1024;
                      const pct = formatStoragePercent(used, quotaBytes);
                      const isSelf = row.id === currentUserId;
                      const busy = busyId === row.id;
                      const editAllowed = canEditTarget(row);
                      const resetAllowed = canResetTarget(row);
                      const toggleAllowed = editAllowed && !isSelf;
                      const deleteAllowed = canDeleteTarget(row);
                      return (
                        <tr key={row.id} className={cx(isSelf && 'admin-row-self')}>
                          <td>
                            <div className="admin-user-cell">
                              <Avatar name={row.display_name} email={row.email} src={row.avatar_url} size={34} />
                              <div className="admin-user-meta">
                                <div className="admin-user-name">
                                  {row.display_name}
                                  {isSelf && <span className="admin-you-tag">You</span>}
                                </div>
                                <div className="admin-user-email">{row.email}</div>
                                <div className="admin-user-flags">
                                  {row.two_factor_enabled && <span className="admin-flag admin-flag--ok">2FA on</span>}
                                  {row.must_change_password && <span className="admin-flag admin-flag--warn">Password reset pending</span>}
                                </div>
                              </div>
                            </div>
                          </td>
                          <td>
                            <RoleBadge role={row.role} label={row.role_name} />
                            {row.role === 'domain_admin' && (
                              <div className="admin-cell-sub">
                                {row.assigned_domain_ids.length > 0
                                  ? `${row.assigned_domain_ids.length} assigned ${row.assigned_domain_ids.length === 1 ? 'domain' : 'domains'}`
                                  : 'No domains assigned'}
                              </div>
                            )}
                          </td>
                          <td>
                            <StatusBadge status={row.status} />
                          </td>
                          <td>
                            <div className="admin-chip-list">
                              {row.domains.length === 0 ? (
                                <span className="muted">—</span>
                              ) : (
                                row.domains.map((d) => (
                                  <span key={d.id} className="admin-domain-chip">
                                    {d.name}
                                    {d.is_primary && <span className="admin-domain-chip-star" title="Primary domain">•</span>}
                                  </span>
                                ))
                              )}
                            </div>
                          </td>
                          <td>
                            <div className="admin-storage-cell">
                              <span>
                                {formatBytes(used)}{' '}
                                <span className="muted">
                                  / {row.storage_quota_mb > 0 ? `${formatInt(row.storage_quota_mb)} MB` : 'Unlimited'}
                                </span>
                              </span>
                              {row.storage_quota_mb > 0 && (
                                <div className="admin-progress" aria-hidden="true">
                                  <span
                                    className={cx('admin-progress-fill', pct >= 90 && 'admin-progress-fill--danger', pct >= 75 && pct < 90 && 'admin-progress-fill--warn')}
                                    style={{ width: `${Math.max(pct, used > 0 ? 3 : 0)}%` }}
                                  />
                                </div>
                              )}
                            </div>
                          </td>
                          <td className="nowrap">
                            <strong>{formatInt(row.sent_today)}</strong>{' '}
                            <span className="muted">/ {row.daily_send_limit > 0 ? formatInt(row.daily_send_limit) : 'Unlimited'}</span>
                          </td>
                          <td className="nowrap" title={row.last_login_at || undefined}>
                            {row.last_login_at ? formatRelative(row.last_login_at) : <span className="muted">Never</span>}
                          </td>
                          <td>
                            <div className="admin-row-actions">
                              {!editAllowed && !resetAllowed && !toggleAllowed && !deleteAllowed ? (
                                <span className="muted small">View only</span>
                              ) : (
                                <>
                                  {editAllowed && (
                                    <button
                                      type="button"
                                      className="icon-btn sm"
                                      onClick={() => openEdit(row)}
                                      title="Edit user"
                                      aria-label={`Edit ${row.display_name}`}
                                      disabled={busy}
                                    >
                                      <Pencil size={16} />
                                    </button>
                                  )}
                                  {resetAllowed && (
                                    <button
                                      type="button"
                                      className="icon-btn sm"
                                      onClick={() => setResetTarget(row)}
                                      title="Reset password"
                                      aria-label={`Reset password for ${row.display_name}`}
                                      disabled={busy}
                                    >
                                      <KeyRound size={16} />
                                    </button>
                                  )}
                                  {toggleAllowed &&
                                    (row.status === 'active' ? (
                                      <button
                                        type="button"
                                        className="icon-btn sm danger"
                                        onClick={() => setSuspendTarget(row)}
                                        title="Suspend account"
                                        aria-label={`Suspend ${row.display_name}`}
                                        disabled={busy}
                                      >
                                        <Ban size={16} />
                                      </button>
                                    ) : (
                                      <button
                                        type="button"
                                        className="icon-btn sm"
                                        onClick={() => doReactivate(row)}
                                        title="Reactivate account"
                                        aria-label={`Reactivate ${row.display_name}`}
                                        disabled={busy}
                                      >
                                        <Power size={16} />
                                      </button>
                                    ))}
                                  {deleteAllowed && (
                                    <button
                                      type="button"
                                      className="icon-btn sm danger"
                                      onClick={() => setDeleteTarget(row)}
                                      title="Delete user"
                                      aria-label={`Delete ${row.display_name}`}
                                      disabled={busy}
                                    >
                                      <Trash2 size={16} />
                                    </button>
                                  )}
                                </>
                              )}
                            </div>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
              <Pagination page={data.page} totalPages={data.total_pages} total={data.total} onPage={setPage} itemLabel="users" />
            </>
          )}
        </section>
      ) : null}

      {/* ---------- Create user ---------- */}
      <Modal
        open={createOpen}
        onClose={() => {
          if (!createSaving) setCreateOpen(false);
        }}
        title="Add user"
        subtitle="Create a mailbox account on one of your verified domains."
        size="lg"
        footer={
          <>
            <button type="button" className="btn btn-ghost" onClick={() => setCreateOpen(false)} disabled={createSaving}>
              Cancel
            </button>
            <button type="submit" form="admin-create-user-form" className="btn btn-primary" disabled={createSaving || !createForm}>
              {createSaving && <LoaderCircle size={15} className="admin-spin" aria-hidden="true" />}
              Create user
            </button>
          </>
        }
      >
        {createForm && (
          <form id="admin-create-user-form" className="admin-form-grid" onSubmit={submitCreate}>
            {createError && (
              <div className="admin-form-span-2">
                <InlineNotice tone="danger">{createError}</InlineNotice>
              </div>
            )}
            {verifiedDomains.length === 0 && (
              <div className="admin-form-span-2">
                <InlineNotice tone="warn">
                  No verified domains are available to you yet. Add a domain on the Domains page and verify its DNS records
                  before creating mailboxes. A Super Administrator or Administrator can also verify a domain in demo mode.
                </InlineNotice>
              </div>
            )}
            <label className="field">
              <span className="field-label">Display name</span>
              <input
                className="input"
                value={createForm.display_name}
                onChange={(e) => setCreateForm({ ...createForm, display_name: e.target.value })}
                placeholder="e.g. Maya Chen"
                autoComplete="off"
                required
              />
            </label>
            <label className="field">
              <span className="field-label">Email address</span>
              <div className="admin-email-compose">
                <input
                  className="input"
                  value={createForm.local_part}
                  onChange={(e) => setCreateForm({ ...createForm, local_part: e.target.value.replace(/\s+/g, '') })}
                  placeholder="maya.chen"
                  autoComplete="off"
                  aria-label="Email local part"
                  required
                />
                <span className="admin-at">@</span>
                <select
                  className="select"
                  value={createForm.domain_id}
                  onChange={(e) => setCreateForm({ ...createForm, domain_id: e.target.value })}
                  aria-label="Email domain"
                >
                  {(verifiedDomains.length > 0 ? verifiedDomains : data?.all_domains || []).map((d) => (
                    <option key={d.id} value={d.id} disabled={d.status !== 'verified'}>
                      {d.name}
                      {d.status !== 'verified' ? ` (${d.status})` : ''}
                    </option>
                  ))}
                </select>
              </div>
              <span className="field-hint">The address becomes the user&apos;s sign-in name and primary mailbox.</span>
            </label>
            <label className="field">
              <span className="field-label">Role</span>
              <select
                className="select"
                value={createForm.role_id}
                onChange={(e) => setCreateForm({ ...createForm, role_id: e.target.value as RoleId })}
              >
                {(data?.available_roles || [{ id: 'user' as RoleId, name: 'User' }]).map((r) => (
                  <option key={r.id} value={r.id}>
                    {r.name}
                  </option>
                ))}
              </select>
              <span className="field-hint">Admin roles grant access to this console. Pick the least privilege needed.</span>
            </label>
            <label className="field">
              <span className="field-label">Temporary password (optional)</span>
              <input
                className="input"
                type="password"
                value={createForm.password}
                onChange={(e) => setCreateForm({ ...createForm, password: e.target.value })}
                placeholder="Leave blank to generate a secure password"
                autoComplete="new-password"
              />
              <span className="field-hint">
                If blank, AeroMail generates a one-time temporary password and requires the user to change it.
              </span>
            </label>
            <label className="field">
              <span className="field-label">Storage quota (MB)</span>
              <input
                className="input"
                type="number"
                min={0}
                step={64}
                value={createForm.storage_quota_mb}
                onChange={(e) => setCreateForm({ ...createForm, storage_quota_mb: e.target.value })}
                required
              />
              <span className="field-hint">Use 0 for unlimited storage.</span>
            </label>
            <label className="field">
              <span className="field-label">Daily sending limit</span>
              <input
                className="input"
                type="number"
                min={0}
                step={1}
                value={createForm.daily_send_limit}
                onChange={(e) => setCreateForm({ ...createForm, daily_send_limit: e.target.value })}
                required
              />
              <span className="field-hint">Maximum outbound messages per day for this account. Use 0 for unlimited.</span>
            </label>
          </form>
        )}
      </Modal>

      {/* ---------- Edit user ---------- */}
      <Modal
        open={Boolean(editTarget && editForm)}
        onClose={() => {
          if (!editSaving) {
            setEditTarget(null);
            setEditForm(null);
          }
        }}
        title={editTarget ? `Edit ${editTarget.display_name}` : 'Edit user'}
        subtitle={editTarget ? editTarget.email : undefined}
        size="lg"
        footer={
          <>
            <button
              type="button"
              className="btn btn-ghost"
              onClick={() => {
                setEditTarget(null);
                setEditForm(null);
              }}
              disabled={editSaving}
            >
              Cancel
            </button>
            <button type="submit" form="admin-edit-user-form" className="btn btn-primary" disabled={editSaving || !editForm}>
              {editSaving && <LoaderCircle size={15} className="admin-spin" aria-hidden="true" />}
              Save changes
            </button>
          </>
        }
      >
        {editTarget && editForm && user && (
          <form id="admin-edit-user-form" className="admin-form-grid" onSubmit={submitEdit}>
            {editError && (
              <div className="admin-form-span-2">
                <InlineNotice tone="danger">{editError}</InlineNotice>
              </div>
            )}
            {editTarget.id === user.id && (
              <div className="admin-form-span-2">
                <InlineNotice tone="info">
                  This is your own account. You can change your display name and limits here. Use Settings to change your
                  password or two-factor authentication. Role, status, and domain changes are disabled to prevent lockout.
                </InlineNotice>
              </div>
            )}
            <label className="field">
              <span className="field-label">Display name</span>
              <input
                className="input"
                value={editForm.display_name}
                onChange={(e) => setEditForm({ ...editForm, display_name: e.target.value })}
                required
              />
            </label>
            <label className="field">
              <span className="field-label">Email address</span>
              <input className="input" value={editTarget.email} disabled readOnly />
              <span className="field-hint">Change the account domain below to move the primary address.</span>
            </label>
            <label className="field">
              <span className="field-label">Role</span>
              <select
                className="select"
                value={editForm.role_id}
                onChange={(e) => setEditForm({ ...editForm, role_id: e.target.value as RoleId })}
                disabled={
                  editTarget.id === user.id ||
                  !isGlobalManager ||
                  (user.role === 'admin' && editTarget.role === 'super_admin')
                }
              >
                {(data?.available_roles || [])
                  .concat(
                    (data?.available_roles || []).some((r) => r.id === editForm.role_id)
                      ? []
                      : [{ id: editForm.role_id, name: roleLabel(editForm.role_id) }],
                  )
                  .map((r) => (
                    <option key={r.id} value={r.id}>
                      {r.name}
                    </option>
                  ))}
              </select>
              <span className="field-hint">Only Super Administrators and Administrators can change roles.</span>
            </label>
            <label className="field">
              <span className="field-label">Account status</span>
              <select
                className="select"
                value={editForm.status}
                onChange={(e) => setEditForm({ ...editForm, status: e.target.value as 'active' | 'suspended' })}
                disabled={editTarget.id === user.id}
              >
                <option value="active">Active</option>
                <option value="suspended">Suspended</option>
              </select>
              <span className="field-hint">Suspending an account signs the user out on all devices.</span>
            </label>
            <label className="field">
              <span className="field-label">Primary account domain</span>
              <select
                className="select"
                value={editForm.domain_id}
                onChange={(e) => setEditForm({ ...editForm, domain_id: e.target.value })}
                disabled={editTarget.id === user.id || editDomainOptions.length === 0}
              >
                {primaryDomainForEdit && !editDomainOptions.some((d) => d.id === primaryDomainForEdit) && (
                  <option value={primaryDomainForEdit}>
                    {editTarget.domains.find((d) => d.id === primaryDomainForEdit)?.name || primaryDomainForEdit}
                  </option>
                )}
                {editDomainOptions.map((d) => (
                  <option key={d.id} value={d.id}>
                    {d.name}
                  </option>
                ))}
              </select>
              <span className="field-hint">
                Moving the account keeps the local part (before @), changes the sign-in name, and signs the user out
                everywhere.
              </span>
            </label>
            <label className="field">
              <span className="field-label">Storage quota (MB)</span>
              <input
                className="input"
                type="number"
                min={0}
                step={64}
                value={editForm.storage_quota_mb}
                onChange={(e) => setEditForm({ ...editForm, storage_quota_mb: e.target.value })}
                required
              />
              <span className="field-hint">Use 0 for unlimited storage.</span>
            </label>
            <label className="field">
              <span className="field-label">Daily sending limit</span>
              <input
                className="input"
                type="number"
                min={0}
                step={1}
                value={editForm.daily_send_limit}
                onChange={(e) => setEditForm({ ...editForm, daily_send_limit: e.target.value })}
                required
              />
              <span className="field-hint">Use 0 for unlimited sending.</span>
            </label>
            {isGlobalManager && editForm.role_id === 'domain_admin' && (
              <fieldset className="field admin-form-span-2 admin-fieldset">
                <legend className="field-label">Assigned domains</legend>
                <span className="field-hint">
                  Domain Administrators only see users, domains, and logs for the domains selected here.
                </span>
                {data && data.all_domains.length > 0 ? (
                  <div className="admin-check-grid">
                    {data.all_domains.map((d) => {
                      const checked = editForm.assigned_domain_ids.includes(d.id);
                      return (
                        <label key={d.id} className="admin-check-option">
                          <input
                            type="checkbox"
                            className="checkbox"
                            checked={checked}
                            onChange={(e) => {
                              const next = e.target.checked
                                ? [...editForm.assigned_domain_ids, d.id]
                                : editForm.assigned_domain_ids.filter((id) => id !== d.id);
                              setEditForm({ ...editForm, assigned_domain_ids: next });
                            }}
                          />
                          <span>
                            {d.name}
                            <span className="muted small"> · {d.status}</span>
                          </span>
                        </label>
                      );
                    })}
                  </div>
                ) : (
                  <span className="muted small">No domains are available to assign.</span>
                )}
              </fieldset>
            )}
          </form>
        )}
      </Modal>

      {/* ---------- Suspend ---------- */}
      <ConfirmModal
        open={Boolean(suspendTarget)}
        title="Suspend this account?"
        tone="danger"
        confirmLabel="Suspend account"
        loading={Boolean(suspendTarget && busyId === suspendTarget.id)}
        onClose={() => setSuspendTarget(null)}
        onConfirm={confirmSuspend}
      >
        <p>
          <strong>{suspendTarget?.display_name}</strong> ({suspendTarget?.email}) will be signed out on every device and
          cannot sign in until an administrator reactivates the account. Mail and settings are kept.
        </p>
      </ConfirmModal>

      {/* ---------- Reset password ---------- */}
      <ConfirmModal
        open={Boolean(resetTarget)}
        title="Reset password?"
        confirmLabel="Generate temporary password"
        loading={Boolean(resetTarget && busyId === resetTarget.id)}
        onClose={() => setResetTarget(null)}
        onConfirm={confirmReset}
      >
        <p>
          AeroMail will generate a new one-time password for <strong>{resetTarget?.email}</strong>, sign the user out on
          every device, and require a password change at the next sign-in. The password is shown once and never stored in
          readable form.
        </p>
      </ConfirmModal>

      {/* ---------- Delete ---------- */}
      <ConfirmModal
        open={Boolean(deleteTarget)}
        title="Delete this user permanently?"
        tone="danger"
        confirmLabel="Delete user"
        loading={Boolean(deleteTarget && busyId === deleteTarget.id)}
        onClose={() => setDeleteTarget(null)}
        onConfirm={confirmDelete}
      >
        <InlineNotice tone="danger">
          This action cannot be undone. All mailboxes, messages, labels, contacts, filters, sessions, and stored
          attachments for this account will be removed.
        </InlineNotice>
        <p className="admin-mt-12">
          Delete <strong>{deleteTarget?.display_name}</strong> ({deleteTarget?.email})? If you only need to block access
          temporarily, suspend the account instead.
        </p>
      </ConfirmModal>

      {/* ---------- One-time credentials ---------- */}
      <Modal
        open={Boolean(tempCreds)}
        onClose={() => setTempCreds(null)}
        title={tempCreds?.mode === 'created' ? 'User created' : 'Password reset complete'}
        subtitle="Share these credentials securely with the account owner."
        size="md"
        footer={
          <button type="button" className="btn btn-primary" onClick={() => setTempCreds(null)}>
            Done
          </button>
        }
      >
        {tempCreds && (
          <div className="admin-temp-creds">
            <div className="admin-temp-warning" role="alert">
              <TriangleAlert size={18} aria-hidden="true" />
              <span>
                <strong>Copy this now.</strong> The temporary password will not be shown again. The user must change it at
                the next sign-in.
              </span>
            </div>
            <div className="admin-cred-box">
              <div className="admin-cred-row">
                <span className="admin-cred-label">Email</span>
                <code className="admin-cred-value">{tempCreds.email}</code>
                <CopyButton compact value={tempCreds.email} label="Copy email" />
              </div>
              <div className="admin-cred-row">
                <span className="admin-cred-label">Temporary password</span>
                <code className="admin-cred-value admin-cred-value--secret">{tempCreds.password}</code>
                <CopyButton compact value={tempCreds.password} label="Copy temporary password" />
              </div>
            </div>
            <div className="row wrap admin-mt-12">
              <CopyButton
                label="Copy email and password"
                value={`Email: ${tempCreds.email}\nTemporary password: ${tempCreds.password}`}
              />
              <span className="field-hint admin-inline-hint">
                Send these details over a secure channel. Avoid plain email or chat where possible.
              </span>
            </div>
            <div className="admin-cred-icon-note">
              <Copy size={14} aria-hidden="true" /> AeroMail stores only a salted password hash after this screen closes.
            </div>
          </div>
        )}
      </Modal>
    </div>
  );
}
