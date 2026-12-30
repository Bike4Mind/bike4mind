import { extname } from 'node:path';
import type { AuthoredScene } from '../../localGeneration/authoredScene';
import { escapeHtml, mixHex } from '../../localGeneration/sceneStyle';
import { contrastRatio, mainColor } from '../drawing';
import { STAGE_CSS, STAGE_SCRIPT } from './stage';
import type {
  HtmlVisual,
  ImageVisual,
  ShotDress,
  ShotFill,
  ShotLayout,
  ShotParts,
  ShotVisual,
  UiBlock,
  UiTheme,
  UiVisual,
} from './types';

/** Turns the director's fields into the scene that studio_scene would have been given. */

export interface ComposedShot {
  scene: AuthoredScene;
  assets: { path: string; name: string }[];
}

const WHITE = '#ffffff';
const BLACK = '#14161b';
const READABLE = 4.5;

const onColor = (color: string): string => (contrastRatio(WHITE, color) >= contrastRatio(BLACK, color) ? WHITE : BLACK);

/** Interface text is always drawn large, where white needs only this much. */
const LARGE_READABLE = 3.2;
const onAccent = (accent: string): string => (contrastRatio(WHITE, accent) >= LARGE_READABLE ? WHITE : BLACK);

function themeOf(theme: UiTheme | undefined, colors: readonly string[]): UiTheme {
  const { background, text, accent } = theme ?? {
    background: WHITE,
    text: BLACK,
    accent: mainColor(colors) ?? '#2f5bea',
  };
  return { background, accent, text: contrastRatio(text, background) >= READABLE ? text : onColor(background) };
}

const themeCss = ({ background, text, accent }: UiTheme): string =>
  `#scene { --ui-bg: ${background}; --ui-text: ${text}; --ui-accent: ${accent}; --ui-on-accent: ${onAccent(accent)}; --ui-soft: ${mixHex(background, text, 0.07)}; --ui-line: ${mixHex(background, text, 0.28)}; }\n`;

/** Short names for the shapes, so a layout can say how it stacks. */
const shapes = (css: string): string =>
  css
    .replaceAll('@N', '#scene:not([data-aspect="16:9"])')
    .replaceAll('@P', '#scene[data-aspect="9:16"]')
    .replaceAll('@W', '#scene[data-aspect="16:9"]');

const swapped = (before: string, after: string): string =>
  `<span class="swap"><span>${escapeHtml(before)}</span><span>${escapeHtml(after)}</span></span>`;

function blockHtml({ type, text, detail, after, late, tap }: UiBlock): string {
  const changes = after !== undefined;
  const words = changes && !detail ? swapped(text, after) : escapeHtml(text);
  const typed = type === 'field' && !(changes && !detail);
  const end = detail ? `<span class="d">${changes ? swapped(detail, after) : escapeHtml(detail)}</span>` : '';
  const marks = `${tap ? ' data-tap' : ''}${tap || changes || late || type === 'bar' || type === 'field' ? ' data-keep' : ''}`;
  return `<div class="b ${type}${late ? ' late' : ''}"${marks}><span${typed ? ' class="typed"' : ''}>${words}</span>${end}</div>`;
}

const screenHtml = ({ blocks }: UiVisual): string => `<div class="ui">${blocks.map(blockHtml).join('')}</div>`;

/** The fragment's classes are renamed, so they cannot meet the template's own; tap and late keep their meaning. */
function fragmentHtml({ html }: HtmlVisual): string {
  const own = html.replace(
    /(\s)class\s*=\s*(?:"([^"]*)"|'([^']*)')/gi,
    (_all, space: string, a?: string, b?: string) => {
      const names = (a ?? b ?? '').split(/\s+/).filter(Boolean);
      const classes = [...names.map(name => `f-${name}`), ...(names.includes('late') ? ['late'] : [])];
      return `${space}class="${classes.join(' ')}"${names.includes('tap') ? ' data-tap' : ''}`;
    }
  );
  return `<div class="fragment" data-board>${own}</div>`;
}

const fragmentCss = (visual: ShotVisual, index: number): string =>
  visual.kind === 'html' && visual.css.trim()
    ? `#v${index} .fragment {\n${visual.css.replace(/\.(?=[a-z_])/gi, '.f-')}\n}\n`
    : '';

function pictureHtml({ focus, tap, pixelArt }: ImageVisual, name: string): string {
  const { x, y } = focus ?? { x: 50, y: 50 };
  const spot = tap ? `<div class="spot" data-press style="left: ${x}%; top: ${y}%;"><i></i></div>` : '';
  return `<div class="view"><div class="pic" data-layout-allow-overflow><img${pixelArt ? ' class="pixel"' : ''} src="assets/${name}" data-x="${x}" data-y="${y}" alt="">${spot}</div></div>`;
}

