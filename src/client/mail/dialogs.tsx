import { useEffect, useState, type FormEvent } from 'react';
import {
  AlarmClock,
  CalendarClock,
  Check,
  Clock,
  Keyboard,
  Pencil,
  Plus,
  Search,
  Tag,
  Trash2,
  X,
} from 'lucide-react';
import Modal from '../components/Modal';
import { LABEL_COLORS, type Label } from '../../shared/types';
import { cx, pluralize } from '../lib/format';
import { errorMessage, snoozePresets, toDateTimeLocalValue } from './utils';

// ---------------------------------------------------------------------------
// Snooze
// ---------------------------------------------------------------------------

export function SnoozeModal({
  open,
  onClose,
  count,
  onSnooze,
}: {
  open: boolean;
  onClose: () => void;
  count: number;
  onSnooze: (iso: string) => Promise<void> | void;
}) {
  const [busy, setBusy] = useState('');
  const [custom, setCustom] = useState('');
  const [error, setError] = useState('');

  useEffect(() => {
    if (open) {
      const presets = snoozePresets();
      setCustom(toDateTimeLocalValue(presets[1]?.date || new Date(Date.now() + 24 * 3600_000)));
      setError('');
      setBusy('');
    }
  }, [open]);

  async function apply(iso: string) {
    setBusy(iso);
    setError('');
    try {
      await onSnooze(iso);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy('');
    }
  }

  function submitCustom(e: FormEvent) {
    e.preventDefault();
    const date = new Date(custom);
    if (Number.isNaN(date.getTime())) {
      setError('Choose a valid date and time.');
      return;
    }
    if (date.getTime() <= Date.now() + 5_000) {
      setError('Choose a time in the future.');
      return;
    }
    void apply(date.toISOString());
  }

  const presets = snoozePresets();

  return (
    <Modal
      open={open}
      onClose={busy ? () => {} : onClose}
      title="Snooze"
      subtitle={count > 0 ? `${pluralize(count, 'conversation')} will return to your inbox at the chosen time.` : 'Choose when this conversation should return.'}
      size="sm"
      footer={
        <>
          <button type="button" className="btn btn-ghost" onClick={onClose} disabled={!!busy}>
            Cancel
          </button>
          <button type="submit" form="snooze-custom-form" className="btn btn-primary" disabled={!!busy}>
            <Clock size={16} /> {busy === 'custom' ? 'Snoozing…' : 'Snooze until'}
          </button>
        </>
      }
    >
      <div className="snooze-options">
        {presets.map((p) => (
          <button
            key={p.id}
            type="button"
            className="snooze-option"
            disabled={!!busy}
            onClick={() => void apply(p.date.toISOString())}
          >
            <span className="snooze-option-icon" aria-hidden="true">
              {p.id === 'later' ? <Clock size={18} /> : p.id === 'weekend' ? <AlarmClock size={18} /> : <CalendarClock size={18} />}
            </span>
            <span className="snooze-option-text">
              <strong>{p.label}</strong>
              <small>{p.hint}</small>
            </span>
            {busy === p.date.toISOString() && <span className="small muted">Snoozing…</span>}
          </button>
        ))}
        <form id="snooze-custom-form" className="snooze-custom" onSubmit={submitCustom}>
          <label className="field-label" htmlFor="snooze-custom-input">
            Pick date and time
          </label>
          <div className="row">
            <input
              id="snooze-custom-input"
              type="datetime-local"
              className="input input-sm"
              value={custom}
              onChange={(e) => {
                setCustom(e.target.value);
                setError('');
              }}
            />
            <button type="button" className="btn btn-secondary btn-sm" disabled={!!busy} onClick={() => void apply(new Date(custom).toISOString())}>
              Apply
            </button>
          </div>
        </form>
        {error && (
          <div className="field-error" role="alert">
            {error}
          </div>
        )}
      </div>
    </Modal>
  );
}

// ---------------------------------------------------------------------------
// Label picker
// ---------------------------------------------------------------------------

