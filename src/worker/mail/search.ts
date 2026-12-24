import { escapeLike } from '../../shared/text';

export interface ParsedSearch {
  terms: string[];
  from: string[];
  to: string[];
  subject: string[];
  exactPhrases: string[];
  negated: string[];
  labels: string[];
  filenames: string[];
  hasAttachment: boolean;
  unread?: boolean;
  starred?: boolean;
  important?: boolean;
  snoozed?: boolean;
  after?: string;
  before?: string;
  larger?: number;
  smaller?: number;
  inScopes: string[];
  categories: string[];
}

const SORT_DATE_SQL = `COALESCE(e.sent_at, e.received_at, e.scheduled_at, e.updated_at, e.created_at)`;

function stripQuotes(value: string): string {
  const v = value.trim();
  if (v.length >= 2 && v.startsWith('"') && v.endsWith('"')) return v.slice(1, -1).replace(/""/g, '"').trim();
  return v;
}

function tokenize(input: string): string[] {
  const tokens: string[] = [];
  let current = '';
  let inQuote = false;
  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i];
    if (ch === '"') {
      if (!inQuote && current.trim()) {
        tokens.push(current.trim());
        current = '';
      }
      inQuote = !inQuote;
      current += ch;
    } else if (/\s/.test(ch) && !inQuote) {
      if (current.trim()) tokens.push(current.trim());
      current = '';
    } else {
      current += ch;
    }
  }
  if (current.trim()) tokens.push(current.trim());
  return tokens;
}

function parseDateBoundary(value: string): string | null {
  const cleaned = value.trim().replace(/\//g, '-');
  const m = cleaned.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/);
  if (m) {
    const y = Number(m[1]);
    const mo = Number(m[2]);
    const d = Number(m[3]);
    const dt = new Date(Date.UTC(y, mo - 1, d, 0, 0, 0));
    if (dt.getUTCFullYear() === y && dt.getUTCMonth() === mo - 1 && dt.getUTCDate() === d) return dt.toISOString();
    return null;
  }
  if (/^\d{4}-\d{2}$/.test(cleaned)) {
    return new Date(Date.UTC(Number(cleaned.slice(0, 4)), Number(cleaned.slice(5, 7)) - 1, 1)).toISOString();
  }
  return null;
}

export function parseSearchSize(value: string): number | null {
  const m = value.trim().match(/^(\d+(?:\.\d+)?)\s*([kmg]?)b?$/i);
  if (!m) return null;
  const num = Number(m[1]);
  if (!Number.isFinite(num)) return null;
  const unit = m[2].toLowerCase();
  const mult = unit === 'g' ? 1024 ** 3 : unit === 'm' ? 1024 ** 2 : unit === 'k' ? 1024 : 1;
  return Math.max(0, Math.floor(num * mult));
}

function extractEmail(value: string): string {
  const m = value.match(/<([^>]+)>/);
  return (m ? m[1] : value).trim().toLowerCase();
}

const KNOWN_OPS = new Set([
  'from', 'to', 'subject', 'label', 'has', 'is', 'after', 'before', 'newer', 'older', 'in', 'category',
  'filename', 'larger', 'smaller', 'size', 'cc', 'bcc',
]);

