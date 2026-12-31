import type { AuthoredScene } from './authoredScene';
import type { SceneAssetRequest } from './sceneAuthoring';

/** Whether a scene shows the product or only words and decoration, read from its markup. */

const TOKEN = /<(\/?)([a-z][\w:-]*)((?:"[^"]*"|'[^']*'|[^'">])*)>|([^<]+)/gi;
const CLASS = /\sclass\s*=\s*(?:"([^"]*)"|'([^']*)')/i;
const VOID_TAGS = new Set(['img', 'br', 'hr', 'input', 'wbr', 'col']);
const PICTURE_TAGS = new Set(['img', 'svg', 'canvas']);
const HEADLINE_TAGS = new Set(['h1', 'h2', 'p']);
/** The looks' own classes for big words and small decoration. */
const HEADLINE_CLASSES = new Set(['words', 'titles', 'big', 'headline', 'slip', 'tape', 'pin', 'badge', 'postmark']);
const PICTURE_FILE = /\.(png|jpe?g|webp|svg)$/i;
const LOGO_FILE =
  /(?:^|[-_./])(?:logo\w*|wordmark|lockup|favicon|(?:app-?)?icon|mark)(?=[-_./\d]|$)|(?:^|\/)brand(?:ing)?\//i;
export const isLogoPath = (path: string): boolean => LOGO_FILE.test(path);
const SOURCE = /\ssrc\s*=\s*(?:"([^"]*)"|'([^']*)')/i;
/** An unmarked interface has at least this many separate labels; fewer could be a headline and its lines. */
const INTERFACE_LABELS = 4;

interface Open {
  tag: string;
  words: boolean;
  headline: boolean;
  product: boolean;
}

function readMarkup(html: string, logos: ReadonlySet<string>): { marked: boolean; labels: number } {
  const open: Open[] = [];
  let marked = false;
  let labels = 0;
  for (const [, closing, name, attributes, text] of html.matchAll(TOKEN)) {
    const parent = open.at(-1);
    if (text !== undefined) {
      if (!text.trim() || !parent) continue;
      if (parent.product && !parent.words) marked = true;
      if (!parent.words && !parent.headline) labels += 1;
      continue;
    }
    const tag = name!.toLowerCase();
    if (closing) {
      const at = open.findLastIndex(entry => entry.tag === tag);
      if (at >= 0) open.length = at;
      continue;
    }
    const className = CLASS.exec(attributes!);
    const classes = (className?.[1] ?? className?.[2] ?? '').split(/\s+/);
    const words = !!parent?.words || classes.some(value => HEADLINE_CLASSES.has(value));
    const headline = !!parent?.headline || HEADLINE_TAGS.has(tag);
    const entry: Open = {
      tag,
      words,
      headline,
      // Marking a headline as the product does not make it one.
      product: !!parent?.product || (!words && !headline && /\sdata-product\s*=/i.test(attributes!)),
    };
    const source = SOURCE.exec(attributes!);
    const isLogo = logos.has(source?.[1] ?? source?.[2] ?? '');
    if (PICTURE_TAGS.has(tag) && entry.product && !entry.words && !isLogo) marked = true;
    if (!VOID_TAGS.has(tag) && !attributes!.trimEnd().endsWith('/')) open.push(entry);
  }
  return { marked, labels };
}

function usedPictures({ html, css, script }: AuthoredScene, assets: readonly SceneAssetRequest[]) {
  const source = `${html}\n${css}\n${script}`;
  return assets.filter(({ path, name }) => PICTURE_FILE.test(path) && source.includes(`assets/${name}`));
}

/**
 * True for a screenshot, art, or an interface rebuilt in markup. A logo alone does not count, and an SVG only when it is
 * marked as the product, because most in a project are icons.
 */
export function showsProduct(scene: AuthoredScene, assets: readonly SceneAssetRequest[]): boolean {
  const pictures = usedPictures(scene, assets);
  if (pictures.some(({ path }) => !LOGO_FILE.test(path) && !/\.svg$/i.test(path))) return true;
  const logos = new Set(pictures.filter(({ path }) => LOGO_FILE.test(path)).map(({ name }) => `assets/${name}`));
  const { marked, labels } = readMarkup(scene.html, logos);
  return marked || labels >= INTERFACE_LABELS;
}

export const showsAnyPicture = (scene: AuthoredScene, assets: readonly SceneAssetRequest[]): boolean =>
  usedPictures(scene, assets).length > 0;