export function LabelPickerModal({
  open,
  onClose,
  labels,
  checkedIds,
  onApply,
  onManage,
  count,
}: {
  open: boolean;
  onClose: () => void;
  labels: Label[];
  checkedIds: string[];
  onApply: (checked: string[]) => Promise<void> | void;
  onManage?: () => void;
  count: number;
}) {
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    if (open) {
      setSelected(new Set(checkedIds));
      setError('');
      setBusy(false);
    }
    // Reset only when the dialog opens.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  function toggle(id: string) {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  async function apply() {
    setBusy(true);
    setError('');
    try {
      await onApply(Array.from(selected));
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal
      open={open}
      onClose={busy ? () => {} : onClose}
      title="Label as"
      subtitle={count > 0 ? `Choose labels for ${pluralize(count, 'conversation')}.` : 'Choose labels for this conversation.'}
      size="sm"
      footer={
        <>
          {onManage && (
            <button type="button" className="btn btn-ghost" style={{ marginRight: 'auto' }} onClick={onManage} disabled={busy}>
              <Plus size={16} /> Manage labels
            </button>
          )}
          <button type="button" className="btn btn-ghost" onClick={onClose} disabled={busy}>
            Cancel
          </button>
          <button type="button" className="btn btn-primary" onClick={() => void apply()} disabled={busy}>
            {busy ? 'Applying…' : 'Apply'}
          </button>
        </>
      }
    >
      {labels.length === 0 ? (
        <div className="empty-state" style={{ padding: '28px 12px' }}>
          <span className="empty-state-icon">
            <Tag size={24} />
          </span>
          <div className="empty-state-title">No labels yet</div>
          <div className="empty-state-text">Create a label to group related conversations.</div>
          {onManage && (
            <button type="button" className="btn btn-secondary btn-sm" onClick={onManage}>
              <Plus size={15} /> Create a label
            </button>
          )}
        </div>
      ) : (
        <div className="label-pick-list" role="group" aria-label="Labels">
          {labels.map((l) => {
            const checked = selected.has(l.id);
            return (
              <label key={l.id} className={cx('label-pick-row', checked && 'checked')}>
                <input type="checkbox" className="checkbox" checked={checked} onChange={() => toggle(l.id)} />
                <span className="label-dot" style={{ background: l.color || '#5f6368' }} aria-hidden="true" />
                <span className="label-pick-name">{l.name}</span>
                {typeof l.total_count === 'number' && <span className="label-pick-count">{l.total_count}</span>}
                {checked && <Check size={15} className="label-pick-check" aria-hidden="true" />}
              </label>
            );
          })}
        </div>
      )}
      {error && (
        <div className="field-error" role="alert" style={{ marginTop: 10 }}>
          {error}
        </div>
      )}
    </Modal>
  );
}

// ---------------------------------------------------------------------------
// Label manager
// ---------------------------------------------------------------------------