export function parseSearchQuery(raw: string): ParsedSearch {
  const parsed: ParsedSearch = {
    terms: [],
    from: [],
    to: [],
    subject: [],
    exactPhrases: [],
    negated: [],
    labels: [],
    filenames: [],
    hasAttachment: false,
    inScopes: [],
    categories: [],
  };

  for (const token of tokenize(raw || '')) {
    if (!token) continue;
    let working = token;
    let negate = false;
    if (working.startsWith('-') && working.length > 1 && !working.startsWith('-"')) {
      // Support -from:x and -word forms.
      negate = true;
      working = working.slice(1);
    } else if (working.startsWith('-"') && working.length > 2) {
      negate = true;
      working = working.slice(1);
    }

    const colon = working.indexOf(':');
    const op = colon > 0 ? working.slice(0, colon).toLowerCase() : '';
    if (colon > 0 && KNOWN_OPS.has(op)) {
      const value = stripQuotes(working.slice(colon + 1));
      if (!value) continue;
      if (negate) {
        parsed.negated.push(working);
        continue;
      }
      switch (op) {
        case 'from':
          parsed.from.push(extractEmail(value) === 'me' ? 'me' : value);
          break;
        case 'to':
          parsed.to.push(value);
          break;
        case 'cc':
        case 'bcc':
          parsed.to.push(value);
          break;
        case 'subject':
          parsed.subject.push(value);
          break;
        case 'label':
          parsed.labels.push(value);
          break;
        case 'filename':
          parsed.filenames.push(value);
          break;
        case 'has':
          if (value.toLowerCase() === 'attachment' || value.toLowerCase() === 'attachments') parsed.hasAttachment = true;
          else parsed.terms.push(value);
          break;
        case 'is': {
          const v = value.toLowerCase();
          if (v === 'unread') {
            parsed.unread = true;
          } else if (v === 'read') {
            parsed.unread = false;
          } else if (v === 'starred') {
            parsed.starred = true;
          } else if (v === 'important') {
            parsed.important = true;
          } else if (v === 'snoozed') {
            parsed.snoozed = true;
          } else {
            parsed.terms.push(value);
          }
          break;
        }
        case 'after':
        case 'newer': {
          const iso = parseDateBoundary(value);
          if (iso) parsed.after = iso;
          break;
        }
        case 'before':
        case 'older': {
          const iso = parseDateBoundary(value);
          if (iso) parsed.before = iso;
          break;
        }
        case 'larger':
        case 'size': {
          const bytes = parseSearchSize(value);
          if (bytes !== null) parsed.larger = bytes;
          break;
        }
        case 'smaller': {
          const bytes = parseSearchSize(value);
          if (bytes !== null) parsed.smaller = bytes;
          break;
        }
        case 'in': {
          parsed.inScopes.push(value.toLowerCase());
          break;
        }
        case 'category': {
          parsed.categories.push(value.toLowerCase());
          break;
        }
        default:
          parsed.terms.push(working);
      }
      continue;
    }

    if (negate) {
      parsed.negated.push(working);
    } else if (working.startsWith('"') && working.endsWith('"') && working.length > 2) {
      parsed.exactPhrases.push(stripQuotes(working));
    } else {
      parsed.terms.push(working);
    }
  }

  return parsed;
}

export interface SearchFilter {
  sql: string;
  args: (string | number)[];
  parsed: ParsedSearch;
}

/**
 * Builds a parameterized WHERE clause over `emails e` for Gmail-style queries.
 * The returned SQL always starts with `e.user_id = ?`.
 */
