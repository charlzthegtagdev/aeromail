import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { Link, Navigate, NavLink, Route, Routes, useLocation, useNavigate } from 'react-router-dom';
import {
  Activity,
  ArrowLeft,
  ArrowRight,
  CircleHelp,
  CircleUser,
  Cloud,
  ExternalLink,
  Globe,
  House,
  KeyRound,
  LayoutGrid,
  LogOut,
  Mail,
  Menu,
  PanelRight,
  PanelRightClose,
  RefreshCw,
  ScrollText,
  Search,
  Server,
  Settings,
  ShieldAlert,
  ShieldCheck,
  Users,
} from 'lucide-react';
import { api } from '../lib/api';
import { useAuth } from '../lib/auth';
import { Avatar } from '../components/Avatar';
import { Modal } from '../components/Modal';
import { cx } from '../lib/format';
import type { AdminOverviewResponse } from '../../shared/types';
import AdminSettingsPage from './AdminSettingsPage';
import AuditPage from './AuditPage';
import CloudflarePage from './CloudflarePage';
import DomainsPage from './DomainsPage';
import EmailOpsPage from './EmailOpsPage';
import HomePage from './HomePage';
import RolesPage from './RolesPage';
import SecurityPage from './SecurityPage';
import UsersPage from './UsersPage';
import { LoadingBlock, RoleBadge, StatusBadge, humanizeAction } from './ui';
import '../styles/admin.css';

type TopMenu = 'status' | 'apps' | 'avatar' | null;

function AdminMark({ size = 30 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 32 32" fill="none" aria-hidden="true" className="admin-mark-svg">
      <rect width="32" height="32" rx="9" fill="#1a73e8" />
      <circle cx="16" cy="16" r="7.2" stroke="#ffffff" strokeWidth="3.2" strokeLinecap="round" strokeDasharray="34 12" transform="rotate(-35 16 16)" />
      <circle cx="16" cy="16" r="2.8" fill="#ffffff" />
    </svg>
  );
}

const PAGE_TITLES: Record<string, string> = {
  '/admin': 'Home',
  '/admin/users': 'Directory',
  '/admin/domains': 'Domains',
  '/admin/cloudflare': 'Cloudflare',
  '/admin/email': 'Email operations',
  '/admin/security': 'Security',
  '/admin/roles': 'Roles & access',
  '/admin/settings': 'System settings',
  '/admin/audit': 'Audit log',
};

