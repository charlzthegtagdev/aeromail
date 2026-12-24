import { useEffect, useState } from 'react';
import {
  CircleAlert,
  Eye,
  Globe,
  LifeBuoy,
  LoaderCircle,
  RefreshCw,
  Save,
  ShieldCheck,
  UserCog,
  Users,
} from 'lucide-react';
import { api } from '../lib/api';
import { useAuth } from '../lib/auth';
import { useToast } from '../lib/toast';
import type { AdminRolesResponse, AdminRoleRow, RoleId } from '../../shared/types';
import { cx } from '../lib/format';
import {
  ErrorBlock,
  ForbiddenBlock,
  InlineNotice,
  LoadingBlock,
  PageHeader,
  errorMessage,
  formatInt,
  roleLabel,
  useAdminData,
} from './ui';

function roleIcon(roleId: RoleId) {
  switch (roleId) {
    case 'super_admin':
      return <ShieldCheck size={20} />;
    case 'admin':
      return <UserCog size={20} />;
    case 'support_admin':
      return <LifeBuoy size={20} />;
    case 'domain_admin':
      return <Globe size={20} />;
    case 'read_only':
      return <Eye size={20} />;
    default:
      return <Users size={20} />;
  }
}

function sorted(values: string[]): string[] {
  return [...values].sort();
}

function sameSet(a: string[], b: string[]): boolean {
  if (a.length !== b.length) return false;
  const sa = sorted(a);
  const sb = sorted(b);
  return sa.every((value, idx) => value === sb[idx]);
}

