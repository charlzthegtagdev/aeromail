import { FilterXSS, type IWhiteList } from 'xss';

const ALLOWED_TAGS: Record<string, string[]> = {
  a: ['href', 'title', 'name', 'target', 'rel'],
  abbr: ['title'],
  address: [],
  article: ['style', 'align', 'dir'],
  aside: ['style', 'align', 'dir'],
  b: [],
  bdi: ['dir'],
  bdo: ['dir'],
  big: [],
  blockquote: ['style', 'cite'],
  br: [],
  caption: ['style', 'align'],
  center: [],
  cite: [],
  code: [],
  col: ['width', 'span', 'style'],
  colgroup: ['width', 'span', 'style'],
  dd: ['style'],
  del: ['datetime'],
  details: ['open'],
  div: ['style', 'align', 'dir'],
  dl: ['style'],
  dt: ['style'],
  em: [],
  figcaption: ['style'],
  figure: ['style'],
  font: ['color', 'size', 'face'],
  footer: ['style', 'align'],
  h1: ['style', 'align', 'dir'],
  h2: ['style', 'align', 'dir'],
  h3: ['style', 'align', 'dir'],
  h4: ['style', 'align', 'dir'],
  h5: ['style', 'align', 'dir'],
  h6: ['style', 'align', 'dir'],
  header: ['style', 'align'],
  hr: ['style', 'width', 'size', 'noshade'],
  i: [],
  img: ['src', 'alt', 'title', 'width', 'height', 'style', 'border', 'data-cid', 'data-attachment-id'],
  ins: ['datetime'],
  kbd: [],
  li: ['style', 'dir'],
  mark: [],
  nav: [],
  ol: ['style', 'start', 'type', 'dir'],
  p: ['style', 'align', 'dir'],
  pre: ['style'],
  s: [],
  section: ['style', 'align', 'dir'],
  small: ['style'],
  span: ['style', 'dir'],
  strike: [],
  strong: [],
  sub: [],
  summary: [],
  sup: [],
  table: ['style', 'width', 'border', 'align', 'cellpadding', 'cellspacing', 'bgcolor', 'dir'],
  tbody: ['style', 'align', 'valign'],
  td: ['style', 'width', 'rowspan', 'colspan', 'align', 'valign', 'bgcolor', 'height'],
  tfoot: ['style', 'align', 'valign'],
  th: ['style', 'width', 'rowspan', 'colspan', 'align', 'valign', 'bgcolor', 'height'],
  thead: ['style', 'align', 'valign'],
  tr: ['style', 'rowspan', 'align', 'valign', 'bgcolor', 'height'],
  tt: [],
  u: [],
  ul: ['style', 'type', 'dir'],
};

const ALLOWED: IWhiteList = ALLOWED_TAGS;

function safeHref(value: string): string {
  const v = value.trim();
  if (/^(https?:|mailto:|tel:)/i.test(v)) return v;
  return '';
}

function safeImageSrc(value: string): string {
  const v = value.trim();
  if (/^cid:[A-Za-z0-9._@+\-]+$/i.test(v)) return v;
  if (/^\/api\/attachments\/[A-Za-z0-9_-]+(?:\?[^"'\s<>]*)?$/i.test(v)) return v;
  if (/^data:image\/(png|jpe?g|gif|webp);base64,[A-Za-z0-9+/=\s]+$/i.test(v)) return v.replace(/\s+/g, '');
  if (/^https?:\/\//i.test(v)) return v;
  return '';
}

function safeDataAttr(value: string): string {
  return /^[A-Za-z0-9._@+\-]+$/.test(value) ? value : '';
}

function escapeAttr(value: string): string {
  return String(value).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

const sanitizer = new FilterXSS({
  allowList: ALLOWED,
  stripIgnoreTag: true,
  stripIgnoreTagBody: ['script', 'style', 'iframe', 'object', 'embed', 'form', 'textarea', 'select', 'button', 'noscript', 'template', 'svg', 'math', 'head', 'title', 'meta', 'link', 'base'],
  allowCommentTag: false,
  css: true,
  // Custom handling only for URL-bearing and AeroMail data attributes. Returning
  // undefined for every other attribute lets the library escape it and run its
  // built-in CSS sanitizer for style attributes.
  onTagAttr(tag, name, value) {
    if (name === 'href') {
      const safe = safeHref(value);
      return safe ? `href="${escapeAttr(safe)}"` : '';
    }
    if (name === 'src') {
      const safe = tag === 'img' ? safeImageSrc(value) : '';
      return safe ? `src="${escapeAttr(safe)}"` : '';
    }
    if (name === 'data-cid' || name === 'data-attachment-id') {
      const safe = safeDataAttr(value);
      return safe ? `${name}="${safe}"` : '';
    }
    if (tag === 'a' && name === 'target') return 'target="_blank"';
    if (tag === 'a' && name === 'rel') return 'rel="noopener noreferrer nofollow"';
    return undefined;
  },
});

/**
 * Sanitizes rich email / signature HTML for storage and display.
 * Removes scripts, event handlers, frames, forms, and unsafe URLs.
 */
export function sanitizeRichHtml(html: string): string {
  if (!html) return '';
  let input = String(html);
  // Guard against oversized payloads before parsing.
  if (input.length > 1_500_000) input = input.slice(0, 1_500_000);
  try {
    return sanitizer.process(input);
  } catch (err) {
    console.error('HTML sanitize failed', err);
    return '';
  }
}

/**
 * Rewrites inline draft images (which use the authenticated attachment URL for preview)
 * to cid: references for outbound MIME / provider delivery.
 */
export function normalizeInlineImagesForSend(html: string): string {
  return String(html || '').replace(/<img\b[^>]*>/gi, (tag) => {
    const cidMatch = tag.match(/\bdata-cid\s*=\s*(?:"([^"]+)"|'([^']+)'|([^\s>]+))/i);
    const cid = cidMatch ? (cidMatch[1] ?? cidMatch[2] ?? cidMatch[3] ?? '').trim() : '';
    if (!cid) return tag;
    let out = tag;
    if (/\bsrc\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/i.test(out)) {
      out = out.replace(/\bsrc\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/i, `src="cid:${cid.replace(/"/g, '')}"`);
    } else {
      out = out.replace(/<img\b/i, `<img src="cid:${cid.replace(/"/g, '')}"`);
    }
    return out;
  });
}

export function htmlToTextFallback(html: string, plainToHtmlFn?: (text: string) => string): string {
  return plainToHtmlFn ? plainToHtmlFn(html) : '';
}
