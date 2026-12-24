import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { useQuery } from '@tanstack/react-query';
import {
  AlertCircle,
  Bold,
  CheckCircle2,
  Clock,
  Image as ImageIcon,
  ImagePlus,
  Italic,
  Link2,
  List,
  ListOrdered,
  Maximize2,
  Minimize2,
  Paperclip,
  Quote,
  RotateCcw,
  Send,
  Strikethrough,
  Trash2,
  Underline,
  X,
} from 'lucide-react';
import { api } from '../lib/api';
import { useToast } from '../lib/toast';
import Modal from '../components/Modal';
import { cx, formatBytes, formatDateTimeShort } from '../lib/format';
import { escapeHtml, htmlToPlainText } from '../../shared/text';
import type { Address, AttachmentInfo, AuthUser, Contact } from '../../shared/types';
import AddressField from './AddressField';
import {
  errorMessage,
  isValidEmail,
  schedulePresets,
  toDateTimeLocalValue,
  toEditorHtml,
  toStorageHtml,
  type ComposeAttachment,
  type ComposeSeed,
} from './utils';

interface DraftResponse {
  draft: {
    id: string;
    thread_id: string;
    from_mailbox_id: string | null;
    to: Address[];
    cc: Address[];
    bcc: Address[];
    subject: string;
    body_html: string;
    body_text: string;
    attachment_ids: string[];
    attachments: AttachmentInfo[];
    in_reply_to: string | null;
    references: string[];
    reply_mode: string;
    updated_at: string;
  };
}

interface SendResult {
  emailId: string;
  threadId: string;
  scheduled: boolean;
  scheduledAt: string | null;
  deliveries?: unknown[];
}

export interface ComposeWindowProps {
  seed: ComposeSeed;
  user: AuthUser;
  maxAttachmentMb: number;
  defaultSignatureHtml: string;
  onClose: () => void;
  onSent: (result: { scheduled: boolean; threadId?: string }) => void;
  onDraftChanged: () => void;
}

interface ComposeData {
  to: Address[];
  cc: Address[];
  bcc: Address[];
  subject: string;
  bodyHtml: string;
  attachments: ComposeAttachment[];
}

function toComposeAttachment(a: AttachmentInfo): ComposeAttachment {
  return {
    id: a.id,
    filename: a.filename,
    content_type: a.content_type,
    size_bytes: a.size_bytes,
    is_inline: Boolean(a.is_inline),
    content_id: a.content_id || null,
  };
}

function buildSnapshot(d: ComposeData): string {
  return JSON.stringify({
    to: d.to.map((a) => `${a.name}|${a.email}`),
    cc: d.cc.map((a) => `${a.name}|${a.email}`),
    bcc: d.bcc.map((a) => `${a.name}|${a.email}`),
    subject: d.subject,
    body: d.bodyHtml,
    ids: d.attachments.map((a) => a.id),
  });
}

function snapshotData(d: ComposeData): ComposeData {
  return { ...d, to: [...d.to], cc: [...d.cc], bcc: [...d.bcc], attachments: [...d.attachments] };
}

