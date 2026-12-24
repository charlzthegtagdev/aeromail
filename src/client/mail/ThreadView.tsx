import { useEffect, useMemo, useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  Archive,
  ArrowLeft,
  ChevronDown,
  ChevronUp,
  Clock,
  CornerUpLeft,
  FileText,
  FolderInput,
  Forward,
  Image as ImageIcon,
  ImageOff,
  Inbox,
  Mail,
  MailOpen,
  Paperclip,
  Pencil,
  ReplyAll,
  RotateCcw,
  ShieldAlert,
  Star,
  Tag,
  Trash2,
} from 'lucide-react';
import { api } from '../lib/api';
import { useToast } from '../lib/toast';
import Avatar from '../components/Avatar';
import { cx, formatBytes, formatDateTimeShort, formatFullDate, formatListDate } from '../lib/format';
import { escapeHtml } from '../../shared/text';
import type {
  Address,
  AttachmentInfo,
  AuthUser,
  BulkActionPayload,
  EmailFull,
  Label,
  ThreadDetail,
} from '../../shared/types';
import { ConfirmModal, LabelPickerModal, SnoozeModal } from './dialogs';
import {
  addressLabel,
  addressName,
  buildReplySeed,
  errorMessage,
  formatListRange,
  sanitizeEmailHtml,
  type ComposeSeed,
} from './utils';

interface ThreadViewProps {
  threadId: string;
  user: AuthUser;
  labels: Label[];
  signatureHtml: string;
  allowRemoteImages: boolean;
  onBack: () => void;
  onCompose: (seed: ComposeSeed) => void;
  onEditDraft: (draftId: string) => void;
  onOpenLabel: (labelId: string) => void;
  onManageLabels: () => void;
  runBulk: (payload: BulkActionPayload & { action: BulkActionPayload['action'] }, successMessage?: string) => Promise<boolean>;
}

function textToHtml(text: string): string {
  return String(text || '')
    .split(/\n{2,}/)
    .map((para) => `<p>${escapeHtml(para).replace(/\n/g, '<br>')}</p>`)
    .join('');
}

function recipientSummary(list: Address[]): string {
  if (list.length === 0) return 'undisclosed recipients';
  return list.slice(0, 3).map((a) => addressName(a)).join(', ') + (list.length > 3 ? ` +${list.length - 3}` : '');
}

function isOnlyMe(list: Address[], own: string[]): boolean {
  if (list.length !== 1) return false;
  const e = list[0].email.toLowerCase();
  return own.includes(e);
}

function AttachmentList({ attachments }: { attachments: AttachmentInfo[] }) {
  if (attachments.length === 0) return null;
  const inlineCount = attachments.filter((a) => a.is_inline).length;
  const regular = attachments.filter((a) => !a.is_inline);
  const inlineImages = attachments.filter((a) => a.is_inline);
  return (
    <div className="thread-attachments">
      {inlineImages.length > 0 && regular.length === 0 && (
        <div className="thread-attachments-caption">
          {inlineImages.length} inline {inlineImages.length === 1 ? 'image' : 'images'}
        </div>
      )}
      {(inlineCount > 0 && regular.length > 0 ? attachments : regular).map((a) => {
        const isImage = a.content_type.startsWith('image/');
        const Icon = isImage ? ImageIcon : FileText;
        return (
          <a
            key={a.id}
            className="attachment-card"
            href={`/api/attachments/${a.id}${a.is_inline ? '' : '?download=1'}`}
            target="_blank"
            rel="noopener noreferrer"
            title={`${a.is_inline ? 'Open' : 'Download'} ${a.filename} (${formatBytes(a.size_bytes)})`}
          >
            <span className="attachment-card-icon" aria-hidden="true">
              <Icon size={19} />
            </span>
            <span className="attachment-card-text">
              <span className="attachment-card-name truncate">{a.filename}</span>
              <span className="attachment-card-meta">{formatBytes(a.size_bytes)}</span>
            </span>
          </a>
        );
      })}
    </div>
  );
}

