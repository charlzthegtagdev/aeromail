import { formatBytes } from '../../shared/text';

export { formatBytes };

export function parseDate(value: string | number | Date | null | undefined): Date | null {
  if (!value) return null;
  const d = value instanceof Date ? value : new Date(value);
  return Number.isNaN(d.getTime()) ? null : d;
}

function isSameDay(a: Date, b: Date): boolean {
  return a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
}

/** Gmail-style list date: "8:39 AM" for today, "Dec 23" this year, "12/23/25" otherwise. */
export function formatListDate(value: string | null | undefined, now = new Date()): string {
  const d = parseDate(value);
  if (!d) return '';
  if (isSameDay(d, now)) {
    return new Intl.DateTimeFormat('en-US', { hour: 'numeric', minute: '2-digit' }).format(d);
  }
  if (d.getFullYear() === now.getFullYear()) {
    return new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric' }).format(d);
  }
  return new Intl.DateTimeFormat('en-US', { month: 'numeric', day: 'numeric', year: '2-digit' }).format(d);
}

/** e.g. "Dec 24, 2026, 8:39 AM" */
export function formatFullDate(value: string | null | undefined): string {
  const d = parseDate(value);
  if (!d) return '';
  return new Intl.DateTimeFormat('en-US', {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  }).format(d);
}

export function formatLongDate(value: string | null | undefined): string {
  const d = parseDate(value);
  if (!d) return '';
  return new Intl.DateTimeFormat('en-US', { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric' }).format(d);
}

export function formatDateTimeShort(value: string | null | undefined): string {
  const d = parseDate(value);
  if (!d) return '';
  return new Intl.DateTimeFormat('en-US', {
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  }).format(d);
}

export function formatTime(value: string | null | undefined): string {
  const d = parseDate(value);
  if (!d) return '';
  return new Intl.DateTimeFormat('en-US', { hour: 'numeric', minute: '2-digit' }).format(d);
}

/** For "Dec 24, 2026 8:39 AM" style admin cells. */
export function formatAdminDate(value: string | null | undefined): string {
  const d = parseDate(value);
  if (!d) return '—';
  return new Intl.DateTimeFormat('en-US', {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  }).format(d);
}

export function formatRelative(value: string | null | undefined, now = new Date()): string {
  const d = parseDate(value);
  if (!d) return '';
  const diff = now.getTime() - d.getTime();
  const abs = Math.abs(diff);
  const minute = 60_000;
  const hour = 60 * minute;
  const day = 24 * hour;
  if (abs < minute) return diff >= 0 ? 'just now' : 'in a moment';
  if (abs < hour) {
    const n = Math.round(abs / minute);
    return diff >= 0 ? `${n}m ago` : `in ${n}m`;
  }
  if (abs < day) {
    const n = Math.round(abs / hour);
    return diff >= 0 ? `${n}h ago` : `in ${n}h`;
  }
  if (abs < 7 * day) {
    const n = Math.round(abs / day);
    return diff >= 0 ? `${n}d ago` : `in ${n}d`;
  }
  return formatListDate(value, now);
}

export function formatDateInput(value: Date | string | null | undefined): string {
  const d = parseDate(value ?? null);
  if (!d) return '';
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function formatStoragePercent(used: number, quota: number): number {
  if (!quota || quota <= 0) return 0;
  return Math.min(100, Math.max(0, Math.round((used / quota) * 100)));
}

export function initials(name: string | null | undefined): string {
  const parts = String(name || '').trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return '?';
  if (parts.length === 1) return parts[0].slice(0, 1).toUpperCase();
  return (parts[0][0] + parts[parts.length - 1][0]).toUpperCase();
}

const AVATAR_COLORS = ['#0b57d0', '#188038', '#c5221f', '#a142f4', '#e37400', '#007b83', '#b80672', '#5f6368', '#795548', '#3949ab'];

export function colorForSeed(seed: string | null | undefined): string {
  const text = String(seed || '');
  let hash = 0;
  for (let i = 0; i < text.length; i += 1) hash = (hash * 31 + text.charCodeAt(i)) >>> 0;
  return AVATAR_COLORS[hash % AVATAR_COLORS.length];
}

export function displayNameFromAddress(name?: string | null, email?: string | null): string {
  if (name && name.trim()) return name.trim();
  if (!email) return 'Unknown';
  const local = email.split('@')[0] || email;
  return local.replace(/[._-]+/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase());
}

export function truncate(text: string, length: number): string {
  if (!text) return '';
  return text.length > length ? `${text.slice(0, length - 1)}…` : text;
}

export function cx(...values: (string | false | null | undefined)[]): string {
  return values.filter(Boolean).join(' ');
}

export function pluralize(count: number, singular: string, plural?: string): string {
  return `${count} ${count === 1 ? singular : plural || `${singular}s`}`;
}
