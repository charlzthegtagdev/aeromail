import { useCallback, useEffect, useMemo, useRef, useState, type MouseEvent as ReactMouseEvent } from 'react';
import {
  AlertCircle,
  Archive,
  ChevronLeft,
  ChevronRight,
  Clock,
  FolderInput,
  Inbox,
  Info,
  Mail,
  MailOpen,
  MessageSquare,
  MoreVertical,
  Paperclip,
  Pencil,
  RefreshCw,
  Search,
  ShieldAlert,
  Star,
  Tag,
  Trash2,
  Users,
  X,
} from 'lucide-react';
import { useToast } from '../lib/toast';
import { cx, formatDateTimeShort, formatListDate, pluralize } from '../lib/format';
import {
  INBOX_CATEGORIES,
  type AuthUser,
  type BulkActionPayload,
  type InboxCategory,
  type Label,
  type MailCounts,
  type ThreadListResponse,
  type ThreadRow,
} from '../../shared/types';
import { ConfirmModal, LabelPickerModal, SnoozeModal } from './dialogs';
import { errorMessage, formatListRange } from './utils';

export type MailView =
  | 'inbox'
  | 'starred'
  | 'snoozed'
  | 'sent'
  | 'drafts'
  | 'important'
  | 'scheduled'
  | 'all'
  | 'spam'
  | 'trash'
  | 'label'
  | 'search'
  | 'archive';

interface MailboxListProps {
  view: MailView;
  category: string;
  labelId?: string;
  q?: string;
  page: number;
  labels: Label[];
  counts?: MailCounts;
  user: AuthUser;
  data?: ThreadListResponse;
  loading: boolean;
  fetching: boolean;
  error: unknown;
  onRetry: () => void;
  onOpenThread: (threadId: string) => void;
  onEditDraft: (draftId: string) => void;
  onCompose: () => void;
  onChangeCategory: (category: string) => void;
  onChangePage: (page: number) => void;
  runBulk: (payload: BulkActionPayload, successMessage?: string) => Promise<boolean>;
  onManageLabels: () => void;
  onEmptyTrash: () => Promise<boolean>;
}

const CATEGORY_ICONS: Record<InboxCategory, typeof Inbox> = {
  primary: Inbox,
  promotions: Tag,
  social: Users,
  updates: Info,
  forums: MessageSquare,
};

const EMPTY_COPY: Record<string, { title: string; text: string }> = {
  inbox: { title: "You're all caught up", text: 'No conversations need your attention here. New mail will appear as soon as it arrives.' },
  starred: { title: 'No starred conversations', text: 'Star a conversation to keep it close at hand. Stars are shared across your mailbox.' },
  snoozed: { title: 'Nothing is snoozed', text: 'Snooze a conversation to hide it now and bring it back to your inbox later.' },
  sent: { title: 'No sent messages yet', text: 'Messages you send will appear here.' },
  drafts: { title: 'No drafts', text: 'Messages you start but do not send are saved here automatically.' },
  important: { title: 'Nothing marked important', text: 'Mark conversations as important to find them quickly later.' },
  scheduled: { title: 'No scheduled messages', text: 'Use the clock button in the compose window to schedule a message for later.' },
  all: { title: 'Your mailbox is empty', text: 'All your conversations across folders will appear here.' },
  spam: { title: 'No spam', text: 'Messages that look like spam are placed here. You can mark them as not spam at any time.' },
  trash: { title: 'Trash is empty', text: 'Deleted messages stay here for 30 days before they are removed automatically.' },
  archive: { title: 'Nothing archived', text: 'Archived conversations leave your inbox but stay in All Mail.' },
  label: { title: 'No conversations with this label', text: 'Apply this label to conversations to see them here.' },
  search: { title: 'No conversations matched your search', text: 'Check the spelling, use fewer words, or try an operator such as from:, subject:, or has:attachment.' },
};

interface ContextMenuState {
  x: number;
  y: number;
  row: ThreadRow;
}

interface ConfirmState {
  title: string;
  message: string;
  confirmLabel: string;
  danger?: boolean;
  payload?: BulkActionPayload;
  successMessage?: string;
  emptyTrash?: boolean;
}