export function LabelManagerModal({
  open,
  onClose,
  labels,
  onCreate,
  onUpdate,
  onDelete,
}: {
  open: boolean;
  onClose: () => void;
  labels: Label[];
  onCreate: (name: string, color: string) => Promise<void>;
  onUpdate: (id: string, patch: { name?: string; color?: string }) => Promise<void>;
  onDelete: (id: string) => Promise<void>;
}) {
  const [newName, setNewName] = useState('');
  const [newColor, setNewColor] = useState(LABEL_COLORS[0]);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editName, setEditName] = useState('');
  const [editColor, setEditColor] = useState(LABEL_COLORS[0]);
  const [deleteId, setDeleteId] = useState<string | null>(null);
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');

  useEffect(() => {
    if (open) {
      setNewName('');
      setNewColor(LABEL_COLORS[Math.floor(Math.random() * LABEL_COLORS.length)]);
      setEditingId(null);
      setDeleteId(null);
      setError('');
      setBusy('');
    }
  }, [open]);

  async function create(e: FormEvent) {
    e.preventDefault();
    const name = newName.trim();
    if (!name) {
      setError('Enter a label name.');
      return;
    }
    setBusy('create');
    setError('');
    try {
      await onCreate(name, newColor);
      setNewName('');
      setNewColor(LABEL_COLORS[Math.floor(Math.random() * LABEL_COLORS.length)]);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy('');
    }
  }

  function startEdit(l: Label) {
    setEditingId(l.id);
    setEditName(l.name);
    setEditColor(l.color || LABEL_COLORS[0]);
    setDeleteId(null);
    setError('');
  }

  async function saveEdit(id: string) {
    const name = editName.trim();
    if (!name) {
      setError('Enter a label name.');
      return;
    }
    setBusy(`edit:${id}`);
    setError('');
    try {
      await onUpdate(id, { name, color: editColor });
      setEditingId(null);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy('');
    }
  }

  async function remove(id: string) {
    setBusy(`delete:${id}`);
    setError('');
    try {
      await onDelete(id);
      setDeleteId(null);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy('');
    }
  }

  return (
    <Modal
      open={open}
      onClose={busy ? () => {} : onClose}
      title="Manage labels"
      subtitle="Labels group conversations. You can apply more than one label to a conversation."
      size="md"
      footer={
        <button type="button" className="btn btn-primary" onClick={onClose} disabled={!!busy}>
          Done
        </button>
      }
    >
      <form className="label-create-form" onSubmit={create}>
        <div className="field" style={{ flex: 1 }}>
          <label className="field-label" htmlFor="new-label-name">
            New label
          </label>
          <input
            id="new-label-name"
            className="input input-sm"
            value={newName}
            maxLength={60}
            placeholder="e.g. Projects, Finance, Family"
            onChange={(e) => {
              setNewName(e.target.value);
              setError('');
            }}
          />
        </div>
        <div className="field">
          <span className="field-label">Color</span>
          <div className="color-swatches" role="radiogroup" aria-label="Label color">
            {LABEL_COLORS.map((c) => (
              <button
                key={c}
                type="button"
                role="radio"
                aria-checked={newColor === c}
                aria-label={`Color ${c}`}
                className={cx('color-swatch', newColor === c && 'selected')}
                style={{ background: c }}
                onClick={() => setNewColor(c)}
              />
            ))}
          </div>
        </div>
        <button type="submit" className="btn btn-primary btn-sm label-create-btn" disabled={busy === 'create' || !newName.trim()}>
          <Plus size={15} /> {busy === 'create' ? 'Creating…' : 'Create'}
        </button>
      </form>

      {error && (
        <div className="field-error" role="alert" style={{ marginBottom: 10 }}>
          {error}
        </div>
      )}

      <div className="label-manage-list">
        {labels.length === 0 && <div className="muted small" style={{ padding: '18px 4px' }}>You have no labels yet. Create one above.</div>}
        {labels.map((l) => {
          const editing = editingId === l.id;
          const confirming = deleteId === l.id;
          return (
            <div key={l.id} className="label-manage-row">
              {editing ? (
                <div className="label-manage-edit">
                  <input
                    className="input input-sm"
                    value={editName}
                    maxLength={60}
                    aria-label="Label name"
                    onChange={(e) => setEditName(e.target.value)}
                  />
                  <div className="color-swatches" role="radiogroup" aria-label="Label color">
                    {LABEL_COLORS.map((c) => (
                      <button
                        key={c}
                        type="button"
                        role="radio"
                        aria-checked={editColor === c}
                        aria-label={`Color ${c}`}
                        className={cx('color-swatch', editColor === c && 'selected')}
                        style={{ background: c }}
                        onClick={() => setEditColor(c)}
                      />
                    ))}
                  </div>
                  <div className="row" style={{ justifyContent: 'flex-end' }}>
                    <button type="button" className="btn btn-ghost btn-sm" onClick={() => setEditingId(null)} disabled={!!busy}>
                      Cancel
                    </button>
                    <button type="button" className="btn btn-primary btn-sm" onClick={() => void saveEdit(l.id)} disabled={!!busy}>
                      {busy === `edit:${l.id}` ? 'Saving…' : 'Save'}
                    </button>
                  </div>
                </div>
              ) : confirming ? (
                <div className="label-manage-confirm">
                  <span>
                    Delete <strong>{l.name}</strong>? Conversations keep their messages and lose this label only.
                  </span>
                  <div className="row" style={{ justifyContent: 'flex-end' }}>
                    <button type="button" className="btn btn-ghost btn-sm" onClick={() => setDeleteId(null)} disabled={!!busy}>
                      Cancel
                    </button>
                    <button type="button" className="btn btn-danger btn-sm" onClick={() => void remove(l.id)} disabled={!!busy}>
                      {busy === `delete:${l.id}` ? 'Deleting…' : 'Delete label'}
                    </button>
                  </div>
                </div>
              ) : (
                <>
                  <span className="label-dot" style={{ background: l.color || '#5f6368' }} aria-hidden="true" />
                  <span className="label-manage-name">{l.name}</span>
                  <span className="label-manage-count">{typeof l.total_count === 'number' ? pluralize(l.total_count, 'message') : ''}</span>
                  <button type="button" className="icon-btn sm" onClick={() => startEdit(l)} aria-label={`Edit label ${l.name}`} title="Edit label">
                    <Pencil size={15} />
                  </button>
                  <button
                    type="button"
                    className="icon-btn sm danger"
                    onClick={() => {
                      setDeleteId(l.id);
                      setEditingId(null);
                    }}
                    aria-label={`Delete label ${l.name}`}
                    title="Delete label"
                  >
                    <Trash2 size={15} />
                  </button>
                </>
              )}
            </div>
          );
        })}
      </div>
    </Modal>
  );
}

