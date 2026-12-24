import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import {
  AlertTriangle,
  CalendarDays,
  CalendarPlus,
  Check,
  ChevronLeft,
  ChevronRight,
  Clock,
  FileDown,
  FileUp,
  FolderOpen,
  ListTodo,
  MapPin,
  Pencil,
  Pin,
  PinOff,
  Plus,
  RefreshCw,
  Search,
  StickyNote,
  Trash2,
  UserPlus,
  Users,
  X,
} from 'lucide-react';
import { api, qs } from '../lib/api';
import { useToast } from '../lib/toast';
import Modal from './Modal';
import Avatar from './Avatar';
import Spinner from './Spinner';
import { cx, formatListDate, formatRelative, formatTime } from '../lib/format';
import {
  RIGHT_APP_META,
  type CalendarEvent,
  type Contact,
  type ContactGroup,
  type NoteItem,
  type RightApp,
  type TaskItem,
} from '../../shared/types';
import '../styles/sideapps.css';

type ToastApi = ReturnType<typeof useToast>;

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function errorMessage(err: unknown, fallback = 'Something went wrong. Please try again.'): string {
  return err instanceof Error && err.message ? err.message : fallback;
}

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

function startOfDay(d: Date): Date {
  return new Date(d.getFullYear(), d.getMonth(), d.getDate());
}

