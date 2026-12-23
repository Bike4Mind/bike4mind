import { constants } from 'node:fs';
import { lstat, open, opendir, realpath } from 'node:fs/promises';
import { basename, isAbsolute, join, posix, relative, sep } from 'node:path';
import { imageSize } from '../media/imageFile';

/**
 * Reads a linked project folder for a Studio production with plain code and no model call: a short fixed list of
 * files (package.json, README, index.html, the theme stylesheets plus up to three `.css` files index.html links, the
 * Tailwind config, and theme or token files in workspace packages), the logo's path and the headers of images that
 * may be screenshots. Nothing outside that list is opened, so build output, lock files, tests, `.env` and key
 * material are never read. The result feeds Direct's project kit (projectKit.ts), the local scenes
 * (localGeneration/keyFrameBrand.ts) and the Brief's pre-fill.
 */

export interface ProjectScan {
  folder: string;
  name?: string;
  tagline?: string;
  summary?: string;
  /** Headline and button text from the page, to quote verbatim on screen. */
  copy: string[];
  /** #rrggbb, brand-named variables first. */
  colors: string[];
  fontFamily?: string;
  /** The logo's real path, inside `folder`. */
  logoPath?: string;
  /** A static index.html that can be loaded for screenshots. */
  pagePath?: string;
  /** Image files that look like product screenshots, real paths inside `folder`, for a folder with no page. */
  screenPaths?: string[];
  /** The README's alt text for those of `screenPaths` it shows, by path. */
  screenAlts?: Record<string, string>;
}

const MAX_TEXT_BYTES = 256 * 1024;
const MAX_IMAGE_BYTES = 20 * 1024 * 1024;
const SCREENS_MAX = 6;
/** Workspace packages looked into under each of apps/ and packages/. */
const PACKAGES_MAX = 24;
/** Entries read from one directory listing. */
const LIST_MAX = 200;
const SUMMARY_MAX = 600;
const TEXT_MAX = 160;
const COPY_MAX = 6;
const COLORS_MAX = 8;

const SKIP_DIRECTORIES = new Set([
  'node_modules',
  'dist',
  'build',
  'out',
  'target',
  'vendor',
  'coverage',
  '.git',
  '.next',
  '.nuxt',
  '.output',
  '.svelte-kit',
  '.turbo',
  '.cache',
  '.vercel',
  '.netlify',
  'test',
  'tests',
  '__tests__',
  '__mocks__',
  'e2e',
  'spec',
  'fixtures',
]);

const SKIP_FILES = [
  /^\.env/i,
  /^\.(npmrc|netrc|pypirc|htpasswd|git-credentials)$/i,
  /\.(pem|key|p8|p12|pfx|crt|cer|der|jks|keystore|asc|gpg|kdbx)$/i,
  /^id_(rsa|dsa|ecdsa|ed25519)/i,
  /(secret|credential|passw|private[-_]?key)/i,
  /\.lock$/i,
  /\.lockb$/i,
  /^(package-lock\.json|npm-shrinkwrap\.json|pnpm-lock\.yaml)$/i,
  /\.(test|spec)\.[a-z0-9]+$/i,
  /\.min\.(js|css)$/i,
  /\.map$/i,
];

/** Whether a folder-relative path may be read at all: no build output, tests, lock files or key material. */
export function isScannablePath(relativePath: string): boolean {
  const parts = relativePath.split(/[\\/]+/).filter(part => part && part !== '.');
  if (!parts.length || parts.includes('..')) return false;
  if (parts.slice(0, -1).some(part => SKIP_DIRECTORIES.has(part.toLowerCase()))) return false;
  const name = parts[parts.length - 1]!;
  return !SKIP_FILES.some(rule => rule.test(name));
}

/** True when `path` is strictly inside `root`; both must already be real paths. */
export function isInsideFolder(root: string, path: string): boolean {
  const fromRoot = relative(root, path);
  return fromRoot !== '' && fromRoot !== '..' && !fromRoot.startsWith(`..${sep}`) && !isAbsolute(fromRoot);
}

function globToRegExp(glob: string): string {
  let out = '';
  for (let i = 0; i < glob.length; i++) {
    const char = glob[i]!;
    if (char === '*') {
      if (glob[i + 1] !== '*') {
        out += '[^/]*';
        continue;
      }
      i++;
      if (glob[i + 1] === '/') {
        i++;
        out += '(.*/)?';
      } else out += '.*';
    } else if (char === '?') out += '[^/]';
    else if (char === '[') {
      const end = glob.indexOf(']', i + 2);
      if (end === -1) {
        out += '\\[';
        continue;
      }
      out += `[${glob
        .slice(i + 1, end)
        .replace(/^!/, '^')
        .replace(/\\/g, '\\\\')}]`;
      i = end;
    } else out += char.replace(/[.+^${}()|[\]\\]/, '\\$&');
  }
  return out;
}

/**
 * A conservative reading of the root .gitignore only (nested ones and .git/info/exclude are not read): every
 * non-negated pattern hides what it names. Ignored files are often local secrets, so over-matching is the safe side.
 */