export default function AdminApp() {
  const { user, loading, logout, can } = useAuth();
  const location = useLocation();
  const navigate = useNavigate();

  const [mobileNavOpen, setMobileNavOpen] = useState(false);
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false);
  const [toolsCollapsed, setToolsCollapsed] = useState(false);
  const [openMenu, setOpenMenu] = useState<TopMenu>(null);
  const [helpOpen, setHelpOpen] = useState(false);
  const [search, setSearch] = useState('');
  const [overview, setOverview] = useState<AdminOverviewResponse | null>(null);
  const menusRef = useRef<HTMLDivElement>(null);

  const isAdmin = Boolean(user && user.role !== 'user' && (user.role === 'super_admin' || user.permissions.length > 0));
  const pathname = location.pathname.replace(/\/+$/, '') || '/admin';
  const isHome = pathname === '/admin';

  // Close transient UI on navigation.
  useEffect(() => {
    setOpenMenu(null);
    setMobileNavOpen(false);
  }, [location.pathname, location.search]);

  useEffect(() => {
    const title = PAGE_TITLES[pathname] || 'Admin';
    document.title = `${title} · AeroMail Admin`;
  }, [pathname]);

  // Refresh the status indicator periodically while an admin is signed in.
  const loadOverview = useCallback(async () => {
    if (!isAdmin || !can('dashboard.view')) return;
    try {
      const res = await api<AdminOverviewResponse>('/api/admin/overview');
      setOverview(res);
    } catch {
      // The indicator shows "Status unavailable" until the next successful request.
    }
  }, [isAdmin, can]);

  useEffect(() => {
    if (!isAdmin) return;
    void loadOverview();
    const id = window.setInterval(() => void loadOverview(), 60_000);
    return () => window.clearInterval(id);
  }, [isAdmin, loadOverview, location.pathname]);

  // Close top-bar popovers on outside click or Escape.
  useEffect(() => {
    if (!openMenu) return;
    const onDown = (e: MouseEvent) => {
      if (menusRef.current && !menusRef.current.contains(e.target as Node)) setOpenMenu(null);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpenMenu(null);
    };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [openMenu]);

  if (loading) {
    return (
      <div className="admin-gate">
        <div className="admin-gate-card">
          <AdminMark size={42} />
          <LoadingBlock label="Checking administrator access…" />
        </div>
      </div>
    );
  }

  if (!user) {
    return <Navigate to="/login" replace state={{ from: location.pathname + location.search }} />;
  }

  if (!isAdmin) {
    const signOut = async () => {
      await logout();
      navigate('/login', { replace: true });
    };
    return (
      <div className="admin-gate">
        <div className="admin-gate-card admin-gate-card--denied">
          <AdminMark size={42} />
          <div className="admin-forbidden-icon" aria-hidden="true">
            <ShieldAlert size={32} />
          </div>
          <h1>Administrator access required</h1>
          <p>
            You are signed in as <strong>{user.email}</strong> ({user.role_name}). This account does not have permission to
            open the administrator console.
          </p>
          <div className="admin-gate-actions">
            <Link to="/" className="btn btn-primary">
              <ArrowLeft size={16} aria-hidden="true" /> Back to AeroMail
            </Link>
            <button type="button" className="btn btn-secondary" onClick={signOut}>
              <LogOut size={16} aria-hidden="true" /> Sign out
            </button>
          </div>
        </div>
      </div>
    );
  }

  const navItems = [
    { to: '/admin', label: 'Home', icon: <House size={20} />, show: can('dashboard.view'), end: true },
    { to: '/admin/users', label: 'Directory', icon: <Users size={20} />, show: can('users.view'), end: false },
    { to: '/admin/domains', label: 'Domains', icon: <Globe size={20} />, show: can('domains.view'), end: false },
    { to: '/admin/cloudflare', label: 'Cloudflare', icon: <Cloud size={20} />, show: can('domains.view'), end: false },
    {
      to: '/admin/email',
      label: 'Email operations',
      icon: <Mail size={20} />,
      show: can('email.logs.view') || can('queue.manage') || can('security.manage'),
      end: false,
    },
    { to: '/admin/security', label: 'Security', icon: <ShieldCheck size={20} />, show: can('security.manage'), end: false },
    {
      to: '/admin/roles',
      label: 'Roles & access',
      icon: <KeyRound size={20} />,
      show: user.role === 'super_admin' && can('roles.manage'),
      end: false,
    },
    { to: '/admin/settings', label: 'System settings', icon: <Settings size={20} />, show: can('settings.view'), end: false },
    { to: '/admin/audit', label: 'Audit log', icon: <ScrollText size={20} />, show: can('audit.view'), end: false },
  ].filter((item) => item.show);

  const health = overview?.health || [];
  const overall: 'operational' | 'degraded' | 'down' | 'unknown' = !overview
    ? 'unknown'
    : health.some((h) => h.status === 'down')
      ? 'down'
      : health.some((h) => h.status === 'degraded')
        ? 'degraded'
        : 'operational';

  const toggleNav = () => {
    if (typeof window !== 'undefined' && window.matchMedia('(max-width: 960px)').matches) {
      setMobileNavOpen((v) => !v);
    } else {
      setSidebarCollapsed((v) => !v);
    }
  };

  const submitSearch = (e: FormEvent) => {
    e.preventDefault();
    const q = search.trim();
    if (!q) return;
    if (can('users.view')) navigate(`/admin/users?q=${encodeURIComponent(q)}`);
    else if (can('email.logs.view')) navigate('/admin/email');
    else if (can('audit.view')) navigate('/admin/audit');
    setOpenMenu(null);
  };

  const handleLogout = async () => {
    setOpenMenu(null);
    await logout();
    navigate('/login', { replace: true });
  };

  const showTools = isHome && !toolsCollapsed;
  const alertsCount = overview
    ? (overview.queue.failed > 0 ? 1 : 0) + overview.health.filter((h) => h.status !== 'operational').length
    : 0;

  const tools = [
    { to: '/admin', label: 'System health & overview', icon: <Activity size={18} />, show: can('dashboard.view') },
    { to: '/admin/email', label: 'Message delivery logs', icon: <Mail size={18} />, show: can('email.logs.view') },
    { to: '/admin/email?tab=queue', label: 'Queue monitor', icon: <Server size={18} />, show: can('queue.manage') },
    { to: '/admin/users', label: 'Users & access', icon: <Users size={18} />, show: can('users.view') },
    { to: '/admin/domains', label: 'Domains & DNS guide', icon: <Globe size={18} />, show: can('domains.view') },
    { to: '/admin/cloudflare', label: 'Cloudflare setup & token', icon: <Cloud size={18} />, show: can('domains.view') },
    { to: '/admin/security', label: 'Security & privacy register', icon: <ShieldCheck size={18} />, show: can('security.manage') },
    { to: '/admin/audit', label: 'Administrative audit log', icon: <ScrollText size={18} />, show: can('audit.view') },
  ].filter((t) => t.show);

  return (
    <div className="admin-shell">
      <header className="admin-topbar">
        <div className="admin-topbar-left">
          <button type="button" className="icon-btn" onClick={toggleNav} aria-label="Toggle navigation menu" title="Main menu">
            <Menu size={22} />
          </button>
          <Link to="/admin" className="admin-brand" aria-label="AeroMail Admin home">
            <AdminMark size={30} />
            <span className="admin-brand-text">
              Admin
              <small>AeroMail</small>
            </span>
          </Link>
        </div>

        <form className="admin-global-search" role="search" onSubmit={submitSearch}>
          <Search size={19} aria-hidden="true" />
          <input
            type="search"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Search for users by name or email"
            aria-label="Search the admin console"
          />
          <button type="submit" className="admin-search-submit" aria-label="Search">
            <ArrowRight size={16} />
          </button>
        </form>

        <div className="admin-topbar-right" ref={menusRef}>
          <div className="admin-menu-anchor">
            <button
              type="button"
              className={cx('icon-btn admin-status-btn', openMenu === 'status' && 'active')}
              onClick={() => setOpenMenu((m) => (m === 'status' ? null : 'status'))}
              aria-label={`System status: ${overall}`}
              aria-haspopup="dialog"
              aria-expanded={openMenu === 'status'}
              title="System status"
            >
              <Activity size={19} />
              <span className={cx('admin-status-dot', `admin-status-dot--${overall}`)} />
            </button>
            {openMenu === 'status' && (
              <div className="admin-popover admin-status-popover" role="dialog" aria-label="System status">
                <div className="admin-popover-head">
                  <div>
                    <strong>System status</strong>
                    <span>{overview ? (alertsCount > 0 ? `${alertsCount} open ${alertsCount === 1 ? 'alert' : 'alerts'}` : 'No open alerts') : 'Status unavailable'}</span>
                  </div>
                  <StatusBadge
                    status={overall === 'unknown' ? 'pending' : overall}
                    label={overall === 'unknown' ? 'Unknown' : overall === 'operational' ? 'Operational' : overall === 'degraded' ? 'Degraded' : 'Outage'}
                  />
                </div>
                {overview ? (
                  <ul className="admin-status-list">
                    {overview.health.map((component) => (
                      <li key={component.name}>
                        <div>
                          <strong>{component.name}</strong>
                          <span>{component.detail}</span>
                        </div>
                        <StatusBadge status={component.status} />
                      </li>
                    ))}
                  </ul>
                ) : (
                  <div className="admin-popover-empty">
                    <p>Health information is not available right now. Dashboard data refreshes automatically.</p>
                  </div>
                )}
                <div className="admin-popover-foot">
                  <button
                    type="button"
                    className="admin-link-btn"
                    onClick={() => {
                      setOpenMenu(null);
                      void loadOverview();
                    }}
                  >
                    <RefreshCw size={14} aria-hidden="true" /> Refresh
                  </button>
                  <Link to="/admin" className="admin-link-btn" onClick={() => setOpenMenu(null)}>
                    Open dashboard <ArrowRight size={14} aria-hidden="true" />
                  </Link>
                </div>
              </div>
            )}
          </div>

          <button type="button" className="icon-btn admin-hide-sm" onClick={() => setHelpOpen(true)} aria-label="Admin help" title="Help">
            <CircleHelp size={20} />
          </button>

          <div className="admin-menu-anchor">
            <button
              type="button"
              className={cx('icon-btn', openMenu === 'apps' && 'active')}
              onClick={() => setOpenMenu((m) => (m === 'apps' ? null : 'apps'))}
              aria-label="AeroMail apps"
              aria-haspopup="menu"
              aria-expanded={openMenu === 'apps'}
              title="Apps"
            >
              <LayoutGrid size={19} />
            </button>
            {openMenu === 'apps' && (
              <div className="menu admin-popover admin-apps-menu" role="menu" aria-label="AeroMail apps">
                <div className="menu-label">AeroMail apps</div>
                <Link to="/" className="menu-item" role="menuitem" onClick={() => setOpenMenu(null)}>
                  <Mail size={18} aria-hidden="true" /> Mail
                </Link>
                <Link to="/settings" className="menu-item" role="menuitem" onClick={() => setOpenMenu(null)}>
                  <Settings size={18} aria-hidden="true" /> Personal settings
                </Link>
                <div className="menu-sep" />
                <div className="menu-label">Administration</div>
                <Link to="/admin" className="menu-item" role="menuitem" onClick={() => setOpenMenu(null)}>
                  <House size={18} aria-hidden="true" /> Admin Home
                </Link>
                {can('users.view') && (
                  <Link to="/admin/users" className="menu-item" role="menuitem" onClick={() => setOpenMenu(null)}>
                    <Users size={18} aria-hidden="true" /> Directory
                  </Link>
                )}
                {can('email.logs.view') && (
                  <Link to="/admin/email" className="menu-item" role="menuitem" onClick={() => setOpenMenu(null)}>
                    <Mail size={18} aria-hidden="true" /> Email operations
                  </Link>
                )}
                {can('domains.view') && (
                  <Link to="/admin/domains" className="menu-item" role="menuitem" onClick={() => setOpenMenu(null)}>
                    <Globe size={18} aria-hidden="true" /> Domains
                  </Link>
                )}
                {can('domains.view') && (
                  <Link to="/admin/cloudflare" className="menu-item" role="menuitem" onClick={() => setOpenMenu(null)}>
                    <Cloud size={18} aria-hidden="true" /> Cloudflare
                  </Link>
                )}
                {can('settings.view') && (
                  <Link to="/admin/settings" className="menu-item" role="menuitem" onClick={() => setOpenMenu(null)}>
                    <Settings size={18} aria-hidden="true" /> System settings
                  </Link>
                )}
              </div>
            )}
          </div>

          <div className="admin-menu-anchor">
            <button
              type="button"
              className={cx('admin-avatar-btn', openMenu === 'avatar' && 'admin-avatar-btn--open')}
              onClick={() => setOpenMenu((m) => (m === 'avatar' ? null : 'avatar'))}
              aria-label="Account menu"
              aria-haspopup="menu"
              aria-expanded={openMenu === 'avatar'}
            >
              <Avatar name={user.display_name} email={user.email} src={user.avatar_url} size={32} />
            </button>
            {openMenu === 'avatar' && (
              <div className="menu admin-popover admin-avatar-menu" role="menu" aria-label="Account">
                <div className="admin-avatar-menu-head">
                  <Avatar name={user.display_name} email={user.email} src={user.avatar_url} size={42} />
                  <div>
                    <strong>{user.display_name}</strong>
                    <span>{user.email}</span>
                    <RoleBadge role={user.role} label={user.role_name} />
                  </div>
                </div>
                <div className="menu-sep" />
                <Link to="/settings" className="menu-item" role="menuitem" onClick={() => setOpenMenu(null)}>
                  <CircleUser size={18} aria-hidden="true" /> Personal settings
                </Link>
                <Link to="/" className="menu-item" role="menuitem" onClick={() => setOpenMenu(null)}>
                  <Mail size={18} aria-hidden="true" /> Back to Mail
                </Link>
                <Link to="/admin/settings" className="menu-item" role="menuitem" onClick={() => setOpenMenu(null)}>
                  <Settings size={18} aria-hidden="true" /> System settings
                </Link>
                <div className="menu-sep" />
                <button type="button" className="menu-item danger" role="menuitem" onClick={handleLogout}>
                  <LogOut size={18} aria-hidden="true" /> Sign out
                </button>
              </div>
            )}
          </div>
        </div>
      </header>

      <div className={cx('admin-body', sidebarCollapsed && 'admin-body--nav-collapsed')}>
        {mobileNavOpen && <div className="admin-nav-scrim" onClick={() => setMobileNavOpen(false)} aria-hidden="true" />}

        <aside
          className={cx(
            'admin-sidebar',
            sidebarCollapsed && 'admin-sidebar--collapsed',
            mobileNavOpen && 'admin-sidebar--mobile-open',
          )}
          aria-label="Admin navigation"
        >
          <nav className="admin-nav">
            <div className="admin-nav-section-label">Manage</div>
            {navItems.map((item) => (
              <NavLink
                key={item.to}
                to={item.to}
                end={item.end}
                onClick={() => setMobileNavOpen(false)}
                className={({ isActive }) => cx('admin-nav-item', isActive && 'admin-nav-item--active')}
              >
                <span className="admin-nav-icon" aria-hidden="true">
                  {item.icon}
                </span>
                <span>{item.label}</span>
                {item.to === '/admin/email' && alertsCount > 0 && <span className="admin-nav-alert">{alertsCount}</span>}
              </NavLink>
            ))}
          </nav>

          <div className="admin-sidebar-spacer" />

          <div className="admin-sidebar-links">
            <button type="button" className="admin-nav-item admin-nav-button" onClick={() => setHelpOpen(true)}>
              <span className="admin-nav-icon" aria-hidden="true">
                <CircleHelp size={20} />
              </span>
              <span>Admin guide</span>
            </button>
            <Link to="/" className="admin-nav-item">
              <span className="admin-nav-icon" aria-hidden="true">
                <ExternalLink size={20} />
              </span>
              <span>Back to AeroMail</span>
            </Link>
          </div>

          <div className="admin-sidebar-foot">
            <div className="admin-sidebar-user">
              <Avatar name={user.display_name} email={user.email} src={user.avatar_url} size={30} />
              <div>
                <strong>{user.display_name}</strong>
                <span>{user.role_name}</span>
              </div>
            </div>
            <div className="admin-sidebar-copy">AeroMail Admin · v1.0</div>
          </div>
        </aside>

        <div className="admin-workspace">
          <main className="admin-main" id="admin-main">
            <Routes>
              <Route index element={<HomePage />} />
              <Route path="users" element={<UsersPage />} />
              <Route path="domains" element={<DomainsPage />} />
              <Route path="cloudflare" element={<CloudflarePage />} />
              <Route path="email" element={<EmailOpsPage />} />
              <Route path="security" element={<SecurityPage />} />
              <Route path="roles" element={<RolesPage />} />
              <Route path="settings" element={<AdminSettingsPage />} />
              <Route path="audit" element={<AuditPage />} />
              <Route path="*" element={<Navigate to="/admin" replace />} />
            </Routes>
          </main>

          {isHome && toolsCollapsed && (
            <button
              type="button"
              className="admin-tools-collapsed"
              onClick={() => setToolsCollapsed(false)}
              title="Show Tools panel"
              aria-label="Show Tools panel"
            >
              <PanelRight size={18} />
              <span>Tools</span>
            </button>
          )}

          {showTools && (
            <aside className="admin-tools" aria-label="Tools">
              <div className="admin-tools-head">
                <span>Tools</span>
                <button
                  type="button"
                  className="icon-btn xs"
                  onClick={() => setToolsCollapsed(true)}
                  title="Hide Tools panel"
                  aria-label="Hide Tools panel"
                >
                  <PanelRightClose size={17} />
                </button>
              </div>
              <div className="admin-tools-list">
                {tools.map((tool) => (
                  <Link key={tool.to + tool.label} to={tool.to} className="admin-tool-link">
                    <span className="admin-tool-icon" aria-hidden="true">
                      {tool.icon}
                    </span>
                    <span>{tool.label}</span>
                  </Link>
                ))}
              </div>
              <div className="admin-tools-foot">
                <ShieldCheck size={16} aria-hidden="true" />
                <p>
                  Admin actions are audited. Message content stays private and requires a Super Administrator&apos;s
                  written reason.
                </p>
              </div>
            </aside>
          )}
        </div>
      </div>

      <Modal
        open={helpOpen}
        onClose={() => setHelpOpen(false)}
        title="Admin guide"
        subtitle="A quick reference for the AeroMail administrator console"
        size="md"
        footer={
          <>
            <Link to="/admin/settings" className="btn btn-secondary" onClick={() => setHelpOpen(false)}>
              System settings
            </Link>
            <button type="button" className="btn btn-primary" onClick={() => setHelpOpen(false)}>
              Got it
            </button>
          </>
        }
      >
        <div className="admin-modal-copy">
          <h3>Find your way</h3>
          <ul className="admin-help-list">
            <li>
              <strong>Home</strong> — delivery, storage, user, domain, queue, and health metrics at a glance.
            </li>
            <li>
              <strong>Directory</strong> — add users, edit roles and quotas, reset passwords, suspend, reactivate, or delete
              accounts.
            </li>
            <li>
              <strong>Domains</strong> — add domains, copy MX/SPF/DKIM/DMARC records, verify DNS, and set domain sending
              policies. Domains added with Cloudflare get their records and routing from Cloudflare.
            </li>
            <li>
              <strong>Cloudflare</strong> — a Super Administrator connects one API token. AeroMail uses it to set up MX,
              SPF, DMARC, Email Routing, and Email Sending for each domain, and to send outbound mail.
            </li>
            <li>
              <strong>Email operations</strong> — delivery metadata logs, queue monitoring, bounce tracking, retries, and
              spam and rate-limit statistics.
            </li>
            <li>
              <strong>Security, Roles &amp; access, System settings, Audit log</strong> — controls shown depend on your role.
            </li>
          </ul>
          <h3>Privacy rules</h3>
          <p>
            Ordinary administrators never see message subjects, previews, bodies, or attachments. Delivery logs contain
            metadata only. Only a Super Administrator can request message content, with a written reason of at least 10
            characters; every request is saved in the content access register and audit log.
          </p>
          <h3>Roles at a glance</h3>
          <ul className="admin-help-list">
            <li>
              <strong>Super Administrator</strong> — full access, including roles and audited content access.
            </li>
            <li>
              <strong>Administrator</strong> — users, domains, email operations, security, settings, and audit.
            </li>
            <li>
              <strong>Support Administrator</strong> — helps with standard user accounts and views delivery metadata.
            </li>
            <li>
              <strong>Domain Administrator</strong> — manages users, domains, and logs for assigned domains only.
            </li>
            <li>
              <strong>Read-only Administrator</strong> — views the console and logs without making changes.
            </li>
          </ul>
          <p className="muted small">
            Tip: the top search bar jumps to the Directory with your query. Click the status icon to check system health.
          </p>
        </div>
      </Modal>
    </div>
  );
}
