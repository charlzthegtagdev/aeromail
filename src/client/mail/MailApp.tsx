import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { Link, Navigate, useLocation, useNavigate } from 'react-router-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  Archive,
  Bell,
  CalendarDays,
  ChevronDown,
  ChevronUp,
  CircleHelp,
  Clock,
  FileText,
  Inbox,
  LayoutGrid,
  ListTodo,
  LogOut,
  Mail,
  Menu,
  Pencil,
  Plus,
  Search,
  Send,
  Settings,
  ShieldAlert,
  SlidersHorizontal,
  Star,
  StickyNote,
  Tag,
  Trash2,
  Users,
  X,
} from 'lucide-react';
import { api, ApiError, qs } from '../lib/api';
import { useAuth } from '../lib/auth';
import { useToast } from '../lib/toast';
import Logo from '../components/Logo';
import Avatar from '../components/Avatar';
import SideApps from '../components/SideApps';
import { cx, formatBytes, formatListDate, formatRelative, formatStoragePercent, pluralize } from '../lib/format';
import {
  INBOX_CATEGORIES,
  RIGHT_APP_META,
  type AuthUser,
  type BulkActionPayload,
  type InboxCategory,
  type Label,
  type MailCounts,
  type RightApp,
  type ThreadDetail,
  type ThreadListResponse,
  type UserSettingsResponse,
} from '../../shared/types';
import MailboxList, { type MailView } from './MailboxList';
import ThreadView from './ThreadView';
import ComposeWindow from './ComposeWindow';
import { HelpModal, LabelManagerModal } from './dialogs';
import {
  defaultSignatureHtml,
  errorMessage,
  newComposeSeed,
  type ComposeSeed,
} from './utils';
import '../styles/mail.css';

interface ParsedRoute {
  threadId?: string;
  view: MailView;
  labelId?: string;
  q?: string;
}

const FOLDER_VIEWS: MailView[] = ['inbox', 'starred', 'snoozed', 'sent', 'drafts', 'important', 'scheduled', 'all', 'spam', 'trash', 'archive'];

function parseMailPath(pathname: string): ParsedRoute {
  const parts = pathname.replace(/\/+$/, '').split('/').filter(Boolean);
  // parts[0] is "mail"
  if (parts.length <= 1) return { view: 'inbox' };
  if (parts[1] === 'thread' && parts[2]) return { threadId: decodeURIComponent(parts[2]), view: 'inbox' };
  if (parts[1] === 'label' && parts[2]) return { view: 'label', labelId: decodeURIComponent(parts[2]) };
  if (parts[1] === 'search') return { view: 'search' };
  if (FOLDER_VIEWS.includes(parts[1] as MailView)) return { view: parts[1] as MailView };
  return { view: 'inbox' };
}

function titleCase(value: string): string {
  return value.replace(/(^|\s)\S/g, (c) => c.toUpperCase());
}

const APP_ICONS: Record<RightApp, typeof CalendarDays> = {
  calendar: CalendarDays,
  contacts: Users,
  tasks: ListTodo,
  notes: StickyNote,
};

const ROLE_BADGE: Record<string, string> = {
  super_admin: 'Super Administrator',
  admin: 'Administrator',
  support_admin: 'Support Admin',
  domain_admin: 'Domain Admin',
  read_only: 'Read-only Admin',
  user: 'User',
};

interface NotificationItem {
  id: string;
  type: string;
  title: string;
  body: string;
  link: string | null;
  is_read: boolean;
  created_at: string;
}

interface NotificationsResponse {
  notifications: NotificationItem[];
  unread: number;
}

interface AdvancedSearchState {
  from: string;
  to: string;
  subject: string;
  has: string;
  exclude: string;
  labelName: string;
  scope: string;
  attachment: boolean;
  after: string;
  before: string;
}

const EMPTY_ADVANCED: AdvancedSearchState = {
  from: '',
  to: '',
  subject: '',
  has: '',
  exclude: '',
  labelName: '',
  scope: '',
  attachment: false,
  after: '',
  before: '',
};

