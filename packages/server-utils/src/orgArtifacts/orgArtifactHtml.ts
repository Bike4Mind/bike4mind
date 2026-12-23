import * as cheerio from 'cheerio';
import { isComment, isTag, isText, type AnyNode, type Element } from 'domhandler';
import { sanitizeCss } from './sanitizeCss';

export type CleanOrgArtifactHtml = {
  html: string;
  /** What the copy leaves out, so the person sharing can be told first. */
  notes: {
    /** The source had scripts or event handlers, so some parts of it will not respond. */
    interactive: boolean;
    missingImages: number;
    missingStyles: number;
  };
};

export type OrgArtifactFrameDocument = {
  html: string;
  /** Web and email links by the number on their `data-b4m-link`. The addresses never enter the frame. */
  links: string[];
};

/** Removed with everything inside them. Anything else that is not allowed loses its tag and keeps its content. */
const REMOVED_ELEMENTS = new Set([
  'script', 'noscript', 'template', 'iframe', 'frame', 'frameset', 'object', 'embed', 'applet', 'portal',
  'base', 'meta', 'link', 'title', 'textarea', 'select', 'input', 'option', 'datalist', 'audio', 'video',
  'source', 'track', 'canvas', 'map', 'area', 'math', 'xmp', 'plaintext', 'noembed', 'noframes', 'slot',
]); // prettier-ignore

const HTML_ELEMENTS = new Set([
  'html', 'head', 'body', 'style', 'article', 'aside', 'section', 'nav', 'header', 'footer', 'main', 'address',
  'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'hgroup', 'div', 'span', 'p', 'pre', 'blockquote', 'hr', 'br', 'wbr',
  'ul', 'ol', 'li', 'dl', 'dt', 'dd', 'menu', 'figure', 'figcaption', 'img', 'a', 'button',
  'table', 'caption', 'colgroup', 'col', 'thead', 'tbody', 'tfoot', 'tr', 'td', 'th',
  'details', 'summary', 'progress', 'meter', 'abbr', 'b', 'bdi', 'bdo', 'cite', 'code', 'data', 'del', 'dfn',
  'em', 'i', 'ins', 'kbd', 'mark', 'q', 'rp', 'rt', 'ruby', 's', 'samp', 'small', 'strong', 'sub', 'sup',
  'time', 'u', 'var', 'center', 'font', 'big', 'tt', 'strike',
]); // prettier-ignore

/** Drawings, plus foreignObject because diagram tools put their labels in it. Any other SVG element goes with its content. */
const SVG_ELEMENTS = new Set([
  'svg', 'g', 'defs', 'symbol', 'use', 'path', 'rect', 'circle', 'ellipse', 'line', 'polyline', 'polygon',
  'text', 'tspan', 'textpath', 'lineargradient', 'radialgradient', 'stop', 'clippath', 'mask', 'pattern', 'marker',
  'filter', 'fegaussianblur', 'feoffset', 'feblend', 'femerge', 'femergenode', 'feflood', 'fecomposite',
  'fecolormatrix', 'fedropshadow',
  'foreignobject',
]); // prettier-ignore

const HTML_ATTRIBUTES = new Set([
  'id', 'class', 'title', 'lang', 'dir', 'role', 'hidden', 'alt', 'width', 'height', 'align', 'valign', 'bgcolor',
  'color', 'face', 'size', 'border', 'cellpadding', 'cellspacing', 'colspan', 'rowspan', 'headers', 'scope', 'span',
  'start', 'reversed', 'type', 'value', 'max', 'min', 'low', 'high', 'optimum', 'open', 'datetime', 'cite',
]); // prettier-ignore

/** Attributes that carry an address or behaviour in SVG; the rest are geometry and presentation. */
const SVG_ATTRIBUTE = /^(?!on)[a-z][a-z-]*[0-9]?$/;
const SVG_ADDRESS_ATTRIBUTES = new Set(['href', 'src', 'xlink', 'base', 'target', 'ping', 'action', 'formaction']);