export default function MailboxList({
  view,
  category,
  labelId,
  q,
  page,
  labels,
  counts,
  user,
  data,
  loading,
  fetching,
  error,
  onRetry,
  onOpenThread,
  onEditDraft,
  onCompose,
  onChangeCategory,
  onChangePage,
  runBulk,
  onManageLabels,
  onEmptyTrash,
}: MailboxListProps) {
  const toast = useToast();
  const rows = data?.rows || [];
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [focusIndex, setFocusIndex] = useState(-1);
  const [ctxMenu, setCtxMenu] = useState<ContextMenuState | null>(null);
  const [moveMenuOpen, setMoveMenuOpen] = useState(false);
  const [moreMenuOpen, setMoreMenuOpen] = useState(false);
  const [snoozeTarget, setSnoozeTarget] = useState<{ thread_ids: string[] } | null>(null);
  const [labelTargets, setLabelTargets] = useState<ThreadRow[] | null>(null);
  const [confirm, setConfirm] = useState<ConfirmState | null>(null);
  const [confirmBusy, setConfirmBusy] = useState(false);
  const ctxRef = useRef<HTMLDivElement>(null);
  const moveRef = useRef<HTMLDivElement>(null);
  const moreRef = useRef<HTMLDivElement>(null);

  const labelById = useMemo(() => new Map(labels.map((l) => [l.id, l])), [labels]);
  const activeCategory = (INBOX_CATEGORIES.some((c) => c.id === category) ? category : 'primary') as InboxCategory;
  const allowedCategories = useMemo(() => {
    const prefs = user.preferences.inbox_categories || ['primary', 'promotions', 'social', 'updates'];
    const ids = INBOX_CATEGORIES.filter((c) => prefs.includes(c.id)).map((c) => c.id);
    return INBOX_CATEGORIES.filter((c) => ids.includes(c.id));
  }, [user.preferences.inbox_categories]);

  // Reset transient UI when the view, filters, or page change.
  useEffect(() => {
    setSelected(new Set());
    setFocusIndex(-1);
    setCtxMenu(null);
    setMoveMenuOpen(false);
    setMoreMenuOpen(false);
  }, [view, category, labelId, q, page]);

  // Close popovers on outside click / Escape.
  useEffect(() => {
    if (!ctxMenu && !moveMenuOpen && !moreMenuOpen) return;
    const onDown = (e: MouseEvent) => {
      const target = e.target as Node;
      if (ctxMenu && ctxRef.current && !ctxRef.current.contains(target)) setCtxMenu(null);
      if (moveMenuOpen && moveRef.current && !moveRef.current.contains(target)) setMoveMenuOpen(false);
      if (moreMenuOpen && moreRef.current && !moreRef.current.contains(target)) setMoreMenuOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setCtxMenu(null);
        setMoveMenuOpen(false);
        setMoreMenuOpen(false);
      }
    };
    const onScroll = () => setCtxMenu(null);
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    window.addEventListener('scroll', onScroll, true);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
      window.removeEventListener('scroll', onScroll, true);
    };
  }, [ctxMenu, moveMenuOpen, moreMenuOpen]);

  const selectedRows = useMemo(() => rows.filter((r) => selected.has(r.thread_id)), [rows, selected]);
  const selectedIds = useMemo(() => selectedRows.map((r) => r.thread_id), [selectedRows]);
  const allSelected = rows.length > 0 && rows.every((r) => selected.has(r.thread_id));
  const someSelected = selected.size > 0;
  const selectAllRef = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (selectAllRef.current) selectAllRef.current.indeterminate = someSelected && !allSelected;
  }, [someSelected, allSelected]);

  const canArchive = ['inbox', 'starred', 'snoozed', 'important', 'all', 'label', 'search'].includes(view);
  const canSpam = ['inbox', 'starred', 'snoozed', 'important', 'all', 'label', 'search'].includes(view);
  const canLabel = !['trash', 'spam', 'drafts', 'scheduled'].includes(view);
  const canSnooze = !['trash', 'spam', 'drafts', 'scheduled'].includes(view);
  const isDeleteForever = view === 'trash' || view === 'spam';
  const canMoveInbox = view === 'archive' || view === 'spam' || view === 'trash';
  const canMoveSpam = canSpam;
  const showCategoryTabs = view === 'inbox';
  const snoozedView = view === 'snoozed';

  const clearSelection = () => setSelected(new Set());

  const pruneSelection = (threadIds: string[]) => {
    setSelected((prev) => {
      const next = new Set(prev);
      for (const id of threadIds) next.delete(id);
      return next;
    });
  };

  const run = useCallback(
    async (payload: BulkActionPayload, successMessage?: string, clear = true): Promise<boolean> => {
      const ok = await runBulk(payload, successMessage);
      if (ok) {
        if (clear) clearSelection();
        else pruneSelection([...(payload.thread_ids || []), ...(payload.email_ids || [])]);
      }
      return ok;
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [runBulk],
  );

  const toggleSelectAll = () => {
    if (allSelected) setSelected(new Set());
    else setSelected(new Set(rows.map((r) => r.thread_id)));
  };

  const toggleSelected = (threadId: string) => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(threadId)) next.delete(threadId);
      else next.add(threadId);
      return next;
    });
  };

  // ---------- Action helpers (selection-based) ----------

  const bulkArchive = () => {
    if (selectedIds.length === 0) return;
    void run({ thread_ids: selectedIds, action: 'archive' }, pluralize(selectedIds.length, 'conversation') + ' archived.');
  };
  const bulkSpam = () => {
    if (selectedIds.length === 0) return;
    void run({ thread_ids: selectedIds, action: 'spam' }, 'Reported as spam.');
  };
  const bulkTrash = () => {
    if (selectedIds.length === 0) return;
    if (isDeleteForever) {
      setConfirm({
        title: 'Delete forever?',
        message: `${pluralize(selectedIds.length, 'conversation')} will be permanently deleted. You cannot undo this action.`,
        confirmLabel: 'Delete forever',
        danger: true,
        payload: { thread_ids: selectedIds, action: 'delete_forever' },
        successMessage: 'Deleted forever.',
      });
    } else {
      void run({ thread_ids: selectedIds, action: 'trash' }, pluralize(selectedIds.length, 'conversation') + ' moved to Trash.');
    }
  };
  const allSelectedRead = selectedRows.length > 0 && selectedRows.every((r) => r.is_read);
  const bulkToggleRead = () => {
    if (selectedIds.length === 0) return;
    const action = allSelectedRead ? 'unread' : 'read';
    void run({ thread_ids: selectedIds, action }, action === 'unread' ? 'Marked as unread.' : 'Marked as read.');
  };
  const allSelectedStarred = selectedRows.length > 0 && selectedRows.every((r) => r.is_starred);
  const bulkToggleStar = () => {
    if (selectedIds.length === 0) return;
    const action = allSelectedStarred ? 'unstar' : 'star';
    void run({ thread_ids: selectedIds, action }, action === 'unstar' ? 'Removed star.' : 'Starred.');
  };
  const allSelectedImportant = selectedRows.length > 0 && selectedRows.every((r) => r.is_important);
  const bulkToggleImportant = () => {
    if (selectedIds.length === 0) return;
    const action = allSelectedImportant ? 'not_important' : 'important';
    void run({ thread_ids: selectedIds, action });
  };
  const bulkUnsnooze = () => {
    if (selectedIds.length === 0) return;
    void run({ thread_ids: selectedIds, action: 'unsnooze' }, 'Snooze removed.');
  };
  const bulkMove = (folder: 'inbox' | 'archive' | 'spam' | 'trash') => {
    setMoveMenuOpen(false);
    if (selectedIds.length === 0) return;
    if (folder === 'trash' && isDeleteForever) {
      bulkTrash();
      return;
    }
    const labels: Record<string, string> = { inbox: 'Moved to Inbox.', archive: 'Archived.', spam: 'Reported as spam.', trash: 'Moved to Trash.' };
    void run({ thread_ids: selectedIds, action: 'move', folder }, labels[folder]);
  };
  const openLabelPicker = (targets: ThreadRow[]) => {
    setMoreMenuOpen(false);
    setCtxMenu(null);
    if (targets.length === 0) return;
    setLabelTargets(targets);
  };
  const applyLabels = async (checked: string[]) => {
    if (!labelTargets || labelTargets.length === 0) return;
    const ids = labelTargets.map((r) => r.thread_id);
    const checkedSet = new Set(checked);
    const anyHas = (id: string) => labelTargets.some((r) => r.label_ids.includes(id));
    const everyHas = (id: string) => labelTargets.every((r) => r.label_ids.includes(id));
    const toAdd = checked.filter((id) => !everyHas(id));
    const toRemove = labels.map((l) => l.id).filter((id) => !checkedSet.has(id) && anyHas(id));
    if (toAdd.length === 0 && toRemove.length === 0) {
      setLabelTargets(null);
      return;
    }
    try {
      if (toAdd.length > 0) {
        const ok = await runBulk({ thread_ids: ids, action: 'label', label_ids: toAdd, label_mode: 'add' });
        if (!ok) return;
      }
      if (toRemove.length > 0) {
        const ok = await runBulk({ thread_ids: ids, action: 'label', label_ids: toRemove, label_mode: 'remove' });
        if (!ok) return;
      }
      toast.success('Labels updated.');
      setLabelTargets(null);
      clearSelection();
    } catch (err) {
      toast.error(errorMessage(err, 'Could not update labels.'));
    }
  };

  const confirmAction = async () => {
    if (!confirm) return;
    setConfirmBusy(true);
    try {
      let ok = false;
      if (confirm.emptyTrash) {
        ok = await onEmptyTrash();
      } else if (confirm.payload) {
        ok = await runBulk(confirm.payload, confirm.successMessage);
      }
      if (ok) {
        clearSelection();
        setConfirm(null);
      }
    } finally {
      setConfirmBusy(false);
    }
  };

  const emptyTrash = () => {
    setMoreMenuOpen(false);
    setCtxMenu(null);
    setConfirm({
      title: 'Empty Trash?',
      message: 'All messages in Trash will be permanently deleted. You cannot undo this action.',
      confirmLabel: 'Empty Trash',
      danger: true,
      emptyTrash: true,
    });
  };

  // ---------- Row actions ----------

  const rowArchive = (row: ThreadRow) => {
    void run({ thread_ids: [row.thread_id], action: 'archive' }, 'Conversation archived.', false);
  };
  const rowTrash = (row: ThreadRow) => {
    if (isDeleteForever) {
      setConfirm({
        title: 'Delete forever?',
        message: 'This conversation will be permanently deleted. You cannot undo this action.',
        confirmLabel: 'Delete forever',
        danger: true,
        payload: { thread_ids: [row.thread_id], action: 'delete_forever' },
        successMessage: 'Deleted forever.',
      });
    } else {
      void run({ thread_ids: [row.thread_id], action: 'trash' }, 'Conversation moved to Trash.', false);
    }
  };
  const rowToggleRead = (row: ThreadRow) => {
    const action = row.is_read ? 'unread' : 'read';
    void run({ thread_ids: [row.thread_id], action }, action === 'unread' ? 'Marked as unread.' : 'Marked as read.', false);
  };
  const rowToggleStar = (row: ThreadRow) => {
    const action = row.is_starred ? 'unstar' : 'star';
    void runBulk({ thread_ids: [row.thread_id], action }, action === 'unstar' ? 'Removed star.' : 'Starred.');
  };
  const rowToggleImportant = (row: ThreadRow) => {
    const action = row.is_important ? 'not_important' : 'important';
    void runBulk({ thread_ids: [row.thread_id], action });
  };
  const rowSnooze = (row: ThreadRow) => {
    if (snoozedView) {
      void run({ thread_ids: [row.thread_id], action: 'unsnooze' }, 'Snooze removed.', false);
    } else {
      setSnoozeTarget({ thread_ids: [row.thread_id] });
      setCtxMenu(null);
    }
  };
  const rowClick = (row: ThreadRow) => {
    if (row.folder === 'draft' || row.is_draft) onEditDraft(row.email_id);
    else onOpenThread(row.thread_id);
  };

  const openContextMenu = (e: ReactMouseEvent, row: ThreadRow) => {
    e.preventDefault();
    if (!selected.has(row.thread_id)) setSelected(new Set([row.thread_id]));
    setMoveMenuOpen(false);
    setMoreMenuOpen(false);
    setCtxMenu({
      x: Math.min(e.clientX, window.innerWidth - 250),
      y: Math.min(e.clientY, window.innerHeight - 430),
      row,
    });
  };

  // Keyboard shortcuts: c compose, / search, j/k move, Enter/o open, x select, e archive, s star, # trash.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      const target = e.target as HTMLElement | null;
      if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.tagName === 'SELECT' || target.isContentEditable)) return;
      if (document.querySelector('.modal-backdrop') || document.querySelector('.compose-window')) return;
      if (e.key === 'c') {
        e.preventDefault();
        onCompose();
        return;
      }
      if (e.key === '/') {
        e.preventDefault();
        const input = document.getElementById('mail-search-input') as HTMLInputElement | null;
        input?.focus();
        input?.select();
        return;
      }
      if (ctxMenu) return;
      if (e.key === 'Escape') {
        if (selected.size > 0) clearSelection();
        return;
      }
      if (rows.length === 0) return;
      if (e.key === 'j') {
        e.preventDefault();
        setFocusIndex((i) => {
          const next = Math.min(rows.length - 1, i + 1);
          document.getElementById(`mail-row-${rows[next].thread_id}`)?.scrollIntoView({ block: 'nearest' });
          return next;
        });
      } else if (e.key === 'k') {
        e.preventDefault();
        setFocusIndex((i) => {
          const next = Math.max(0, i <= 0 ? 0 : i - 1);
          document.getElementById(`mail-row-${rows[next].thread_id}`)?.scrollIntoView({ block: 'nearest' });
          return next;
        });
      } else if ((e.key === 'Enter' || e.key === 'o') && focusIndex >= 0 && rows[focusIndex]) {
        e.preventDefault();
        rowClick(rows[focusIndex]);
      } else if (e.key === 'x' && focusIndex >= 0 && rows[focusIndex]) {
        e.preventDefault();
        toggleSelected(rows[focusIndex].thread_id);
      } else if (e.key === 'e' && focusIndex >= 0 && rows[focusIndex] && canArchive) {
        e.preventDefault();
        rowArchive(rows[focusIndex]);
      } else if (e.key === 's' && focusIndex >= 0 && rows[focusIndex]) {
        e.preventDefault();
        rowToggleStar(rows[focusIndex]);
      } else if (e.key === '#' && focusIndex >= 0 && rows[focusIndex]) {
        e.preventDefault();
        rowTrash(rows[focusIndex]);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rows, focusIndex, selected, ctxMenu, canArchive, isDeleteForever, snoozedView]);

  // ---------- Render helpers ----------

  const labelFor = (labelId: string) => labelById.get(labelId);

  const renderCategoryTabs = () => (
    <div className="cat-tabs" role="tablist" aria-label="Inbox categories">
      {allowedCategories.map((cat) => {
        const Icon = CATEGORY_ICONS[cat.id] || Inbox;
        const active = activeCategory === cat.id;
        const unread = counts?.categories?.[cat.id] || 0;
        return (
          <button
            key={cat.id}
            type="button"
            role="tab"
            aria-selected={active}
            className={cx('cat-tab', active && 'active')}
            style={{ ['--cat-color' as string]: cat.color }}
            onClick={() => onChangeCategory(cat.id)}
            title={cat.description}
          >
            <Icon size={17} aria-hidden="true" />
            <span className="cat-tab-label">{cat.label}</span>
            {unread > 0 && <span className="cat-tab-count">{unread}</span>}
          </button>
        );
      })}
    </div>
  );

  const renderHeading = () => {
    if (view === 'label') {
      const lbl = labelId ? labelFor(labelId) : undefined;
      return (
        <div className="list-heading">
          <div className="list-heading-title">
            <span className="label-dot" style={{ background: lbl?.color || '#5f6368' }} aria-hidden="true" />
            <h1>{lbl?.name || 'Label'}</h1>
            {data && <span className="list-heading-count">{pluralize(data.total, 'conversation')}</span>}
          </div>
          <button type="button" className="btn btn-ghost btn-sm" onClick={onManageLabels}>
            <Pencil size={15} /> Edit labels
          </button>
        </div>
      );
    }
    if (view === 'search') {
      return (
        <div className="list-heading">
          <div className="list-heading-title">
            <Search size={18} aria-hidden="true" />
            <h1>Results for “{q}”</h1>
            {data && <span className="list-heading-count">{pluralize(data.total, 'conversation')}</span>}
          </div>
        </div>
      );
    }
    return null;
  };

  const renderBanner = () => {
    if (view === 'trash') {
      return (
        <div className="list-banner">
          <Trash2 size={16} aria-hidden="true" />
          <span>Messages in Trash are deleted forever after 30 days. Items in Trash count toward your storage.</span>
          <button type="button" className="btn btn-secondary btn-sm" onClick={emptyTrash} disabled={!data || data.total === 0}>
            Empty Trash now
          </button>
        </div>
      );
    }
    if (view === 'spam') {
      return (
        <div className="list-banner">
          <ShieldAlert size={16} aria-hidden="true" />
          <span>Messages in Spam for more than 30 days are removed automatically. Messages are never deleted from Spam by mistake.</span>
        </div>
      );
    }
    if (view === 'scheduled') {
      return (
        <div className="list-banner">
          <Clock size={16} aria-hidden="true" />
          <span>Scheduled messages send automatically at the chosen time. To cancel a send, move the message to Trash before it is sent.</span>
        </div>
      );
    }
    return null;
  };

  const renderRow = (row: ThreadRow, index: number) => {
    const isSelected = selected.has(row.thread_id);
    const isDraft = row.folder === 'draft' || row.is_draft;
    const isSentLike = row.is_outbound || row.folder === 'sent' || row.folder === 'scheduled';
    const recipientText = row.to.length > 0 ? row.to.map((a) => a.name || a.email).slice(0, 3).join(', ') + (row.to.length > 3 ? ` +${row.to.length - 3}` : '') : '(no recipient)';
    let senderText: string;
    if (isDraft) senderText = recipientText;
    else if (isSentLike) senderText = `To: ${recipientText}`;
    else senderText = row.from_name || row.from_email || '(unknown sender)';
    const rowLabels = row.label_ids.map(labelFor).filter((l): l is Label => Boolean(l));
    const visibleLabels = rowLabels.slice(0, 2);
    const hiddenLabelCount = rowLabels.length - visibleLabels.length;
    const unread = !row.is_read && !isDraft;
    const rowDate = formatListDate(row.date);
    return (
      <div
        key={row.thread_id}
        id={`mail-row-${row.thread_id}`}
        className={cx('mail-row', unread ? 'unread' : 'read', isSelected && 'selected', focusIndex === index && 'focused')}
        role="row"
        aria-selected={isSelected}
        tabIndex={-1}
        onClick={() => {
          setFocusIndex(index);
          rowClick(row);
        }}
        onContextMenu={(e) => openContextMenu(e, row)}
        onMouseDown={() => {
          if (focusIndex !== index) setFocusIndex(index);
          if (isDraft || isSelected) return;
        }}
      >
        <span className="row-check" onClick={(e) => e.stopPropagation()}>
          <input
            type="checkbox"
            className="checkbox"
            checked={isSelected}
            aria-label={`Select conversation: ${row.subject}`}
            onChange={() => toggleSelected(row.thread_id)}
          />
        </span>
        <button
          type="button"
          className={cx('icon-btn xs row-star', row.is_starred && 'on')}
          aria-label={row.is_starred ? 'Remove star' : 'Star conversation'}
          title={row.is_starred ? 'Starred' : 'Star'}
          onClick={(e) => {
            e.stopPropagation();
            rowToggleStar(row);
          }}
        >
          <Star size={17} fill={row.is_starred ? '#f4b400' : 'none'} />
        </button>
        <button
          type="button"
          className={cx('icon-btn xs row-important', row.is_important && 'on')}
          aria-label={row.is_important ? 'Mark as not important' : 'Mark as important'}
          title={row.is_important ? 'Marked as important' : 'Mark as important'}
          onClick={(e) => {
            e.stopPropagation();
            rowToggleImportant(row);
          }}
        >
          <Tag size={15} fill={row.is_important ? '#f4b400' : 'none'} />
        </button>

        <span className="row-sender truncate">
          {isDraft && <span className="row-draft-label">Draft</span>}
          {senderText}
        </span>

        <span className="row-content">
          {visibleLabels.map((l) => (
            <span key={l.id} className="label-pill row-label-pill" style={{ background: `${l.color || '#5f6368'}1f`, color: l.color || 'var(--text-2)' }}>
              <span className="label-dot" style={{ background: l.color || '#5f6368' }} />
              {l.name}
            </span>
          ))}
          {hiddenLabelCount > 0 && <span className="row-more-labels">+{hiddenLabelCount}</span>}
          {row.folder === 'scheduled' && row.scheduled_at && (
            <span className="row-meta-chip">
              <Clock size={12} /> {formatDateTimeShort(row.scheduled_at)}
            </span>
          )}
          {row.is_snoozed && row.snooze_until && (
            <span className="row-meta-chip">
              <Clock size={12} /> Snoozed until {formatDateTimeShort(row.snooze_until)}
            </span>
          )}
          <span className="row-subject">{row.subject || '(no subject)'}</span>
          {row.message_count > 1 && <span className="row-count">({row.message_count})</span>}
          {row.snippet && <span className="row-snippet"> - {row.snippet}</span>}
        </span>

        {row.has_attachments && (
          <span className="row-clip" title={pluralize(Math.max(1, row.attachment_count), 'attachment')}>
            <Paperclip size={14} aria-hidden="true" />
          </span>
        )}

        <span className={cx('row-date', unread && 'unread')}>{rowDate}</span>

        <span className="row-actions" onClick={(e) => e.stopPropagation()}>
          {canArchive && (
            <button type="button" className="icon-btn xs" title="Archive" aria-label="Archive conversation" onClick={() => rowArchive(row)}>
              <Archive size={16} />
            </button>
          )}
          <button type="button" className="icon-btn xs" title={isDeleteForever ? 'Delete forever' : 'Delete'} aria-label={isDeleteForever ? 'Delete forever' : 'Delete conversation'} onClick={() => rowTrash(row)}>
            <Trash2 size={16} />
          </button>
          <button type="button" className="icon-btn xs" title={row.is_read ? 'Mark as unread' : 'Mark as read'} aria-label={row.is_read ? 'Mark as unread' : 'Mark as read'} onClick={() => rowToggleRead(row)}>
            {row.is_read ? <Mail size={16} /> : <MailOpen size={16} />}
          </button>
          {canSnooze && (
            <button type="button" className="icon-btn xs" title={snoozedView ? 'Unsnooze' : 'Snooze'} aria-label={snoozedView ? 'Unsnooze conversation' : 'Snooze conversation'} onClick={() => rowSnooze(row)}>
              <Clock size={16} />
            </button>
          )}
        </span>
      </div>
    );
  };

  // Context menu items for the right-clicked row / current selection.
  const renderContextMenu = () => {
    if (!ctxMenu) return null;
    const row = ctxMenu.row;
    const targets = selected.has(row.thread_id) && selected.size > 0 ? rows.filter((r) => selected.has(r.thread_id)) : [row];
    const ids = targets.map((r) => r.thread_id);
    const single = targets.length === 1;
    const allRead = targets.every((r) => r.is_read);
    const allStarred = targets.every((r) => r.is_starred);
    const allImportant = targets.every((r) => r.is_important);
    const close = () => setCtxMenu(null);
    const act = (payload: BulkActionPayload, message?: string) => {
      close();
      void run({ ...payload, thread_ids: ids }, message);
    };
    const sep = <div className="menu-sep" role="separator" />;
    return (
      <div
        ref={ctxRef}
        className="menu mail-ctx-menu"
        role="menu"
        style={{ position: 'fixed', left: ctxMenu.x, top: ctxMenu.y, zIndex: 2200 }}
        onContextMenu={(e) => e.preventDefault()}
      >
        {row.folder === 'draft' || row.is_draft ? (
          <>
            {single && (
              <button type="button" className="menu-item" role="menuitem" onClick={() => { close(); onEditDraft(row.email_id); }}>
                <Pencil size={16} /> Edit draft
              </button>
            )}
            <button type="button" className="menu-item danger" role="menuitem" onClick={() => act({ action: 'trash' }, 'Moved to Trash.')}>
              <Trash2 size={16} /> Discard
            </button>
          </>
        ) : view === 'trash' ? (
          <>
            <button type="button" className="menu-item" role="menuitem" onClick={() => act({ action: 'move', folder: 'inbox' }, 'Restored to Inbox.')}>
              <Inbox size={16} /> Restore to Inbox
            </button>
            <button
              type="button"
              className="menu-item danger"
              role="menuitem"
              onClick={() => {
                close();
                setConfirm({
                  title: 'Delete forever?',
                  message: `${pluralize(ids.length, 'conversation')} will be permanently deleted. You cannot undo this action.`,
                  confirmLabel: 'Delete forever',
                  danger: true,
                  payload: { thread_ids: ids, action: 'delete_forever' },
                  successMessage: 'Deleted forever.',
                });
              }}
            >
              <Trash2 size={16} /> Delete forever
            </button>
          </>
        ) : view === 'spam' ? (
          <>
            <button type="button" className="menu-item" role="menuitem" onClick={() => act({ action: 'not_spam' }, 'Marked as not spam.')}>
              <ShieldAlert size={16} /> Not spam
            </button>
            <button
              type="button"
              className="menu-item danger"
              role="menuitem"
              onClick={() => {
                close();
                setConfirm({
                  title: 'Delete forever?',
                  message: `${pluralize(ids.length, 'conversation')} will be permanently deleted. You cannot undo this action.`,
                  confirmLabel: 'Delete forever',
                  danger: true,
                  payload: { thread_ids: ids, action: 'delete_forever' },
                  successMessage: 'Deleted forever.',
                });
              }}
            >
              <Trash2 size={16} /> Delete forever
            </button>
          </>
        ) : (
          <>
            <button type="button" className="menu-item" role="menuitem" onClick={() => act({ action: allRead ? 'unread' : 'read' })}>
              {allRead ? <Mail size={16} /> : <MailOpen size={16} />} Mark as {allRead ? 'unread' : 'read'}
            </button>
            <button type="button" className="menu-item" role="menuitem" onClick={() => act({ action: allStarred ? 'unstar' : 'star' })}>
              <Star size={16} fill={allStarred ? '#f4b400' : 'none'} /> {allStarred ? 'Remove star' : 'Star'}
            </button>
            <button type="button" className="menu-item" role="menuitem" onClick={() => act({ action: allImportant ? 'not_important' : 'important' })}>
              <Tag size={16} fill={allImportant ? '#f4b400' : 'none'} /> Mark as {allImportant ? 'not important' : 'important'}
            </button>
            {canSnooze && (
              <>
                {sep}
                {snoozedView || targets.every((r) => r.is_snoozed) ? (
                  <button type="button" className="menu-item" role="menuitem" onClick={() => act({ action: 'unsnooze' }, 'Snooze removed.')}>
                    <Clock size={16} /> Unsnooze
                  </button>
                ) : (
                  <button
                    type="button"
                    className="menu-item"
                    role="menuitem"
                    onClick={() => {
                      close();
                      setSnoozeTarget({ thread_ids: ids });
                    }}
                  >
                    <Clock size={16} /> Snooze…
                  </button>
                )}
              </>
            )}
            {canLabel && (
              <button type="button" className="menu-item" role="menuitem" onClick={() => openLabelPicker(targets)}>
                <Tag size={16} /> Label as…
              </button>
            )}
            {sep}
            {canArchive && (
              <button type="button" className="menu-item" role="menuitem" onClick={() => act({ action: 'archive' }, 'Conversation archived.')}>
                <Archive size={16} /> Archive
              </button>
            )}
            {canMoveInbox && (
              <button type="button" className="menu-item" role="menuitem" onClick={() => act({ action: 'move', folder: 'inbox' }, 'Moved to Inbox.')}>
                <Inbox size={16} /> Move to Inbox
              </button>
            )}
            {canSpam && (
              <button type="button" className="menu-item" role="menuitem" onClick={() => act({ action: 'spam' }, 'Reported as spam.')}>
                <ShieldAlert size={16} /> Report spam
              </button>
            )}
            {sep}
            <button type="button" className="menu-item danger" role="menuitem" onClick={() => act({ action: 'trash' }, 'Moved to Trash.')}>
              <Trash2 size={16} /> Move to Trash
            </button>
          </>
        )}
      </div>
    );
  };

  const categoryMeta = INBOX_CATEGORIES.find((c) => c.id === activeCategory);
  const emptyCopy = EMPTY_COPY[view] || EMPTY_COPY.inbox;
  const emptyTitle = view === 'inbox' && activeCategory !== 'primary' ? `No ${categoryMeta?.label || ''} messages` : emptyCopy.title;
  const pageInfo = data ? formatListRange(data.page, data.limit, data.total) : '';

  return (
    <div className="mailbox">
      {showCategoryTabs && renderCategoryTabs()}

      <div className="list-toolbar" role="toolbar" aria-label="Message list actions">
        <span className="toolbar-check">
          <input
            ref={selectAllRef}
            type="checkbox"
            className="checkbox"
            checked={allSelected}
            disabled={rows.length === 0}
            aria-label={allSelected ? 'Deselect all conversations' : 'Select all conversations on this page'}
            onChange={toggleSelectAll}
          />
        </span>

        {someSelected ? (
          <>
            <span className="toolbar-count">{selected.size} selected</span>
            <button type="button" className="icon-btn sm" title="Clear selection" aria-label="Clear selection" onClick={clearSelection}>
              <X size={18} />
            </button>
            <span className="toolbar-sep" />
            {canArchive && (
              <button type="button" className="icon-btn sm" title="Archive" aria-label="Archive selected" onClick={bulkArchive}>
                <Archive size={18} />
              </button>
            )}
            {canSpam && (
              <button type="button" className="icon-btn sm" title="Report spam" aria-label="Report selected as spam" onClick={bulkSpam}>
                <ShieldAlert size={18} />
              </button>
            )}
            <button type="button" className="icon-btn sm" title={isDeleteForever ? 'Delete forever' : 'Delete'} aria-label={isDeleteForever ? 'Delete selected forever' : 'Delete selected'} onClick={bulkTrash}>
              <Trash2 size={18} />
            </button>
            <span className="toolbar-sep" />
            <button type="button" className="icon-btn sm" title={allSelectedRead ? 'Mark as unread' : 'Mark as read'} aria-label={allSelectedRead ? 'Mark selected as unread' : 'Mark selected as read'} onClick={bulkToggleRead}>
              {allSelectedRead ? <Mail size={18} /> : <MailOpen size={18} />}
            </button>
            {canSnooze && (
              snoozedView ? (
                <button type="button" className="icon-btn sm" title="Unsnooze" aria-label="Unsnooze selected" onClick={bulkUnsnooze}>
                  <Clock size={18} />
                </button>
              ) : (
                <button type="button" className="icon-btn sm" title="Snooze" aria-label="Snooze selected" onClick={() => setSnoozeTarget({ thread_ids: selectedIds })}>
                  <Clock size={18} />
                </button>
              )
            )}
            {canLabel && (
              <button type="button" className="icon-btn sm" title="Label as" aria-label="Label selected" onClick={() => openLabelPicker(selectedRows)}>
                <Tag size={18} />
              </button>
            )}
            <button type="button" className="icon-btn sm on" title={allSelectedStarred ? 'Remove star' : 'Star'} aria-label={allSelectedStarred ? 'Remove star from selected' : 'Star selected'} onClick={bulkToggleStar} style={!allSelectedStarred ? { color: 'var(--text-3)' } : undefined}>
              <Star size={18} fill={allSelectedStarred ? '#f4b400' : 'none'} />
            </button>
            <div className="toolbar-menu-anchor" ref={moveRef}>
              <button
                type="button"
                className={cx('icon-btn sm', moveMenuOpen && 'active')}
                title="Move to"
                aria-label="Move selected"
                aria-haspopup="menu"
                aria-expanded={moveMenuOpen}
                onClick={() => setMoveMenuOpen((v) => !v)}
              >
                <FolderInput size={18} />
              </button>
              {moveMenuOpen && (
                <div className="menu toolbar-menu" role="menu">
                  <button type="button" className="menu-item" role="menuitem" disabled={view === 'inbox'} onClick={() => bulkMove('inbox')}>
                    <Inbox size={17} /> Move to Inbox
                  </button>
                  <button type="button" className="menu-item" role="menuitem" disabled={view === 'archive'} onClick={() => bulkMove('archive')}>
                    <Archive size={17} /> Archive
                  </button>
                  <button type="button" className="menu-item" role="menuitem" disabled={view === 'spam'} onClick={() => bulkMove('spam')}>
                    <ShieldAlert size={17} /> Report spam
                  </button>
                  <div className="menu-sep" />
                  <button type="button" className="menu-item danger" role="menuitem" disabled={view === 'trash'} onClick={() => bulkMove('trash')}>
                    <Trash2 size={17} /> Move to Trash
                  </button>
                </div>
              )}
            </div>
            <div className="toolbar-menu-anchor" ref={moreRef}>
              <button
                type="button"
                className={cx('icon-btn sm', moreMenuOpen && 'active')}
                title="More options"
                aria-label="More options"
                aria-haspopup="menu"
                aria-expanded={moreMenuOpen}
                onClick={() => setMoreMenuOpen((v) => !v)}
              >
                <MoreVertical size={18} />
              </button>
              {moreMenuOpen && (
                <div className="menu toolbar-menu" role="menu">
                  <button
                    type="button"
                    className="menu-item"
                    role="menuitem"
                    onClick={() => {
                      setMoreMenuOpen(false);
                      setSelected(new Set(rows.map((r) => r.thread_id)));
                    }}
                  >
                    Select all conversations on this page
                  </button>
                  <button
                    type="button"
                    className="menu-item"
                    role="menuitem"
                    disabled={!allSelectedImportant && selectedRows.length === 0}
                    onClick={() => {
                      setMoreMenuOpen(false);
                      bulkToggleImportant();
                    }}
                  >
                    Mark as {allSelectedImportant ? 'not important' : 'important'}
                  </button>
                </div>
              )}
            </div>
          </>
        ) : (
          <>
            <button
              type="button"
              className={cx('icon-btn sm', fetching && 'spin-slow')}
              title="Refresh"
              aria-label="Refresh conversations"
              onClick={onRetry}
              disabled={fetching}
            >
              <RefreshCw size={18} />
            </button>
            <span className="toolbar-sep" />
            <div className="toolbar-menu-anchor" ref={moreRef}>
              <button
                type="button"
                className={cx('icon-btn sm', moreMenuOpen && 'active')}
                title="More options"
                aria-label="More options"
                aria-haspopup="menu"
                aria-expanded={moreMenuOpen}
                onClick={() => setMoreMenuOpen((v) => !v)}
              >
                <MoreVertical size={18} />
              </button>
              {moreMenuOpen && (
                <div className="menu toolbar-menu" role="menu">
                  <button
                    type="button"
                    className="menu-item"
                    role="menuitem"
                    disabled={!rows.some((r) => !r.is_read && !r.is_draft)}
                    onClick={() => {
                      setMoreMenuOpen(false);
                      const unreadIds = rows.filter((r) => !r.is_read).map((r) => r.thread_id);
                      if (unreadIds.length > 0) void run({ thread_ids: unreadIds, action: 'read' }, 'All conversations marked as read.');
                    }}
                  >
                    <MailOpen size={17} /> Mark all as read
                  </button>
                  <button
                    type="button"
                    className="menu-item"
                    role="menuitem"
                    onClick={() => {
                      setMoreMenuOpen(false);
                      onRetry();
                    }}
                  >
                    <RefreshCw size={17} /> Refresh
                  </button>
                  {view === 'trash' && (
                    <>
                      <div className="menu-sep" />
                      <button type="button" className="menu-item danger" role="menuitem" onClick={emptyTrash}>
                        <Trash2 size={17} /> Empty Trash now
                      </button>
                    </>
                  )}
                </div>
              )}
            </div>
          </>
        )}

        <div className="toolbar-spacer" />
        {data && data.total > 0 && (
          <div className="list-pager">
            {pageInfo && <span className="list-range">{pageInfo}</span>}
            <button type="button" className="icon-btn sm" title="Newer" aria-label="Previous page" disabled={page <= 1 || loading} onClick={() => onChangePage(page - 1)}>
              <ChevronLeft size={19} />
            </button>
            <button type="button" className="icon-btn sm" title="Older" aria-label="Next page" disabled={page >= (data.total_pages || 1) || loading} onClick={() => onChangePage(page + 1)}>
              <ChevronRight size={19} />
            </button>
          </div>
        )}
      </div>

      {fetching && !loading && <div className="list-progress" aria-hidden="true" />}

      {renderHeading()}
      {renderBanner()}

      <div className={cx('mail-list', fetching && 'is-fetching')} role="grid" aria-label="Conversations" aria-rowcount={data?.total || 0}>
        {loading ? (
          <div className="row-skeletons" aria-hidden="true">
            {Array.from({ length: 9 }).map((_, i) => (
              <div key={i} className="row-skeleton">
                <span className="skeleton skeleton-circle" />
                <span className="skeleton skeleton-line w16" />
                <span className="skeleton skeleton-line" style={{ flex: 1 }} />
                <span className="skeleton skeleton-line w08" />
              </div>
            ))}
          </div>
        ) : error ? (
          <div className="empty-state">
            <span className="empty-state-icon">
              <AlertCircle size={26} />
            </span>
            <div className="empty-state-title">Could not load conversations</div>
            <div className="empty-state-text">{errorMessage(error, 'Check your connection and try again.')}</div>
            <button type="button" className="btn btn-secondary btn-sm" onClick={onRetry}>
              <RefreshCw size={15} /> Try again
            </button>
          </div>
        ) : rows.length === 0 ? (
          <div className="empty-state">
            <span className="empty-state-icon">
              {view === 'search' ? <Search size={26} /> : view === 'starred' ? <Star size={26} /> : view === 'sent' ? <Mail size={26} /> : view === 'trash' ? <Trash2 size={26} /> : view === 'spam' ? <ShieldAlert size={26} /> : <Inbox size={26} />}
            </span>
            <div className="empty-state-title">{emptyTitle}</div>
            <div className="empty-state-text">{emptyCopy.text}</div>
            {view === 'inbox' && activeCategory === 'primary' && (
              <button type="button" className="btn btn-primary btn-sm" onClick={onCompose} style={{ marginTop: 6 }}>
                New message
              </button>
            )}
            {view === 'scheduled' && (
              <button type="button" className="btn btn-primary btn-sm" onClick={onCompose} style={{ marginTop: 6 }}>
                Compose a message
              </button>
            )}
          </div>
        ) : (
          rows.map((row, index) => renderRow(row, index))
        )}
      </div>

      {renderContextMenu()}

      <SnoozeModal
        open={!!snoozeTarget}
        onClose={() => setSnoozeTarget(null)}
        count={snoozeTarget?.thread_ids.length || 0}
        onSnooze={async (iso) => {
          if (!snoozeTarget) return;
          const ok = await runBulk({ thread_ids: snoozeTarget.thread_ids, action: 'snooze', until: iso }, 'Conversation snoozed.');
          if (ok) {
            setSnoozeTarget(null);
            clearSelection();
          }
        }}
      />

      <LabelPickerModal
        open={!!labelTargets}
        onClose={() => setLabelTargets(null)}
        labels={labels}
        checkedIds={Array.from(new Set((labelTargets || []).flatMap((r) => r.label_ids)))}
        count={labelTargets?.length || 0}
        onApply={applyLabels}
        onManage={() => {
          setLabelTargets(null);
          onManageLabels();
        }}
      />

      <ConfirmModal
        open={!!confirm}
        onClose={() => {
          if (!confirmBusy) setConfirm(null);
        }}
        title={confirm?.title || ''}
        message={confirm?.message || ''}
        confirmLabel={confirm?.confirmLabel || 'Confirm'}
        danger={confirm?.danger}
        busy={confirmBusy}
        onConfirm={confirmAction}
      />
    </div>
  );
}

// Keep api imported for type-only consumers that import helpers from this module.
