import * as cheerio from 'cheerio';
import { Element, Text, isTag, isText, type AnyNode, type ChildNode, type ParentNode } from 'domhandler';
import { Parser } from 'parse5';
import { adapter as domAdapter } from 'parse5-htmlparser2-tree-adapter';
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

/** The page is larger or more deeply nested than cleaning can handle in reasonable time. */
export class OrgArtifactTooComplexError extends Error {
  constructor() {
    super('This page is too large or complex to share.');
    this.name = 'OrgArtifactTooComplexError';
  }
}

/** Removed with everything inside them. Other elements that are not allowed lose their tag and keep their content. */
const REMOVED_ELEMENTS = new Set([
  'script', 'noscript', 'template', 'iframe', 'frame', 'frameset', 'object', 'embed', 'applet', 'portal',
  'base', 'meta', 'link', 'title', 'textarea', 'select', 'option', 'datalist', 'audio', 'video',
  'source', 'track', 'canvas', 'map', 'area', 'xmp', 'plaintext', 'noembed', 'noframes', 'slot',
]); // prettier-ignore

/** Removed elements the reader would notice missing, so the person sharing is told. */
const NOTICEABLE_ELEMENTS = new Set([
  'iframe', 'object', 'embed', 'textarea', 'select', 'audio', 'video', 'canvas',
]); // prettier-ignore

const HTML_ELEMENTS = new Set([
  'html', 'head', 'body', 'style', 'article', 'aside', 'section', 'nav', 'header', 'footer', 'main', 'address',
  'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'hgroup', 'div', 'span', 'p', 'pre', 'blockquote', 'hr', 'br', 'wbr',
  'ul', 'ol', 'li', 'dl', 'dt', 'dd', 'menu', 'figure', 'figcaption', 'img', 'a', 'button',
  'label', 'fieldset', 'legend', 'output', 'input', 'dialog', 'search',
  'table', 'caption', 'colgroup', 'col', 'thead', 'tbody', 'tfoot', 'tr', 'td', 'th',
  'details', 'summary', 'progress', 'meter', 'abbr', 'b', 'bdi', 'bdo', 'cite', 'code', 'data', 'del', 'dfn',
  'em', 'i', 'ins', 'kbd', 'mark', 'q', 'rp', 'rt', 'ruby', 's', 'samp', 'small', 'strong', 'sub', 'sup',
  'time', 'u', 'var', 'center', 'font', 'big', 'tt', 'strike',
]); // prettier-ignore

/** foreignObject and switch are here because diagram tools put their labels in them. */
const SVG_ELEMENTS = new Set([
  'svg', 'g', 'defs', 'symbol', 'use', 'path', 'rect', 'circle', 'ellipse', 'line', 'polyline', 'polygon', 'a',
  'image', 'style', 'switch', 'foreignobject',
  'text', 'tspan', 'textpath', 'lineargradient', 'radialgradient', 'stop', 'clippath', 'mask', 'pattern', 'marker',
  'filter', 'fegaussianblur', 'feoffset', 'feblend', 'femerge', 'femergenode', 'feflood', 'fecomposite',
  'fecolormatrix', 'fedropshadow', 'fecomponenttransfer', 'fefuncr', 'fefuncg', 'fefuncb', 'fefunca',
  'femorphology', 'feturbulence', 'fedisplacementmap', 'feconvolvematrix', 'fediffuselighting',
  'fespecularlighting', 'fedistantlight', 'fepointlight', 'fespotlight', 'fetile', 'title', 'desc',
]); // prettier-ignore

const MATH_ELEMENTS = new Set([
  'math', 'semantics', 'mrow', 'mi', 'mo', 'mn', 'ms', 'mtext', 'mspace', 'mfrac', 'msqrt', 'mroot', 'mstyle',
  'mpadded', 'mphantom', 'menclose', 'msub', 'msup', 'msubsup', 'munder', 'mover', 'munderover',
  'mmultiscripts', 'mprescripts', 'none', 'mtable', 'mtr', 'mtd', 'mfenced', 'maction', 'merror',
]); // prettier-ignore

/** A second copy of the formula in another notation, which browsers do not show. */
const MATH_ANNOTATIONS = new Set(['annotation', 'annotation-xml']);

const HTML_ATTRIBUTES = new Set([
  'id', 'class', 'title', 'lang', 'dir', 'role', 'hidden', 'alt', 'width', 'height', 'align', 'valign', 'bgcolor',
  'color', 'face', 'size', 'border', 'cellpadding', 'cellspacing', 'colspan', 'rowspan', 'headers', 'scope', 'span',
  'start', 'reversed', 'type', 'value', 'max', 'min', 'low', 'high', 'optimum', 'open', 'datetime', 'cite',
  'for', 'checked', 'disabled', 'popover', 'popovertarget', 'popovertargetaction',
]); // prettier-ignore

