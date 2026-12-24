// Pure text helpers shared by the Worker and the browser.

const NAMED_ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  ndash: '–',
  mdash: '—',
  hellip: '…',
  copy: '©',
  reg: '®',
  trade: '™',
  rsquo: '’',
  lsquo: '‘',
  ldquo: '“',
  rdquo: '”',
  euro: '€',
  pound: '£',
};

export function decodeEntities(input: string): string {
  return input
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => {
      const code = parseInt(hex, 16);
      return Number.isFinite(code) ? String.fromCodePoint(code) : '';
    })
    .replace(/&#(\d+);/g, (_, dec) => {
      const code = parseInt(dec, 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : '';
    })
    .replace(/&([a-z]+);/gi, (m, name) => NAMED_ENTITIES[String(name).toLowerCase()] ?? m);
}

export function escapeHtml(input: string): string {
  return String(input ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function htmlToPlainText(html: string): string {
  if (!html) return '';
  const withBreaks = String(html)
    .replace(/<\s*(script|style|head|title)[^>]*>[\s\S]*?<\s*\/\s*\1\s*>/gi, ' ')
    .replace(/<\s*br\s*\/?\s*>/gi, '\n')
    .replace(/<\s*\/\s*(p|div|li|tr|h[1-6]|blockquote|section|article|pre)\s*>/gi, '\n')
    .replace(/<\s*li[^>]*>/gi, '• ')
    .replace(/<\s*hr[^>]*>/gi, '\n')
    .replace(/<[^>]+>/g, ' ');
  return decodeEntities(withBreaks)
    .replace(/\u00a0/g, ' ')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .replace(/[ \t]{2,}/g, ' ')
    .trim();
}

export function makeSnippet(input: string, maxLength = 180): string {
  const text = /<[a-z!/][\s\S]*>/i.test(input) ? htmlToPlainText(input) : decodeEntities(input || '');
  const single = text.replace(/\s+/g, ' ').trim();
  return single.length > maxLength ? `${single.slice(0, maxLength - 1).trimEnd()}…` : single;
}

export function normalizeSubject(subject: string): string {
  let s = String(subject || '').trim();
  let prev = '';
  while (prev !== s) {
    prev = s;
    s = s.replace(/^\s*((re|fw|fwd|aw|wg|sv|antw|enc|vs|rv|tr)\s*(\[\d+\])?\s*:\s*)+/i, '').trim();
  }
  return s.replace(/\s+/g, ' ').toLowerCase();
}

export function isValidEmail(value: string): boolean {
  if (!value || value.length > 254) return false;
  if (/\s/.test(value)) return false;
  return /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)+$/.test(value);
}

export function isValidDomain(value: string): boolean {
  if (!value || value.length > 253) return false;
  return /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/i.test(value);
}

export function splitAddress(value: string): { name: string; email: string } {
  const raw = String(value || '').trim();
  const match = raw.match(/^\s*"?([^"<]*)"?\s*<([^>]+)>\s*$/);
  if (match) {
    return { name: match[1].trim().replace(/^"|"$/g, ''), email: match[2].trim().toLowerCase() };
  }
  return { name: '', email: raw.toLowerCase() };
}

export function formatAddressList(list: { name?: string; email: string }[]): string {
  return list.map((a) => (a.name ? `${a.name} <${a.email}>` : a.email)).join(', ');
}

export function domainOf(address: string): string {
  const at = String(address || '').lastIndexOf('@');
  return at >= 0 ? address.slice(at + 1).trim().toLowerCase() : '';
}

export function localPartOf(address: string): string {
  const at = String(address || '').lastIndexOf('@');
  return at >= 0 ? address.slice(0, at).trim().toLowerCase() : address.trim().toLowerCase();
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  const i = Math.min(units.length - 1, Math.floor(Math.log(bytes) / Math.log(1024)));
  return `${(bytes / 1024 ** i).toFixed(i === 0 ? 0 : 1)} ${units[i]}`;
}

export function escapeLike(value: string): string {
  return String(value).replace(/[\\%_]/g, (m) => `\\${m}`);
}

export function parseAddressInput(value: string): { name: string; email: string }[] {
  // Split on commas/semicolons outside quotes and angle brackets.
  const parts: string[] = [];
  let current = '';
  let inQuote = false;
  let inAngle = false;
  for (const ch of String(value || '')) {
    if (ch === '"') inQuote = !inQuote;
    if (ch === '<' && !inQuote) inAngle = true;
    if (ch === '>' && !inQuote) inAngle = false;
    if ((ch === ',' || ch === ';') && !inQuote && !inAngle) {
      if (current.trim()) parts.push(current.trim());
      current = '';
    } else current += ch;
  }
  if (current.trim()) parts.push(current.trim());
  return parts.map(splitAddress).filter((a) => a.email.length > 0);
}
