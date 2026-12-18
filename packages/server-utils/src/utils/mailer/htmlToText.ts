import { load, type CheerioAPI } from 'cheerio';

/** cheerio's `AnyNode`, named without importing its transitive `domhandler` dependency. */
type DomNode = Parameters<CheerioAPI['contains']>[0];

const SKIPPED = new Set(['head', 'title', 'style', 'script', 'noscript', 'template', 'img', 'svg', 'picture', 'video']);
const BLOCKS = new Set([
  'address',
  'article',
  'aside',
  'blockquote',
  'center',
  'dd',
  'div',
  'dl',
  'dt',
  'figcaption',
  'figure',
  'footer',
  'form',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'header',
  'main',
  'nav',
  'ol',
  'p',
  'pre',
  'section',
  'table',
  'tbody',
  'thead',
  'tfoot',
  'tr',
  'ul',
]);
// Paragraph-like blocks get a blank line around them; other blocks only a line break.
const PARAGRAPHS = new Set(['p', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'blockquote', 'table', 'ul', 'ol', 'pre']);
const LINE_BREAK = '\u0000';
const PARAGRAPH_BREAK = '\u0001';

function linkTarget(href: string | undefined): string | undefined {
  const value = href?.trim();
  if (!value || value.startsWith('#') || /^javascript:/i.test(value)) return undefined;
  return value.replace(/^mailto:/i, '');
}

function walk(node: DomNode): string {
  if (node.type === 'text') return 'data' in node ? node.data.replace(/\s+/g, ' ') : '';
  if (!('name' in node) || !('children' in node)) return '';
  const name = node.name.toLowerCase();
  if (SKIPPED.has(name)) return '';
  if (name === 'br') return LINE_BREAK;
  if (name === 'hr') return `${PARAGRAPH_BREAK}---${PARAGRAPH_BREAK}`;

  const inner = node.children.map(child => walk(child as DomNode)).join('');
  if (name === 'a') {
    const target = linkTarget(node.attribs.href);
    const label = inner.trim();
    if (!target) return inner;
    if (!label || label === target || label === node.attribs.href?.trim()) return ` ${target} `;
    return `${inner} (${target})`;
  }
  if (name === 'li') return `${LINE_BREAK}- ${inner.trim()}${LINE_BREAK}`;
  if (name === 'td' || name === 'th') return `${inner} `;
  if (PARAGRAPHS.has(name)) return `${PARAGRAPH_BREAK}${inner}${PARAGRAPH_BREAK}`;
  if (BLOCKS.has(name)) return `${LINE_BREAK}${inner}${LINE_BREAK}`;
  return inner;
}

/**
 * The plain-text alternative of an HTML email: readable text with each link's target in brackets after
 * its label, images, styles and scripts dropped, and blocks on their own lines. Entities come out decoded.
 */
export function htmlToText(html: string): string {
  const $ = load(html);
  const raw = $.root()
    .contents()
    .toArray()
    .map(node => walk(node))
    .join('');
  return raw
    .split(PARAGRAPH_BREAK)
    .map(paragraph =>
      paragraph
        .split(LINE_BREAK)
        .map(line => line.replace(/[ \t]+/g, ' ').trim())
        .filter(Boolean)
        .join('\n')
    )
    .filter(Boolean)
    .join('\n\n');
}
