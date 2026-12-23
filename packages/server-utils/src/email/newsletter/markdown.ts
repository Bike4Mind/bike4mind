import { escapeHtml } from '@bike4mind/utils/escapeHtml';

/**
 * The newsletter copy subset: **bold**, *em* and [label](href). Every scan here is linear in the
 * input; a regex form of these rules backtracks quadratically on long runs of `*` or `[`.
 */

export interface CopySegment {
  text: string;
  href?: string;
}

/** Rewrites a link target for a slot (UTM tagging); identity by default. */
export type LinkTagger = (href: string, slot: string) => string;

export interface MiniMarkdownOptions {
  tag?: LinkTagger;
  slot?: string;
  linkStyle?: string;
  /** Called with each link target that is dropped to its label as unsafe. */
  onUnsafeHref?: (href: string) => void;
}

const isSpace = (ch: string | undefined) => ch !== undefined && /\s/.test(ch);
const isNonSpace = (ch: string | undefined) => ch !== undefined && !/\s/.test(ch);
const identity: LinkTagger = href => href;

export function isTemplateToken(href: string): boolean {
  return /^\{\{\s*[A-Za-z0-9_]+\s*\}\}$/.test(href);
}

/** Only http(s), mailto: and a whole template token become links; anything else stays text. */
export function isSafeHref(href: string): boolean {
  return /^(https?:\/\/|mailto:)/i.test(href) || isTemplateToken(href);
}

/**
 * Splits copy into text and `[label](href)` segments. A label runs to the first `]` (no newline),
 * an href to the first `)` (no whitespace). A failed `[` skips past its label's end, since every
 * `[` inside that label fails the same way, and href ends are cached, so the scan stays linear.
 */
export function splitLinks(source: string): CopySegment[] {
  const out: CopySegment[] = [];
  const n = source.length;
  let hrefFrom = -1;
  let hrefStop = -1;
  const hrefEnd = (from: number) => {
    if (from < hrefFrom || from > hrefStop) {
      hrefFrom = from;
      hrefStop = from;
      while (hrefStop < n && source[hrefStop] !== ')' && !isSpace(source[hrefStop])) hrefStop++;
    }
    return hrefStop;
  };
  let last = 0;
  let i = source.indexOf('[');
  while (i !== -1) {
    let close = i + 1;
    while (close < n && source[close] !== ']' && source[close] !== '\n') close++;
    if (close > i + 1 && source[close] === ']' && source[close + 1] === '(') {
      const end = hrefEnd(close + 2);
      if (end > close + 2 && source[end] === ')') {
        if (i > last) out.push({ text: source.slice(last, i) });
        out.push({ text: source.slice(i + 1, close), href: source.slice(close + 2, end) });
        last = end + 1;
        i = source.indexOf('[', last);
        continue;
      }
    }
    i = source.indexOf('[', close + 1);
  }
  if (last < n) out.push({ text: source.slice(last) });
  return out;
}

/** Applies `**x**` then `*x*`, each the lazy match the copy rules define, in one pass apiece. */
function emphasis(text: string, wrap: (tag: 'strong' | 'em', inner: string) => string): string {
  return replaceEm(
    replaceBold(text, inner => wrap('strong', inner)),
    inner => wrap('em', inner)
  );
}

function replaceBold(text: string, wrap: (inner: string) => string): string {
  const n = text.length;
  // nextCloser[p]: smallest k >= p with "**" at k and a non-space before it.
  const nextCloser = new Int32Array(n + 2).fill(-1);
  for (let k = n - 2; k >= 0; k--) {
    nextCloser[k] = text[k] === '*' && text[k + 1] === '*' && isNonSpace(text[k - 1]) ? k : nextCloser[k + 1];
  }
  let out = '';
  let last = 0;
  let i = 0;
  while (i < n - 1) {
    if (text[i] === '*' && text[i + 1] === '*' && isNonSpace(text[i + 2])) {
      const close = nextCloser[i + 3];
      if (close !== -1) {
        out += text.slice(last, i) + wrap(text.slice(i + 2, close));
        last = close + 2;
        i = last;
        continue;
      }
    }
    i++;
  }
  return out + text.slice(last);
}

function replaceEm(text: string, wrap: (inner: string) => string): string {
  const n = text.length;
  const nextStar = new Int32Array(n + 1).fill(-1);
  for (let k = n - 1; k >= 0; k--) nextStar[k] = text[k] === '*' ? k : nextStar[k + 1];
  let out = '';
  let last = 0;
  let i = 0;
  while (i < n) {
    if (text[i] === '*' && isNonSpace(text[i + 1])) {
      const q = nextStar[i + 1];
      let close = -1;
      if (q === i + 1) close = text[i + 2] === '*' ? i + 2 : -1;
      else if (q !== -1) close = isNonSpace(text[q - 1]) ? q : text[q + 1] === '*' ? q + 1 : -1;
      if (close !== -1) {
        out += text.slice(last, i) + wrap(text.slice(i + 1, close));
        last = close + 1;
        i = last;
        continue;
      }
    }
    i++;
  }
  return out + text.slice(last);
}

export function stripEmphasis(text: string): string {
  return emphasis(text, (_tag, inner) => inner);
}

/** Copy to HTML: escapes first, then applies the subset. Unsafe link targets render as their label. */
export function renderMiniMarkdown(source: string, options: MiniMarkdownOptions = {}): string {
  const { tag = identity, slot = '', linkStyle = '', onUnsafeHref } = options;
  return splitLinks(source)
    .map(seg => {
      const inner = emphasis(escapeHtml(seg.text), (t, x) => `<${t}>${x}</${t}>`);
      if (!seg.href) return inner;
      if (!isSafeHref(seg.href)) {
        onUnsafeHref?.(seg.href);
        return inner;
      }
      const href = escapeHtml(tag(seg.href, slot));
      return `<a href="${href}" target="_blank" style="${escapeHtml(linkStyle)}">${inner}</a>`;
    })
    .join('');
}

/** Copy to plain text: emphasis markers dropped, links written as `label <url>`. */
export function toPlainText(source: string, options: Omit<MiniMarkdownOptions, 'linkStyle'> = {}): string {
  const { tag = identity, slot = '', onUnsafeHref } = options;
  return splitLinks(source)
    .map(seg => {
      const label = stripEmphasis(seg.text);
      if (!seg.href) return label;
      if (!isSafeHref(seg.href)) {
        onUnsafeHref?.(seg.href);
        return label;
      }
      const href = tag(seg.href, slot);
      return label === seg.href ? `<${href}>` : `${label} <${href}>`;
    })
    .join('');
}

/** A short field (subject, alt text) with the markup removed. */
export function plainField(source: string): string {
  return splitLinks(source)
    .map(seg => stripEmphasis(seg.text))
    .join('');
}