export function composeShot(
  dress: ShotDress,
  layout: ShotLayout,
  fill: ShotFill,
  options: { theme?: UiTheme; colors: readonly string[]; first: boolean }
): ComposedShot {
  const theme = themeOf(options.theme, options.colors);
  const assets: ComposedShot['assets'] = [];
  const assetName = (path: string): string => {
    const known = assets.find(asset => asset.path === path);
    if (known) return known.name;
    const name = `p${assets.length}${extname(path).toLowerCase()}`;
    assets.push({ path, name });
    return name;
  };
  const frame = (visual: ShotVisual, index: number, labelled: boolean): string => {
    const image = visual.kind === 'image';
    const over = visual.label && labelled ? `<div class="over">${dress.tag(visual.label)}</div>` : '';
    const content = image
      ? pictureHtml(visual, assetName(visual.path))
      : visual.kind === 'ui'
        ? screenHtml(visual)
        : fragmentHtml(visual);
    const product = image ? (visual.label ?? 'Product') : visual.screen;
    const attributes = `data-product="${escapeHtml(product)}"${image && visual.focus ? ' data-focus="1"' : ''}`;
    return dress.frame(`${content}${over}`, {
      id: `v${index}`,
      cutout: image && !!visual.cutout,
      image,
      attributes,
      index,
      background: theme.background,
    });
  };
  const parts: ShotParts = {
    fill,
    say: `<div class="say">${dress.words(fill.headline)}${fill.line ? (dress.line?.(fill.line) ?? `<div class="line">${escapeHtml(fill.line)}</div>`) : ''}</div>`,
    cell: (index, extra = '') => {
      const visual = fill.visuals[index];
      if (!visual) return '';
      const wants = extra.split(' ');
      const whole = wants.includes('fill') ? ' data-fill' : '';
      // On the picture a label leaves it the whole cell.
      const on = visual.kind === 'image' && !visual.cutout && !wants.includes('named');
      const kind = visual.kind === 'image' ? 'photo' : 'screen';
      return `<div class="cell ${kind} ${extra}"${whole}>${visual.label && !on ? dress.tag(visual.label) : ''}<div class="hold">${frame(visual, index, on)}</div></div>`;
    },
    // Read only by the layouts that show it, so the others do not copy the file.
    get logo() {
      return fill.logo
        ? `<div class="logo" data-ground="${dress.ground}"><img src="assets/${assetName(fill.logo)}" alt=""></div>`
        : '';
    },
    cta: fill.cta ? dress.cta(fill.cta) : '',
    url: fill.url ? dress.url(fill.url) : '',
    first: options.first,
  };
  const html = layout.html(parts);
  return {
    assets,
    scene: {
      html,
      css:
        shapes(
          `${STAGE_CSS}${themeCss(theme)}${dress.css}${layout.css ?? ''}\n.fragment [data-tap] { outline: 5px solid transparent; }\n`
        ) + fill.visuals.map(fragmentCss).join(''),
      script: `const ACCENT = '${theme.accent}';\n${STAGE_SCRIPT}\nsettle();\ndocument.fonts.ready.then(() => settle(true));\nwindow.addEventListener('load', () => settle());\n${layout.script(parts)}`,
    },
  };
}

/** Each word whole, so a long one is measured instead of running past its cell. */
export const wordSpans = (text: string): string =>
  text
    .split(' ')
    .map(word => `<span class="wd">${escapeHtml(word)}</span>`)
    .join(' ');

const LINE_CHARS = 15;
const MOST_LINES = 3;

/** The headline over one to three lines of nearly equal length. */
export function evenLines(text: string): string[] {
  const words = text.split(' ');
  const count = Math.min(words.length, MOST_LINES, Math.max(1, Math.ceil(text.length / LINE_CHARS)));
  let best: { lines: string[]; longest: number } | undefined;
  const split = (from: number, left: number, lines: string[]): void => {
    if (left === 1) {
      const all = [...lines, words.slice(from).join(' ')];
      const longest = Math.max(...all.map(line => line.length));
      if (!best || longest < best.longest) best = { lines: all, longest };
      return;
    }
    for (let to = from + 1; to <= words.length - left + 1; to++) {
      split(to, left - 1, [...lines, words.slice(from, to).join(' ')]);
    }
  };
  split(0, count, []);
  return best?.lines ?? [text];
}