export default function RolesPage() {
  const { user, can } = useAuth();
  const toast = useToast();
  const allowed = Boolean(user && user.role === 'super_admin' && can('roles.manage'));
  const { data, loading, error, reload } = useAdminData<AdminRolesResponse>(allowed ? '/api/admin/roles' : null);

  const [drafts, setDrafts] = useState<Record<string, string[]>>({});
  const [savingRole, setSavingRole] = useState<string | null>(null);

  useEffect(() => {
    if (data) {
      const next: Record<string, string[]> = {};
      for (const role of data.roles) next[role.id] = [...role.permissions];
      setDrafts(next);
    }
  }, [data]);

  if (!allowed) {
    return (
      <div className="admin-page">
        <ForbiddenBlock
          title="Roles & access are restricted to Super Administrators"
          text="Only a Super Administrator can view or change the permission matrix. This prevents privilege escalation between administrator roles."
        />
      </div>
    );
  }

  const togglePermission = (role: AdminRoleRow, permissionId: string) => {
    if (!role.editable || savingRole) return;
    setDrafts((prev) => {
      const current = prev[role.id] || [];
      const next = current.includes(permissionId) ? current.filter((p) => p !== permissionId) : [...current, permissionId];
      return { ...prev, [role.id]: next };
    });
  };

  const saveRole = async (role: AdminRoleRow) => {
    const current = drafts[role.id] || [];
    setSavingRole(role.id);
    try {
      await api(`/api/admin/roles/${role.id}/permissions`, {
        method: 'PATCH',
        body: { permissions: sorted(current) },
      });
      toast.success(`Permissions for ${role.name} saved.`);
      reload();
    } catch (err) {
      toast.error(errorMessage(err));
    } finally {
      setSavingRole(null);
    }
  };

  const resetRole = (role: AdminRoleRow) => {
    setDrafts((prev) => ({ ...prev, [role.id]: [...role.permissions] }));
  };

  return (
    <div className="admin-page">
      <PageHeader
        title="Roles & access"
        subtitle="Review the five administrator roles and control exactly which server-side permissions each role receives."
        actions={
          <button
            type="button"
            className="icon-btn"
            onClick={reload}
            title="Refresh roles"
            aria-label="Refresh roles"
            disabled={loading}
          >
            <RefreshCw size={18} className={loading ? 'admin-spin' : undefined} />
          </button>
        }
      />

      <InlineNotice tone="info">
        <strong>Server-side RBAC.</strong> These checkboxes configure real permission checks enforced on every admin API
        call. Only a Super Administrator can edit roles, and audited message content access always stays limited to the
        Super Administrator role. Standard users never receive admin permissions.
      </InlineNotice>

      {loading && !data ? (
        <LoadingBlock label="Loading roles and permissions…" />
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

          <div className="admin-roles-grid">
            {data.roles.map((role) => {
              const draft = drafts[role.id] || role.permissions;
              const editable = role.editable && role.id !== 'super_admin' && role.id !== 'user';
              const dirty = editable && !sameSet(draft, role.permissions);
              const saving = savingRole === role.id;
              const isSuper = role.id === 'super_admin';
              const isUser = role.id === 'user';
              const checkedCount = isSuper ? data.permissions.length : draft.length;
              return (
                <section
                  key={role.id}
                  className={cx(
                    'admin-role-card',
                    isSuper && 'admin-role-card--super',
                    isUser && 'admin-role-card--user',
                    dirty && 'admin-role-card--dirty',
                  )}
                  aria-labelledby={`role-title-${role.id}`}
                >
                  <div className="admin-role-head">
                    <span className={cx('admin-role-icon', `admin-role-icon--${role.id}`)} aria-hidden="true">
                      {roleIcon(role.id)}
                    </span>
                    <div className="admin-role-heading">
                      <div className="admin-role-title-row">
                        <h2 id={`role-title-${role.id}`}>{role.name || roleLabel(role.id)}</h2>
                        {isSuper && <span className="badge badge-accent">Full access</span>}
                        {isUser && <span className="badge badge-neutral">Standard</span>}
                        {!isSuper && !isUser && !editable && <span className="badge badge-neutral">Locked</span>}
                      </div>
                      <p>{role.description}</p>
                    </div>
                    <div className="admin-role-count" title="Users with this role">
                      <strong>{formatInt(role.user_count)}</strong>
                      <span>{role.user_count === 1 ? 'user' : 'users'}</span>
                    </div>
                  </div>

                  {isSuper ? (
                    <>
                      <div className="admin-role-lock-note">
                        <ShieldCheck size={15} aria-hidden="true" /> The Super Administrator role always holds every
                        permission and cannot be reduced.
                      </div>
                      <div className="admin-perm-list admin-perm-list--locked">
                        {data.permissions.map((perm) => (
                          <div className="admin-perm-option admin-perm-option--static" key={perm.id}>
                            <span className="admin-perm-check" aria-hidden="true">
                              ✓
                            </span>
                            <span>
                              <strong>{perm.id}</strong>
                              <small>{perm.description}</small>
                            </span>
                          </div>
                        ))}
                      </div>
                    </>
                  ) : isUser ? (
                    <div className="admin-role-empty">
                      <Users size={22} aria-hidden="true" />
                      <div>
                        <strong>No administrative permissions</strong>
                        <p>
                          Standard users can only use their own mailbox, settings, contacts, and side apps. They cannot open
                          this admin console.
                        </p>
                      </div>
                    </div>
                  ) : (
                    <>
                      <div className="admin-perm-list">
                        {data.permissions.map((perm) => {
                          const checked = draft.includes(perm.id);
                          const pending = checked !== role.permissions.includes(perm.id);
                          return (
                            <label
                              key={perm.id}
                              className={cx('admin-perm-option', checked && 'admin-perm-option--checked', pending && 'admin-perm-option--pending')}
                            >
                              <input
                                type="checkbox"
                                className="checkbox"
                                checked={checked}
                                disabled={!editable || saving}
                                onChange={() => togglePermission(role, perm.id)}
                              />
                              <span>
                                <strong>
                                  {perm.id}
                                  {pending && <span className="admin-perm-pending-tag">{checked ? 'granting' : 'removing'}</span>}
                                </strong>
                                <small>{perm.description}</small>
                              </span>
                            </label>
                          );
                        })}
                      </div>
                      <div className="admin-role-foot">
                        <span className="admin-role-count-label">
                          {checkedCount} of {data.permissions.length} permissions
                          {dirty && <span className="admin-unsaved-dot">Unsaved changes</span>}
                        </span>
                        {editable && (
                          <div className="admin-role-foot-actions">
                            {dirty && (
                              <button type="button" className="btn btn-ghost btn-sm" onClick={() => resetRole(role)} disabled={saving}>
                                Reset
                              </button>
                            )}
                            <button
                              type="button"
                              className="btn btn-primary btn-sm"
                              onClick={() => saveRole(role)}
                              disabled={!dirty || saving}
                            >
                              {saving ? (
                                <LoaderCircle size={15} className="admin-spin" aria-hidden="true" />
                              ) : (
                                <Save size={15} aria-hidden="true" />
                              )}
                              Save changes
                            </button>
                          </div>
                        )}
                      </div>
                    </>
                  )}
                </section>
              );
            })}
          </div>

          <div className="admin-card admin-rbac-note">
            <div className="admin-rbac-note-icon" aria-hidden="true">
              <ShieldCheck size={20} />
            </div>
            <div>
              <h3>How role checks work</h3>
              <p>
                Every <code>/api/admin/*</code> request checks the signed-in user&apos;s role and permission set on the
                server. Domain Administrators only see users, domains, and logs for assigned domains. Support and Domain
                Administrators can manage standard user accounts but cannot assign admin roles or delete accounts. Read-only
                Administrators cannot change data. Super Administrator actions also verify the role itself, not just a
                permission flag.
              </p>
            </div>
          </div>
        </>
      ) : null}
    </div>
  );
}