function MessageCard({
  thread,
  message,
  index,
  total,
  user,
  ownAddresses,
  conversationView,
  allowRemoteImages,
  expanded,
  onToggle,
  onReply,
  onReplyAll,
  onForward,
  onToggleStar,
  onEditDraft,
  onCancelScheduled,
}: {
  thread: ThreadDetail;
  message: EmailFull;
  index: number;
  total: number;
  user: AuthUser;
  ownAddresses: string[];
  conversationView: boolean;
  allowRemoteImages: boolean;
  expanded: boolean;
  onToggle: () => void;
  onReply: () => void;
  onReplyAll: () => void;
  onForward: () => void;
  onToggleStar: () => void;
  onEditDraft: () => void;
  onCancelScheduled: () => void;
}) {
  const [showImages, setShowImages] = useState(false);
  const [detailsOpen, setDetailsOpen] = useState(false);
  const isOpen = !conversationView || expanded;
  const isLatest = index === total - 1;
  const dateValue = message.scheduled_at || message.sent_at || message.received_at || message.updated_at || message.created_at;
  const blockRemote = !allowRemoteImages && !showImages;

  const sanitized = useMemo(() => {
    const raw = message.body_html || textToHtml(message.body_text || message.snippet || '');
    return sanitizeEmailHtml(raw, message.attachments, { blockRemoteImages: blockRemote });
  }, [message.body_html, message.body_text, message.snippet, message.attachments, blockRemote]);

  const senderName = message.from_name || message.from_email;
  const toMe = isOnlyMe(message.to, ownAddresses);
  const snippet = message.snippet || '';

  if (!isOpen) {
    return (
      <article className="msg-card msg-collapsed" onClick={onToggle} tabIndex={0} role="button" aria-expanded={false} onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onToggle(); } }}>
        <Avatar name={message.from_name} email={message.from_email} size={32} />
        <span className="msg-collapsed-sender truncate">
          {senderName}
          {message.is_draft && <span className="msg-badge msg-badge-draft">Draft</span>}
          {message.folder === 'scheduled' && <span className="msg-badge msg-badge-scheduled">Scheduled</span>}
        </span>
        <span className="msg-collapsed-snippet truncate">{snippet}</span>
        {message.has_attachments && <Paperclip size={14} className="msg-collapsed-clip" aria-label="Has attachments" />}
        <span className="msg-collapsed-date">{formatListDate(dateValue)}</span>
        {!message.is_draft && (
          <button
            type="button"
            className={cx('icon-btn xs msg-star', message.is_starred && 'on')}
            aria-label={message.is_starred ? 'Remove star' : 'Star message'}
            title={message.is_starred ? 'Starred' : 'Star'}
            onClick={(e) => {
              e.stopPropagation();
              onToggleStar();
            }}
          >
            <Star size={16} fill={message.is_starred ? '#f4b400' : 'none'} />
          </button>
        )}
      </article>
    );
  }

  return (
    <article className="msg-card msg-expanded">
      <div className="msg-head">
        <Avatar name={message.from_name} email={message.from_email} size={40} />
        <div className="msg-head-main">
          <div className="msg-head-top">
            <div className="msg-from truncate">
              <strong>{senderName}</strong>
              {message.from_email && message.from_email.toLowerCase() !== senderName.toLowerCase() && (
                <span className="msg-from-email">&lt;{message.from_email}&gt;</span>
              )}
              {message.is_draft && <span className="msg-badge msg-badge-draft">Draft</span>}
              {message.folder === 'scheduled' && <span className="msg-badge msg-badge-scheduled">Scheduled</span>}
              {message.is_snoozed && message.snooze_until && (
                <span className="msg-badge msg-badge-snooze">Snoozed</span>
              )}
            </div>
            <div className="msg-head-actions">
              {!message.is_draft && (
                <>
                  <button
                    type="button"
                    className="icon-btn sm msg-reply-icon"
                    title="Reply"
                    aria-label="Reply to this message"
                    onClick={onReply}
                  >
                    <CornerUpLeft size={16} />
                  </button>
                  <button
                    type="button"
                    className={cx('icon-btn sm msg-star', message.is_starred && 'on')}
                    title={message.is_starred ? 'Remove star' : 'Star message'}
                    aria-label={message.is_starred ? 'Remove star' : 'Star message'}
                    onClick={onToggleStar}
                  >
                    <Star size={17} fill={message.is_starred ? '#f4b400' : 'none'} />
                  </button>
                </>
              )}
              <span className="msg-date" title={formatFullDate(dateValue)}>
                {formatFullDate(dateValue)}
              </span>
            </div>
          </div>
          <button
            type="button"
            className="msg-meta"
            aria-expanded={detailsOpen}
            title="Show message details"
            onClick={() => setDetailsOpen((v) => !v)}
          >
            <span className="truncate">
              to {toMe ? 'me' : recipientSummary(message.to)}
              {message.cc.length > 0 && `, cc ${recipientSummary(message.cc)}`}
              {message.bcc.length > 0 && `, bcc ${recipientSummary(message.bcc)}`}
              {message.direction === 'inbound' && message.to.length === 1 && toMe && !message.from_email.toLowerCase().includes(user.email) ? '' : ''}
            </span>
            {detailsOpen ? <ChevronUp size={14} /> : <ChevronDown size={14} />}
          </button>
          {detailsOpen && (
            <div className="msg-details">
              <div>
                <span>from</span>
                <strong>{addressLabel({ name: message.from_name, email: message.from_email })}</strong>
              </div>
              <div>
                <span>to</span>
                <strong>{message.to.length ? message.to.map(addressLabel).join(', ') : '—'}</strong>
              </div>
              {message.cc.length > 0 && (
                <div>
                  <span>cc</span>
                  <strong>{message.cc.map(addressLabel).join(', ')}</strong>
                </div>
              )}
              {message.bcc.length > 0 && (
                <div>
                  <span>bcc</span>
                  <strong>{message.bcc.map(addressLabel).join(', ')}</strong>
                </div>
              )}
              <div>
                <span>date</span>
                <strong>{formatFullDate(dateValue)}</strong>
              </div>
              <div>
                <span>subject</span>
                <strong>{message.subject}</strong>
              </div>
              {message.message_id && (
                <div>
                  <span>message id</span>
                  <strong className="mono">{message.message_id}</strong>
                </div>
              )}
            </div>
          )}
        </div>
      </div>

      {message.is_draft && (
        <div className="msg-banner msg-banner-draft">
          <Pencil size={15} aria-hidden="true" />
          <span>This message is a draft and has not been sent.</span>
          <button type="button" className="btn btn-secondary btn-sm" onClick={onEditDraft}>
            Edit draft
          </button>
        </div>
      )}
      {message.folder === 'scheduled' && (
        <div className="msg-banner msg-banner-scheduled">
          <Clock size={15} aria-hidden="true" />
          <span>Scheduled to send on {formatFullDate(message.scheduled_at)}.</span>
          <button type="button" className="btn btn-secondary btn-sm" onClick={onCancelScheduled}>
            Cancel send
          </button>
        </div>
      )}
      {message.is_snoozed && message.snooze_until && (
        <div className="msg-banner msg-banner-snooze">
          <Clock size={15} aria-hidden="true" />
          <span>This conversation is snoozed until {formatFullDate(message.snooze_until)}.</span>
        </div>
      )}

      {sanitized.blockedImages > 0 && (
        <div className="msg-banner msg-banner-images">
          <ImageOff size={15} aria-hidden="true" />
          <span>
            {sanitized.blockedImages === 1 ? '1 image is' : `${sanitized.blockedImages} images are`} blocked to protect your privacy.
          </span>
          <button type="button" className="btn btn-secondary btn-sm" onClick={() => setShowImages(true)}>
            Show images
          </button>
        </div>
      )}

      <div className="am-email-body msg-body" dangerouslySetInnerHTML={{ __html: sanitized.html }} />

      <AttachmentList attachments={message.attachments} />

      <div className="msg-foot">
        <span className="msg-foot-meta">
          {message.is_draft
            ? 'Draft'
            : message.folder === 'scheduled'
              ? 'Scheduled'
              : message.direction === 'outbound'
                ? `Sent to ${recipientSummary(message.to)}`
                : 'Delivered to your mailbox'}
          {message.has_attachments ? ` · ${message.attachments.length} ${message.attachments.length === 1 ? 'attachment' : 'attachments'}` : ''}
        </span>
        {!message.is_draft && message.folder !== 'scheduled' && isLatest && (
          <span className="msg-foot-hint">
            <Clock size={13} aria-hidden="true" /> {formatDateTimeShort(dateValue)}
          </span>
        )}
      </div>
    </article>
  );
}