export default function ComposeWindow({
  seed,
  user,
  maxAttachmentMb,
  defaultSignatureHtml,
  onClose,
  onSent,
  onDraftChanged,
}: ComposeWindowProps) {
  const toast = useToast();
  const initial = useMemo(() => {
    const atts = (seed.attachments || []).map((a) => ({ ...a }));
    const bodyHtml = toEditorHtml(seed.bodyHtml || '', atts);
    const data: ComposeData = {
      to: seed.to || [],
      cc: seed.cc || [],
      bcc: seed.bcc || [],
      subject: seed.subject || '',
      bodyHtml,
      attachments: atts,
    };
    return {
      data,
      snapshot: buildSnapshot(data),
      showCc: Boolean(seed.cc && seed.cc.length > 0),
      showBcc: Boolean(seed.bcc && seed.bcc.length > 0),
    };
    // Initial state is captured once for this compose window instance.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const [to, setTo] = useState<Address[]>(initial.data.to);
  const [cc, setCc] = useState<Address[]>(initial.data.cc);
  const [bcc, setBcc] = useState<Address[]>(initial.data.bcc);
  const [subject, setSubject] = useState(initial.data.subject);
  const [bodyHtml, setBodyHtmlState] = useState(initial.data.bodyHtml);
  const bodyRef = useRef(initial.data.bodyHtml);
  const setBodyHtml = useCallback((html: string) => {
    bodyRef.current = html;
    setBodyHtmlState(html);
  }, []);
  const [attachments, setAttachments] = useState<ComposeAttachment[]>(initial.data.attachments);
  const [showCc, setShowCc] = useState(initial.showCc);
  const [showBcc, setShowBcc] = useState(initial.showBcc);
  const [minimized, setMinimized] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [sending, setSending] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [loadingDraft, setLoadingDraft] = useState(Boolean(seed.draftId));
  const [loadError, setLoadError] = useState('');
  const [editorKey, setEditorKey] = useState(0);
  const [saveState, setSaveState] = useState<'idle' | 'saving' | 'saved' | 'error'>('idle');
  const [savedAt, setSavedAt] = useState<string | null>(null);
  const [saveError, setSaveError] = useState('');
  const [scheduleOpen, setScheduleOpen] = useState(false);
  const [scheduleValue, setScheduleValue] = useState('');
  const [scheduleError, setScheduleError] = useState('');

  const editorRef = useRef<HTMLDivElement>(null);
  const regularFileRef = useRef<HTMLInputElement>(null);
  const inlineFileRef = useRef<HTMLInputElement>(null);
  const savedRangeRef = useRef<Range | null>(null);

  const draftIdRef = useRef<string | null>(null);
  const threadIdRef = useRef<string | null>(seed.threadId || null);
  const inReplyToRef = useRef<string | null>(seed.inReplyTo || null);
  const referencesRef = useRef<string[]>(seed.references || []);
  const replyModeRef = useRef<string>(seed.replyMode || 'new');
  const mailboxIdRef = useRef<string | null>(user.mailboxes.find((m) => m.is_primary)?.id || user.mailboxes[0]?.id || null);
  const lastSavedRef = useRef<string>(initial.snapshot);
  const saveChainRef = useRef<Promise<unknown>>(Promise.resolve());
  const cancelledRef = useRef(false);
  const closingRef = useRef(false);
  const sendingRef = useRef(false);
  const mountedRef = useRef(true);
  const onDraftChangedRef = useRef(onDraftChanged);
  onDraftChangedRef.current = onDraftChanged;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // Apply body HTML to the contentEditable element on mount and after a draft loads.
  useEffect(() => {
    if (loadingDraft) return;
    if (editorRef.current) editorRef.current.innerHTML = bodyRef.current;
  }, [editorKey, loadingDraft]);

  // Contacts for recipient suggestions.
  const contactsQuery = useQuery({
    queryKey: ['contacts', 'compose'],
    queryFn: async () => (await api<{ contacts: Contact[] }>('/api/contacts')).contacts,
    staleTime: 60_000,
    enabled: !seed.draftId || !loadingDraft,
  });
  const contacts = contactsQuery.data || [];

  // Load an existing draft.
  useEffect(() => {
    if (!seed.draftId) return;
    let active = true;
    (async () => {
      try {
        const res = await api<DraftResponse>(`/api/mail/drafts/${seed.draftId}`);
        if (!active) return;
        const d = res.draft;
        const atts = d.attachments.map(toComposeAttachment);
        const editorHtml = toEditorHtml(d.body_html || '', atts);
        const data: ComposeData = {
          to: d.to || [],
          cc: d.cc || [],
          bcc: d.bcc || [],
          subject: d.subject || '',
          bodyHtml: editorHtml,
          attachments: atts,
        };
        draftIdRef.current = d.id;
        threadIdRef.current = d.thread_id || null;
        inReplyToRef.current = d.in_reply_to || null;
        referencesRef.current = d.references || [];
        replyModeRef.current = d.reply_mode || 'new';
        mailboxIdRef.current = d.from_mailbox_id || mailboxIdRef.current;
        lastSavedRef.current = buildSnapshot(data);
        setTo(data.to);
        setCc(data.cc);
        setBcc(data.bcc);
        setSubject(data.subject);
        setAttachments(data.attachments);
        setShowCc(data.cc.length > 0);
        setShowBcc(data.bcc.length > 0);
        setBodyHtml(editorHtml);
        setEditorKey((k) => k + 1);
        setSavedAt(d.updated_at);
        setSaveState('saved');
        setLoadingDraft(false);
      } catch (err) {
        if (!active) return;
        setLoadError(errorMessage(err, 'Could not open this draft.'));
        setLoadingDraft(false);
      }
    })();
    return () => {
      active = false;
    };
  }, [seed.draftId, setBodyHtml]);

  const currentData = useCallback(
    (): ComposeData => ({
      to,
      cc,
      bcc,
      subject,
      bodyHtml: bodyRef.current,
      attachments,
    }),
    [to, cc, bcc, subject, attachments],
  );

  const runSave = useCallback((data: ComposeData, snapshotStr: string): Promise<boolean> => {
    const task = saveChainRef.current.then(async () => {
      if (cancelledRef.current || !mountedRef.current) return false;
      setSaveState('saving');
      setSaveError('');
      try {
        const storageHtml = toStorageHtml(data.bodyHtml, data.attachments);
        const payload = {
          to: data.to,
          cc: data.cc,
          bcc: data.bcc,
          subject: data.subject,
          body_html: storageHtml,
          body_text: htmlToPlainText(storageHtml),
          attachment_ids: data.attachments.map((a) => a.id),
          reply_mode: replyModeRef.current,
          thread_id: replyModeRef.current === 'forward' ? null : threadIdRef.current,
          in_reply_to: inReplyToRef.current,
          references: referencesRef.current,
          from_mailbox_id: mailboxIdRef.current || undefined,
        };
        if (!draftIdRef.current) {
          const res = await api<{ draft_id: string; thread_id: string }>('/api/mail/drafts', { method: 'POST', body: payload });
          draftIdRef.current = res.draft_id;
          if (res.thread_id) threadIdRef.current = res.thread_id;
        } else {
          await api(`/api/mail/drafts/${draftIdRef.current}`, { method: 'PATCH', body: payload });
        }
        if (!mountedRef.current) return false;
        lastSavedRef.current = snapshotStr;
        setSavedAt(new Date().toISOString());
        setSaveState('saved');
        onDraftChangedRef.current();
        return true;
      } catch (err) {
        if (!mountedRef.current) return false;
        setSaveState('error');
        setSaveError(errorMessage(err, 'Could not save the draft.'));
        return false;
      }
    });
    saveChainRef.current = task.catch(() => false);
    return task;
  }, []);

  // Debounced autosave whenever the compose content differs from the last saved snapshot.
  useEffect(() => {
    if (loadingDraft || loadError) return;
    const data: ComposeData = { to, cc, bcc, subject, bodyHtml, attachments };
    const snap = buildSnapshot(data);
    if (snap === lastSavedRef.current) return;
    const timer = window.setTimeout(() => {
      if (cancelledRef.current || sendingRef.current || closingRef.current) return;
      void runSave(snapshotData(data), snap);
    }, 1300);
    return () => window.clearTimeout(timer);
  }, [to, cc, bcc, subject, bodyHtml, attachments, loadingDraft, loadError, runSave]);

  const syncEditor = useCallback(() => {
    if (!editorRef.current) return;
    setBodyHtml(editorRef.current.innerHTML);
  }, [setBodyHtml]);

  function exec(command: string, value?: string) {
    editorRef.current?.focus();
    try {
      document.execCommand(command, false, value);
    } catch {
      // Older browsers may not support a command; ignore silently.
    }
    syncEditor();
  }

  function addLink() {
    const raw = window.prompt('Link URL (https://, http://, or mailto:)', 'https://');
    if (raw === null) return;
    let url = raw.trim();
    if (!url) return;
    if (!/^(https?:\/\/|mailto:)/i.test(url)) url = `https://${url}`;
    if (!/^(https?:\/\/[^\s]+|mailto:[^\s]+)$/i.test(url)) {
      toast.error('Enter a valid web or email link.');
      return;
    }
    exec('createLink', url);
  }

  const captureSelection = () => {
    const sel = window.getSelection();
    if (!sel || sel.rangeCount === 0) return;
    const range = sel.getRangeAt(0);
    if (editorRef.current && editorRef.current.contains(range.commonAncestorContainer)) {
      savedRangeRef.current = range.cloneRange();
    }
  };

  async function uploadFiles(fileList: FileList | null, inline: boolean) {
    const files = Array.from(fileList || []);
    if (files.length === 0) return;
    const maxBytes = Math.max(1, maxAttachmentMb) * 1024 * 1024;
    setUploading(true);
    for (const file of files) {
      if (file.size > maxBytes) {
        toast.error(`“${file.name}” is too large. The limit is ${maxAttachmentMb} MB per file.`);
        continue;
      }
      const form = new FormData();
      form.append('file', file);
      if (inline) form.append('inline', '1');
      try {
        const res = await api<{ attachment: AttachmentInfo }>('/api/mail/attachments', { method: 'POST', body: form });
        const att = res.attachment;
        const comp = toComposeAttachment(att);
        setAttachments((prev) => [...prev, comp]);
        if (inline && att.content_id) {
          const imgHtml = `<img src="/api/attachments/${att.id}" alt="${escapeHtml(file.name)}" data-inline-id="${att.id}" style="max-width:100%;height:auto">`;
          const editor = editorRef.current;
          if (editor) {
            editor.focus();
            const sel = window.getSelection();
            const saved = savedRangeRef.current;
            if (sel && saved && editor.contains(saved.commonAncestorContainer)) {
              sel.removeAllRanges();
              sel.addRange(saved);
              document.execCommand('insertHTML', false, `${imgHtml}<br>`);
            } else {
              editor.insertAdjacentHTML('beforeend', `${imgHtml}<br>`);
            }
            syncEditor();
          }
        }
      } catch (err) {
        toast.error(errorMessage(err, `Could not attach “${file.name}”.`));
      }
    }
    setUploading(false);
    if (regularFileRef.current) regularFileRef.current.value = '';
    if (inlineFileRef.current) inlineFileRef.current.value = '';
  }

  function removeAttachment(att: ComposeAttachment) {
    setAttachments((prev) => prev.filter((a) => a.id !== att.id));
    if (att.is_inline) {
      const html = bodyRef.current;
      const escaped = att.id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const next = html.replace(new RegExp(`<img\\b[^>]*src=["']/api/attachments/${escaped}["'][^>]*>`, 'gi'), '');
      setBodyHtml(next);
      if (editorRef.current) editorRef.current.innerHTML = next;
    }
  }

  async function discardDraft() {
    if (sendingRef.current) return;
    cancelledRef.current = true;
    closingRef.current = true;
    const id = draftIdRef.current;
    try {
      if (id) {
        await api(`/api/mail/drafts/${id}`, { method: 'DELETE' });
        onDraftChangedRef.current();
        toast.info('Draft discarded.');
      }
      onClose();
    } catch (err) {
      cancelledRef.current = false;
      closingRef.current = false;
      toast.error(errorMessage(err, 'Could not discard the draft.'));
    }
  }

  async function handleClose() {
    if (sendingRef.current) return;
    closingRef.current = true;
    const data = currentData();
    const snap = buildSnapshot(data);
    if (snap !== lastSavedRef.current) {
      const ok = await runSave(snapshotData(data), snap);
      if (!ok) {
        closingRef.current = false;
        if (saveError) toast.error(saveError);
        else toast.error('Could not save the draft. Please try again.');
        return;
      }
    }
    onClose();
  }

  async function sendMessage(scheduledIso: string | null) {
    if (sendingRef.current) return;
    const all = [...to, ...cc, ...bcc];
    if (all.length === 0) {
      toast.error('Add at least one recipient before sending.');
      return;
    }
    const invalid = all.find((a) => !isValidEmail(a.email));
    if (invalid) {
      toast.error(`“${invalid.email}” is not a valid email address.`);
      return;
    }
    sendingRef.current = true;
    setSending(true);
    closingRef.current = true;
    const storageHtml = toStorageHtml(bodyRef.current, attachments);
    const payload = {
      to,
      cc,
      bcc,
      subject: subject.trim(),
      body_html: storageHtml,
      body_text: htmlToPlainText(storageHtml),
      attachment_ids: attachments.map((a) => a.id),
      thread_id: replyModeRef.current === 'forward' ? null : threadIdRef.current,
      in_reply_to: replyModeRef.current === 'forward' ? null : inReplyToRef.current,
      references: replyModeRef.current === 'forward' ? [] : referencesRef.current,
      reply_mode: replyModeRef.current,
      scheduled_at: scheduledIso,
      from_mailbox_id: mailboxIdRef.current || undefined,
      draft_id: draftIdRef.current || null,
    };
    try {
      const res = await api<SendResult>('/api/mail/send', { method: 'POST', body: payload });
      cancelledRef.current = true;
      if (scheduledIso) {
        toast.success(`Message scheduled for ${formatDateTimeShort(res.scheduledAt || scheduledIso)}.`);
      } else {
        toast.success('Message sent.');
      }
      onDraftChangedRef.current();
      onSent({ scheduled: Boolean(res.scheduled), threadId: res.threadId });
      onClose();
    } catch (err) {
      sendingRef.current = false;
      closingRef.current = false;
      setSending(false);
      setScheduleOpen(false);
      toast.error(errorMessage(err, 'The message could not be sent. Please try again.'));
    }
  }

  function openScheduleModal() {
    const presets = schedulePresets();
    setScheduleValue(toDateTimeLocalValue(presets[1]?.date || new Date(Date.now() + 12 * 3600_000)));
    setScheduleError('');
    setScheduleOpen(true);
  }

  function confirmSchedule(e: FormEvent) {
    e.preventDefault();
    const date = new Date(scheduleValue);
    if (Number.isNaN(date.getTime())) {
      setScheduleError('Choose a valid date and time.');
      return;
    }
    if (date.getTime() <= Date.now() + 30_000) {
      setScheduleError('Choose a time at least one minute in the future.');
      return;
    }
    if (date.getTime() > Date.now() + 365 * 24 * 3600_000) {
      setScheduleError('Choose a time within the next year.');
      return;
    }
    void sendMessage(date.toISOString());
  }

  const onKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
      e.preventDefault();
      if (!sending && !scheduleOpen) void sendMessage(null);
    }
  };

  const title = replyModeRef.current === 'forward' ? 'Forward' : replyModeRef.current === 'reply' || replyModeRef.current === 'reply_all' ? 'Reply' : 'New message';
  const presets = schedulePresets();

  const statusNode = (() => {
    if (uploading) return <span className="compose-status">Uploading…</span>;
    if (saveState === 'saving') return <span className="compose-status">Saving…</span>;
    if (saveState === 'error') return <span className="compose-status error" title={saveError}>{saveError || 'Draft not saved'}</span>;
    if (saveState === 'saved' && savedAt) return <span className="compose-status saved"><CheckCircle2 size={13} /> Draft saved</span>;
    return null;
  })();

  return (
    <>
      {!minimized && (
        <div
          className={cx('compose-window', expanded && 'compose-expanded')}
          role="dialog"
          aria-label={title}
          onKeyDown={onKeyDown}
        >
          <div className="compose-header">
            <span className="compose-title truncate">{title}</span>
            <div className="compose-header-actions">
              <button
                type="button"
                className="icon-btn sm compose-header-btn"
                title={minimized ? 'Expand' : 'Minimize'}
                aria-label="Minimize compose window"
                onClick={() => setMinimized((v) => !v)}
              >
                <Minimize2 size={16} />
              </button>
              <button
                type="button"
                className="icon-btn sm compose-header-btn"
                title={expanded ? 'Exit full screen' : 'Full screen'}
                aria-label={expanded ? 'Exit full screen' : 'Full screen'}
                onClick={() => setExpanded((v) => !v)}
              >
                {expanded ? <Minimize2 size={16} /> : <Maximize2 size={16} />}
              </button>
              <button
                type="button"
                className="icon-btn sm compose-header-btn"
                title="Save and close"
                aria-label="Save and close"
                onClick={() => void handleClose()}
                disabled={sending}
              >
                <X size={18} />
              </button>
            </div>
          </div>

          {loadingDraft ? (
            <div className="compose-loading">Opening draft…</div>
          ) : loadError ? (
            <div className="compose-loading compose-load-error">
              <AlertCircle size={22} />
              <p>{loadError}</p>
              <button type="button" className="btn btn-secondary btn-sm" onClick={onClose}>
                Close
              </button>
            </div>
          ) : (
            <>
              <div className="compose-fields">
                <AddressField
                  label="To"
                  ariaLabel="To recipients"
                  value={to}
                  onChange={setTo}
                  contacts={contacts}
                  autoFocus={!seed.draftId}
                  rightSlot={
                    !showCc || !showBcc ? (
                      <span className="compose-cc-links">
                        {!showCc && (
                          <button
                            type="button"
                            className="compose-text-btn"
                            onClick={() => {
                              setShowCc(true);
                              if (Array.isArray(contacts) && contacts.length >= 0) {
                                window.setTimeout(() => document.getElementById('compose-cc-input')?.focus(), 30);
                              }
                            }}
                          >
                            Cc
                          </button>
                        )}
                        {!showBcc && (
                          <button type="button" className="compose-text-btn" onClick={() => setShowBcc(true)}>
                            Bcc
                          </button>
                        )}
                      </span>
                    ) : undefined
                  }
                />
                {showCc && (
                  <div id="compose-cc-input">
                    <AddressField label="Cc" ariaLabel="Cc recipients" value={cc} onChange={setCc} contacts={contacts} />
                  </div>
                )}
                {showBcc && <AddressField label="Bcc" ariaLabel="Bcc recipients" value={bcc} onChange={setBcc} contacts={contacts} />}
                <div className="compose-row compose-subject-row">
                  <input
                    className="compose-subject"
                    type="text"
                    placeholder="Subject"
                    aria-label="Subject"
                    maxLength={998}
                    value={subject}
                    onChange={(e) => setSubject(e.target.value)}
                  />
                </div>
              </div>

              <div className="compose-editor-wrap">
                <div className="compose-toolbar" role="toolbar" aria-label="Formatting">
                  <button type="button" className="compose-tool" title="Bold" aria-label="Bold" onMouseDown={(e) => e.preventDefault()} onClick={() => exec('bold')}>
                    <Bold size={16} />
                  </button>
                  <button type="button" className="compose-tool" title="Italic" aria-label="Italic" onMouseDown={(e) => e.preventDefault()} onClick={() => exec('italic')}>
                    <Italic size={16} />
                  </button>
                  <button type="button" className="compose-tool" title="Underline" aria-label="Underline" onMouseDown={(e) => e.preventDefault()} onClick={() => exec('underline')}>
                    <Underline size={16} />
                  </button>
                  <button type="button" className="compose-tool" title="Strikethrough" aria-label="Strikethrough" onMouseDown={(e) => e.preventDefault()} onClick={() => exec('strikeThrough')}>
                    <Strikethrough size={16} />
                  </button>
                  <span className="compose-tool-sep" />
                  <button type="button" className="compose-tool" title="Bulleted list" aria-label="Bulleted list" onMouseDown={(e) => e.preventDefault()} onClick={() => exec('insertUnorderedList')}>
                    <List size={16} />
                  </button>
                  <button type="button" className="compose-tool" title="Numbered list" aria-label="Numbered list" onMouseDown={(e) => e.preventDefault()} onClick={() => exec('insertOrderedList')}>
                    <ListOrdered size={16} />
                  </button>
                  <button type="button" className="compose-tool" title="Quote" aria-label="Quote" onMouseDown={(e) => e.preventDefault()} onClick={() => exec('formatBlock', 'blockquote')}>
                    <Quote size={16} />
                  </button>
                  <button type="button" className="compose-tool" title="Insert link" aria-label="Insert link" onMouseDown={(e) => e.preventDefault()} onClick={addLink}>
                    <Link2 size={16} />
                  </button>
                  <button type="button" className="compose-tool" title="Clear formatting" aria-label="Clear formatting" onMouseDown={(e) => e.preventDefault()} onClick={() => exec('removeFormat')}>
                    <RotateCcw size={15} />
                  </button>
                  <span className="compose-tool-sep" />
                  <button
                    type="button"
                    className="compose-tool"
                    title="Insert inline image"
                    aria-label="Insert inline image"
                    disabled={uploading}
                    onMouseDown={(e) => {
                      e.preventDefault();
                      captureSelection();
                    }}
                    onClick={() => {
                      captureSelection();
                      inlineFileRef.current?.click();
                    }}
                  >
                    <ImagePlus size={16} />
                  </button>
                </div>
                <div
                  ref={editorRef}
                  className="compose-editor am-email-body"
                  contentEditable
                  suppressContentEditableWarning
                  role="textbox"
                  aria-multiline="true"
                  aria-label="Message body"
                  onInput={syncEditor}
                  onBlur={captureSelection}
                />
              </div>

              {attachments.length > 0 && (
                <div className="compose-attachments">
                  {attachments.map((a) => (
                    <span key={a.id} className="compose-attach-chip" title={`${a.filename} · ${formatBytes(a.size_bytes)}`}>
                      {a.content_type.startsWith('image/') ? <ImageIcon size={14} /> : <Paperclip size={14} />}
                      <span className="compose-attach-name truncate">{a.filename}</span>
                      <span className="compose-attach-size">{formatBytes(a.size_bytes)}</span>
                      <button
                        type="button"
                        className="compose-attach-remove"
                        aria-label={`Remove ${a.filename}`}
                        title="Remove attachment"
                        onClick={() => removeAttachment(a)}
                      >
                        <X size={13} />
                      </button>
                    </span>
                  ))}
                </div>
              )}

              <div className="compose-footer">
                <div className="compose-send-group">
                  <button type="button" className="btn btn-primary compose-send-btn" onClick={() => void sendMessage(null)} disabled={sending || uploading}>
                    <Send size={15} /> {sending ? 'Sending…' : 'Send'}
                  </button>
                  <button
                    type="button"
                    className="icon-btn sm compose-schedule-btn"
                    title="Schedule send"
                    aria-label="Schedule send"
                    onClick={openScheduleModal}
                    disabled={sending || uploading}
                  >
                    <Clock size={17} />
                  </button>
                </div>
                <div className="compose-footer-right">
                  {statusNode}
                  <button
                    type="button"
                    className="icon-btn sm"
                    title="Attach files"
                    aria-label="Attach files"
                    disabled={uploading}
                    onClick={() => regularFileRef.current?.click()}
                  >
                    <Paperclip size={17} />
                  </button>
                  <button type="button" className="icon-btn sm danger" title="Discard draft" aria-label="Discard draft" onClick={() => void discardDraft()} disabled={sending}>
                    <Trash2 size={17} />
                  </button>
                </div>
              </div>
              <input
                ref={regularFileRef}
                type="file"
                multiple
                className="sr-only"
                tabIndex={-1}
                onChange={(e) => void uploadFiles(e.target.files, false)}
              />
              <input
                ref={inlineFileRef}
                type="file"
                accept="image/png,image/jpeg,image/gif,image/webp"
                className="sr-only"
                tabIndex={-1}
                onChange={(e) => void uploadFiles(e.target.files, true)}
              />
            </>
          )}
        </div>
      )}

      {minimized && (
        <div className="compose-minimized">
          <button type="button" className="compose-minimized-title" onClick={() => setMinimized(false)}>
            <span className="truncate">{subject.trim() || title}</span>
          </button>
          <div className="compose-header-actions">
            <button type="button" className="icon-btn sm compose-header-btn" title="Expand" aria-label="Expand compose window" onClick={() => setMinimized(false)}>
              <Maximize2 size={16} />
            </button>
            <button type="button" className="icon-btn sm compose-header-btn" title="Save and close" aria-label="Save and close" onClick={() => void handleClose()} disabled={sending}>
              <X size={18} />
            </button>
          </div>
        </div>
      )}

      <Modal
        open={scheduleOpen}
        onClose={() => {
          if (!sending) setScheduleOpen(false);
        }}
        title="Schedule send"
        subtitle="The message stays in Scheduled until the chosen time, then sends automatically."
        size="sm"
        footer={
          <>
            <button type="button" className="btn btn-ghost" onClick={() => setScheduleOpen(false)} disabled={sending}>
              Cancel
            </button>
            <button type="submit" form="schedule-send-form" className="btn btn-primary" disabled={sending}>
              <Clock size={16} /> {sending ? 'Scheduling…' : 'Schedule send'}
            </button>
          </>
        }
      >
        <form id="schedule-send-form" className="snooze-options" onSubmit={confirmSchedule}>
          {presets.map((p) => {
            const value = toDateTimeLocalValue(p.date);
            return (
              <button
                key={p.id}
                type="button"
                className={cx('snooze-option', scheduleValue === value && 'selected')}
                onClick={() => {
                  setScheduleValue(value);
                  setScheduleError('');
                }}
              >
                <span className="snooze-option-icon" aria-hidden="true">
                  <Clock size={18} />
                </span>
                <span className="snooze-option-text">
                  <strong>{p.label}</strong>
                  <small>
                    {p.date.toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric' })} · {p.hint}
                  </small>
                </span>
                {scheduleValue === value && <CheckCircle2 size={17} className="schedule-selected-icon" aria-hidden="true" />}
              </button>
            );
          })}
          <div className="snooze-custom">
            <label className="field-label" htmlFor="schedule-custom-input">
              Or pick a date and time
            </label>
            <input
              id="schedule-custom-input"
              type="datetime-local"
              className="input input-sm"
              value={scheduleValue}
              onChange={(e) => {
                setScheduleValue(e.target.value);
                setScheduleError('');
              }}
            />
          </div>
          {scheduleError && (
            <div className="field-error" role="alert">
              {scheduleError}
            </div>
          )}
        </form>
      </Modal>
    </>
  );
}