function dateKey(d: Date): string {
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

function parseDateKey(key: string): Date {
  const [y, m, d] = key.split('-').map(Number);
  return new Date(y, (m || 1) - 1, d || 1);
}

function timeInputValue(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '09:00';
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

// ---------------------------------------------------------------------------
// Panel primitives
// ---------------------------------------------------------------------------

function PanelLoading({ label }: { label: string }) {
  return (
    <div className="sideapps-state">
      <Spinner size={26} />
      <p>{label}</p>
    </div>
  );
}

function PanelError({ message, onRetry }: { message: string; onRetry: () => void }) {
  return (
    <div className="sideapps-state sideapps-state-error">
      <span className="sideapps-state-icon sideapps-state-icon-error">
        <AlertTriangle size={24} />
      </span>
      <strong>Something went wrong</strong>
      <p>{message}</p>
      <button type="button" className="btn btn-secondary btn-sm" onClick={onRetry}>
        <RefreshCw size={15} /> Try again
      </button>
    </div>
  );
}

function PanelEmpty({
  icon: Icon,
  title,
  text,
  actionLabel,
  onAction,
}: {
  icon: typeof CalendarDays;
  title: string;
  text: string;
  actionLabel?: string;
  onAction?: () => void;
}) {
  return (
    <div className="sideapps-state sideapps-empty">
      <span className="sideapps-state-icon">
        <Icon size={26} />
      </span>
      <strong>{title}</strong>
      <p>{text}</p>
      {actionLabel && onAction && (
        <button type="button" className="btn btn-primary btn-sm" onClick={onAction}>
          <Plus size={15} /> {actionLabel}
        </button>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Calendar
// ---------------------------------------------------------------------------

const EVENT_COLORS = ['#1a73e8', '#188038', '#d93025', '#e37400', '#a142f4', '#00acc1'];
const WEEKDAYS = ['S', 'M', 'T', 'W', 'T', 'F', 'S'];

interface EventFormState {
  title: string;
  date: string;
  start: string;
  end: string;
  allDay: boolean;
  location: string;
  description: string;
  color: string;
}

function CalendarPanel({ toast }: { toast: ToastApi }) {
  const today = useMemo(() => startOfDay(new Date()), []);
  const [viewMonth, setViewMonth] = useState(() => new Date(today.getFullYear(), today.getMonth(), 1));
  const [selectedKey, setSelectedKey] = useState(() => dateKey(today));
  const [events, setEvents] = useState<CalendarEvent[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [modalOpen, setModalOpen] = useState(false);
  const [editing, setEditing] = useState<CalendarEvent | null>(null);
  const [form, setForm] = useState<EventFormState>({
    title: '',
    date: dateKey(today),
    start: '09:00',
    end: '10:00',
    allDay: false,
    location: '',
    description: '',
    color: EVENT_COLORS[0],
  });
  const [saving, setSaving] = useState(false);
  const [deleting, setDeleting] = useState(false);

  const load = useCallback(
    async (silent = false) => {
      if (!silent) {
        setLoading(true);
        setError('');
      }
      try {
        const res = await api<{ events: CalendarEvent[] }>('/api/apps/events');
        setEvents(res.events || []);
        setError('');
      } catch (err) {
        if (silent) toast.error(errorMessage(err, 'Could not refresh events.'));
        else setError(errorMessage(err, 'Could not load your calendar.'));
      } finally {
        if (!silent) setLoading(false);
      }
    },
    [toast],
  );

  useEffect(() => {
    void load();
  }, [load]);

  const eventsByDay = useMemo(() => {
    const map = new Map<string, CalendarEvent[]>();
    for (const ev of events) {
      const d = new Date(ev.start_at);
      if (Number.isNaN(d.getTime())) continue;
      const key = dateKey(d);
      const list = map.get(key) || [];
      list.push(ev);
      map.set(key, list);
    }
    for (const list of map.values()) list.sort((a, b) => a.start_at.localeCompare(b.start_at));
    return map;
  }, [events]);

  const cells = useMemo(() => {
    const first = new Date(viewMonth.getFullYear(), viewMonth.getMonth(), 1);
    const gridStart = startOfDay(first);
    gridStart.setDate(gridStart.getDate() - gridStart.getDay());
    const out: Date[] = [];
    for (let i = 0; i < 42; i += 1) {
      const d = new Date(gridStart);
      d.setDate(gridStart.getDate() + i);
      out.push(d);
    }
    return out;
  }, [viewMonth]);

  const selectedEvents = eventsByDay.get(selectedKey) || [];
  const selectedDate = parseDateKey(selectedKey);
  const monthLabel = new Intl.DateTimeFormat('en-US', { month: 'long', year: 'numeric' }).format(viewMonth);
  const selectedLabel = new Intl.DateTimeFormat('en-US', { weekday: 'long', month: 'long', day: 'numeric' }).format(selectedDate);

  function goMonth(delta: number) {
    setViewMonth((m) => new Date(m.getFullYear(), m.getMonth() + delta, 1));
  }

  function goToday() {
    setViewMonth(new Date(today.getFullYear(), today.getMonth(), 1));
    setSelectedKey(dateKey(today));
  }

  function selectDay(day: Date) {
    setSelectedKey(dateKey(day));
    if (day.getMonth() !== viewMonth.getMonth() || day.getFullYear() !== viewMonth.getFullYear()) {
      setViewMonth(new Date(day.getFullYear(), day.getMonth(), 1));
    }
  }

  function openNewEvent() {
    setEditing(null);
    setForm({
      title: '',
      date: selectedKey,
      start: '09:00',
      end: '10:00',
      allDay: false,
      location: '',
      description: '',
      color: EVENT_COLORS[0],
    });
    setModalOpen(true);
  }

  function openEditEvent(ev: CalendarEvent) {
    setEditing(ev);
    setForm({
      title: ev.title,
      date: dateKey(new Date(ev.start_at)),
      start: ev.all_day ? '09:00' : timeInputValue(ev.start_at),
      end: ev.all_day ? '10:00' : timeInputValue(ev.end_at),
      allDay: !!ev.all_day,
      location: ev.location || '',
      description: ev.description || '',
      color: ev.color || EVENT_COLORS[0],
    });
    setModalOpen(true);
  }

  async function saveEvent() {
    const title = form.title.trim();
    if (!title) {
      toast.error('Add a title for the event.');
      return;
    }
    if (!form.date) {
      toast.error('Choose a date for the event.');
      return;
    }
    const [y, m, d] = form.date.split('-').map(Number);
    if (!y || !m || !d) {
      toast.error('Choose a valid date.');
      return;
    }
    const [sh, sm] = form.start.split(':').map(Number);
    const [eh, em] = form.end.split(':').map(Number);
    const startDate = form.allDay ? new Date(y, m - 1, d, 0, 0, 0) : new Date(y, m - 1, d, sh || 0, sm || 0, 0);
    const endDate = form.allDay ? new Date(y, m - 1, d, 23, 59, 59) : new Date(y, m - 1, d, eh || 0, em || 0, 0);
    if (Number.isNaN(startDate.getTime()) || Number.isNaN(endDate.getTime())) {
      toast.error('Choose valid start and end times.');
      return;
    }
    if (endDate.getTime() <= startDate.getTime()) {
      toast.error('The end time must be after the start time.');
      return;
    }
    setSaving(true);
    try {
      const body = {
        title,
        description: form.description.trim(),
        start_at: startDate.toISOString(),
        end_at: endDate.toISOString(),
        all_day: form.allDay,
        location: form.location.trim(),
        color: form.color,
      };
      let event: CalendarEvent;
      if (editing) {
        const res = await api<{ event: CalendarEvent }>(`/api/apps/events/${editing.id}`, { method: 'PATCH', body });
        event = res.event;
        toast.success('Event updated.');
      } else {
        const res = await api<{ event: CalendarEvent }>('/api/apps/events', { method: 'POST', body });
        event = res.event;
        toast.success('Event added to your calendar.');
      }
      setEvents((prev) => {
        const next = editing ? prev.map((e) => (e.id === event.id ? event : e)) : [...prev, event];
        return next.sort((a, b) => a.start_at.localeCompare(b.start_at));
      });
      setSelectedKey(dateKey(startDate));
      setViewMonth(new Date(startDate.getFullYear(), startDate.getMonth(), 1));
      setModalOpen(false);
      setEditing(null);
    } catch (err) {
      toast.error(errorMessage(err));
    } finally {
      setSaving(false);
    }
  }

  async function deleteEvent() {
    if (!editing) return;
    setDeleting(true);
    try {
      await api(`/api/apps/events/${editing.id}`, { method: 'DELETE' });
      setEvents((prev) => prev.filter((e) => e.id !== editing.id));
      setModalOpen(false);
      setEditing(null);
      toast.success('Event deleted.');
    } catch (err) {
      toast.error(errorMessage(err));
    } finally {
      setDeleting(false);
    }
  }

  if (loading) return <PanelLoading label="Loading your calendar…" />;
  if (error) return <PanelError message={error} onRetry={() => load()} />;

  return (
    <div className="sideapps-calendar">
      <div className="sideapps-cal-toolbar">
        <div className="sideapps-cal-month">{monthLabel}</div>
        <div className="sideapps-cal-nav">
          <button type="button" className="btn btn-ghost btn-sm sideapps-today-btn" onClick={goToday}>
            Today
          </button>
          <button type="button" className="icon-btn sm" onClick={() => goMonth(-1)} aria-label="Previous month" title="Previous month">
            <ChevronLeft size={19} />
          </button>
          <button type="button" className="icon-btn sm" onClick={() => goMonth(1)} aria-label="Next month" title="Next month">
            <ChevronRight size={19} />
          </button>
        </div>
      </div>

      <div className="sideapps-cal-grid" role="grid" aria-label={`${monthLabel} calendar`}>
        {WEEKDAYS.map((w, i) => (
          <span key={`${w}-${i}`} className="sideapps-cal-weekday" role="columnheader" aria-label={['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'][i]}>
            {w}
          </span>
        ))}
        {cells.map((day) => {
          const key = dateKey(day);
          const inMonth = day.getMonth() === viewMonth.getMonth() && day.getFullYear() === viewMonth.getFullYear();
          const isToday = key === dateKey(today);
          const selected = key === selectedKey;
          const dayEvents = eventsByDay.get(key) || [];
          return (
            <button
              key={key}
              type="button"
              className={cx('sideapps-cal-day', !inMonth && 'is-outside', isToday && 'is-today', selected && 'is-selected')}
              aria-label={`${day.toDateString()}${dayEvents.length ? `, ${dayEvents.length} event${dayEvents.length > 1 ? 's' : ''}` : ''}`}
              aria-pressed={selected}
              onClick={() => selectDay(day)}
            >
              <span className="sideapps-cal-daynum">{day.getDate()}</span>
              <span className="sideapps-cal-dots" aria-hidden="true">
                {dayEvents.slice(0, 3).map((ev) => (
                  <i key={ev.id} style={{ background: ev.color || 'var(--accent)' }} />
                ))}
              </span>
            </button>
          );
        })}
      </div>

      <div className="sideapps-cal-agenda">
        <div className="sideapps-cal-agenda-head">
          <div>
            <strong>{selectedLabel}</strong>
            <small>{selectedEvents.length === 0 ? 'No events scheduled' : `${selectedEvents.length} event${selectedEvents.length > 1 ? 's' : ''}`}</small>
          </div>
          <button type="button" className="btn btn-primary btn-sm" onClick={openNewEvent}>
            <CalendarPlus size={15} /> Add
          </button>
        </div>

        {selectedEvents.length === 0 ? (
          <div className="sideapps-agenda-empty">
            <CalendarDays size={22} />
            <p>Nothing planned for this day.</p>
            <button type="button" className="btn btn-ghost btn-sm" onClick={openNewEvent}>
              <Plus size={14} /> Add an event
            </button>
          </div>
        ) : (
          <ul className="sideapps-event-list">
            {selectedEvents.map((ev) => (
              <li key={ev.id}>
                <button
                  type="button"
                  className="sideapps-event"
                  style={{ borderLeftColor: ev.color || 'var(--accent)' }}
                  onClick={() => openEditEvent(ev)}
                >
                  <span className="sideapps-event-time">
                    <Clock size={13} />
                    {ev.all_day ? 'All day' : `${formatTime(ev.start_at)} – ${formatTime(ev.end_at)}`}
                  </span>
                  <span className="sideapps-event-title">{ev.title}</span>
                  {ev.location && (
                    <span className="sideapps-event-loc">
                      <MapPin size={13} /> {ev.location}
                    </span>
                  )}
                </button>
              </li>
            ))}
          </ul>
        )}
      </div>

      <Modal
        open={modalOpen}
        onClose={() => {
          if (!saving && !deleting) {
            setModalOpen(false);
            setEditing(null);
          }
        }}
        title={editing ? 'Edit event' : 'New event'}
        subtitle={editing ? 'Update the details or remove this event.' : 'Add an event to your personal calendar.'}
        size="md"
        footer={
          <>
            {editing && (
              <button type="button" className="btn btn-danger-soft sideapps-footer-left" onClick={deleteEvent} disabled={deleting || saving}>
                {deleting ? <RefreshCw size={15} className="sideapps-spin" /> : <Trash2 size={15} />}
                {deleting ? 'Deleting…' : 'Delete'}
              </button>
            )}
            <button
              type="button"
              className="btn btn-ghost"
              onClick={() => {
                setModalOpen(false);
                setEditing(null);
              }}
              disabled={saving || deleting}
            >
              Cancel
            </button>
            <button type="button" className="btn btn-primary" onClick={saveEvent} disabled={saving || deleting}>
              {saving ? <RefreshCw size={16} className="sideapps-spin" /> : <Check size={16} />}
              {saving ? 'Saving…' : editing ? 'Save changes' : 'Add event'}
            </button>
          </>
        }
      >
        <div className="sideapps-form-stack">
          <div className="field">
            <label className="field-label" htmlFor="ev-title">
              Title
            </label>
            <input
              id="ev-title"
              className="input"
              placeholder="e.g. Team stand-up"
              value={form.title}
              maxLength={160}
              onChange={(e) => setForm({ ...form, title: e.target.value })}
            />
          </div>
          <div className="field">
            <label className="field-label" htmlFor="ev-date">
              Date
            </label>
            <input id="ev-date" type="date" className="input" value={form.date} onChange={(e) => setForm({ ...form, date: e.target.value })} />
          </div>
          <label className="sideapps-check-line">
            <span className="switch">
              <input
                type="checkbox"
                checked={form.allDay}
                onChange={(e) => setForm({ ...form, allDay: e.target.checked })}
                aria-label="All-day event"
              />
              <span className="switch-track" />
            </span>
            <span>All-day event</span>
          </label>
          {!form.allDay && (
            <div className="sideapps-time-grid">
              <div className="field">
                <label className="field-label" htmlFor="ev-start">
                  Starts
                </label>
                <input id="ev-start" type="time" className="input" value={form.start} onChange={(e) => setForm({ ...form, start: e.target.value })} />
              </div>
              <div className="field">
                <label className="field-label" htmlFor="ev-end">
                  Ends
                </label>
                <input id="ev-end" type="time" className="input" value={form.end} onChange={(e) => setForm({ ...form, end: e.target.value })} />
              </div>
            </div>
          )}
          <div className="field">
            <label className="field-label" htmlFor="ev-location">
              Location <span className="sideapps-optional">(optional)</span>
            </label>
            <input
              id="ev-location"
              className="input"
              placeholder="Room, address, or video link"
              value={form.location}
              onChange={(e) => setForm({ ...form, location: e.target.value })}
            />
          </div>
          <div className="field">
            <label className="field-label" htmlFor="ev-description">
              Description <span className="sideapps-optional">(optional)</span>
            </label>
            <textarea
              id="ev-description"
              className="textarea"
              rows={3}
              placeholder="Agenda, notes, or reminders"
              value={form.description}
              onChange={(e) => setForm({ ...form, description: e.target.value })}
            />
          </div>
          <div className="field">
            <span className="field-label">Colour</span>
            <div className="sideapps-color-row">
              {EVENT_COLORS.map((color) => (
                <button
                  key={color}
                  type="button"
                  className={cx('sideapps-color-dot', form.color === color && 'is-active')}
                  style={{ background: color }}
                  onClick={() => setForm({ ...form, color })}
                  aria-label={`Use colour ${color}`}
                  aria-pressed={form.color === color}
                >
                  {form.color === color && <Check size={15} color="#fff" />}
                </button>
              ))}
            </div>
          </div>
        </div>
      </Modal>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Contacts
// ---------------------------------------------------------------------------

const GROUP_COLORS = ['#1a73e8', '#188038', '#e37400', '#d93025', '#a142f4', '#00acc1', '#795548'];

interface ContactFormState {
  display_name: string;
  email: string;
  phone: string;
  company: string;
  job_title: string;
  notes: string;
  group_ids: string[];
}

const EMPTY_CONTACT_FORM: ContactFormState = {
  display_name: '',
  email: '',
  phone: '',
  company: '',
  job_title: '',
  notes: '',
  group_ids: [],
};

function ContactsPanel({ toast }: { toast: ToastApi }) {
  const [contacts, setContacts] = useState<Contact[]>([]);
  const [groups, setGroups] = useState<ContactGroup[]>([]);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState('');
  const [query, setQuery] = useState('');
  const [debouncedQuery, setDebouncedQuery] = useState('');
  const [groupFilter, setGroupFilter] = useState('');

  const [modalOpen, setModalOpen] = useState(false);
  const [editing, setEditing] = useState<Contact | null>(null);
  const [form, setForm] = useState<ContactFormState>({ ...EMPTY_CONTACT_FORM, group_ids: [] });
  const [saving, setSaving] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);

  const [groupModalOpen, setGroupModalOpen] = useState(false);
  const [newGroupName, setNewGroupName] = useState('');
  const [newGroupColor, setNewGroupColor] = useState(GROUP_COLORS[1]);
  const [groupBusy, setGroupBusy] = useState(false);
  const [deletingGroupId, setDeletingGroupId] = useState<string | null>(null);

  const [importing, setImporting] = useState(false);
  const [exporting, setExporting] = useState(false);
  const fileRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    const timer = window.setTimeout(() => setDebouncedQuery(query.trim()), 240);
    return () => window.clearTimeout(timer);
  }, [query]);

  const loadContacts = useCallback(
    async (silent = false) => {
      if (!silent) setLoading(true);
      else setRefreshing(true);
      try {
        const res = await api<{ contacts: Contact[]; groups: ContactGroup[] }>(
          `/api/contacts${qs({ q: debouncedQuery, group_id: groupFilter })}`,
        );
        setContacts(res.contacts || []);
        setGroups(res.groups || []);
        setError('');
      } catch (err) {
        if (silent) toast.error(errorMessage(err, 'Could not refresh contacts.'));
        else setError(errorMessage(err, 'Could not load your contacts.'));
      } finally {
        setLoading(false);
        setRefreshing(false);
      }
    },
    [debouncedQuery, groupFilter, toast],
  );

  useEffect(() => {
    void loadContacts();
  }, [loadContacts]);

  const grouped = useMemo(() => {
    const map = new Map<string, Contact[]>();
    for (const c of contacts) {
      const first = (c.display_name || c.email || '#').trim().charAt(0).toUpperCase();
      const letter = /[A-Z]/.test(first) ? first : '#';
      const list = map.get(letter) || [];
      list.push(c);
      map.set(letter, list);
    }
    for (const list of map.values()) {
      list.sort((a, b) => (a.display_name || '').localeCompare(b.display_name || '', undefined, { sensitivity: 'base' }));
    }
    return Array.from(map.entries()).sort(([a], [b]) => (a === '#' ? 1 : b === '#' ? -1 : a.localeCompare(b)));
  }, [contacts]);

  function openNewContact() {
    setEditing(null);
    setForm({ ...EMPTY_CONTACT_FORM, group_ids: [] });
    setConfirmDelete(false);
    setModalOpen(true);
  }

  function openEditContact(contact: Contact) {
    setEditing(contact);
    setForm({
      display_name: contact.display_name || '',
      email: contact.email || '',
      phone: contact.phone || '',
      company: contact.company || '',
      job_title: contact.job_title || '',
      notes: contact.notes || '',
      group_ids: [...(contact.group_ids || [])],
    });
    setConfirmDelete(false);
    setModalOpen(true);
  }

  function toggleFormGroup(id: string) {
    setForm((f) => ({ ...f, group_ids: f.group_ids.includes(id) ? f.group_ids.filter((x) => x !== id) : [...f.group_ids, id] }));
  }

  async function saveContact() {
    const display_name = form.display_name.trim();
    const email = form.email.trim().toLowerCase();
    if (!display_name) {
      toast.error('Enter the contact’s name.');
      return;
    }
    if (!EMAIL_RE.test(email)) {
      toast.error('Enter a valid email address.');
      return;
    }
    setSaving(true);
    try {
      const body = {
        display_name,
        email,
        phone: form.phone.trim(),
        company: form.company.trim(),
        job_title: form.job_title.trim(),
        notes: form.notes.trim(),
        group_ids: form.group_ids,
      };
      if (editing) {
        await api(`/api/contacts/${editing.id}`, { method: 'PATCH', body });
        toast.success('Contact updated.');
      } else {
        await api('/api/contacts', { method: 'POST', body });
        toast.success('Contact added.');
      }
      await loadContacts(true);
      setModalOpen(false);
      setEditing(null);
    } catch (err) {
      toast.error(errorMessage(err));
    } finally {
      setSaving(false);
    }
  }

  async function deleteContact() {
    if (!editing) return;
    setSaving(true);
    try {
      await api(`/api/contacts/${editing.id}`, { method: 'DELETE' });
      await loadContacts(true);
      setModalOpen(false);
      setEditing(null);
      toast.success('Contact deleted.');
    } catch (err) {
      toast.error(errorMessage(err));
    } finally {
      setSaving(false);
    }
  }

  async function createGroup() {
    const name = newGroupName.trim();
    if (!name) {
      toast.error('Enter a group name.');
      return;
    }
    setGroupBusy(true);
    try {
      const res = await api<{ group: ContactGroup }>('/api/contact-groups', { method: 'POST', body: { name, color: newGroupColor } });
      setGroups((prev) => [...prev, res.group].sort((a, b) => a.name.localeCompare(b.name)));
      setNewGroupName('');
      toast.success(`Group “${res.group.name}” created.`);
    } catch (err) {
      toast.error(errorMessage(err));
    } finally {
      setGroupBusy(false);
    }
  }

  async function deleteGroup(group: ContactGroup) {
    const ok = window.confirm(`Delete the group “${group.name}”? Contacts in it will not be deleted.`);
    if (!ok) return;
    setDeletingGroupId(group.id);
    try {
      await api(`/api/contact-groups/${group.id}`, { method: 'DELETE' });
      setGroups((prev) => prev.filter((g) => g.id !== group.id));
      if (groupFilter === group.id) setGroupFilter('');
      else await loadContacts(true);
      toast.success('Group deleted.');
    } catch (err) {
      toast.error(errorMessage(err));
    } finally {
      setDeletingGroupId(null);
    }
  }

  async function handleImportFile(file: File | undefined) {
    if (!file) return;
    if (file.size > 2 * 1024 * 1024) {
      toast.error('CSV files must be 2 MB or smaller.');
      if (fileRef.current) fileRef.current.value = '';
      return;
    }
    setImporting(true);
    try {
      const csv = await file.text();
      const res = await api<{ imported: number; skipped: number; errors: string[]; groups_created: number }>('/api/contacts/import', {
        method: 'POST',
        body: { csv },
      });
      toast.success(`Imported ${res.imported} contact${res.imported === 1 ? '' : 's'}${res.skipped ? `, skipped ${res.skipped}` : ''}.`);
      if (Array.isArray(res.errors) && res.errors.length > 0) {
        toast.info(res.errors[0]);
      }
      await loadContacts(true);
    } catch (err) {
      toast.error(errorMessage(err, 'Could not import contacts.'));
    } finally {
      setImporting(false);
      if (fileRef.current) fileRef.current.value = '';
    }
  }

  async function exportContacts() {
    setExporting(true);
    try {
      const res = await api<{ csv: string; filename: string; count: number }>('/api/contacts/export');
      const blob = new Blob(['\ufeff', res.csv || ''], { type: 'text/csv;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = res.filename || 'aeromail-contacts.csv';
      document.body.appendChild(a);
      a.click();
      a.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 1000);
      toast.success(`Exported ${res.count ?? 0} contacts.`);
    } catch (err) {
      toast.error(errorMessage(err, 'Could not export contacts.'));
    } finally {
      setExporting(false);
    }
  }

  return (
    <div className="sideapps-contacts">
      <div className="sideapps-contacts-tools">
        <div className="sideapps-search">
          <Search size={16} aria-hidden="true" />
          <input
            type="search"
            placeholder="Search contacts"
            aria-label="Search contacts"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
          {query && (
            <button type="button" className="icon-btn xs" onClick={() => setQuery('')} aria-label="Clear search">
              <X size={14} />
            </button>
          )}
        </div>
        <div className="sideapps-btn-row">
          <button type="button" className="btn btn-primary btn-sm" onClick={openNewContact}>
            <UserPlus size={15} /> Add contact
          </button>
          <button type="button" className="btn btn-secondary btn-sm" onClick={() => setGroupModalOpen(true)}>
            <FolderOpen size={15} /> Groups
          </button>
          <button type="button" className="btn btn-secondary btn-sm" onClick={() => fileRef.current?.click()} disabled={importing}>
            {importing ? <RefreshCw size={15} className="sideapps-spin" /> : <FileUp size={15} />}
            {importing ? 'Importing…' : 'Import'}
          </button>
          <button type="button" className="btn btn-secondary btn-sm" onClick={exportContacts} disabled={exporting}>
            {exporting ? <RefreshCw size={15} className="sideapps-spin" /> : <FileDown size={15} />}
            {exporting ? 'Exporting…' : 'Export'}
          </button>
          <input
            ref={fileRef}
            type="file"
            accept=".csv,text/csv"
            className="sr-only"
            aria-label="Import contacts from a CSV file"
            onChange={(e) => handleImportFile(e.target.files?.[0])}
          />
        </div>
        {groups.length > 0 && (
          <div className="sideapps-group-chips" role="group" aria-label="Filter contacts by group">
            <button type="button" className={cx('sideapps-chip', !groupFilter && 'is-active')} onClick={() => setGroupFilter('')}>
              All contacts
            </button>
            {groups.map((g) => (
              <button
                key={g.id}
                type="button"
                className={cx('sideapps-chip', groupFilter === g.id && 'is-active')}
                onClick={() => setGroupFilter(groupFilter === g.id ? '' : g.id)}
              >
                <span className="sideapps-chip-dot" style={{ background: g.color || 'var(--accent)' }} aria-hidden="true" />
                {g.name}
                {typeof g.member_count === 'number' && <span className="sideapps-chip-count">{g.member_count}</span>}
              </button>
            ))}
          </div>
        )}
      </div>

      <div className={cx('sideapps-contacts-body', refreshing && 'is-refreshing')}>
        {loading ? (
          <PanelLoading label="Loading contacts…" />
        ) : error ? (
          <PanelError message={error} onRetry={() => loadContacts()} />
        ) : contacts.length === 0 ? (
          <PanelEmpty
            icon={Users}
            title={debouncedQuery || groupFilter ? 'No contacts found' : 'No contacts yet'}
            text={
              debouncedQuery || groupFilter
                ? 'Try a different name, email address, or group.'
                : 'Add people you email often to fill in recipients faster and keep groups organized.'
            }
            actionLabel={debouncedQuery || groupFilter ? undefined : 'Add contact'}
            onAction={debouncedQuery || groupFilter ? undefined : openNewContact}
          />
        ) : (
          <div className="sideapps-contact-groups">
            {grouped.map(([letter, list]) => (
              <section key={letter} className="sideapps-letter-group" aria-label={`Contacts starting with ${letter}`}>
                <div className="sideapps-letter">{letter}</div>
                <ul className="sideapps-contact-list">
                  {list.map((contact) => (
                    <li key={contact.id}>
                      <div className="sideapps-contact-row">
                        <button type="button" className="sideapps-contact-main-btn" onClick={() => openEditContact(contact)}>
                          <Avatar name={contact.display_name} email={contact.email} size={36} />
                          <span className="sideapps-contact-main">
                            <strong>{contact.display_name}</strong>
                            <small>{contact.email}</small>
                            {(contact.job_title || contact.company) && (
                              <small className="sideapps-contact-company">
                                {[contact.job_title, contact.company].filter(Boolean).join(' · ')}
                              </small>
                            )}
                          </span>
                        </button>
                        {contact.groups && contact.groups.length > 0 && (
                          <span className="sideapps-contact-group-dots" title={contact.groups.map((g) => g.name).join(', ')}>
                            {contact.groups.slice(0, 3).map((g) => (
                              <i key={g.id} style={{ background: g.color || 'var(--accent)' }} />
                            ))}
                          </span>
                        )}
                        <button
                          type="button"
                          className="icon-btn xs sideapps-contact-edit"
                          onClick={() => openEditContact(contact)}
                          aria-label={`Edit ${contact.display_name}`}
                          title="Edit contact"
                        >
                          <Pencil size={14} />
                        </button>
                      </div>
                    </li>
                  ))}
                </ul>
              </section>
            ))}
          </div>
        )}
      </div>

      <Modal
        open={modalOpen}
        onClose={() => {
          if (!saving) {
            setModalOpen(false);
            setEditing(null);
            setConfirmDelete(false);
          }
        }}
        title={editing ? 'Edit contact' : 'New contact'}
        subtitle={editing ? 'Update contact details or group membership.' : 'Add someone to your personal address book.'}
        size="md"
        footer={
          confirmDelete ? (
            <>
              <span className="sideapps-confirm-text">Delete this contact?</span>
              <button type="button" className="btn btn-ghost" onClick={() => setConfirmDelete(false)} disabled={saving}>
                Keep contact
              </button>
              <button type="button" className="btn btn-danger" onClick={deleteContact} disabled={saving}>
                {saving ? 'Deleting…' : 'Delete contact'}
              </button>
            </>
          ) : (
            <>
              {editing && (
                <button type="button" className="btn btn-danger-soft sideapps-footer-left" onClick={() => setConfirmDelete(true)} disabled={saving}>
                  <Trash2 size={15} /> Delete
                </button>
              )}
              <button
                type="button"
                className="btn btn-ghost"
                onClick={() => {
                  setModalOpen(false);
                  setEditing(null);
                }}
                disabled={saving}
              >
                Cancel
              </button>
              <button type="button" className="btn btn-primary" onClick={saveContact} disabled={saving}>
                {saving ? <RefreshCw size={16} className="sideapps-spin" /> : <Check size={16} />}
                {saving ? 'Saving…' : editing ? 'Save contact' : 'Add contact'}
              </button>
            </>
          )
        }
      >
        <div className="sideapps-form-stack">
          <div className="sideapps-two-col">
            <div className="field">
              <label className="field-label" htmlFor="contact-name">
                Display name
              </label>
              <input
                id="contact-name"
                className="input"
                placeholder="Full name"
                value={form.display_name}
                maxLength={120}
                onChange={(e) => setForm({ ...form, display_name: e.target.value })}
              />
            </div>
            <div className="field">
              <label className="field-label" htmlFor="contact-email">
                Email
              </label>
              <input
                id="contact-email"
                type="email"
                className="input"
                placeholder="name@example.com"
                value={form.email}
                onChange={(e) => setForm({ ...form, email: e.target.value })}
              />
            </div>
            <div className="field">
              <label className="field-label" htmlFor="contact-company">
                Company <span className="sideapps-optional">(optional)</span>
              </label>
              <input
                id="contact-company"
                className="input"
                value={form.company}
                onChange={(e) => setForm({ ...form, company: e.target.value })}
              />
            </div>
            <div className="field">
              <label className="field-label" htmlFor="contact-title">
                Job title <span className="sideapps-optional">(optional)</span>
              </label>
              <input
                id="contact-title"
                className="input"
                value={form.job_title}
                onChange={(e) => setForm({ ...form, job_title: e.target.value })}
              />
            </div>
            <div className="field sideapps-span-2">
              <label className="field-label" htmlFor="contact-phone">
                Phone <span className="sideapps-optional">(optional)</span>
              </label>
              <input
                id="contact-phone"
                type="tel"
                className="input"
                value={form.phone}
                onChange={(e) => setForm({ ...form, phone: e.target.value })}
              />
            </div>
          </div>
          <div className="field">
            <label className="field-label" htmlFor="contact-notes">
              Notes <span className="sideapps-optional">(optional)</span>
            </label>
            <textarea
              id="contact-notes"
              className="textarea"
              rows={3}
              placeholder="Anything helpful to remember about this person"
              value={form.notes}
              onChange={(e) => setForm({ ...form, notes: e.target.value })}
            />
          </div>
          <div className="field">
            <span className="field-label">Groups</span>
            {groups.length === 0 ? (
              <p className="field-hint">No groups yet. Use the Groups button to create one.</p>
            ) : (
              <div className="sideapps-group-picks">
                {groups.map((g) => {
                  const checked = form.group_ids.includes(g.id);
                  return (
                    <label key={g.id} className={cx('sideapps-group-pick', checked && 'is-checked')}>
                      <input type="checkbox" className="checkbox" checked={checked} onChange={() => toggleFormGroup(g.id)} />
                      <span className="sideapps-chip-dot" style={{ background: g.color || 'var(--accent)' }} aria-hidden="true" />
                      <span>{g.name}</span>
                    </label>
                  );
                })}
              </div>
            )}
          </div>
        </div>
      </Modal>

      <Modal
        open={groupModalOpen}
        onClose={() => {
          if (!groupBusy) setGroupModalOpen(false);
        }}
        title="Contact groups"
        subtitle="Group contacts to filter your address book and organize mail."
        size="sm"
        footer={
          <button type="button" className="btn btn-secondary" onClick={() => setGroupModalOpen(false)}>
            Done
          </button>
        }
      >
        <div className="sideapps-form-stack">
          <div className="sideapps-group-create">
            <div className="field grow">
              <label className="field-label" htmlFor="new-group-name">
                New group name
              </label>
              <input
                id="new-group-name"
                className="input"
                placeholder="e.g. Clients, Family"
                value={newGroupName}
                maxLength={60}
                onChange={(e) => setNewGroupName(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    void createGroup();
                  }
                }}
              />
            </div>
            <div className="field">
              <span className="field-label">Colour</span>
              <div className="sideapps-color-row sideapps-color-row-sm">
                {GROUP_COLORS.map((color) => (
                  <button
                    key={color}
                    type="button"
                    className={cx('sideapps-color-dot sideapps-color-dot-sm', newGroupColor === color && 'is-active')}
                    style={{ background: color }}
                    onClick={() => setNewGroupColor(color)}
                    aria-label={`Use colour ${color}`}
                    aria-pressed={newGroupColor === color}
                  >
                    {newGroupColor === color && <Check size={12} color="#fff" />}
                  </button>
                ))}
              </div>
            </div>
          </div>
          <button type="button" className="btn btn-primary btn-block" onClick={createGroup} disabled={groupBusy || !newGroupName.trim()}>
            {groupBusy ? <RefreshCw size={15} className="sideapps-spin" /> : <Plus size={16} />}
            {groupBusy ? 'Creating…' : 'Create group'}
          </button>
          <hr className="divider" />
          {groups.length === 0 ? (
            <p className="field-hint">You have no groups yet. Create one above.</p>
          ) : (
            <ul className="sideapps-group-manage-list">
              {groups.map((g) => (
                <li key={g.id} className="sideapps-group-manage-item">
                  <span className="sideapps-chip-dot" style={{ background: g.color || 'var(--accent)' }} aria-hidden="true" />
                  <span className="grow">
                    <strong>{g.name}</strong>
                    <small>{g.member_count ?? 0} contact{(g.member_count ?? 0) === 1 ? '' : 's'}</small>
                  </span>
                  <button
                    type="button"
                    className="icon-btn sm danger"
                    onClick={() => deleteGroup(g)}
                    disabled={deletingGroupId === g.id}
                    aria-label={`Delete group ${g.name}`}
                    title="Delete group"
                  >
                    <Trash2 size={16} />
                  </button>
                </li>
              ))}
            </ul>
          )}
          <p className="field-hint">
            CSV import accepts columns: Display Name, Email, Phone, Company, Job Title, Notes, Groups (separate multiple groups with semicolons).
          </p>
        </div>
      </Modal>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Tasks
// ---------------------------------------------------------------------------

function dueLabel(dueAt: string | null): { text: string; tone: 'overdue' | 'today' | 'normal' } {
  if (!dueAt) return { text: '', tone: 'normal' };
  const d = new Date(dueAt);
  if (Number.isNaN(d.getTime())) return { text: '', tone: 'normal' };
  const today = startOfDay(new Date());
  const tomorrow = new Date(today);
  tomorrow.setDate(tomorrow.getDate() + 1);
  const tomorrow2 = new Date(today);
  tomorrow2.setDate(tomorrow2.getDate() + 2);
  const key = dateKey(d);
  if (key === dateKey(today)) return { text: 'Today', tone: 'today' };
  if (key === dateKey(tomorrow)) return { text: 'Tomorrow', tone: 'normal' };
  if (d.getTime() < today.getTime()) return { text: `Overdue · ${formatListDate(dueAt)}`, tone: 'overdue' };
  // Small heads-up when the task is due soon.
  return { text: formatListDate(dueAt), tone: 'normal' };
}

function sortPendingTasks(list: TaskItem[]): TaskItem[] {
  return [...list].sort((a, b) => {
    if (a.due_at && b.due_at) return a.due_at.localeCompare(b.due_at);
    if (a.due_at) return -1;
    if (b.due_at) return 1;
    return (b.created_at || '').localeCompare(a.created_at || '');
  });
}

function TasksPanel({ toast }: { toast: ToastApi }) {
  const [tasks, setTasks] = useState<TaskItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [title, setTitle] = useState('');
  const [dueDate, setDueDate] = useState('');
  const [adding, setAdding] = useState(false);

  const load = useCallback(
    async (silent = false) => {
      if (!silent) {
        setLoading(true);
        setError('');
      }
      try {
        const res = await api<{ tasks: TaskItem[] }>('/api/apps/tasks');
        setTasks(res.tasks || []);
        setError('');
      } catch (err) {
        if (silent) toast.error(errorMessage(err, 'Could not refresh tasks.'));
        else setError(errorMessage(err, 'Could not load your tasks.'));
      } finally {
        if (!silent) setLoading(false);
      }
    },
    [toast],
  );

  useEffect(() => {
    void load();
  }, [load]);

  const pending = useMemo(() => sortPendingTasks(tasks.filter((t) => !t.completed)), [tasks]);
  const completed = useMemo(
    () => [...tasks.filter((t) => t.completed)].sort((a, b) => (b.updated_at || '').localeCompare(a.updated_at || '')),
    [tasks],
  );

  async function addTask(e: FormEvent) {
    e.preventDefault();
    const value = title.trim();
    if (!value) {
      toast.error('Enter a task title.');
      return;
    }
    setAdding(true);
    try {
      const due_at = dueDate ? new Date(`${dueDate}T12:00:00`).toISOString() : null;
      const res = await api<{ task: TaskItem }>('/api/apps/tasks', { method: 'POST', body: { title: value, due_at: due_at } });
      setTasks((prev) => [res.task, ...prev]);
      setTitle('');
      setDueDate('');
    } catch (err) {
      toast.error(errorMessage(err));
    } finally {
      setAdding(false);
    }
  }

  async function toggleTask(task: TaskItem) {
    const next = !task.completed;
    setTasks((prev) => prev.map((t) => (t.id === task.id ? { ...t, completed: next, updated_at: new Date().toISOString() } : t)));
    try {
      await api(`/api/apps/tasks/${task.id}`, { method: 'PATCH', body: { completed: next } });
    } catch (err) {
      setTasks((prev) => prev.map((t) => (t.id === task.id ? { ...t, completed: !next } : t)));
      toast.error(errorMessage(err, 'Could not update the task.'));
    }
  }

  async function deleteTask(task: TaskItem) {
    const previous = tasks;
    setTasks((prev) => prev.filter((t) => t.id !== task.id));
    try {
      await api(`/api/apps/tasks/${task.id}`, { method: 'DELETE' });
    } catch (err) {
      setTasks(previous);
      toast.error(errorMessage(err, 'Could not delete the task.'));
    }
  }

  if (loading) return <PanelLoading label="Loading your tasks…" />;
  if (error) return <PanelError message={error} onRetry={() => load()} />;

  return (
    <div className="sideapps-tasks">
      <form className="sideapps-task-form" onSubmit={addTask}>
        <div className="sideapps-task-input-row">
          <input
            className="input"
            placeholder="Add a task…"
            aria-label="New task title"
            value={title}
            maxLength={200}
            onChange={(e) => setTitle(e.target.value)}
          />
          <button type="submit" className="btn btn-primary btn-icon" disabled={adding || !title.trim()} aria-label="Add task" title="Add task">
            {adding ? <RefreshCw size={16} className="sideapps-spin" /> : <Plus size={18} />}
          </button>
        </div>
        <div className="sideapps-task-due-row">
          <label htmlFor="task-due">
            <Clock size={14} /> Due date (optional)
          </label>
          <input id="task-due" type="date" className="input input-sm" value={dueDate} onChange={(e) => setDueDate(e.target.value)} />
        </div>
      </form>

      <div className="sideapps-task-scroll">
        {tasks.length === 0 ? (
          <div className="sideapps-state sideapps-empty">
            <span className="sideapps-state-icon">
              <ListTodo size={26} />
            </span>
            <strong>No tasks yet</strong>
            <p>Add a small to-do above and it will stay here until you check it off.</p>
          </div>
        ) : (
          <>
            {pending.length === 0 ? (
              <div className="sideapps-all-done">
                <span className="sideapps-all-done-icon">
                  <Check size={20} />
                </span>
                <div>
                  <strong>All caught up</strong>
                  <p>You have finished every task. Add a new one whenever you need it.</p>
                </div>
              </div>
            ) : (
              <ul className="sideapps-task-list">
                {pending.map((task) => {
                  const due = dueLabel(task.due_at);
                  return (
                    <li key={task.id} className="sideapps-task">
                      <button
                        type="button"
                        className="sideapps-task-check"
                        onClick={() => toggleTask(task)}
                        aria-label={`Mark “${task.title}” as complete`}
                        aria-pressed={false}
                      >
                        <span className="sideapps-check-ring" aria-hidden="true" />
                      </button>
                      <div className="sideapps-task-main">
                        <div className="sideapps-task-title">{task.title}</div>
                        {task.due_at && due.text && (
                          <span className={cx('sideapps-task-due', due.tone === 'overdue' && 'is-overdue', due.tone === 'today' && 'is-today')}>
                            <Clock size={12} /> {due.text}
                          </span>
                        )}
                      </div>
                      <button
                        type="button"
                        className="icon-btn xs danger sideapps-task-delete"
                        onClick={() => deleteTask(task)}
                        aria-label={`Delete task “${task.title}”`}
                        title="Delete task"
                      >
                        <Trash2 size={15} />
                      </button>
                    </li>
                  );
                })}
              </ul>
            )}

            {completed.length > 0 && (
              <section className="sideapps-completed-section" aria-label="Completed tasks">
                <h3 className="sideapps-section-label">
                  Completed <span>{completed.length}</span>
                </h3>
                <ul className="sideapps-task-list">
                  {completed.map((task) => (
                    <li key={task.id} className="sideapps-task is-done">
                      <button
                        type="button"
                        className="sideapps-task-check is-checked"
                        onClick={() => toggleTask(task)}
                        aria-label={`Mark “${task.title}” as active`}
                        aria-pressed={true}
                      >
                        <Check size={14} />
                      </button>
                      <div className="sideapps-task-main">
                        <div className="sideapps-task-title">{task.title}</div>
                        <span className="sideapps-task-due sideapps-task-done-note">Completed {formatRelative(task.updated_at)}</span>
                      </div>
                      <button
                        type="button"
                        className="icon-btn xs danger sideapps-task-delete"
                        onClick={() => deleteTask(task)}
                        aria-label={`Delete task “${task.title}”`}
                        title="Delete task"
                      >
                        <Trash2 size={15} />
                      </button>
                    </li>
                  ))}
                </ul>
              </section>
            )}
          </>
        )}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Notes
// ---------------------------------------------------------------------------

const NOTE_COLORS = ['#fff8c5', '#e6f4ea', '#e8f0fe', '#fce8e6', '#f3e8fd', '#fef7e0', '#e0f2f1'];

interface NoteFormState {
  title: string;
  content: string;
  color: string;
  pinned: boolean;
}

function sortNotes(list: NoteItem[]): NoteItem[] {
  return [...list].sort((a, b) => {
    const pinDiff = Number(!!b.pinned) - Number(!!a.pinned);
    if (pinDiff !== 0) return pinDiff;
    return (b.updated_at || '').localeCompare(a.updated_at || '');
  });
}

function NotesPanel({ toast }: { toast: ToastApi }) {
  const [notes, setNotes] = useState<NoteItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [modalOpen, setModalOpen] = useState(false);
  const [editing, setEditing] = useState<NoteItem | null>(null);
  const [form, setForm] = useState<NoteFormState>({ title: '', content: '', color: NOTE_COLORS[0], pinned: false });
  const [saving, setSaving] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);

  const load = useCallback(
    async (silent = false) => {
      if (!silent) {
        setLoading(true);
        setError('');
      }
      try {
        const res = await api<{ notes: NoteItem[] }>('/api/apps/notes');
        setNotes(sortNotes(res.notes || []));
        setError('');
      } catch (err) {
        if (silent) toast.error(errorMessage(err, 'Could not refresh notes.'));
        else setError(errorMessage(err, 'Could not load your notes.'));
      } finally {
        if (!silent) setLoading(false);
      }
    },
    [toast],
  );

  useEffect(() => {
    void load();
  }, [load]);

  function openNewNote() {
    setEditing(null);
    setForm({ title: '', content: '', color: NOTE_COLORS[0], pinned: false });
    setConfirmDelete(false);
    setModalOpen(true);
  }

  function openEditNote(note: NoteItem) {
    setEditing(note);
    setForm({ title: note.title || '', content: note.content || '', color: note.color || NOTE_COLORS[0], pinned: !!note.pinned });
    setConfirmDelete(false);
    setModalOpen(true);
  }

  async function saveNote() {
    const title = form.title.trim();
    const content = form.content.trim();
    if (!title && !content) {
      toast.error('Add a title or some content to the note.');
      return;
    }
    setSaving(true);
    try {
      const body = { title, content, color: form.color, pinned: form.pinned };
      let note: NoteItem | undefined;
      if (editing) {
        const res = await api<{ note?: NoteItem }>(`/api/apps/notes/${editing.id}`, { method: 'PATCH', body });
        note = res.note;
        if (!note) {
          note = { ...editing, ...body, updated_at: new Date().toISOString() };
        }
        toast.success('Note updated.');
      } else {
        const res = await api<{ note?: NoteItem }>('/api/apps/notes', { method: 'POST', body });
        note = res.note;
        if (!note) {
          note = {
            id: `temp-${Date.now()}`,
            ...body,
            created_at: new Date().toISOString(),
            updated_at: new Date().toISOString(),
          };
        }
        toast.success('Note added.');
      }
      setNotes((prev) => sortNotes(editing ? prev.map((n) => (n.id === note!.id ? note! : n)) : [note!, ...prev]));
      setModalOpen(false);
      setEditing(null);
    } catch (err) {
      toast.error(errorMessage(err));
    } finally {
      setSaving(false);
    }
  }

  async function togglePin(note: NoteItem) {
    const next = !note.pinned;
    setNotes((prev) => sortNotes(prev.map((n) => (n.id === note.id ? { ...n, pinned: next } : n))));
    try {
      const res = await api<{ note?: NoteItem }>(`/api/apps/notes/${note.id}`, { method: 'PATCH', body: { pinned: next } });
      if (res?.note) {
        const saved = res.note;
        setNotes((prev) => sortNotes(prev.map((n) => (n.id === saved.id ? saved : n))));
      }
    } catch (err) {
      setNotes((prev) => sortNotes(prev.map((n) => (n.id === note.id ? { ...n, pinned: note.pinned } : n))));
      toast.error(errorMessage(err, 'Could not update the note.'));
    }
  }

  async function deleteNote() {
    if (!editing) return;
    setSaving(true);
    try {
      await api(`/api/apps/notes/${editing.id}`, { method: 'DELETE' });
      setNotes((prev) => prev.filter((n) => n.id !== editing.id));
      setModalOpen(false);
      setEditing(null);
      toast.success('Note deleted.');
    } catch (err) {
      toast.error(errorMessage(err));
    } finally {
      setSaving(false);
    }
  }

  if (loading) return <PanelLoading label="Loading your notes…" />;
  if (error) return <PanelError message={error} onRetry={() => load()} />;

  return (
    <div className="sideapps-notes">
      <div className="sideapps-notes-toolbar">
        <span className="sideapps-notes-count">{notes.length === 0 ? 'Your private notes' : `${notes.length} note${notes.length === 1 ? '' : 's'}`}</span>
        <button type="button" className="btn btn-primary btn-sm" onClick={openNewNote}>
          <Plus size={15} /> New note
        </button>
      </div>

      {notes.length === 0 ? (
        <PanelEmpty
          icon={StickyNote}
          title="No notes yet"
          text="Keep quick thoughts, reminders, and snippets in one private place. Notes are visible only to you."
          actionLabel="Write a note"
          onAction={openNewNote}
        />
      ) : (
        <div className="sideapps-notes-scroll">
          <div className="sideapps-notes-grid">
            {notes.map((note) => (
              <div key={note.id} className="sideapps-note" style={{ background: note.color || NOTE_COLORS[0] }}>
                <button type="button" className="sideapps-note-main" onClick={() => openEditNote(note)} aria-label={`Edit note ${note.title || 'Untitled note'}`}>
                  <strong className="sideapps-note-title">{note.title || 'Untitled note'}</strong>
                  {note.content && <span className="sideapps-note-content">{note.content}</span>}
                  <span className="sideapps-note-meta">
                    {formatRelative(note.updated_at)}
                    {note.pinned && <Pin size={11} />}
                  </span>
                </button>
                <button
                  type="button"
                  className={cx('sideapps-note-pin', note.pinned && 'is-pinned')}
                  onClick={() => togglePin(note)}
                  aria-label={note.pinned ? 'Unpin note' : 'Pin note'}
                  title={note.pinned ? 'Unpin note' : 'Pin note'}
                >
                  {note.pinned ? <PinOff size={14} /> : <Pin size={14} />}
                </button>
              </div>
            ))}
          </div>
        </div>
      )}

      <Modal
        open={modalOpen}
        onClose={() => {
          if (!saving) {
            setModalOpen(false);
            setEditing(null);
            setConfirmDelete(false);
          }
        }}
        title={editing ? 'Edit note' : 'New note'}
        subtitle={editing ? 'Update your note, change its colour, or pin it to the top.' : 'Notes are private to your account.'}
        size="md"
        footer={
          confirmDelete ? (
            <>
              <span className="sideapps-confirm-text">Delete this note?</span>
              <button type="button" className="btn btn-ghost" onClick={() => setConfirmDelete(false)} disabled={saving}>
                Keep note
              </button>
              <button type="button" className="btn btn-danger" onClick={deleteNote} disabled={saving}>
                {saving ? 'Deleting…' : 'Delete note'}
              </button>
            </>
          ) : (
            <>
              {editing && (
                <button type="button" className="btn btn-danger-soft sideapps-footer-left" onClick={() => setConfirmDelete(true)} disabled={saving}>
                  <Trash2 size={15} /> Delete
                </button>
              )}
              <button
                type="button"
                className="btn btn-ghost"
                onClick={() => {
                  setModalOpen(false);
                  setEditing(null);
                }}
                disabled={saving}
              >
                Cancel
              </button>
              <button type="button" className="btn btn-primary" onClick={saveNote} disabled={saving}>
                {saving ? <RefreshCw size={16} className="sideapps-spin" /> : <Check size={16} />}
                {saving ? 'Saving…' : editing ? 'Save note' : 'Add note'}
              </button>
            </>
          )
        }
      >
        <div className="sideapps-form-stack">
          <div className="field">
            <label className="field-label" htmlFor="note-title">
              Title <span className="sideapps-optional">(optional)</span>
            </label>
            <input
              id="note-title"
              className="input"
              placeholder="Note title"
              value={form.title}
              maxLength={160}
              onChange={(e) => setForm({ ...form, title: e.target.value })}
            />
          </div>
          <div className="field">
            <label className="field-label" htmlFor="note-content">
              Note
            </label>
            <textarea
              id="note-content"
              className="textarea"
              rows={7}
              placeholder="Write something…"
              value={form.content}
              onChange={(e) => setForm({ ...form, content: e.target.value })}
            />
          </div>
          <div className="field">
            <span className="field-label">Colour</span>
            <div className="sideapps-note-colors">
              {NOTE_COLORS.map((color) => (
                <button
                  key={color}
                  type="button"
                  className={cx('sideapps-note-color', form.color === color && 'is-active')}
                  style={{ background: color }}
                  onClick={() => setForm({ ...form, color })}
                  aria-label={`Use note colour ${color}`}
                  aria-pressed={form.color === color}
                >
                  {form.color === color && <Check size={15} />}
                </button>
              ))}
            </div>
          </div>
          <label className="sideapps-check-line">
            <span className="switch">
              <input type="checkbox" checked={form.pinned} onChange={(e) => setForm({ ...form, pinned: e.target.checked })} aria-label="Pin note" />
              <span className="switch-track" />
            </span>
            <span>
              <strong>Pin this note</strong>
              <small className="sideapps-check-hint">Pinned notes stay at the top of your list.</small>
            </span>
          </label>
        </div>
      </Modal>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Side panel shell (the mail shell owns the icon rail)
// ---------------------------------------------------------------------------

const APP_ICONS: Record<RightApp, typeof CalendarDays> = {
  calendar: CalendarDays,
  contacts: Users,
  tasks: ListTodo,
  notes: StickyNote,
};

export interface SideAppsProps {
  openApp: RightApp | null;
  onClose: () => void;
}

export default function SideApps({ openApp, onClose }: SideAppsProps) {
  const toast = useToast();
  const meta = openApp ? RIGHT_APP_META.find((a) => a.id === openApp) : null;
  if (!openApp || !meta) return null;
  const Icon = APP_ICONS[openApp];

  return (
    <>
      <div className="sideapps-scrim" onClick={onClose} aria-hidden="true" />
      <aside className="sideapps-panel" aria-label={`${meta.label} side panel`}>
        <header className="sideapps-header">
          <div className="sideapps-header-title">
            <span className="sideapps-header-icon" aria-hidden="true">
              <Icon size={19} />
            </span>
            <div>
              <h2>{meta.label}</h2>
              <p>{meta.description}</p>
            </div>
          </div>
          <button type="button" className="icon-btn sideapps-close" onClick={onClose} aria-label={`Close ${meta.label}`} title={`Close ${meta.label}`}>
            <X size={20} />
          </button>
        </header>
        <div className="sideapps-content">
          {openApp === 'calendar' && <CalendarPanel toast={toast} />}
          {openApp === 'contacts' && <ContactsPanel toast={toast} />}
          {openApp === 'tasks' && <TasksPanel toast={toast} />}
          {openApp === 'notes' && <NotesPanel toast={toast} />}
        </div>
      </aside>
    </>
  );
}