/** Old-style anchors, radio groups and one-open-at-a-time details. */
const NAMED_ELEMENTS = new Set(['a', 'input', 'details']);

/** SVG and MathML attributes are geometry and presentation, apart from these. */
const DRAWING_ATTRIBUTE = /^(?!on)[a-z][a-z-]*[0-9]?$/;
const DRAWING_ADDRESS_ATTRIBUTES = new Set([
  'href', 'src', 'srcset', 'background', 'poster', 'altimg', 'cdgroup', 'definitionurl', 'xmlns', 'xlink', 'base',
  'target', 'ping', 'action', 'formaction',
]); // prettier-ignore

const DATA_ATTRIBUTE = /^data-[\w.-]+$/;
/** Our own markers. A page may not bring them, or a click could be reported under someone else's number. */
const RESERVED_ATTRIBUTE = /^data-b4m-/;
const DATA_IMAGE = /^data:image\/(?:png|jpe?g|gif|webp|avif|bmp|x-icon|vnd\.microsoft\.icon|svg\+xml)[;,]/i;
const OUTSIDE_ADDRESS = /^\s*(?:[a-z][a-z0-9+.-]*:)?\/\//i;
const EXECUTABLE_SCRIPT_TYPE = /^(?:|module|importmap|(?:text|application)\/(?:x-)?(?:java|ecma)script|text\/babel)$/i;

/** Far beyond any real page. */
const MAX_DEPTH = 512;
const MAX_ELEMENTS = 100_000;
const MAX_BYTES = 10_000_000;
/** Real pages take well under a second. A few kinds of invalid page make the parser itself slow. */
const MAX_MILLISECONDS = 3_000;
/** How much is parsed between looks at the clock. */
const PARSED_AT_ONCE = 4_096;
/** A page settles in one pass, or two when its nesting is invalid. */
const MAX_PASSES = 4;

const HTML_NAMESPACE = 'http://www.w3.org/1999/xhtml';
const SVG_NAMESPACE = 'http://www.w3.org/2000/svg';
const MATH_NAMESPACE = 'http://www.w3.org/1998/Math/MathML';

/**
 * Turn an author's HTML into the version an organization keeps: its content and styling, with nothing that
 * runs and nothing that loads from elsewhere. Run on save and again on show, so a stricter rule added later
 * also covers copies saved before it. Cleaning clean HTML changes nothing.
 *
 * Throws OrgArtifactTooComplexError for a page too large or deep to clean.
 */
export function cleanOrgArtifactHtml(source: string): CleanOrgArtifactHtml {
  const deadline = performance.now() + MAX_MILLISECONDS;
  const first = cleanOnce(source, deadline);
  let html = first.html;
  // Invalid nesting can parse differently once its unknown tags are gone. Repeat until what we keep is what
  // a browser will read. The last pass reads exactly what is returned, so it is also within the limits.
  for (let pass = 1; pass < MAX_PASSES; pass += 1) {
    const next = cleanOnce(html, deadline).html;
    if (next === html) return { html, notes: first.notes };
    html = next;
  }
  throw new OrgArtifactTooComplexError();
}

/**
 * Parse as a browser would, giving up on a page past the limits. They count what the parser builds, not what
 * the source looks like: it repeats unclosed formatting tags, so a small page can grow a thousandfold.
 */
function parseWithinLimits(source: string, deadline: number): cheerio.CheerioAPI {
  if (Buffer.byteLength(source) > MAX_BYTES) throw new OrgArtifactTooComplexError();

  let elements = 0;
  let attributeLength = 0;
  const treeAdapter: typeof domAdapter = {
    ...domAdapter,
    createElement(name, namespace, attributes) {
      elements += 1;
      for (const attribute of attributes) attributeLength += attribute.value.length;
      if (elements > MAX_ELEMENTS || attributeLength > MAX_BYTES) throw new OrgArtifactTooComplexError();
      return domAdapter.createElement(name, namespace, attributes);
    },
  };

  // Fed in pieces, as parse5's own stream does, so one slow page cannot hold the process.
  const parser = new Parser({ treeAdapter });
  for (let start = 0; start < source.length; start += PARSED_AT_ONCE) {
    if (performance.now() > deadline) throw new OrgArtifactTooComplexError();
    parser.tokenizer.write(source.slice(start, start + PARSED_AT_ONCE), false);
  }
  parser.tokenizer.write('', true);
  return cheerio.load(parser.document);
}