export default function ThreadView({
  threadId,
  user,
  labels,
  signatureHtml,
  allowRemoteImages,
  onBack,
  onCompose,
  onEditDraft,
  onOpenLabel,
  onManageLabels,
  runBulk,
}: ThreadViewProps) {
  const toast = useToast();
  const queryClient = useQueryClient();
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const seenRef = useRef<{ threadId: string; ids: Set<string> }>({ threadId: '', ids: new Set() });
  const [snoozeOpen, setSnoozeOpen] = useState(false);
  const [labelOpen, setLabelOpen] = useState(false);
  const [moveOpen, setMoveOpen] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [busyAction, setBusyAction] = useState('');
  const moveRef = useRef<HTMLDivElement>(null);

  const threadQuery = useQuery({
    queryKey: ['thread', threadId],
    queryFn: () => api<ThreadDetail>(`/api/mail/threads/${encodeURIComponent(threadId)}`),
  });
  const thread = threadQuery.data;
  const conversationView = user.preferences.conversation_view !== false;

  useEffect(() => {
    setMoveOpen(false);
    setConfirmDelete(false);
  }, [threadId]);

  useEffect(() => {
    if (!thread) return;
    const ids = thread.messages.map((m) => m.id);
    if (seenRef.current.threadId !== thread.id) {
      seenRef.current = { threadId: thread.id, ids: new Set(ids) };
      setExpanded(new Set(ids.length > 0 ? [ids[ids.length - 1]] : []));
    } else {
      const fresh = ids.filter((id) => !seenRef.current.ids.has(id));
      if (fresh.length > 0) {
        ids.forEach((id) => seenRef.current.ids.add(id));
        setExpanded((prev) => new Set([...prev, ...fresh]));
      }
    }
  }, [thread]);

  useEffect(() => {
    if (!moveOpen) return;
    const onDown = (e: MouseEvent) => {
      if (moveRef.current && !moveRef.current.contains(e.target as Node)) setMoveOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setMoveOpen(false);
    };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [moveOpen]);

  const ownAddresses = useMemo(
    () => Array.from(new Set([user.email.toLowerCase(), ...user.mailboxes.map((m) => m.address.toLowerCase())])),
    [user.email, user.mailboxes],
  );

  const msgKey = thread && typeof thread === 'string' ? thread : thread?.id;

  if (threadQuery.isLoading) {
    return (
      <div className="thread-scroll">
        <div className="thread-toolbar">
          <button type="button" className="icon-btn" onClick={onBack} aria-label="Back" title="Back">
            <ArrowLeft size={20} />
          </button>
          <div className="skeleton skeleton-tool" />
        </div>
        <div className="thread-body">
          <div className="skeleton skeleton-title" />
          <div className="skeleton-card">
            <div className="skeleton skeleton-line w40" />
            <div className="skeleton skeleton-line w90" />
            <div className="skeleton skeleton-line w80" />
            <div className="skeleton skeleton-line w60" />
          </div>
        </div>
      </div>
    );
  }

  if (threadQuery.isError || !thread) {
    return (
      <div className="thread-scroll">
        <div className="thread-toolbar">
          <button type="button" className="icon-btn" onClick={onBack} aria-label="Back" title="Back">
            <ArrowLeft size={20} />
          </button>
        </div>
        <div className="empty-state" style={{ margin: 'auto' }}>
          <span className="empty-state-icon">
            <Mail size={26} />
          </span>
          <div className="empty-state-title">Conversation unavailable</div>
          <div className="empty-state-text">{errorMessage(threadQuery.error, 'This conversation could not be loaded.')}</div>
          <div className="row" style={{ marginTop: 8 }}>
            <button type="button" className="btn btn-secondary btn-sm" onClick={() => void threadQuery.refetch()}>
              Try again
            </button>
            <button type="button" className="btn btn-primary btn-sm" onClick={onBack}>
              Back to mailbox
            </button>
          </div>
        </div>
      </div>
    );
  }

  const messages = thread.messages;
  const lastMessage = messages[messages.length - 1];
  const lastRealMessage = [...messages].reverse().find((m) => !m.is_draft) || lastMessage;
  const hasDraft = messages.some((m) => m.is_draft);
  const folder = thread.folder;
  const canReply = !hasDraft && folder !== 'trash' && folder !== 'spam' && folder !== 'scheduled' && messages.length > 0;
  const canArchive = folder === 'inbox';
  const canMoveInbox = folder === 'archive' || folder === 'spam' || folder === 'trash';
  const canSpam = folder === 'inbox' || folder === 'archive' || folder === 'spam';
  const canUnsnooze = thread.is_snoozed && folder !== 'trash' && folder !== 'spam';

  const doBulk = async (payload: BulkActionPayload, message: string, leave = false): Promise<boolean> => {
    setBusyAction(payload.action);
    try {
      const ok = await runBulk(payload, message);
      if (ok && leave) onBack();
      return ok;
    } finally {
      setBusyAction('');
    }
  };

  const archive = () => (folder === 'inbox' ? doBulk({ thread_ids: [thread.id], action: 'archive' }, 'Conversation archived.', true) : undefined);
  const moveToInbox = () => doBulk({ thread_ids: [thread.id], action: 'move', folder: 'inbox' }, 'Conversation moved to Inbox.', true);
  const spamToggle = () =>
    folder === 'spam'
      ? doBulk({ thread_ids: [thread.id], action: 'not_spam' }, 'Conversation marked as not spam.', true)
      : doBulk({ thread_ids: [thread.id], action: 'spam' }, 'Conversation reported as spam.', true);
  const trash = () => {
    if (folder === 'trash' || folder === 'spam') {
      setConfirmDelete(true);
      return;
    }
    void doBulk({ thread_ids: [thread.id], action: 'trash' }, 'Conversation moved to Trash.', true);
  };
  const deleteForever = async () => {
    const ok = await doBulk({ thread_ids: [thread.id], action: 'delete_forever' }, 'Conversation deleted forever.', true);
    if (ok) setConfirmDelete(false);
  };
  const toggleRead = () => {
    const markUnread = thread.messages.some((m) => m.is_read);
    void doBulk({ thread_ids: [thread.id], action: markUnread ? 'unread' : 'read' }, markUnread ? 'Marked as unread.' : 'Marked as read.');
  };
  const toggleStar = () => {
    const starred = messages.some((m) => m.is_starred);
    void doBulk({ thread_ids: [thread.id], action: starred ? 'unstar' : 'star' }, starred ? 'Removed star.' : 'Starred.');
  };
  const toggleMessageStar = (m: EmailFull) => {
    void doBulk({ email_ids: [m.id], action: m.is_starred ? 'unstar' : 'star' }, m.is_starred ? 'Removed star.' : 'Starred.');
    // Refresh the thread so header/list aggregates update.
    void queryClient.invalidateQueries({ queryKey: ['thread', thread.id] });
  };
  const unsnooze = () => void doBulk({ thread_ids: [thread.id], action: 'unsnooze' }, 'Snooze removed.');
  const snooze = async (iso: string) => {
    const ok = await runBulk({ thread_ids: [thread.id], action: 'snooze', until: iso }, 'Conversation snoozed.');
    if (ok) setSnoozeOpen(false);
  };
  const applyLabels = async (checked: string[]) => {
    const checkedSet = new Set(checked);
    const currentSet = new Set(thread.label_ids);
    const toAdd = checked.filter((id) => !currentSet.has(id));
    const toRemove = thread.label_ids.filter((id) => !checkedSet.has(id));
    try {
      setBusyAction('label');
      if (toAdd.length > 0) {
        const ok = await runBulk({ thread_ids: [thread.id], action: 'label', label_ids: toAdd, label_mode: 'add' });
        if (!ok) return;
      }
      if (toRemove.length > 0) {
        const ok = await runBulk({ thread_ids: [thread.id], action: 'label', label_ids: toRemove, label_mode: 'remove' });
        if (!ok) return;
      }
      setLabelOpen(false);
      if (toAdd.length > 0 || toRemove.length > 0) toast.success('Labels updated.');
      await queryClient.invalidateQueries({ queryKey: ['thread', thread.id] });
    } finally {
      setBusyAction('');
    }
  };

  const composeReply = (mode: 'reply' | 'reply_all' | 'forward', target?: EmailFull) => {
    const msg = target || lastRealMessage;
    if (!msg) return;
    onCompose(buildReplySeed(mode, thread, msg, user.email, ownAddresses, signatureHtml));
  };

  const starOn = messages.some((m) => m.is_starred);

  return (
    <div className="thread-scroll">
      <div className="thread-toolbar" role="toolbar" aria-label="Conversation actions">
        <button type="button" className="icon-btn" onClick={onBack} aria-label="Back to mailbox" title="Back">
          <ArrowLeft size={20} />
        </button>
        <span className="toolbar-sep" />
        {canArchive && (
          <button type="button" className="icon-btn" onClick={() => void archive()} disabled={!!busyAction} title="Archive" aria-label="Archive conversation">
            <Archive size={19} />
          </button>
        )}
        {canMoveInbox && (
          <button type="button" className="icon-btn" onClick={() => void moveToInbox()} disabled={!!busyAction} title={folder === 'trash' ? 'Restore to inbox' : folder === 'archive' ? 'Move to inbox' : 'Not spam'} aria-label={folder === 'spam' ? 'Not spam' : 'Move to inbox'}>
            {folder === 'spam' ? <RotateCcw size={19} /> : <Inbox size={19} />}
          </button>
        )}
        {canSpam && folder !== 'spam' && (
          <button type="button" className="icon-btn" onClick={() => void spamToggle()} disabled={!!busyAction} title="Report spam" aria-label="Report spam">
            <ShieldAlert size={19} />
          </button>
        )}
        <button type="button" className={cx('icon-btn', folder === 'trash' && 'danger')} onClick={trash} disabled={!!busyAction} title={folder === 'trash' || folder === 'spam' ? 'Delete forever' : 'Delete'} aria-label={folder === 'trash' || folder === 'spam' ? 'Delete forever' : 'Delete'}>
          <Trash2 size={19} />
        </button>
        <span className="toolbar-sep" />
        <button type="button" className="icon-btn" onClick={toggleRead} disabled={!!busyAction} title={messages.some((m) => m.is_read) ? 'Mark as unread' : 'Mark as read'} aria-label={messages.some((m) => m.is_read) ? 'Mark as unread' : 'Mark as read'}>
          {messages.some((m) => m.is_read) ? <Mail size={19} /> : <MailOpen size={19} />}
        </button>
        {folder !== 'trash' && folder !== 'spam' && (
          <button type="button" className="icon-btn" onClick={() => setSnoozeOpen(true)} disabled={!!busyAction} title="Snooze" aria-label="Snooze conversation">
            <Clock size={19} />
          </button>
        )}
        <button type="button" className="icon-btn" onClick={() => setLabelOpen(true)} disabled={!!busyAction} title="Label as" aria-label="Label conversation">
          <Tag size={19} />
        </button>
        <div className="toolbar-menu-anchor" ref={moveRef}>
          <button
            type="button"
            className={cx('icon-btn', moveOpen && 'active')}
            onClick={() => setMoveOpen((v) => !v)}
            disabled={!!busyAction}
            title="Move to"
            aria-label="Move conversation"
            aria-haspopup="menu"
            aria-expanded={moveOpen}
          >
            <FolderInput size={19} />
          </button>
          {moveOpen && (
            <div className="menu toolbar-menu" role="menu">
              <button type="button" className="menu-item" role="menuitem" disabled={folder === 'inbox'} onClick={() => { setMoveOpen(false); void moveToInbox(); }}>
                <Inbox size={17} /> Move to Inbox
              </button>
              <button type="button" className="menu-item" role="menuitem" disabled={folder !== 'inbox'} onClick={() => { setMoveOpen(false); void archive(); }}>
                <Archive size={17} /> Archive
              </button>
              <button type="button" className="menu-item" role="menuitem" disabled={folder === 'spam' || folder === 'trash' || folder === 'scheduled' || folder === 'sent'} onClick={() => { setMoveOpen(false); void spamToggle(); }}>
                <ShieldAlert size={17} /> Report spam
              </button>
              <div className="menu-sep" />
              <button type="button" className="menu-item danger" role="menuitem" disabled={folder === 'trash'} onClick={() => { setMoveOpen(false); trash(); }}>
                <Trash2 size={17} /> Move to Trash
              </button>
            </div>
          )}
        </div>
        <span className="toolbar-sep" />
        <button
          type="button"
          className={cx('icon-btn', starOn && 'on')}
          onClick={toggleStar}
          disabled={!!busyAction || hasDraft}
          title={starOn ? 'Remove star' : 'Star conversation'}
          aria-label={starOn ? 'Remove star' : 'Star conversation'}
        >
          <Star size={19} fill={starOn ? '#f4b400' : 'none'} />
        </button>
        {canUnsnooze && (
          <button type="button" className="btn btn-ghost btn-sm thread-unsnooze" onClick={unsnooze} disabled={!!busyAction}>
            <Clock size={15} /> Unsnooze
          </button>
        )}
        <div className="thread-toolbar-spacer" />
        <span className="thread-range">
          {messages.length} {messages.length === 1 ? 'message' : 'messages'}
        </span>
      </div>

      <div className="thread-body">
        <div className="thread-title-row">
          <h1 className="thread-subject">{thread.subject || '(no subject)'}</h1>
          {thread.labels.length > 0 && (
            <div className="thread-labels">
              {thread.labels.map((l) => (
                <button
                  key={l.id}
                  type="button"
                  className="label-pill"
                  style={{ background: `${l.color || '#5f6368'}1f`, color: l.color || 'var(--text-2)' }}
                  onClick={() => onOpenLabel(l.id)}
                  title={`Open label ${l.name}`}
                >
                  <span className="label-dot" style={{ background: l.color || '#5f6368' }} />
                  {l.name}
                </button>
              ))}
            </div>
          )}
        </div>

        <div className="thread-messages">
          {messages.map((m, index) => (
            <MessageCard
              key={m.id}
              thread={thread}
              message={m}
              index={index}
              total={messages.length}
              user={user}
              ownAddresses={ownAddresses}
              conversationView={conversationView}
              allowRemoteImages={allowRemoteImages}
              expanded={expanded.has(m.id)}
              onToggle={() =>
                setExpanded((prev) => {
                  const next = new Set(prev);
                  if (next.has(m.id)) next.delete(m.id);
                  else next.add(m.id);
                  return next;
                })
              }
              onReply={() => composeReply('reply', m)}
              onReplyAll={() => composeReply('reply_all', m)}
              onForward={() => composeReply('forward', m)}
              onToggleStar={() => toggleMessageStar(m)}
              onEditDraft={() => onEditDraft(m.id)}
              onCancelScheduled={() => void doBulk({ thread_ids: [thread.id], action: 'trash' }, 'Scheduled send cancelled.', true)}
            />
          ))}
        </div>

        {messages.length > 1 && conversationView && (
          <div className="thread-expand-all">
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              onClick={() =>
                setExpanded((prev) => {
                  const allIds = messages.map((m) => m.id);
                  if (prev.size >= allIds.length) return new Set([allIds[allIds.length - 1]]);
                  return new Set(allIds);
                })
              }
            >
              {expanded.size >= messages.length ? <ChevronUp size={16} /> : <ChevronDown size={16} />}
              {expanded.size >= messages.length ? 'Collapse all messages' : 'Expand all messages'}
            </button>
          </div>
        )}

        {canReply && (
          <div className="thread-reply-actions">
            <button type="button" className="btn btn-secondary" onClick={() => composeReply('reply', lastRealMessage)}>
              <CornerUpLeft size={17} /> Reply
            </button>
            <button type="button" className="btn btn-secondary" onClick={() => composeReply('reply_all', lastRealMessage)}>
              <ReplyAll size={17} /> Reply all
            </button>
            <button type="button" className="btn btn-secondary" onClick={() => composeReply('forward', lastRealMessage)}>
              <Forward size={17} /> Forward
            </button>
          </div>
        )}
        {hasDraft && (
          <div className="thread-draft-hint">
            <Pencil size={15} />
            <span>You have a draft in this conversation.</span>
            <button type="button" className="btn btn-primary btn-sm" onClick={() => onEditDraft(messages.find((m) => m.is_draft)!.id)}>
              Edit draft
            </button>
          </div>
        )}
      </div>

      <SnoozeModal
        open={snoozeOpen}
        onClose={() => setSnoozeOpen(false)}
        count={1}
        onSnooze={async (iso) => {
          const ok = await runBulk({ thread_ids: [thread.id], action: 'snooze', until: iso }, 'Conversation snoozed.');
          if (ok) setSnoozeOpen(false);
        }}
      />
      <LabelPickerModal
        open={labelOpen}
        onClose={() => setLabelOpen(false)}
        labels={labels}
        checkedIds={thread.label_ids}
        count={1}
        onApply={applyLabels}
        onManage={() => {
          setLabelOpen(false);
          onManageLabels();
        }}
      />
      <ConfirmModal
        open={confirmDelete}
        onClose={() => setConfirmDelete(false)}
        title="Delete forever?"
        message="This conversation will be permanently deleted. You cannot undo this action."
        confirmLabel="Delete forever"
        danger
        busy={busyAction === 'delete_forever'}
        onConfirm={deleteForever}
      />
      {/* Keep msgKey referenced for React reconciliation stability across thread switches. */}
      <span hidden aria-hidden="true">{msgKey}</span>
    </div>
  );
}