export function gitignoreMatcher(text: string): (relativePath: string) => boolean {
  const rules: RegExp[] = [];
  for (const raw of text.split(/\r?\n/)) {
    let line = raw.trim();
    if (!line || line.startsWith('#') || line.startsWith('!')) continue;
    line = line.replace(/\/+$/, '');
    const anchored = line.startsWith('/') || line.slice(0, -1).includes('/');
    line = line.replace(/^\/+/, '');
    if (!line) continue;
    try {
      rules.push(new RegExp(`${anchored ? '^' : '(^|/)'}${globToRegExp(line)}(/.*)?$`));
    } catch {
      // A malformed class such as `[z-a]`, which matches nothing in git either.
    }
  }
  return relativePath => {
    const path = relativePath.split(sep).join('/');
    return rules.some(rule => rule.test(path));
  };
}

const SECRET_LINE = /(api[_-]?key|secret|token|passw|bearer|authorization|private[_-]?key)\s*[:=]/i;
const LONG_TOKEN = /[A-Za-z0-9_+/=-]{32,}/;
const EMAIL = /[^\s@<>()]+@[^\s@<>()]+\.[a-z]{2,}/i;
const URL_USERINFO = /\b[a-z][\w+.-]*:\/\/[^\s/@]*:[^\s/@]*@/i;
const AWS_KEY_ID = /\b(AKIA|ASIA)[A-Z0-9]{16}\b/;
// Only `max` characters are ever emitted, so the credential checks see only this much past it: EMAIL backtracks
// quadratically on a long unbroken run. The margin still covers a token straddling the cut.
const CLEAN_MARGIN = 64;

const codePoint = (value: number): string => (value > 0 && value <= 0x10ffff ? String.fromCodePoint(value) : ' ');