export function buildSearchFilter(rawQuery: string, userId: string, userEmail: string, nowIso: string): SearchFilter {
  const parsed = parseSearchQuery(rawQuery);
  const clauses: string[] = ['e.user_id = ?'];
  const args: (string | number)[] = [userId];
  const like = (value: string) => `%${escapeLike(value)}%`;

  const addLike = (columns: string[], value: string) => {
    const ors = columns.map((col) => `${col} LIKE ? ESCAPE '\\'`).join(' OR ');
    clauses.push(`(${ors})`);
    for (let i = 0; i < columns.length; i += 1) args.push(like(value));
  };

  let hasExplicitScope = false;
  for (const raw of parsed.inScopes) {
    const scope = raw.replace(/^"|"$/g, '').toLowerCase();
    if (scope === 'anywhere') {
      hasExplicitScope = true;
    } else if (scope === 'all' || scope === 'allmail' || scope === 'mail') {
      hasExplicitScope = true;
      clauses.push(`e.folder NOT IN ('trash', 'spam', 'draft', 'scheduled')`);
    } else if (scope === 'inbox') {
      hasExplicitScope = true;
      clauses.push(`e.folder = 'inbox'`);
    } else if (scope === 'sent') {
      hasExplicitScope = true;
      clauses.push(`e.folder = 'sent'`);
    } else if (scope === 'draft' || scope === 'drafts') {
      hasExplicitScope = true;
      clauses.push(`e.folder = 'draft'`);
    } else if (scope === 'spam') {
      hasExplicitScope = true;
      clauses.push(`e.folder = 'spam'`);
    } else if (scope === 'trash' || scope === 'bin') {
      hasExplicitScope = true;
      clauses.push(`e.folder = 'trash'`);
    } else if (scope === 'archive' || scope === 'archived') {
      hasExplicitScope = true;
      clauses.push(`e.folder = 'archive'`);
    } else if (scope === 'scheduled') {
      hasExplicitScope = true;
      clauses.push(`e.folder = 'scheduled'`);
    } else if (scope === 'snoozed') {
      hasExplicitScope = true;
      clauses.push(`e.is_snoozed = 1 AND e.snooze_until IS NOT NULL AND e.snooze_until > ?`);
      args.push(nowIso);
    } else if (scope === 'starred') {
      hasExplicitScope = true;
      clauses.push(`e.is_starred = 1 AND e.folder NOT IN ('trash', 'spam')`);
    } else if (scope === 'important') {
      hasExplicitScope = true;
      clauses.push(`e.is_important = 1 AND e.folder NOT IN ('trash', 'spam', 'draft', 'scheduled')`);
    } else if (['primary', 'promotions', 'social', 'updates', 'forums'].includes(scope)) {
      parsed.categories.push(scope);
    } else {
      // Treat unknown in: value as label name, like Gmail does for some scopes.
      parsed.labels.push(scope);
    }
  }

  for (const raw of parsed.categories) {
    const category = raw.replace(/^"|"$/g, '').toLowerCase();
    if (!['primary', 'promotions', 'social', 'updates', 'forums'].includes(category)) continue;
    hasExplicitScope = true;
    clauses.push(`e.folder = 'inbox' AND e.category = ?`);
    args.push(category);
  }

  if (!hasExplicitScope) {
    clauses.push(`e.folder NOT IN ('trash', 'spam', 'draft', 'scheduled')`);
  }

  for (const value of parsed.from) {
    const v = value.toLowerCase() === 'me' ? userEmail : value;
    addLike(['e.from_email', 'e.from_name'], v);
  }
  for (const value of parsed.to) {
    const v = value.toLowerCase() === 'me' ? userEmail : value;
    addLike(['e.to_json', 'e.cc_json', 'e.bcc_json'], v);
  }
  for (const value of parsed.subject) {
    addLike(['e.subject'], value);
  }
  for (const value of parsed.terms) {
    addLike(['e.subject', 'e.body_text', 'e.body_html', 'e.from_name', 'e.from_email', 'e.to_json'], value);
  }
  for (const value of parsed.exactPhrases) {
    addLike(['e.subject', 'e.body_text', 'e.body_html', 'e.from_name', 'e.from_email', 'e.to_json'], value);
  }
  for (const value of parsed.negated) {
    clauses.push(
      `NOT (e.subject LIKE ? ESCAPE '\\' OR e.body_text LIKE ? ESCAPE '\\' OR e.from_name LIKE ? ESCAPE '\\' OR e.from_email LIKE ? ESCAPE '\\')`,
    );
    args.push(like(value), like(value), like(value), like(value));
  }
  for (const value of parsed.labels) {
    clauses.push(
      `EXISTS (SELECT 1 FROM email_labels sel JOIN labels sl ON sl.id = sel.label_id WHERE sel.email_id = e.id AND sl.user_id = ? AND sl.name = ? COLLATE NOCASE)`,
    );
    args.push(userId, value);
  }
  for (const value of parsed.filenames) {
    clauses.push(`EXISTS (SELECT 1 FROM attachments sa WHERE sa.email_id = e.id AND sa.filename LIKE ? ESCAPE '\\')`);
    args.push(like(value));
  }
  if (parsed.hasAttachment) clauses.push(`e.has_attachments = 1`);
  if (parsed.unread === true) clauses.push(`e.is_read = 0`);
  if (parsed.unread === false) clauses.push(`e.is_read = 1`);
  if (parsed.starred) clauses.push(`e.is_starred = 1`);
  if (parsed.important) clauses.push(`e.is_important = 1`);
  if (parsed.snoozed) {
    clauses.push(`e.is_snoozed = 1 AND e.snooze_until IS NOT NULL AND e.snooze_until > ?`);
    args.push(nowIso);
  }
  if (parsed.after) {
    clauses.push(`${SORT_DATE_SQL} >= ?`);
    args.push(parsed.after);
  }
  if (parsed.before) {
    clauses.push(`${SORT_DATE_SQL} < ?`);
    args.push(parsed.before);
  }
  if (parsed.larger !== undefined) {
    clauses.push(`e.size_bytes > ?`);
    args.push(parsed.larger);
  }
  if (parsed.smaller !== undefined) {
    clauses.push(`e.size_bytes < ?`);
    args.push(parsed.smaller);
  }

  return { sql: clauses.join(' AND '), args, parsed };
}

/** Returns true when a raw query contains at least one meaningful term. */
export function isMeaningfulSearch(rawQuery: string): boolean {
  return tokenize(rawQuery || '').length > 0;
}