const DATA_IMAGE = /^data:image\/(?:png|jpe?g|gif|webp|avif|svg\+xml)[;,]/i;
/** Our own markers. A page may not bring them, or a click could be reported under someone else's number. */
const RESERVED_ATTRIBUTE = /^data-b4m-/;
const EXECUTABLE_SCRIPT_TYPE = /^(?:|module|importmap|(?:text|application)\/(?:x-)?(?:java|ecma)script|text\/babel)$/i;

/** Deeper than any real page, and shallow enough that serializing cannot run out of stack. */
const MAX_DEPTH = 256;

const HTML_NAMESPACE = 'http://www.w3.org/1999/xhtml';
const SVG_NAMESPACE = 'http://www.w3.org/2000/svg';

/**
 * Turn an author's HTML into the version an organization keeps: its content and styling, with nothing that
 * runs and nothing that loads from elsewhere. Run on save and again on show, so a stricter rule added later
 * also covers copies saved before it. Cleaning clean HTML changes nothing.
 */
export function cleanOrgArtifactHtml(source: string): CleanOrgArtifactHtml {
  const $ = cheerio.load(source);
  const notes: CleanOrgArtifactHtml['notes'] = { interactive: false, missingImages: 0, missingStyles: 0 };

  const cleanCss = (css: string, context: Parameters<typeof sanitizeCss>[1]): string => {
    const cleaned = sanitizeCss(css, context);
    notes.missingStyles += cleaned.outsideReferences;
    return cleaned.css;
  };

  const visit = (node: AnyNode, depth: number): void => {
    if (isText(node) || isDoctype(node)) return;
    // Comments, processing instructions, and anything nested deeper than a real page.
    if (!isPageElement(node) || depth > MAX_DEPTH) {
      $(node).remove();
      return;
    }

    const name = node.name.toLowerCase();
    if (Object.keys(node.attribs).some(attribute => attribute.toLowerCase().startsWith('on'))) notes.interactive = true;

    if (REMOVED_ELEMENTS.has(name)) {
      if (name === 'script' && EXECUTABLE_SCRIPT_TYPE.test((node.attribs.type ?? '').trim())) notes.interactive = true;
      if (name === 'link' && /\bstylesheet\b/i.test(node.attribs.rel ?? '')) notes.missingStyles += 1;
      $(node).remove();
      return;
    }

    const inSvg = node.namespace === SVG_NAMESPACE;
    if (name === 'style' && !inSvg) {
      const css = cleanCss($(node).text(), 'stylesheet');
      node.attribs = keepOnly(node.attribs, attribute => attribute === 'media');
      $(node).text(css);
      return;
    }

    if (name === 'img' && !DATA_IMAGE.test((node.attribs.src ?? '').trim())) {
      notes.missingImages += 1;
      $(node).replaceWith(missingImage($, node.attribs.alt));
      return;
    }

    for (const child of [...node.children]) visit(child, depth + 1);

    const allowed = inSvg ? SVG_ELEMENTS.has(name) : node.namespace === HTML_NAMESPACE && HTML_ELEMENTS.has(name);
    if (!allowed && inSvg && name !== 'a') {
      $(node).remove();
      return;
    }
    if (!allowed) {
      $(node).replaceWith($(node).contents());
      return;
    }
    node.attribs = inSvg
      ? cleanSvgAttributes(node.attribs, cleanCss)
      : cleanHtmlAttributes(name, node.attribs, cleanCss);
  };

  for (const node of [...$.root().contents().toArray()]) visit(node, 0);
  return { html: $.html(), notes };
}

/**
 * The document the frame is given: cleaned again, with each web link and image numbered. The frame reports
 * only a number, and the app looks it up on its own side.
 */