function cleanOnce(source: string, deadline: number): CleanOrgArtifactHtml {
  const $ = parseWithinLimits(source, deadline);
  const notes: CleanOrgArtifactHtml['notes'] = { interactive: false, missingImages: 0, missingStyles: 0 };

  const cleanCss = (css: string): string => {
    const cleaned = sanitizeCss(css);
    notes.missingStyles += cleaned.outsideReferences;
    return cleaned.css;
  };

  /** What takes the node's place: itself, its content, a placeholder or nothing. */
  const clean = (node: ChildNode, depth: number): ChildNode[] => {
    if (isText(node) || isDoctype(node)) return [node];
    if (!isTag(node)) return [];
    if (depth > MAX_DEPTH) throw new OrgArtifactTooComplexError();

    const name = node.name.toLowerCase();
    if (Object.keys(node.attribs).some(attribute => attribute.toLowerCase().startsWith('on'))) notes.interactive = true;

    const inSvg = node.namespace === SVG_NAMESPACE;
    const inMath = node.namespace === MATH_NAMESPACE;

    if (inSvg && (name === 'title' || name === 'desc')) {
      setChildren(node, [new Text(node.children.map(child => wordsOf(child)).join(''))]);
      node.attribs = {};
      return [node];
    }
    if (REMOVED_ELEMENTS.has(name) || (name === 'input' && !isTickBox(node))) {
      noteRemoved(node, name, notes);
      return [];
    }

    if (name === 'style' && !inMath) {
      const css = new Text(cleanCss(textOf(node)));
      node.attribs = keepOnly(node.attribs, attribute => attribute === 'media');
      setChildren(node, [css]);
      return [node];
    }
    if (name === 'img' || (inSvg && name === 'image')) {
      const address = (inSvg ? drawingHref(node.attribs) : imageAddress(node.attribs)).trim();
      // An image with no address shows nothing: usually an empty slot that a script would have filled.
      if (!address) return [];
      if (!DATA_IMAGE.test(address)) {
        notes.missingImages += 1;
        return inSvg ? [] : [missingImage(node.attribs.alt)];
      }
      if (!inSvg) node.attribs.src = address;
    }

    if (inMath && MATH_ANNOTATIONS.has(name)) return [];
    setChildren(
      node,
      node.children.flatMap(child => clean(child, depth + 1))
    );

    if (inMath) {
      // Only the words of other markup: different parsers read it differently inside a formula.
      const parts = node.children.map(child =>
        isTag(child) && child.namespace !== MATH_NAMESPACE ? new Text(wordsOf(child)) : child
      );
      if (!MATH_ELEMENTS.has(name)) return parts;
      setChildren(node, parts);
      node.attribs = cleanDrawingAttributes(name, node.attribs, cleanCss);
      return [node];
    }
    if (inSvg) {
      if (!SVG_ELEMENTS.has(name)) return [];
      node.attribs = cleanDrawingAttributes(name, node.attribs, cleanCss);
      return [node];
    }

    if (node.namespace !== HTML_NAMESPACE) return [];
    // A box like any other here, so it keeps its layout; there is nowhere to submit it to.
    if (name === 'form') node.name = 'div';
    else if (!HTML_ELEMENTS.has(name)) return node.children;
    node.attribs = cleanHtmlAttributes(name, node.attribs, cleanCss);
    return [node];
  };

  const root = $.root()[0];
  setChildren(
    root,
    root.children.flatMap(node => clean(node, 0))
  );
  return { html: serialize($), notes };
}

function noteRemoved(node: Element, name: string, notes: CleanOrgArtifactHtml['notes']): void {
  const hiddenField = name === 'input' && /^hidden$/i.test(node.attribs.type ?? '');
  if (NOTICEABLE_ELEMENTS.has(name) || (name === 'input' && !hiddenField)) notes.interactive = true;
  if (name === 'link' && /\bstylesheet\b/i.test(node.attribs.rel ?? '')) notes.missingStyles += 1;
  if (name !== 'script') return;
  if (EXECUTABLE_SCRIPT_TYPE.test((node.attribs.type ?? '').trim())) notes.interactive = true;
  // Tailwind's browser build is a script that writes the page's styles.
  if (/tailwind/i.test(node.attribs.src ?? '')) notes.missingStyles += 1;
}

/**
 * The document the frame is given: cleaned again, with each web link and image numbered. The frame reports
 * only a number, and the app looks it up on its own side.
 */
export function prepareOrgArtifactFrame(stored: string): OrgArtifactFrameDocument {
  const $ = cheerio.load(cleanOrgArtifactHtml(stored).html);
  const links: string[] = [];

  $('a').each((_, element) => {
    const href = $(element).attr('href');
    if (!href || href.startsWith('#')) return;
    // Still a link, so it looks and focuses like one, but to a place that does not exist.
    $(element).attr({ href: `#b4m-link-${links.length}`, 'data-b4m-link': String(links.length) });
    links.push(href);
  });

  let images = 0;
  $('img').each((_, element) => {
    // An image inside a link opens the link, and one inside a button is not a control of its own.
    if ($(element).closest('a, button, summary, label').length > 0) return;
    $(element).attr({ 'data-b4m-image': String(images), role: 'button', tabindex: '0' });
    images += 1;
  });

  return { html: serialize($), links };
}