// ---------------------------------------------------------------------------
// Confirm
// ---------------------------------------------------------------------------

export function ConfirmModal({
  open,
  onClose,
  title,
  message,
  confirmLabel = 'Confirm',
  danger = false,
  busy = false,
  onConfirm,
}: {
  open: boolean;
  onClose: () => void;
  title: string;
  message: string;
  confirmLabel?: string;
  danger?: boolean;
  busy?: boolean;
  onConfirm: () => Promise<void> | void;
}) {
  return (
    <Modal
      open={open}
      onClose={busy ? () => {} : onClose}
      title={title}
      size="sm"
      footer={
        <>
          <button type="button" className="btn btn-ghost" onClick={onClose} disabled={busy}>
            Cancel
          </button>
          <button type="button" className={cx('btn', danger ? 'btn-danger' : 'btn-primary')} onClick={() => void onConfirm()} disabled={busy}>
            {busy ? 'Working…' : confirmLabel}
          </button>
        </>
      }
    >
      <p style={{ color: 'var(--text-2)', lineHeight: 1.55 }}>{message}</p>
    </Modal>
  );
}

// ---------------------------------------------------------------------------
// Help
// ---------------------------------------------------------------------------

export function HelpModal({ open, onClose }: { open: boolean; onClose: () => void }) {
  return (
    <Modal
      open={open}
      onClose={onClose}
      title="AeroMail help"
      subtitle="Search operators, keyboard shortcuts, and quick tips"
      size="lg"
      footer={
        <button type="button" className="btn btn-primary" onClick={onClose}>
          Close
        </button>
      }
    >
      <div className="mail-help">
        <section>
          <h3>
            <Search size={17} aria-hidden="true" /> Search operators
          </h3>
          <div className="mail-help-grid">
            <code>from:maya</code><span>Messages from a sender</span>
            <code>to:liam@northstar.io</code><span>Messages sent to someone</span>
            <code>subject:launch</code><span>Words in the subject line</span>
            <code>&quot;exact phrase&quot;</code><span>Match an exact phrase</span>
            <code>has:attachment</code><span>Messages with attachments</span>
            <code>filename:pdf</code><span>Attachment filename contains text</span>
            <code>is:unread</code><span>Unread messages (also is:read, is:starred, is:important)</span>
            <code>label:work</code><span>Messages with a label</span>
            <code>in:inbox</code><span>Limit to inbox, sent, spam, trash, archive, or drafts</span>
            <code>after:2026-12-01</code><span>Messages on or after a date (also before:)</span>
            <code>larger:2M</code><span>Messages larger than a size (also smaller:)</span>
            <code>-word</code><span>Exclude a word from results</span>
          </div>
        </section>
        <section>
          <h3>
            <Keyboard size={17} aria-hidden="true" /> Keyboard shortcuts
          </h3>
          <div className="mail-help-grid shortcuts">
            <span><kbd>c</kbd></span><span>Compose a new message</span>
            <span><kbd>/</kbd></span><span>Focus the search bar</span>
            <span><kbd>j</kbd> / <kbd>k</kbd></span><span>Move down or up between conversations</span>
            <span><kbd>Enter</kbd> / <kbd>o</kbd></span><span>Open the highlighted conversation</span>
            <span><kbd>e</kbd></span><span>Archive the highlighted conversation</span>
            <span><kbd>s</kbd></span><span>Star or unstar the highlighted conversation</span>
            <span><kbd>x</kbd></span><span>Select or clear the highlighted conversation</span>
            <span><kbd>#</kbd></span><span>Move the highlighted conversation to Trash</span>
            <span><kbd>Esc</kbd></span><span>Close menus and dialogs</span>
          </div>
        </section>
        <section>
          <h3>Quick tips</h3>
          <ul className="mail-help-tips">
            <li>Click the clock icon on a message to snooze it. It returns to your inbox at the chosen time.</li>
            <li>Right-click any conversation for quick actions such as labels, move, and snooze.</li>
            <li>Minimize the compose window to keep working in your inbox. Your draft is saved automatically.</li>
            <li>Inline images and attachments are scanned when malware scanning is configured by your administrator.</li>
            <li>Your mailbox is private. Administrators cannot read message content unless a Super Administrator records an audited reason.</li>
          </ul>
        </section>
      </div>
    </Modal>
  );
}

export { X as CloseIcon };