export function prepareOrgArtifactFrame(stored: string): OrgArtifactFrameDocument {
  const $ = cheerio.load(cleanOrgArtifactHtml(stored).html);
  const links: string[] = [];

  $('a[href]').each((_, element) => {
    const href = $(element).attr('href') ?? '';
    if (href.startsWith('#')) return;
    $(element)
      .removeAttr('href')
      .attr({ 'data-b4m-link': String(links.length), role: 'link', tabindex: '0' });
    links.push(href);
  });

  let images = 0;
  $('img').each((_, element) => {
    // An image inside a link opens the link, and one inside a button is not a control of its own.
    if ($(element).closest('a, button, summary').length > 0) return;
    $(element).attr({ 'data-b4m-image': String(images), role: 'button', tabindex: '0' });
    images += 1;
  });

  return { html: $.html(), links };
}

type CleanCss = (css: string, context: 'declarationList') => string;

function cleanHtmlAttributes(element: string, attributes: Record<string, string>, cleanCss: CleanCss) {
  const kept = keepOnly(
    attributes,
    name =>
      HTML_ATTRIBUTES.has(name) ||
      /^aria-[a-z]+$/.test(name) ||
      (/^data-[\w.-]+$/.test(name) && !RESERVED_ATTRIBUTE.test(name))
  );
  if (element === 'img') kept.src = attributes.src.trim();
  // A button outside a form only submits when it says so, and here there is nothing to submit.
  if (element === 'button') kept.type = 'button';
  if (element === 'a') {
    const href = keptHref(attributes.href);
    if (href) kept.href = href;
  }
  return withStyle(kept, attributes.style, cleanCss);
}

function cleanSvgAttributes(attributes: Record<string, string>, cleanCss: CleanCss) {
  const kept: Record<string, string> = {};
  for (const [attribute, value] of Object.entries(attributes)) {
    const name = attribute.toLowerCase();
    if (name === 'style' || SVG_ADDRESS_ATTRIBUTES.has(name) || !SVG_ATTRIBUTE.test(name)) continue;
    // Presentation attributes are CSS values, so fill="url(...)" follows the same rule as a stylesheet.
    if (/[(\\]/.test(value) && sanitizeCss(`${name}:${value}`, 'declarationList').outsideReferences > 0) continue;
    kept[attribute] = value;
  }
  const local = (attributes.href ?? attributes['xlink:href'] ?? '').trim();
  if (/^#[\w.:-]+$/.test(local)) kept.href = local;
  return withStyle(kept, attributes.style, cleanCss);
}

function withStyle(kept: Record<string, string>, style: string | undefined, cleanCss: CleanCss) {
  const css = style ? cleanCss(style, 'declarationList') : '';
  return css ? { ...kept, style: css } : kept;
}

/** Web and email addresses, and places within the page. Anything else is not a link. */
function keptHref(value: string | undefined): string | null {
  const href = value?.trim() ?? '';
  if (href.startsWith('#')) return href;
  if (!URL.canParse(href)) return null;
  const url = new URL(href);
  return ['http:', 'https:', 'mailto:'].includes(url.protocol) ? url.href : null;
}

function missingImage($: cheerio.CheerioAPI, alt: string | undefined) {
  const placeholder = $('<span></span>').attr(
    'style',
    'display:inline-block;padding:.5em .75em;border:1px dashed;opacity:.7;font-size:.875em'
  );
  if (alt?.trim()) placeholder.attr('title', alt.trim());
  return placeholder.text('Image not included');
}

function keepOnly(attributes: Record<string, string>, keep: (name: string) => boolean): Record<string, string> {
  return Object.fromEntries(Object.entries(attributes).filter(([name]) => keep(name.toLowerCase())));
}

/** Script and style nodes have their own node types, which `isTag` also accepts. */
const isPageElement = (node: AnyNode): node is Element => isTag(node);

const isDoctype = (node: AnyNode): boolean => !isComment(node) && 'name' in node && node.name === '!doctype';