function quoteSearchValue(value: string): string {
  const clean = value.trim().replace(/"/g, '');
  return /\s/.test(clean) ? `"${clean}"` : clean;
}

function buildAdvancedQuery(a: AdvancedSearchState): string {
  const parts: string[] = [];
  if (a.from.trim()) parts.push(`from:${quoteSearchValue(a.from)}`);
  if (a.to.trim()) parts.push(`to:${quoteSearchValue(a.to)}`);
  if (a.subject.trim()) parts.push(`subject:${quoteSearchValue(a.subject)}`);
  for (const word of a.has.trim().split(/\s+/).filter(Boolean)) parts.push(quoteSearchValue(word));
  for (const word of a.exclude.trim().split(/\s+/).filter(Boolean)) parts.push(`-${quoteSearchValue(word)}`);
  if (a.labelName) parts.push(`label:${quoteSearchValue(a.labelName)}`);
  if (a.scope) parts.push(`in:${a.scope}`);
  if (a.attachment) parts.push('has:attachment');
  if (a.after) parts.push(`after:${a.after}`);
  if (a.before) parts.push(`before:${a.before}`);
  return parts.join(' ');
}

export default function MailApp() {
  const { user, loading } = useAuth();
  if (loading) {
    return (
      <div className="mail-gate">
        <Logo size={40} />
        <span className="mail-gate-text">Opening your mailbox…</span>
      </div>
    );
  }
  if (!user) return <Navigate to="/login" replace />;
  return <MailAppInner user={user} />;
}

function MailAppInner({ user }: { user: AuthUser }) {
  const { logout } = useAuth();
  const toast = useToast();
  const qc = useQueryClient();
  const location = useLocation();
  const navigate = useNavigate();

  const parsed = useMemo(() => parseMailPath(location.pathname), [location.pathname]);
  const searchParams = new URLSearchParams(location.search);
  const rawCategory = searchParams.get('cat') || 'primary';
  const allowedCategoryIds = user.preferences.inbox_categories || ['primary', 'promotions', 'social', 'updates'];
  const category: InboxCategory = (allowedCategoryIds.includes(rawCategory as InboxCategory) ? rawCategory : 'primary') as InboxCategory;
  const page = Math.max(1, Number(searchParams.get('page')) || 1);
  const q = searchParams.get('q') || '';
  const searchEnabled = parsed.view !== 'search' || q.trim().length > 0;

  const [searchInput, setSearchInput] = useState(parsed.view === 'search' ? q : '');
  const [advOpen, setAdvOpen] = useState(false);
  const [adv, setAdv] = useState<AdvancedSearchState>(EMPTY_ADVANCED);
  const [advError, setAdvError] = useState('');
  const searchRef = useRef<HTMLDivElement>(null);

  const [sidebarCollapsed, setSidebarCollapsed] = useState(false);
  const [mobileNavOpen, setMobileNavOpen] = useState(false);
  const [showMoreNav, setShowMoreNav] = useState(false);
  const [topMenu, setTopMenu] = useState<'apps' | 'notifications' | 'avatar' | null>(null);
  const [openApp, setOpenApp] = useState<RightApp | null>(null);
  const [helpOpen, setHelpOpen] = useState(false);
  const [labelManagerOpen, setLabelManagerOpen] = useState(false);

  const [compose, setCompose] = useState<{ key: number; seed: ComposeSeed } | null>(null);
  const composeRef = useRef(compose);
  composeRef.current = compose;
  const composeCounter = useRef(0);

  const lastListPathRef = useRef('/mail/inbox');
  const menusRef = useRef<HTMLDivElement>(null);

  // ---------- Queries ----------
  const countsQuery = useQuery({
    queryKey: ['counts'],
    queryFn: () => api<MailCounts>('/api/mail/counts'),
    refetchInterval: 60_000,
    enabled: !!user,
  });
  const labelsQuery = useQuery({
    queryKey: ['labels'],
    queryFn: async () => (await api<{ labels: Label[] }>('/api/labels')).labels,
    enabled: !!user,
  });
  const notificationsQuery = useQuery({
    queryKey: ['notifications'],
    queryFn: () => api<NotificationsResponse>('/api/notifications'),
    refetchInterval: 60_000,
    enabled: !!user,
  });
  const settingsQuery = useQuery({
    queryKey: ['settings'],
    queryFn: () => api<UserSettingsResponse>('/api/settings'),
    staleTime: 30_000,
    enabled: !!user,
  });

  const listParams = useMemo(
    () => ({
      view: parsed.view,
      category: parsed.view === 'inbox' ? category : undefined,
      label_id: parsed.view === 'label' ? parsed.labelId : undefined,
      q: parsed.view === 'search' ? q : undefined,
      page,
      limit: 50,
    }),
    [parsed.view, parsed.labelId, category, q, page],
  );
  const listQueryKey = useMemo(
    () => ['messages', listParams.view, listParams.category || '', listParams.label_id || '', listParams.q || '', listParams.page],
    [listParams],
  );
  const listQuery = useQuery({
    queryKey: listQueryKey,
    queryFn: () => api<ThreadListResponse>(`/api/mail/messages${qs(listParams)}`),
    enabled: !!user && !parsed.threadId && searchEnabled,
    placeholderData: (prev) => prev,
  });

  const threadQuery = useQuery({
    queryKey: ['thread', parsed.threadId || ''],
    queryFn: () => api<ThreadDetail>(`/api/mail/threads/${encodeURIComponent(parsed.threadId || '')}`),
    enabled: !!user && !!parsed.threadId,
  });

  // Remember the last list URL so Back from a conversation returns to the right folder/filter/page.
  useEffect(() => {
    if (!parsed.threadId) lastListPathRef.current = location.pathname + location.search;
  }, [parsed.threadId, location.pathname, location.search]);

  useEffect(() => {
    setSearchInput(parsed.view === 'search' ? q : '');
  }, [parsed.view, q]);

  useEffect(() => {
    setMobileNavOpen(false);
    setTopMenu(null);
  }, [location.pathname, location.search]);

  const labels = useMemo(() => [...(labelsQuery.data || [])].sort((a, b) => a.name.localeCompare(b.name)), [labelsQuery.data]);
  const notifications = notificationsQuery.data?.notifications || [];
  const unreadNotifications = notificationsQuery.data?.unread || 0;
  const counts = countsQuery.data;

  const invalidateMail = useCallback(() => {
    void qc.invalidateQueries({ queryKey: ['counts'] });
    void qc.invalidateQueries({ queryKey: ['messages'] });
    void qc.invalidateQueries({ queryKey: ['labels'] });
    void qc.invalidateQueries({ queryKey: ['notifications'] });
    void qc.invalidateQueries({ queryKey: ['thread'] });
  }, [qc]);

  const onDraftChanged = useCallback(() => {
    void qc.invalidateQueries({ queryKey: ['counts'] });
    void qc.invalidateQueries({ queryKey: ['messages'] });
  }, [qc]);

  const invalidateRef = useRef(invalidateMail);
  invalidateRef.current = invalidateMail;
  const toastRef = useRef(toast);
  toastRef.current = toast;
  const notifPrefsRef = useRef(user.preferences.notifications);
  notifPrefsRef.current = user.preferences.notifications;

  // Mark unread messages in a conversation as read once per opened thread.
  const autoReadRef = useRef<string | null>(null);
  useEffect(() => {
    if (!parsed.threadId) {
      autoReadRef.current = null;
      return;
    }
    const t = threadQuery.data;
    if (!t || t.id !== parsed.threadId) return;
    if (autoReadRef.current === t.id) return;
    autoReadRef.current = t.id;
    const unreadIds = t.messages
      .filter((m) => !m.is_read && !m.is_draft && (m.folder === 'inbox' || m.folder === 'archive'))
      .map((m) => m.id);
    if (unreadIds.length === 0) return;
    api('/api/mail/bulk', { method: 'POST', body: { email_ids: unreadIds, action: 'read' } })
      .then(() => {
        void qc.invalidateQueries({ queryKey: ['counts'] });
        void qc.invalidateQueries({ queryKey: ['messages'] });
        void qc.invalidateQueries({ queryKey: ['thread', t.id] });
      })
      .catch(() => {
        if (autoReadRef.current === t.id) autoReadRef.current = null;
      });
  }, [parsed.threadId, threadQuery.data, qc]);

  // ---------- Real-time updates over WebSocket (Durable Object) ----------
  useEffect(() => {
    let stopped = false;
    let ws: WebSocket | null = null;
    let retries = 0;
    let reconnectTimer = 0;
    let pingTimer = 0;

    const connect = () => {
      if (stopped) return;
      try {
        const proto = window.location.protocol === 'https:' ? 'wss' : 'ws';
        ws = new WebSocket(`${proto}://${window.location.host}/api/realtime`);
      } catch {
        return;
      }
      ws.onopen = () => {
        retries = 0;
        pingTimer = window.setInterval(() => {
          try {
            ws?.send('ping');
          } catch {
            // ignore
          }
        }, 25_000);
      };
      ws.onmessage = (event) => {
        let data: Record<string, unknown>;
        try {
          const parsedMsg = JSON.parse(String(event.data));
          if (!parsedMsg || typeof parsedMsg !== 'object') return;
          data = parsedMsg as Record<string, unknown>;
        } catch {
          return;
        }
        const type = String(data.type || '');
        if (!type.startsWith('mail:')) return;
        invalidateRef.current();
        if (type === 'mail:new') {
          const prefs = notifPrefsRef.current;
          if (data.selfCopy !== true && prefs.desktop && prefs.new_mail && typeof Notification !== 'undefined' && Notification.permission === 'granted') {
            try {
              const fromName = String(data.fromName || 'someone');
              const subject = String(data.subject || data.snippet || 'New message');
              new Notification(`New message from ${fromName}`, { body: subject, tag: `am-${String(data.emailId || '')}`, icon: '/favicon.svg' });
            } catch {
              // Notification construction can fail in some browsers; mail still refreshes.
            }
          }
        } else if (type === 'mail:delivery') {
          const status = String(data.status || '');
          if (status === 'failed' || status === 'bounced') {
            toastRef.current.error(
              `Message ${status === 'bounced' ? 'bounced' : 'could not be delivered'}${data.detail ? `: ${String(data.detail)}` : '.'}`,
            );
          }
        } else if (type === 'mail:snooze_due') {
          toastRef.current.info('A snoozed conversation returned to your inbox.');
        }
      };
      ws.onclose = () => {
        window.clearInterval(pingTimer);
        if (stopped) return;
        retries = Math.min(retries + 1, 5);
        reconnectTimer = window.setTimeout(connect, Math.min(30_000, 1500 * 2 ** (retries - 1)));
      };
      ws.onerror = () => {
        try {
          ws?.close();
        } catch {
          // ignore
        }
      };
    };
    connect();
    return () => {
      stopped = true;
      window.clearTimeout(reconnectTimer);
      window.clearInterval(pingTimer);
      try {
        ws?.close();
      } catch {
        // ignore
      }
    };
  }, [user.id]);

  // Document title.
  const activeLabel = parsed.view === 'label' ? labels.find((l) => l.id === parsed.labelId) : undefined;
  useEffect(() => {
    let base = 'AeroMail';
    if (parsed.threadId) {
      base = threadQuery.data?.subject || 'Conversation';
    } else if (parsed.view === 'inbox') {
      base = counts?.inbox ? `Inbox (${counts.inbox})` : 'Inbox';
    } else if (parsed.view === 'label') {
      base = activeLabel?.name || 'Label';
    } else if (parsed.view === 'search') {
      base = 'Search results';
    } else {
      base = titleCase(parsed.view === 'all' ? 'All Mail' : parsed.view);
    }
    document.title = `${base} · AeroMail`;
  }, [parsed.threadId, parsed.view, counts?.inbox, threadQuery.data?.subject, activeLabel?.name]);

  // Sync advanced popover state: page query changes reset error.
  useEffect(() => {
    if (!advOpen) return;
    const onDown = (e: MouseEvent) => {
      if (searchRef.current && !searchRef.current.contains(e.target as Node)) setAdvOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setAdvOpen(false);
    };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [advOpen]);

  // Close account popovers on outside click / Escape.
  useEffect(() => {
    if (!topMenu) return;
    const onDown = (e: MouseEvent) => {
      if (menusRef.current && !menusRef.current.contains(e.target as Node)) setTopMenu(null);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setTopMenu(null);
    };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [topMenu]);

  // ---------- Compose ----------
  const signatureHtml = useMemo(
    () => defaultSignatureHtml(settingsQuery.data?.signatures || [], user.preferences),
    [settingsQuery.data?.signatures, user.preferences],
  );

  const openCompose = useCallback(
    (seed: ComposeSeed) => {
      if (composeRef.current) {
        toastRef.current.info('Close or send the current message before opening another.');
        return;
      }
      composeCounter.current += 1;
      setCompose({ key: composeCounter.current, seed });
    },
    [],
  );
  const openNewCompose = useCallback(() => openCompose(newComposeSeed(defaultSignatureHtml(settingsQuery.data?.signatures || [], user.preferences))), [openCompose, settingsQuery.data?.signatures, user.preferences]);
  const openDraft = useCallback(
    (draftId: string) => {
      setOpenApp(null);
      openCompose({ draftId, replyMode: 'new' });
    },
    [openCompose],
  );

  // ---------- Bulk actions ----------
  const runBulk = useCallback(
    async (payload: BulkActionPayload, successMessage?: string): Promise<boolean> => {
      try {
        await api('/api/mail/bulk', { method: 'POST', body: payload });
        if (successMessage) toast.success(successMessage);
        invalidateMail();
        return true;
      } catch (err) {
        toast.error(errorMessage(err, 'The action could not be completed.'));
        return false;
      }
    },
    [invalidateMail, toast],
  );

  const onEmptyTrash = useCallback(async (): Promise<boolean> => {
    try {
      const res = await api<{ ok: true; deleted: number }>('/api/mail/empty-trash', { method: 'POST', body: {} });
      toast.success(res.deleted > 0 ? `${pluralize(res.deleted, 'message')} permanently deleted.` : 'Trash is already empty.');
      invalidateMail();
      return true;
    } catch (err) {
      toast.error(errorMessage(err, 'Could not empty Trash.'));
      return false;
    }
  }, [invalidateMail, toast]);

  // ---------- Navigation helpers ----------
  const openThread = useCallback(
    (threadId: string) => {
      setOpenApp(null);
      navigate(`/mail/thread/${encodeURIComponent(threadId)}`);
    },
    [navigate],
  );
  const goBackToList = useCallback(() => {
    navigate(lastListPathRef.current || '/mail/inbox');
  }, [navigate]);
  const onChangeCategory = (next: string) => {
    if (next === 'primary') navigate('/mail/inbox');
    else navigate(`/mail/inbox?cat=${encodeURIComponent(next)}`);
  };
  const onChangePage = (nextPage: number) => {
    const sp = new URLSearchParams(location.search);
    if (nextPage <= 1) sp.delete('page');
    else sp.set('page', String(nextPage));
    const s = sp.toString();
    navigate(location.pathname + (s ? `?${s}` : ''));
  };

  const toggleSidebar = () => {
    if (window.matchMedia('(max-width: 1024px)').matches) setMobileNavOpen((v) => !v);
    else setSidebarCollapsed((v) => !v);
  };

  const toggleSideApp = (app: RightApp) => {
    if (parsed.threadId) {
      navigate(lastListPathRef.current || '/mail/inbox');
      setOpenApp(app);
      setTopMenu(null);
      return;
    }
    setOpenApp((current) => (current === app ? null : app));
    setTopMenu(null);
  };

  // ---------- Search ----------
  function submitSearch(e: FormEvent) {
    e.preventDefault();
    const text = searchInput.trim();
    if (!text) {
      toast.info('Enter a search term, or use the search options.');
      return;
    }
    setTopMenu(null);
    setAdvOpen(false);
    navigate(`/mail/search?q=${encodeURIComponent(text)}`);
  }

  function openAdvanced() {
    setAdv(EMPTY_ADVANCED);
    setAdvError('');
    setAdvOpen((v) => !v);
    setTopMenu(null);
  }

  function submitAdvanced(e: FormEvent) {
    e.preventDefault();
    const built = buildAdvancedQuery(adv);
    if (!built) {
      setAdvError('Enter at least one search condition.');
      return;
    }
    setAdvOpen(false);
    navigate(`/mail/search?q=${encodeURIComponent(built)}`);
  }

  // ---------- Notifications ----------
  async function openNotification(item: NotificationItem) {
    setTopMenu(null);
    try {
      if (!item.is_read) {
        await api(`/api/notifications/${item.id}/read`, { method: 'POST', body: {} });
        void qc.invalidateQueries({ queryKey: ['notifications'] });
      }
    } catch {
      // Navigation still works if marking read fails.
    }
    if (item.link) navigate(item.link);
  }
  async function markAllNotificationsRead() {
    try {
      await api('/api/notifications/read-all', { method: 'POST', body: {} });
      void qc.invalidateQueries({ queryKey: ['notifications'] });
      toast.success('All notifications marked as read.');
    } catch (err) {
      toast.error(errorMessage(err, 'Could not update notifications.'));
    }
  }

  // ---------- Label manager ----------
  async function createLabel(name: string, color: string) {
    await api('/api/labels', { method: 'POST', body: { name, color } });
    invalidateMail();
    toast.success('Label created.');
  }
  async function updateLabel(id: string, patch: { name?: string; color?: string }) {
    await api(`/api/labels/${id}`, { method: 'PATCH', body: patch });
    invalidateMail();
    toast.success('Label updated.');
  }
  async function deleteLabel(id: string) {
    await api(`/api/labels/${id}`, { method: 'DELETE' });
    invalidateMail();
    toast.success('Label deleted.');
    if (parsed.view === 'label' && parsed.labelId === id) navigate('/mail/inbox');
  }

  async function handleSignOut() {
    setTopMenu(null);
    await logout();
    navigate('/login', { replace: true });
  }

  // ---------- Maintenance / fatal gate ----------
  const maintenanceError = [countsQuery.error, listQuery.error, labelsQuery.error, notificationsQuery.error, threadQuery.error].find(
    (err) => err instanceof ApiError && err.code === 'maintenance',
  ) as ApiError | undefined;

  const originPathRaw = parsed.threadId ? lastListPathRef.current.split('?')[0] || '/mail/inbox' : location.pathname.replace(/\/+$/, '');
  const originPath = originPathRaw === '/mail' || originPathRaw === '' ? '/mail/inbox' : originPathRaw;
  const moreActive = !parsed.threadId && ['spam', 'trash', 'archive', 'all'].includes(parsed.view);
  const showMore = showMoreNav || moreActive;

  const storage = settingsQuery.data?.storage;
  const storageUsed = storage?.used_bytes ?? 0;
  const storageQuota = storage?.quota_bytes ?? user.storage_quota_mb * 1024 * 1024;
  const storagePercent = formatStoragePercent(storageUsed, storageQuota);

  const rightApps = RIGHT_APP_META.filter((m) => (user.preferences.right_sidebar_apps || []).includes(m.id)).sort(
    (a, b) => (user.preferences.right_sidebar_apps || []).indexOf(a.id) - (user.preferences.right_sidebar_apps || []).indexOf(b.id),
  );
  const canAdmin = user.role !== 'user';

  if (maintenanceError) {
    return (
      <div className="mail-maintenance">
        <div className="mail-maintenance-card">
          <Logo size={44} />
          <span className="mail-maintenance-icon" aria-hidden="true">
            <Settings size={26} />
          </span>
          <h1>AeroMail is under maintenance</h1>
          <p>{maintenanceError.message || 'AeroMail is being upgraded. Please try again shortly.'}</p>
          <div className="mail-maintenance-actions">
            <button
              type="button"
              className="btn btn-primary"
              onClick={() => {
                void qc.invalidateQueries();
              }}
            >
              Try again
            </button>
            {canAdmin && (
              <Link to="/admin" className="btn btn-secondary">
                Open admin console
              </Link>
            )}
            <button type="button" className="btn btn-ghost" onClick={() => void handleSignOut()}>
              <LogOut size={16} /> Sign out
            </button>
          </div>
          <p className="small muted">Administrators can still use the admin console while mailboxes are paused.</p>
        </div>
      </div>
    );
  }

  const navPrimary = [
    { key: 'inbox', to: '/mail/inbox', label: 'Inbox', icon: Inbox, count: counts?.inbox ?? 0, bold: true, tone: 'accent' },
    { key: 'starred', to: '/mail/starred', label: 'Starred', icon: Star, count: 0, bold: false, tone: '' },
    { key: 'snoozed', to: '/mail/snoozed', label: 'Snoozed', icon: Clock, count: counts?.folder_totals?.snoozed ?? 0, bold: false, tone: 'muted' },
    { key: 'important', to: '/mail/important', label: 'Important', icon: Tag, count: 0, bold: false, tone: '' },
    { key: 'sent', to: '/mail/sent', label: 'Sent', icon: Send, count: 0, bold: false, tone: '' },
    { key: 'drafts', to: '/mail/drafts', label: 'Drafts', icon: FileText, count: counts?.drafts ?? 0, bold: false, tone: 'danger', showZero: false },
    { key: 'scheduled', to: '/mail/scheduled', label: 'Scheduled', icon: Clock, count: counts?.folder_totals?.scheduled ?? 0, bold: false, tone: 'muted' },
  ];
  const navMore = [
    { key: 'spam', to: '/mail/spam', label: 'Spam', icon: ShieldAlert, count: counts?.spam ?? 0, tone: 'muted' },
    { key: 'trash', to: '/mail/trash', label: 'Trash', icon: Trash2, count: 0, tone: 'muted' },
    { key: 'archive', to: '/mail/archive', label: 'Archive', icon: Archive, count: 0, tone: 'muted' },
    { key: 'all', to: '/mail/all', label: 'All Mail', icon: Mail, count: 0, tone: 'muted' },
  ];

  return (
    <div className={cx('mail-shell', sidebarCollapsed && 'sidebar-collapsed')}>
      <header className="mail-topbar">
        <div className="topbar-left">
          <button type="button" className="icon-btn topbar-menu-btn" onClick={toggleSidebar} aria-label="Toggle navigation" title="Main menu">
            <Menu size={22} />
          </button>
          <Link to="/mail/inbox" className="mail-brand" aria-label="AeroMail — go to Inbox">
            <Logo size={34} />
          </Link>
        </div>

        <div className="search-wrap" ref={searchRef}>
          <form className={cx('mail-search', advOpen && 'search-open')} role="search" onSubmit={submitSearch}>
            <button type="submit" className="search-icon-btn" aria-label="Search mail" title="Search mail">
              <Search size={19} />
            </button>
            <input
              id="mail-search-input"
              type="text"
              value={searchInput}
              onChange={(e) => setSearchInput(e.target.value)}
              placeholder="Search mail"
              aria-label="Search mail"
              autoComplete="off"
              spellCheck={false}
            />
            {searchInput && (
              <button
                type="button"
                className="icon-btn sm search-clear-btn"
                aria-label="Clear search"
                title="Clear search"
                onClick={() => {
                  setSearchInput('');
                  if (parsed.view === 'search') navigate('/mail/inbox');
                  document.getElementById('mail-search-input')?.focus();
                }}
              >
                <X size={17} />
              </button>
            )}
            <button
              type="button"
              className={cx('icon-btn sm search-options-btn', advOpen && 'active')}
              aria-label="Show search options"
              title="Show search options"
              aria-haspopup="dialog"
              aria-expanded={advOpen}
              onMouseDown={(e) => e.preventDefault()}
              onClick={openAdvanced}
            >
              <SlidersHorizontal size={17} />
            </button>
          </form>

          {advOpen && (
            <form className="adv-search-popover" role="dialog" aria-label="Advanced search" onSubmit={submitAdvanced}>
              <div className="adv-search-head">
                <h2>Advanced search</h2>
                <button type="button" className="icon-btn sm" onClick={() => setAdvOpen(false)} aria-label="Close advanced search">
                  <X size={18} />
                </button>
              </div>
              <div className="adv-search-grid">
                <label className="field">
                  <span className="field-label">From</span>
                  <input className="input input-sm" value={adv.from} onChange={(e) => setAdv({ ...adv, from: e.target.value })} placeholder="name or email" autoFocus />
                </label>
                <label className="field">
                  <span className="field-label">To</span>
                  <input className="input input-sm" value={adv.to} onChange={(e) => setAdv({ ...adv, to: e.target.value })} placeholder="name or email" />
                </label>
                <label className="field adv-span-2">
                  <span className="field-label">Subject</span>
                  <input className="input input-sm" value={adv.subject} onChange={(e) => setAdv({ ...adv, subject: e.target.value })} placeholder="words in the subject" />
                </label>
                <label className="field">
                  <span className="field-label">Has the words</span>
                  <input className="input input-sm" value={adv.has} onChange={(e) => setAdv({ ...adv, has: e.target.value })} placeholder="e.g. invoice launch" />
                </label>
                <label className="field">
                  <span className="field-label">Does not have</span>
                  <input className="input input-sm" value={adv.exclude} onChange={(e) => setAdv({ ...adv, exclude: e.target.value })} placeholder="words to exclude" />
                </label>
                <label className="field">
                  <span className="field-label">Label</span>
                  <select className="select input-sm" value={adv.labelName} onChange={(e) => setAdv({ ...adv, labelName: e.target.value })}>
                    <option value="">Any label</option>
                    {labels.map((l) => (
                      <option key={l.id} value={l.name}>
                        {l.name}
                      </option>
                    ))}
                  </select>
                </label>
                <label className="field">
                  <span className="field-label">Search in</span>
                  <select className="select input-sm" value={adv.scope} onChange={(e) => setAdv({ ...adv, scope: e.target.value })}>
                    <option value="">All Mail (not Spam or Trash)</option>
                    <option value="inbox">Inbox</option>
                    <option value="sent">Sent</option>
                    <option value="drafts">Drafts</option>
                    <option value="scheduled">Scheduled</option>
                    <option value="archive">Archive</option>
                    <option value="spam">Spam</option>
                    <option value="trash">Trash</option>
                    <option value="starred">Starred</option>
                    <option value="important">Important</option>
                  </select>
                </label>
                <label className="field">
                  <span className="field-label">After</span>
                  <input type="date" className="input input-sm" value={adv.after} onChange={(e) => setAdv({ ...adv, after: e.target.value })} />
                </label>
                <label className="field">
                  <span className="field-label">Before</span>
                  <input type="date" className="input input-sm" value={adv.before} onChange={(e) => setAdv({ ...adv, before: e.target.value })} />
                </label>
                <label className="adv-check adv-span-2">
                  <input type="checkbox" className="checkbox" checked={adv.attachment} onChange={(e) => setAdv({ ...adv, attachment: e.target.checked })} />
                  <span>Has attachment</span>
                </label>
              </div>
              {advError && (
                <div className="field-error" role="alert" style={{ marginTop: 8 }}>
                  {advError}
                </div>
              )}
              <div className="adv-search-foot">
                <button type="button" className="btn btn-ghost" onClick={() => { setAdv(EMPTY_ADVANCED); setAdvError(''); }}>
                  Clear
                </button>
                <div className="row">
                  <button type="button" className="btn btn-ghost" onClick={() => setAdvOpen(false)}>
                    Cancel
                  </button>
                  <button type="submit" className="btn btn-primary">
                    <Search size={16} /> Search
                  </button>
                </div>
              </div>
            </form>
          )}
        </div>

        <div className="top-actions" ref={menusRef}>
          <button type="button" className="icon-btn topbar-hide-sm" onClick={() => setHelpOpen(true)} aria-label="Help" title="Help">
            <CircleHelp size={20} />
          </button>
          <Link to="/settings" className="icon-btn topbar-hide-sm" aria-label="Settings" title="Settings">
            <Settings size={20} />
          </Link>

          <div className="top-anchor">
            <button
              type="button"
              className={cx('icon-btn', topMenu === 'apps' && 'active')}
              aria-label="AeroMail apps"
              title="Apps"
              aria-haspopup="menu"
              aria-expanded={topMenu === 'apps'}
              onClick={() => setTopMenu((m) => (m === 'apps' ? null : 'apps'))}
            >
              <LayoutGrid size={20} />
            </button>
            {topMenu === 'apps' && (
              <div className="menu top-popover apps-popover" role="menu" aria-label="Apps">
                <div className="menu-label">Apps</div>
                <Link to="/mail/inbox" className="menu-item" role="menuitem" onClick={() => setTopMenu(null)}>
                  <Mail size={18} /> Mail
                </Link>
                {RIGHT_APP_META.map((meta) => {
                  const Icon = APP_ICONS[meta.id];
                  return (
                    <button key={meta.id} type="button" className="menu-item" role="menuitem" onClick={() => toggleSideApp(meta.id)}>
                      <Icon size={18} /> {meta.label}
                    </button>
                  );
                })}
                <div className="menu-sep" />
                <Link to="/settings" className="menu-item" role="menuitem" onClick={() => setTopMenu(null)}>
                  <Settings size={18} /> Personal settings
                </Link>
                {canAdmin && (
                  <Link to="/admin" className="menu-item" role="menuitem" onClick={() => setTopMenu(null)}>
                    <ShieldAlert size={18} /> Admin console
                  </Link>
                )}
              </div>
            )}
          </div>

          <div className="top-anchor">
            <button
              type="button"
              className={cx('icon-btn notif-btn', topMenu === 'notifications' && 'active')}
              aria-label={unreadNotifications > 0 ? `Notifications, ${unreadNotifications} unread` : 'Notifications'}
              title="Notifications"
              aria-haspopup="dialog"
              aria-expanded={topMenu === 'notifications'}
              onClick={() => setTopMenu((m) => (m === 'notifications' ? null : 'notifications'))}
            >
              <Bell size={20} />
              {unreadNotifications > 0 && <span className="notif-badge">{unreadNotifications > 9 ? '9+' : unreadNotifications}</span>}
            </button>
            {topMenu === 'notifications' && (
              <div className="top-popover notif-popover" role="dialog" aria-label="Notifications">
                <div className="notif-head">
                  <strong>Notifications</strong>
                  <button type="button" className="notif-readall" onClick={() => void markAllNotificationsRead()} disabled={unreadNotifications === 0}>
                    Mark all as read
                  </button>
                </div>
                <div className="notif-list">
                  {notifications.length === 0 ? (
                    <div className="notif-empty">
                      <Bell size={22} />
                      <span>You have no notifications.</span>
                    </div>
                  ) : (
                    notifications.map((n) => (
                      <button
                        key={n.id}
                        type="button"
                        className={cx('notif-item', !n.is_read && 'unread')}
                        onClick={() => void openNotification(n)}
                      >
                        <span className="notif-item-icon" aria-hidden="true">
                          {n.type === 'mail' ? <Mail size={17} /> : n.type === 'delivery' ? <Send size={17} /> : <Bell size={17} />}
                        </span>
                        <span className="notif-item-text">
                          <span className="notif-item-title">{n.title}</span>
                          {n.body && <span className="notif-item-body">{n.body}</span>}
                          <span className="notif-item-time">{formatRelative(n.created_at)}</span>
                        </span>
                        {!n.is_read && <span className="notif-unread-dot" aria-label="Unread" />}
                      </button>
                    ))
                  )}
                </div>
              </div>
            )}
          </div>

          <div className="top-anchor">
            <button
              type="button"
              className={cx('top-avatar-btn', topMenu === 'avatar' && 'open')}
              aria-label="Account menu"
              title={user.display_name}
              aria-haspopup="menu"
              aria-expanded={topMenu === 'avatar'}
              onClick={() => setTopMenu((m) => (m === 'avatar' ? null : 'avatar'))}
            >
              <Avatar name={user.display_name} email={user.email} src={user.avatar_url} size={34} />
            </button>
            {topMenu === 'avatar' && (
              <div className="menu top-popover avatar-popover" role="menu" aria-label="Account">
                <div className="avatar-pop-head">
                  <Avatar name={user.display_name} email={user.email} src={user.avatar_url} size={46} />
                  <div className="avatar-pop-id">
                    <strong className="truncate">{user.display_name}</strong>
                    <span className="truncate">{user.email}</span>
                    <span className={cx('role-pill', `role-${user.role}`)}>{ROLE_BADGE[user.role] || user.role_name}</span>
                  </div>
                </div>
                <div className="menu-sep" />
                <Link to="/settings" className="menu-item" role="menuitem" onClick={() => setTopMenu(null)}>
                  <Settings size={18} /> Personal settings
                </Link>
                {canAdmin && (
                  <Link to="/admin" className="menu-item" role="menuitem" onClick={() => setTopMenu(null)}>
                    <ShieldAlert size={18} /> Admin console
                  </Link>
                )}
                <Link to="/mail/scheduled" className="menu-item" role="menuitem" onClick={() => setTopMenu(null)}>
                  <Clock size={18} /> Scheduled messages
                </Link>
                <div className="menu-sep" />
                <button type="button" className="menu-item danger" role="menuitem" onClick={() => void handleSignOut()}>
                  <LogOut size={18} /> Sign out
                </button>
              </div>
            )}
          </div>
        </div>
      </header>

      <div className="mail-body">
        {mobileNavOpen && <div className="sidebar-scrim" onClick={() => setMobileNavOpen(false)} aria-hidden="true" />}
        <aside
          className={cx('mail-sidebar', sidebarCollapsed && 'collapsed', mobileNavOpen && 'mobile-open')}
          aria-label="Mailbox folders"
        >
          <div className="sidebar-compose-wrap">
            <button
              type="button"
              className="compose-btn"
              onClick={() => {
                setMobileNavOpen(false);
                openNewCompose();
              }}
              title="Compose"
              aria-label="Compose new message"
            >
              <Pencil size={19} />
              <span className="side-label">Compose</span>
            </button>
          </div>

          <nav className="side-nav" aria-label="Folders">
            {navPrimary.map((item) => {
              const Icon = item.icon;
              const active = originPath === item.to;
              const showCount = item.count > 0 || (item.key === 'inbox' && item.count === 0 ? false : false);
              return (
                <Link
                  key={item.key}
                  to={item.to}
                  className={cx('side-item', active && 'active')}
                  title={item.label}
                  aria-current={active ? 'page' : undefined}
                  onClick={() => setMobileNavOpen(false)}
                >
                  <Icon size={19} className="side-icon" />
                  <span className="side-label">{item.label}</span>
                  {showCount && (
                    <span
                      className={cx(
                        'side-count',
                        item.bold && 'bold',
                        item.tone === 'accent' && 'accent',
                        item.tone === 'danger' && 'danger',
                        item.tone === 'muted' && 'muted-count',
                      )}
                    >
                      {item.key === 'inbox' ? item.count : item.count}
                    </span>
                  )}
                </Link>
              );
            })}

            {showMore &&
              navMore.map((item) => {
                const Icon = item.icon;
                const active = originPath === item.to;
                return (
                  <Link
                    key={item.key}
                    to={item.to}
                    className={cx('side-item side-item-more', active && 'active')}
                    title={item.label}
                    aria-current={active ? 'page' : undefined}
                    onClick={() => setMobileNavOpen(false)}
                  >
                    <Icon size={19} className="side-icon" />
                    <span className="side-label">{item.label}</span>
                    {item.count > 0 && <span className="side-count muted-count">{item.count}</span>}
                  </Link>
                );
              })}

            <button
              type="button"
              className="side-item side-more-btn"
              onClick={() => setShowMoreNav((v) => !v)}
              title={showMore ? 'Show less' : 'Show more'}
              aria-expanded={showMore}
            >
              {showMore ? <ChevronUp size={19} className="side-icon" /> : <ChevronDown size={19} className="side-icon" />}
              <span className="side-label">{showMore ? 'Less' : 'More'}</span>
              {!showMore && (counts?.folder_totals?.trash ?? 0) + (counts?.folder_totals?.all ?? 0) > 0 && null}
            </button>
          </nav>

          <div className="side-section">
            <div className="side-section-head">
              <span className="side-section-title side-label">Labels</span>
              <button
                type="button"
                className="icon-btn xs side-add-label"
                title="Create a new label"
                aria-label="Create a new label"
                onClick={() => setLabelManagerOpen(true)}
              >
                <Plus size={17} />
              </button>
            </div>
            <div className="side-labels">
              {labels.length === 0 && <span className="side-labels-empty side-label">No labels yet</span>}
              {labels.map((l) => {
                const active = parsed.view === 'label' && parsed.labelId === l.id && !parsed.threadId;
                const unread = counts?.labels?.[l.id] ?? l.unread_count ?? 0;
                return (
                  <Link
                    key={l.id}
                    to={`/mail/label/${encodeURIComponent(l.id)}`}
                    className={cx('side-item side-label-item', active && 'active')}
                    title={l.name}
                    aria-current={active ? 'page' : undefined}
                    onClick={() => setMobileNavOpen(false)}
                  >
                    <Tag size={17} className="side-icon" style={{ color: l.color || 'var(--text-3)' }} fill={l.color ? `${l.color}33` : 'none'} />
                    <span className="side-label truncate">{l.name}</span>
                    {unread > 0 && <span className="side-count muted-count">{unread}</span>}
                  </Link>
                );
              })}
            </div>
          </div>

          <div className="sidebar-spacer" />

          <div className="side-storage side-label">
            <div className="side-storage-bar" role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={storagePercent} aria-label="Storage used">
              <span style={{ width: `${Math.max(2, storagePercent)}%`, background: storagePercent > 90 ? 'var(--danger)' : undefined }} />
            </div>
            <div className="side-storage-text">
              {storageQuota > 0 ? `${formatBytes(storageUsed)} of ${formatBytes(storageQuota)} used` : `${formatBytes(storageUsed)} used · Unlimited`}
            </div>
            <Link to="/settings" className="side-storage-link" onClick={() => setMobileNavOpen(false)}>
              Manage storage
            </Link>
          </div>
        </aside>

        <div className="mail-main-card">
          <main className="mail-main-pane" id="mail-main">
            {parsed.threadId ? (
              <ThreadView
                key={parsed.threadId}
                threadId={parsed.threadId}
                user={user}
                labels={labels}
                signatureHtml={signatureHtml}
                allowRemoteImages={user.preferences.show_images === 'always'}
                onBack={goBackToList}
                onCompose={openCompose}
                onEditDraft={openDraft}
                onOpenLabel={(labelId) => navigate(`/mail/label/${encodeURIComponent(labelId)}`)}
                onManageLabels={() => setLabelManagerOpen(true)}
                runBulk={runBulk}
              />
            ) : (
              <MailboxList
                view={parsed.view}
                category={category}
                labelId={parsed.labelId}
                q={q}
                page={page}
                labels={labels}
                counts={counts}
                user={user}
                data={listQuery.data}
                loading={listQuery.isLoading}
                fetching={listQuery.isFetching}
                error={listQuery.error}
                onRetry={() => {
                  void listQuery.refetch();
                  void countsQuery.refetch();
                }}
                onOpenThread={openThread}
                onEditDraft={openDraft}
                onCompose={openNewCompose}
                onChangeCategory={onChangeCategory}
                onChangePage={onChangePage}
                runBulk={runBulk}
                onManageLabels={() => setLabelManagerOpen(true)}
                onEmptyTrash={onEmptyTrash}
              />
            )}
          </main>

          {!parsed.threadId && openApp && (
            <SideApps
              openApp={openApp}
              onClose={() => {
                setOpenApp(null);
              }}
            />
          )}

          {!parsed.threadId && rightApps.length > 0 && (
            <aside className="right-rail" aria-label="Side panel apps">
              {rightApps.map((meta) => {
                const Icon = APP_ICONS[meta.id];
                const active = openApp === meta.id;
                return (
                  <button
                    key={meta.id}
                    type="button"
                    className={cx('rail-btn', active && 'active')}
                    title={`${meta.label} — ${meta.description}`}
                    aria-label={meta.label}
                    aria-pressed={active}
                    onClick={() => toggleSideApp(meta.id)}
                  >
                    <Icon size={21} />
                    <span>{meta.label}</span>
                  </button>
                );
              })}
            </aside>
          )}
        </div>
      </div>

      {compose && (
        <ComposeWindow
          key={compose.key}
          seed={compose.seed}
          user={user}
          maxAttachmentMb={25}
          defaultSignatureHtml={signatureHtml}
          onClose={() => setCompose(null)}
          onSent={() => {
            invalidateMail();
          }}
          onDraftChanged={onDraftChanged}
        />
      )}

      <HelpModal open={helpOpen} onClose={() => setHelpOpen(false)} />

      <LabelManagerModal
        open={labelManagerOpen}
        onClose={() => setLabelManagerOpen(false)}
        labels={labels}
        onCreate={createLabel}
        onUpdate={updateLabel}
        onDelete={deleteLabel}
      />
    </div>
  );
}

// Re-export helpers that other modules may use for consistent date formatting.
export { formatListDate };