type CleanCss = (css: string) => string;

function cleanHtmlAttributes(element: string, attributes: Record<string, string>, cleanCss: CleanCss) {
  const kept = keepOnly(
    attributes,
    name =>
      HTML_ATTRIBUTES.has(name) ||
      /^aria-[a-z]+$/.test(name) ||
      isPageDataAttribute(name) ||
      (name === 'name' && NAMED_ELEMENTS.has(element))
  );
  if (element === 'img') kept.src = attributes.src;
  // A button outside a form only submits when it says so, and here there is nothing to submit.
  if (element === 'button') kept.type = 'button';
  if (element === 'a') {
    const href = keptHref(attributes.href);
    if (href) kept.href = href;
  }
  return withStyle(kept, attributes.style, cleanCss);
}

function cleanDrawingAttributes(element: string, attributes: Record<string, string>, cleanCss: CleanCss) {
  const kept: Record<string, string> = {};
  for (const [attribute, value] of Object.entries(attributes)) {
    const name = attribute.toLowerCase();
    if (name === 'style' || DRAWING_ADDRESS_ATTRIBUTES.has(name)) continue;
    if (!DRAWING_ATTRIBUTE.test(name) && !isPageDataAttribute(name)) continue;
    if (OUTSIDE_ADDRESS.test(value)) continue;
    // Presentation attributes are CSS values, so fill="url(...)" follows the same rule as a stylesheet.
    if (/[(\\]/.test(value) && sanitizeCss(`${name}:${value}`).outsideReferences > 0) continue;
    kept[attribute] = value;
  }
  const href = drawingHref(attributes).trim();
  if (element === 'a') {
    const link = keptHref(href);
    if (link) kept.href = link;
  } else if (element === 'image' || /^#\S+$/.test(href)) {
    kept.href = href;
  }
  return withStyle(kept, attributes.style, cleanCss);
}

/** The image's own address, or the first one it offers when it only has a list for different screens. */
const imageAddress = (attributes: Record<string, string>): string =>
  attributes.src?.trim() || (attributes.srcset ?? '').trim().split(/\s/)[0];

const drawingHref = (attributes: Record<string, string>): string => attributes.href ?? attributes['xlink:href'] ?? '';

const isPageDataAttribute = (name: string): boolean => DATA_ATTRIBUTE.test(name) && !RESERVED_ATTRIBUTE.test(name);

/** Tick boxes and radio buttons work without scripts and hold nothing a reader typed. */
const isTickBox = (node: Element): boolean => /^(?:checkbox|radio)$/i.test((node.attribs.type ?? '').trim());

function withStyle(kept: Record<string, string>, style: string | undefined, cleanCss: CleanCss) {
  const css = style ? cleanCss(style) : '';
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

function missingImage(alt: string | undefined): Element {
  const placeholder = new Element('span', {
    style: 'display:inline-block;padding:.5em .75em;border:1px dashed;opacity:.7;font-size:.875em',
    ...(alt?.trim() ? { title: alt.trim() } : {}),
  });
  placeholder.namespace = HTML_NAMESPACE;
  setChildren(placeholder, [new Text('Image not included')]);
  return placeholder;
}

/** Replaces all children at once; removing them one by one is slow on a page with many. */
function setChildren(parent: ParentNode, children: ChildNode[]): void {
  parent.children = children;
  children.forEach((child, index) => {
    child.parent = parent;
    child.prev = children[index - 1] ?? null;
    child.next = children[index + 1] ?? null;
  });
}

/** Parsers drop one line break right after `<pre>`, so one that belongs to the text is written twice. */
function serialize($: cheerio.CheerioAPI): string {
  $('pre').each((_, element) => {
    const first = element.children[0];
    if (first && isText(first) && first.data.startsWith('\n')) first.data = `\n${first.data}`;
  });
  return $.html();
}

function keepOnly(attributes: Record<string, string>, keep: (name: string) => boolean): Record<string, string> {
  return Object.fromEntries(Object.entries(attributes).filter(([name]) => keep(name.toLowerCase())));
}

const textOf = (node: Element): string => node.children.map(child => (isText(child) ? child.data : '')).join('');

/** What a reader would see of a node, without its markup. */
function wordsOf(node: AnyNode, depth = 0): string {
  if (depth > MAX_DEPTH) throw new OrgArtifactTooComplexError();
  if (isText(node)) return node.data;
  if (!isTag(node) || node.name === 'style' || REMOVED_ELEMENTS.has(node.name)) return '';
  return node.children.map(child => wordsOf(child, depth + 1)).join('');
}

const isDoctype = (node: AnyNode): boolean => 'name' in node && node.name === '!doctype';