/** One line of plain text, or undefined when it is empty or looks like a credential or personal data. */
export function cleanText(value: string | undefined, max = TEXT_MAX): string | undefined {
  if (!value) return undefined;
  const text = value
    // `[^<>]` keeps the strip linear on a run of unclosed `<`.
    .replace(/<[^<>]*>/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&nbsp;/g, ' ')
    .replace(/&#(\d{1,7});/g, (_, digits: string) => codePoint(Number(digits)))
    .replace(/&#x([0-9a-f]{1,6});/gi, (_, hex: string) => codePoint(parseInt(hex, 16)))
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max + CLEAN_MARGIN);
  if (
    !text ||
    SECRET_LINE.test(text) ||
    LONG_TOKEN.test(text) ||
    AWS_KEY_ID.test(text) ||
    URL_USERINFO.test(text) ||
    EMAIL.test(text)
  ) {
    return undefined;
  }
  return text.length > max ? `${text.slice(0, max - 3).trimEnd()}...` : text;
}

/** `text` with every `open`...`close` span replaced; an unclosed `open` is left as is. Linear, unlike `[\s\S]*?`. */
function stripBetween(text: string, open: string, close: string, replacement = ''): string {
  let out = '';
  let from = 0;
  for (let start = text.indexOf(open); start !== -1; start = text.indexOf(open, from)) {
    const end = text.indexOf(close, start + open.length);
    if (end === -1) break;
    out += text.slice(from, start) + replacement;
    from = end + close.length;
  }
  return out + text.slice(from);
}

export function parsePackageJson(text: string): { name?: string; description?: string } {
  try {
    const parsed = JSON.parse(text) as { name?: unknown; description?: unknown };
    const name = typeof parsed.name === 'string' ? parsed.name.replace(/^@[^/]+\//, '') : undefined;
    const description = typeof parsed.description === 'string' ? parsed.description : undefined;
    return { name: cleanText(name, 80), description: cleanText(description, SUMMARY_MAX) };
  } catch {
    return {};
  }
}

/** The README's first heading and first prose paragraph; badges, code, lists and links' targets are dropped. */
export function parseReadme(text: string): { title?: string; summary?: string } {
  const withoutCode = stripBetween(stripBetween(text, '```', '```', '\n\n'), '<!--', '-->');
  const title = cleanText(/^#\s+(.+)$/m.exec(withoutCode)?.[1]?.replace(/[*_`]/g, ''), 80);
  for (const block of withoutCode.split(/\n\s*\n/)) {
    const lines = block
      .split('\n')
      .map(line => line.trim())
      .filter(line => line && !/^(#|[-*+>|]|\d+\.|!\[|\[!\[|<)/.test(line));
    if (!lines.length) continue;
    const prose = lines
      .join(' ')
      .slice(0, SUMMARY_MAX * 4)
      .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
      .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
      .replace(/[*_`]/g, '');
    const summary = cleanText(prose, SUMMARY_MAX);
    if (summary && summary.length >= 20) return { title, summary };
  }
  return { title };
}

const attribute = (tag: string, name: string): string | undefined =>
  new RegExp(`\\s${name}\\s*=\\s*("([^"]*)"|'([^']*)')`, 'i')
    .exec(tag)
    ?.slice(2)
    .find(value => value !== undefined);

function metaContent(html: string, key: string): string | undefined {
  for (const tag of html.match(/<meta\b[^<>]*>/gi) ?? []) {
    if ((attribute(tag, 'name') ?? attribute(tag, 'property'))?.toLowerCase() === key) return attribute(tag, 'content');
  }
  return undefined;
}

interface Element {
  attributes: string;
  inner: string;
  start: number;
  end: number;
  tag: string;
}

/**
 * Each closed `<tag ...>inner</tag>` of the given tags (a regex alternation), in order. The close tag is searched
 * for separately so a run of unclosed tags stays linear, where a lazy `[\s\S]*?` match would go quadratic.
 */
function* elements(html: string, tags: string): Generator<Element, undefined> {
  const opener = new RegExp(`<(${tags})\\b([^<>]*)>`, 'gi');
  const unclosed = new Set<string>();
  for (let match = opener.exec(html); match; match = opener.exec(html)) {
    const tag = match[1]!.toLowerCase();
    if (unclosed.has(tag)) continue;
    const closer = new RegExp(`</${tag}>`, 'gi');
    closer.lastIndex = opener.lastIndex;
    const close = closer.exec(html);
    if (!close) {
      unclosed.add(tag);
      continue;
    }
    yield {
      tag,
      attributes: match[2]!,
      inner: html.slice(opener.lastIndex, close.index),
      start: match.index,
      end: closer.lastIndex,
    };
    opener.lastIndex = closer.lastIndex;
  }
}

function stripElements(html: string, tags: string): string {
  let out = '';
  let from = 0;
  for (const element of elements(html, tags)) {
    out += html.slice(from, element.start);
    from = element.end;
  }
  return out + html.slice(from);
}

const firstElementText = (html: string, tag: string): string | undefined => elements(html, tag).next().value?.inner;

export interface PageFacts {
  title?: string;
  description?: string;
  headline?: string;
  ctas: string[];
  ogImage?: string;
  icon?: string;
  stylesheets: string[];
}

export function parseHtml(html: string): PageFacts {
  const body = stripElements(html, 'script|style');
  const ctas: string[] = [];
  for (const element of elements(body, 'button|a')) {
    const isCta = element.tag === 'button' || /class\s*=\s*["'][^"']*\b(btn|button|cta)/i.test(element.attributes);
    const text = isCta ? cleanText(element.inner, 40) : undefined;
    if (text && text.length > 1 && !ctas.includes(text)) ctas.push(text);
    if (ctas.length >= 4) break;
  }
  const links = html.match(/<link\b[^<>]*>/gi) ?? [];
  const linkHref = (rel: RegExp) => {
    const tag = links.find(link => rel.test(attribute(link, 'rel') ?? ''));
    return tag ? attribute(tag, 'href') : undefined;
  };
  return {
    title: cleanText(firstElementText(html, 'title'), 80),
    description: cleanText(metaContent(html, 'description') ?? metaContent(html, 'og:description'), SUMMARY_MAX),
    headline: cleanText(firstElementText(body, 'h1')),
    ctas,
    ogImage: metaContent(html, 'og:image'),
    icon: linkHref(/(^|\s)(apple-touch-icon|icon)(\s|$)/i),
    stylesheets: links
      .filter(link => /(^|\s)stylesheet(\s|$)/i.test(attribute(link, 'rel') ?? ''))
      .map(link => attribute(link, 'href'))
      .filter((href): href is string => !!href)
      .slice(0, 3),
  };
}

const GENERIC_FONTS = new Set([
  'serif',
  'sans-serif',
  'monospace',
  'cursive',
  'fantasy',
  'system-ui',
  'ui-sans-serif',
  'ui-serif',
  'ui-monospace',
  'ui-rounded',
  '-apple-system',
  'blinkmacsystemfont',
  'inherit',
  'initial',
  'unset',
]);

/** The first named family in a CSS font list, skipping generic families and var() references. */
export function firstFontFamily(value: string): string | undefined {
  for (const raw of value.split(',')) {
    const family = raw
      .trim()
      .replace(/^['"]|['"]$/g, '')
      .trim();
    if (!family || family.includes('(') || GENERIC_FONTS.has(family.toLowerCase())) continue;
    if (/^[\d.]/.test(family)) return undefined;
    return /^[\w .-]{1,100}$/.test(family) ? family : undefined;
  }
  return undefined;
}

function hexColor(value: string): string | undefined {
  const hex = /#([0-9a-f]{3}|[0-9a-f]{6}|[0-9a-f]{8})\b/i.exec(value)?.[1];
  if (hex) {
    const six = hex.length === 3 ? [...hex].map(digit => digit + digit).join('') : hex.slice(0, 6);
    return `#${six.toLowerCase()}`;
  }
  const rgb = /rgba?\(\s*(\d{1,3})[\s,]+(\d{1,3})[\s,]+(\d{1,3})/i.exec(value);
  if (!rgb) return undefined;
  const channels = rgb.slice(1, 4).map(Number);
  if (channels.some(channel => channel > 255)) return undefined;
  return `#${channels.map(channel => channel.toString(16).padStart(2, '0')).join('')}`;
}

const BRAND_NAME = /(brand|primary|accent|secondary|highlight|main)/i;
const NEUTRAL = new Set(['#ffffff', '#000000']);
const PAGE_NAME =
  /^(?!.*(code|card|btn|button|input|nav|header|footer|hover|muted))(.*-)?(bg|background|page|canvas)(-(color|body|base|default))?$/i;

/**
 * Brand-named colours first, then the page background, then the rest in file order, with plain white and black last.
 * The background goes ahead of greys because scenePalette takes the first page-like colour as the scene's.
 */
function rankColors(entries: Array<{ name: string; color: string }>): string[] {
  const ordered = [
    ...entries.filter(entry => BRAND_NAME.test(entry.name) && chroma(entry.color) > ACCENT_CHROMA),
    ...entries.filter(entry => PAGE_NAME.test(entry.name)).slice(0, 1),
    ...entries.filter(entry => BRAND_NAME.test(entry.name) && !NEUTRAL.has(entry.color)),
    ...entries.filter(entry => !BRAND_NAME.test(entry.name) && !NEUTRAL.has(entry.color)),
    ...entries.filter(entry => NEUTRAL.has(entry.color)),
  ];
  return [...new Set(ordered.map(entry => entry.color))].slice(0, COLORS_MAX);
}

const FONT_FAMILY_VARIABLE = /^(?!.*(size|weight|height|spacing|style|feature|variation|mono|code))(.*-)?font(-|$)/i;

/** Colours and the font from a stylesheet's `:root` / `@theme` variables and its body font. */
export function parseCssTheme(css: string): { colors: string[]; fontFamily?: string } {
  const text = stripBetween(css, '/*', '*/');
  const colors: Array<{ name: string; color: string }> = [];
  let fontFamily: string | undefined;
  const opener = /(?::root|@theme)\b[^{}]{0,200}\{/g;
  for (let match = opener.exec(text); match; match = opener.exec(text)) {
    const end = text.indexOf('}', opener.lastIndex);
    if (end === -1) break;
    const block = text.slice(opener.lastIndex, end);
    opener.lastIndex = end + 1;
    for (const declaration of block.matchAll(/(?<![\w-])--([\w-]+)\s*:\s*([^;]+);?/g)) {
      const [name, value] = [declaration[1]!, declaration[2]!];
      if (FONT_FAMILY_VARIABLE.test(name)) fontFamily ??= firstFontFamily(value);
      const color = hexColor(value);
      if (color) colors.push({ name, color });
    }
  }
  if (!fontFamily) {
    const body = /(?:^|[\s,}])(?:html|body|:root)\s*\{[^{}]*?font-family\s*:\s*([^;}]+)/.exec(text);
    if (body) fontFamily = firstFontFamily(body[1]!);
  }
  return { colors: rankColors(colors), ...(fontFamily ? { fontFamily } : {}) };
}

/** Hex colours keyed by name and the first sans or display family from a Tailwind config. */
export function parseTailwindConfig(source: string): { colors: string[]; fontFamily?: string } {
  const colors: Array<{ name: string; color: string }> = [];
  for (const match of source.matchAll(/['"]?(?<![\w-])([\w-]+)['"]?\s*:\s*['"](#[0-9a-fA-F]{3,8})['"]/g)) {
    const color = hexColor(match[2]!);
    if (color) colors.push({ name: match[1]!, color });
  }
  const fonts = /fontFamily\s*:\s*\{([^{}]*)\}/.exec(source)?.[1];
  const family = fonts ? /\[\s*['"]([^'"]+)['"]/.exec(fonts)?.[1] : undefined;
  const fontFamily = family ? firstFontFamily(family) : undefined;
  return { colors: rankColors(colors), ...(fontFamily ? { fontFamily } : {}) };
}

const chroma = (hex: string): number => {
  const channels = [1, 3, 5].map(at => parseInt(hex.slice(at, at + 2), 16));
  return Math.max(...channels) - Math.min(...channels);
};

const TOKEN =
  /\bconst\s+(\w{1,64})[^={;]{0,200}=\s*\{|(?<![\w-])([\w-]{1,64})['"]?\s{0,20}:\s{0,20}(?:(\{)|['"`](#[0-9a-fA-F]{3,8})['"`]|(\w{1,64})(?:\[['"]?([\w-]{1,64})['"]?\]|\.(\w{1,64})))|[{}]/g;
const PAGE_ROLE = /(^|\.)((background|bg)\.(body|page|default|base)|page|canvas)$/i;
const TEXT_ROLE = /(^|\.)((text|foreground)\.(primary|default|base)|ink)$/i;
const TEXT_PATH = /(^|\.)(text|foreground|ink)(\.|$)/i;
const ACCENT_NAMES = [/(^|\.)brand/i, /(^|\.)primary/i, /(^|\.)accent/i];
/** Nesting past this is not a theme, and joining its paths would go quadratic. */
const TOKEN_DEPTH_MAX = 12;
/** Below this spread between channels a colour reads as grey. */
const ACCENT_CHROMA = 60;

/**
 * The accent, page and text colours and the font from theme modules (`export const brand = { 500: '#...' }`), one
 * `ramp[step]` or `ramp.step` reference deep. The sources are matched as text, never run.
 */
export function parseThemeModules(sources: readonly string[]): { colors: string[]; fontFamily?: string } {
  const literals = new Map<string, string>();
  const found: Array<{ path: string; color?: string; ref?: string }> = [];
  let fontFamily: string | undefined;
  for (const source of sources) {
    const text = stripBetween(source, '/*', '*/').replace(/(^|\s)\/\/[^\n]*/g, '$1');
    const family =
      /fontFamily['"]?\s{0,20}:\s{0,20}(?:\{\s{0,200}[\w'"-]{1,64}\s{0,20}:\s{0,20})?(['"`])([^\n]{1,400})/.exec(text);
    if (family) fontFamily ??= firstFontFamily(family[2]!.split(family[1]!)[0]!);
    const stack: string[] = [];
    for (const match of text.matchAll(TOKEN)) {
      const [whole, constant, key, opens, hex, ramp, step, member] = match;
      if (constant) stack.push(constant);
      else if (key && opens) stack.push(key);
      else if (key) {
        if (stack.length > TOKEN_DEPTH_MAX) continue;
        const path = [...stack, key].filter(Boolean).join('.');
        const color = hex ? hexColor(hex) : undefined;
        if (color) literals.set(path, color);
        found.push({ path, ...(color ? { color } : {}), ...(ramp ? { ref: `${ramp}.${step ?? member}` } : {}) });
      } else if (whole === '{') stack.push('');
      else stack.pop();
    }
  }
  const entries = found.flatMap(({ path, color, ref }) => {
    const value = color ?? (ref ? literals.get(ref) : undefined);
    return value ? [{ path, color: value }] : [];
  });
  let accent: string | undefined;
  for (const name of ACCENT_NAMES) {
    const named = entries.filter(
      ({ path, color }) => name.test(path) && !TEXT_PATH.test(path) && chroma(color) > ACCENT_CHROMA
    );
    // The most saturated step stands for the whole ramp.
    accent = named.reduce<string | undefined>(
      (best, { color }) => (best && chroma(best) >= chroma(color) ? best : color),
      undefined
    );
    if (accent) break;
  }
  const page = entries.find(({ path }) => PAGE_ROLE.test(path));
  // Text from the same scheme as the page, so a dark page never gets the light scheme's text.
  const scheme = page?.path.split('.')[0];
  const ink = entries.find(({ path }) => TEXT_ROLE.test(path) && path.split('.')[0] === scheme);
  const colors = [accent, page?.color, ink?.color].filter((color): color is string => !!color);
  return { colors: [...new Set(colors)], ...(fontFamily ? { fontFamily } : {}) };
}

/** Local images a README shows, as written. */
export function readmeImages(text: string): { source: string; alt?: string }[] {
  const markdown = [...text.matchAll(/!\[([^[\]\n]{0,200})\]\(\s{0,20}([^)\s]{1,300})/g)].map(match => ({
    source: match[2],
    alt: match[1],
  }));
  const html = (text.match(/<img\b[^<>]*>/gi) ?? []).map(tag => ({
    source: attribute(tag, 'src'),
    alt: attribute(tag, 'alt'),
  }));
  return [...markdown, ...html].flatMap(({ source, alt }) => (source ? [{ source, ...(alt && { alt }) }] : []));
}

/**
 * Whether a page shows anything without its app being built: a bare `<div id="root">` captures as a blank screen. A
 * plain relative .js file may draw the page; module scripts and root-absolute paths do not load over file://.
 */
export function pageHasContent(html: string): boolean {
  const drawn = (html.match(/<script\b[^<>]*>/gi) ?? []).some(tag => {
    const source = attribute(tag, 'src');
    return (
      !!source && /^(?![a-z][a-z0-9+.-]*:|\/)[^?#]+\.js([?#]|$)/i.test(source) && attribute(tag, 'type') !== 'module'
    );
  });
  if (drawn) return true;
  const start = html.search(/<body\b/i);
  const body = stripElements(
    stripBetween(start === -1 ? stripElements(html, 'head') : html.slice(start), '<!--', '-->'),
    'script|style|noscript|template|title'
  );
  return /<(img|svg|canvas|video|picture)\b/i.test(body) || body.replace(/<[^<>]*>/g, ' ').trim() !== '';
}

const README_NAMES = ['README.md', 'readme.md', 'Readme.md', 'README', 'README.txt'];
const PAGE_NAMES = ['index.html', 'public/index.html', 'src/index.html', 'static/index.html'];
const STYLESHEETS = [
  'src/index.css',
  'src/styles.css',
  'src/style.css',
  'src/global.css',
  'src/globals.css',
  'src/app/globals.css',
  'app/globals.css',
  'styles/globals.css',
  'src/styles/globals.css',
  'src/theme.css',
  'styles.css',
  'style.css',
  'css/style.css',
  'public/styles.css',
];
const TAILWIND_CONFIGS = ['tailwind.config.js', 'tailwind.config.ts', 'tailwind.config.cjs', 'tailwind.config.mjs'];
const LOGO_NAMES = [
  'public/logo',
  'assets/logo',
  'src/assets/logo',
  'static/logo',
  'images/logo',
  'public/images/logo',
];
const LOGO_EXTENSIONS = ['.png', '.webp', '.jpg', '.jpeg'];

/** Where a monorepo keeps its images: a fixed list one level deep, never a recursive walk. */
const ROOT_IMAGE_DIRECTORIES = [
  'docs-site/static/img',
  'docs',
  'docs/images',
  'docs/img',
  'docs/assets',
  '.github',
  '.github/assets',
  '.github/images',
  'public',
  'assets',
  'images',
  'static/img',
];
const WORKSPACE_ROOTS = ['apps', 'packages'];
const PACKAGE_IMAGE_DIRECTORIES = [
  '',
  'public',
  'public/images',
  'public/img',
  'assets',
  'src/assets',
  'src/renderer',
  'static/img',
];
const ROOT_THEME_DIRECTORIES = ['src/theme', 'src/tokens', 'src/styles', 'theme', 'tokens', 'styles', 'app/theme'];
const PACKAGE_THEME_DIRECTORIES = ['src', 'src/tokens', 'src/theme', 'src/styles', 'app/theme', 'app/styles'];
const THEME_PACKAGE = /(design|token|theme|brand)/i;
const THEME_FILE = /^(primitives|colou?rs?|palette|tokens?|themes?|schemes?|brand|typography)\.(ts|js|mjs|cjs|json)$/i;
/** Theme files read from one package. */
const THEME_FILES_MAX = 8;
const DOCS_STYLESHEETS = ['docs-site/src/css/custom.css', 'website/src/css/custom.css', 'docs/src/css/custom.css'];
const BRAND_VARIABLE = /--[\w-]{0,64}(brand|primary|accent)[\w-]{0,64}\s{0,20}:/i;

const NOT_A_SCREEN = /(diagram|architecture|flowchart|logo|icon|badge|avatar|favicon)/i;
// px. Smaller or thinner images are crops and charts, not an app window that stays legible in a video.
const SCREEN_MIN_LONG = 800;
const SCREEN_MIN_SHORT = 450;
const SCREEN_MAX_RATIO = 2.4;
/** Enough of a file to reach a JPEG's size past its metadata. */
const IMAGE_HEAD_BYTES = 256 * 1024;

const LOGO_FILE = /logo/i;
const ICON_FILE = /^(favicon|icon|apple-touch-icon)\.(png|jpe?g|webp)$/i;
const SCREEN_FILE = /(^|[^a-z])(screenshots?|screens?|ui|demo|preview)([^a-z]|$)/i;
const SCREEN_DIRECTORY = /^(screenshots?|screens)$/i;
const isImageName = (name: string) => LOGO_EXTENSIONS.some(extension => name.toLowerCase().endsWith(extension));

interface ListedEntry {
  name: string;
  file: boolean;
  directory: boolean;
}

/** The folder's files, read only through the skip rules and only from inside the folder. */
class FolderReader {
  private constructor(
    readonly root: string,
    private readonly ignored: (relativePath: string) => boolean
  ) {}

  static async open(folder: string): Promise<FolderReader> {
    const root = await realpath(folder);
    const bare = new FolderReader(root, () => false);
    const gitignore = await bare.text('.gitignore');
    return new FolderReader(root, gitignore ? gitignoreMatcher(gitignore) : () => false);
  }

  /** The real path of a readable regular file, or null when a rule refuses it or it leaves the folder. */
  async locate(relativePath: string): Promise<string | null> {
    const normalized = posix.normalize(relativePath.replace(/\\/g, '/')).replace(/^\/+/, '');
    if (!isScannablePath(normalized) || this.ignored(normalized)) return null;
    let path: string;
    try {
      path = await realpath(join(this.root, normalized));
    } catch {
      return null;
    }
    // A symlink may point at a refused name or out of the folder, so the rules run again on where it lands.
    if (!isInsideFolder(this.root, path)) return null;
    const landed = relative(this.root, path);
    if (!isScannablePath(landed) || this.ignored(landed)) return null;
    return path;
  }

  async text(relativePath: string): Promise<string | null> {
    const path = await this.locate(relativePath);
    if (!path) return null;
    try {
      const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        const info = await file.stat();
        if (!info.isFile() || info.size > MAX_TEXT_BYTES) return null;
        const bytes = await file.readFile();
        return bytes.length > MAX_TEXT_BYTES ? null : bytes.toString('utf8');
      } finally {
        await file.close();
      }
    } catch {
      return null;
    }
  }

  async first(names: readonly string[]): Promise<{ name: string; text: string } | null> {
    for (const name of names) {
      const text = await this.text(name);
      if (text !== null) return { name, text };
    }
    return null;
  }

  /** The pixel size of an image already located in the folder; undefined when its header cannot be read. */
  async imageSize(path: string): Promise<{ width: number; height: number } | undefined> {
    try {
      const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        const { buffer, bytesRead } = await file.read(Buffer.alloc(IMAGE_HEAD_BYTES), 0, IMAGE_HEAD_BYTES, 0);
        return imageSize(buffer.subarray(0, bytesRead));
      } finally {
        await file.close();
      }
    } catch {
      return undefined;
    }
  }

  /** The real path of a non-empty regular file under the image size cap. */
  async imageFile(relativePath: string): Promise<string | null> {
    const path = await this.locate(relativePath);
    if (!path) return null;
    try {
      const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        const info = await file.stat();
        return info.isFile() && info.size > 0 && info.size <= MAX_IMAGE_BYTES ? path : null;
      } finally {
        await file.close();
      }
    } catch {
      return null;
    }
  }

  /**
   * Up to LIST_MAX entries, sorted after reading; empty when a rule refuses the directory or its path uses a symlink.
   * Symlinked entries report neither file nor directory, so they are never followed.
   */
  async list(relativeDir: string): Promise<ListedEntry[]> {
    const normalized = posix.normalize(relativeDir.replace(/\\/g, '/')).replace(/^\/+|\/+$/g, '');
    if (!normalized || normalized === '.' || !isScannablePath(`${normalized}/_`) || this.ignored(normalized)) return [];
    const path = join(this.root, normalized);
    try {
      if (!(await lstat(path)).isDirectory() || (await realpath(path)) !== path) return [];
      const entries: ListedEntry[] = [];
      const directory = await opendir(path);
      for await (const entry of directory) {
        entries.push({ name: entry.name, file: entry.isFile(), directory: entry.isDirectory() });
        if (entries.length === LIST_MAX) break;
      }
      return entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    } catch {
      return [];
    }
  }
}

interface LayoutImages {
  logos: string[];
  icons: string[];
  screens: string[];
}

/** Logo, icon and screenshot-like images in the common monorepo image folders, folder-relative, in search order. */
async function findLayoutImages(reader: FolderReader): Promise<LayoutImages> {
  const directories = [...ROOT_IMAGE_DIRECTORIES];
  for (const workspace of WORKSPACE_ROOTS) {
    const packages = (await reader.list(workspace)).filter(entry => entry.directory).slice(0, PACKAGES_MAX);
    for (const pkg of packages) {
      directories.push(...PACKAGE_IMAGE_DIRECTORIES.map(sub => posix.join(workspace, pkg.name, sub)));
    }
  }
  const found: LayoutImages = { logos: [], icons: [], screens: [] };
  for (const dir of directories) {
    const entries = await reader.list(dir);
    for (const entry of entries) {
      if (entry.file && isImageName(entry.name)) {
        const path = posix.join(dir, entry.name);
        if (LOGO_FILE.test(entry.name)) found.logos.push(path);
        else if (ICON_FILE.test(entry.name)) found.icons.push(path);
        else if (SCREEN_FILE.test(entry.name.replace(/\.[^.]+$/, ''))) found.screens.push(path);
      } else if (entry.directory && SCREEN_DIRECTORY.test(entry.name)) {
        const inner = posix.join(dir, entry.name);
        for (const image of await reader.list(inner)) {
          if (image.file && isImageName(image.name)) found.screens.push(posix.join(inner, image.name));
        }
      }
    }
  }
  return found;
}

const isScreenSize = ({ width, height }: { width: number; height: number }): boolean => {
  const [short, long] = [Math.min(width, height), Math.max(width, height)];
  return long >= SCREEN_MIN_LONG && short >= SCREEN_MIN_SHORT && long / short <= SCREEN_MAX_RATIO;
};

async function findScreens(reader: FolderReader, candidates: readonly string[], logoPath: string | undefined) {
  const screens: string[] = [];
  for (const candidate of new Set(candidates)) {
    if (!isImageName(candidate) || NOT_A_SCREEN.test(posix.basename(candidate))) continue;
    const path = await reader.imageFile(candidate);
    if (!path || path === logoPath || screens.includes(path)) continue;
    const size = await reader.imageSize(path);
    if (!size || isScreenSize(size)) screens.push(path);
    if (screens.length >= SCREENS_MAX) break;
  }
  return screens;
}

async function readThemeModules(reader: FolderReader, directories: readonly string[]) {
  const sources: string[] = [];
  for (const dir of directories) {
    for (const entry of await reader.list(dir)) {
      if (sources.length >= THEME_FILES_MAX) break;
      if (!entry.file || !THEME_FILE.test(entry.name)) continue;
      const text = await reader.text(posix.join(dir, entry.name));
      if (text !== null) sources.push(text);
    }
  }
  return parseThemeModules(sources);
}

/** The theme of the first place that names a brand colour, for a project whose root stylesheets have none. */
async function findWorkspaceTheme(reader: FolderReader): Promise<{ colors: string[]; fontFamily?: string }> {
  const packages: string[] = [];
  for (const workspace of WORKSPACE_ROOTS) {
    const listed = (await reader.list(workspace)).filter(entry => entry.directory).slice(0, PACKAGES_MAX);
    packages.push(...listed.map(entry => posix.join(workspace, entry.name)));
  }
  const isThemePackage = (path: string) => THEME_PACKAGE.test(posix.basename(path));
  const ordered = [...packages.filter(isThemePackage), ...packages.filter(path => !isThemePackage(path))];
  const places = [
    ROOT_THEME_DIRECTORIES,
    ...ordered.map(path => PACKAGE_THEME_DIRECTORIES.map(sub => posix.join(path, sub))),
  ];
  for (const place of places) {
    const theme = await readThemeModules(reader, place);
    if (theme.colors.some(color => chroma(color) > ACCENT_CHROMA)) return theme;
  }
  const sheets = [...ordered.flatMap(path => STYLESHEETS.map(sheet => posix.join(path, sheet))), ...DOCS_STYLESHEETS];
  for (const sheet of sheets) {
    const css = await reader.text(sheet);
    if (css && BRAND_VARIABLE.test(css)) return parseCssTheme(css);
  }
  return { colors: [] };
}

/** Folder-relative candidates for a page reference: `/logo.png` is served from `public/` in most setups. */
function pageReference(pageName: string, reference: string | undefined): string[] {
  if (!reference || /^[a-z][a-z0-9+.-]*:/i.test(reference) || reference.startsWith('//')) return [];
  const clean = reference.split(/[?#]/)[0]!;
  if (!clean) return [];
  if (clean.startsWith('/')) return [`public${clean}`, clean.slice(1)];
  return [posix.join(posix.dirname(pageName), clean)];
}

async function findLogo(
  reader: FolderReader,
  pageName: string | undefined,
  page: PageFacts | undefined,
  layout: LayoutImages
) {
  const candidates = [
    ...LOGO_NAMES.flatMap(name => LOGO_EXTENSIONS.map(extension => `${name}${extension}`)),
    ...(pageName && page ? [...pageReference(pageName, page.icon), ...pageReference(pageName, page.ogImage)] : []),
    ...layout.logos,
    'public/favicon.png',
    'public/apple-touch-icon.png',
    ...layout.icons,
  ];
  for (const candidate of candidates) {
    if (!isImageName(candidate)) continue;
    const path = await reader.imageFile(candidate);
    if (path) return path;
  }
  return undefined;
}

/** Scans `folder` with the fixed read list. Never throws for a missing file; throws only when the folder is gone. */
export async function scanProjectFolder(folder: string): Promise<ProjectScan> {
  const reader = await FolderReader.open(folder);
  const [pkgText, readme, page, tailwind] = await Promise.all([
    reader.text('package.json'),
    reader.first(README_NAMES),
    reader.first(PAGE_NAMES),
    reader.first(TAILWIND_CONFIGS),
  ]);
  const pkg = pkgText ? parsePackageJson(pkgText) : {};
  const readmeFacts = readme ? parseReadme(readme.text) : {};
  const pageFacts = page ? parseHtml(page.text) : undefined;

  const linkedSheets = page
    ? pageFacts!.stylesheets.flatMap(href => pageReference(page.name, href)).filter(name => /\.css$/i.test(name))
    : [];
  const sheets = (
    await Promise.all([...new Set([...linkedSheets, ...STYLESHEETS])].map(name => reader.text(name)))
  ).filter((text): text is string => text !== null);
  const themes = [...sheets.map(parseCssTheme), ...(tailwind ? [parseTailwindConfig(tailwind.text)] : [])];
  if (!themes.some(theme => theme.colors.length)) themes.push(await findWorkspaceTheme(reader));
  const colors = [...new Set(themes.flatMap(theme => theme.colors))].slice(0, COLORS_MAX);
  const fontFamily = themes.find(theme => theme.fontFamily)?.fontFamily;

  const name = readmeFacts.title ?? pageFacts?.title ?? pkg.name ?? cleanText(basename(reader.root), 80);
  const tagline = pageFacts?.description ?? pkg.description;
  const summary = cleanText(
    [pkg.description, readmeFacts.summary].filter((part, index, all) => part && all.indexOf(part) === index).join(' '),
    SUMMARY_MAX
  );
  const copy = [pageFacts?.headline, ...(pageFacts?.ctas ?? [])]
    .filter((line): line is string => !!line)
    .filter((line, index, all) => all.indexOf(line) === index)
    .slice(0, COPY_MAX);
  const layout = await findLayoutImages(reader);
  const logoPath = await findLogo(reader, page?.name, pageFacts, layout);
  const pagePath = page && pageHasContent(page.text) ? ((await reader.locate(page.name)) ?? undefined) : undefined;
  const shown = readme
    ? readmeImages(readme.text).flatMap(({ source, alt }) =>
        pageReference(readme.name, source).map(candidate => ({ candidate, alt }))
      )
    : [];
  const screenPaths = await findScreens(
    reader,
    [...shown.map(({ candidate }) => candidate), ...layout.screens],
    logoPath
  );
  const screenAlts: Record<string, string> = {};
  for (const { candidate, alt } of shown) {
    const path = alt && screenPaths.length ? await reader.locate(candidate) : null;
    if (path && alt && screenPaths.includes(path)) screenAlts[path] ??= alt;
  }

  return {
    folder: reader.root,
    ...(name ? { name } : {}),
    ...(tagline ? { tagline: cleanText(tagline) } : {}),
    ...(summary ? { summary } : {}),
    copy,
    colors,
    ...(fontFamily ? { fontFamily } : {}),
    ...(logoPath ? { logoPath } : {}),
    ...(pagePath ? { pagePath } : {}),
    ...(screenPaths.length ? { screenPaths } : {}),
    ...(Object.keys(screenAlts).length ? { screenAlts } : {}),
  };
}

const CACHE_MS = 60_000;
const CACHE_MAX = 16;
const cache = new Map<string, { at: number; scan: Promise<ProjectScan> }>();

/**
 * The scan, reused for a minute per folder: Direct reads the kit on every turn, and a turn should not re-read the
 * project each time. A failed scan is not kept.
 */
export function scanProjectFolderCached(folder: string, now = Date.now()): Promise<ProjectScan> {
  const hit = cache.get(folder);
  if (hit && now - hit.at < CACHE_MS) return hit.scan;
  const scan = scanProjectFolder(folder);
  cache.delete(folder);
  cache.set(folder, { at: now, scan });
  while (cache.size > CACHE_MAX) cache.delete(cache.keys().next().value!);
  scan.catch(() => {
    if (cache.get(folder)?.scan === scan) cache.delete(folder);
  });
  return scan;
}

export function clearProjectScanCache(): void {
  cache.clear();
}
