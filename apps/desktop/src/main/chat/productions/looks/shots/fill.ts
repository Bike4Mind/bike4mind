import { sceneProblems } from '../../localGeneration/authoredScene';
import { isLogoPath } from '../../localGeneration/productShown';
import {
  BLOCK_TYPES,
  FILL_LIMITS,
  type BlockType,
  type ShotFill,
  type ShotLayout,
  type ShotRole,
  type ShotVisual,
  type UiBlock,
  type UiTheme,
} from './types';

/** Reads the director's fields for one shot. Every problem is reported at once, before anything is rendered. */

const HEX = /^#[0-9a-f]{6}$/i;
const IMAGE_FILE = /\.(png|jpe?g|webp|svg)$/i;

export const NEEDS_PRODUCT =
  'every shot between the first and the last must show the product: give visuals a real screenshot or art, or a screen ' +
  'rebuilt with its real labels.';

type Fields = Record<string, unknown>;
const isFields = (value: unknown): value is Fields => !!value && typeof value === 'object' && !Array.isArray(value);

class Reader {
  readonly problems: string[] = [];

  text(from: Fields, key: string, at: string, limit?: { words: number; chars: number }, required = false) {
    const value = from[key];
    if (value === undefined || value === null || (typeof value === 'string' && !value.trim())) {
      if (required) this.problems.push(`${at}${key} is missing.`);
      return undefined;
    }
    if (typeof value !== 'string') {
      this.problems.push(`${at}${key} must be text.`);
      return undefined;
    }
    const text = value.trim().replace(/\s+/g, ' ');
    const words = text ? text.split(' ').length : 0;
    if (limit && (words > limit.words || text.length > limit.chars)) {
      this.problems.push(
        `${at}${key} has ${words} words and ${text.length} characters; the most is ${limit.words} words and ${limit.chars} characters.`
      );
    }
    if (/[a-z][a-z0-9+.-]*:\/\//i.test(text))
      this.problems.push(`${at}${key}: write a web address without its scheme.`);
    return text || undefined;
  }
}

function readBlocks(value: unknown, at: string, read: Reader): UiBlock[] {
  if (!Array.isArray(value) || value.length < 2 || value.length > FILL_LIMITS.blocks) {
    read.problems.push(`${at}blocks must be a list of 2 to ${FILL_LIMITS.blocks} parts of the screen.`);
    return [];
  }
  const blocks = value.flatMap((entry, index): UiBlock[] => {
    const here = `${at}blocks[${index}].`;
    if (!isFields(entry) || !BLOCK_TYPES.includes(entry.type as BlockType)) {
      read.problems.push(`${here}type must be one of ${BLOCK_TYPES.join(', ')}.`);
      return [];
    }
    const detail = read.text(entry, 'detail', here, FILL_LIMITS.blockDetail);
    const after = read.text(entry, 'after', here, detail ? FILL_LIMITS.blockDetail : FILL_LIMITS.blockText);
    return [
      {
        type: entry.type as BlockType,
        text: read.text(entry, 'text', here, FILL_LIMITS.blockText, true) ?? '',
        ...(detail ? { detail } : {}),
        ...(after ? { after } : {}),
        ...(entry.late === true ? { late: true } : {}),
        ...(entry.tap === true ? { tap: true } : {}),
      },
    ];
  });
  if (blocks.filter(block => block.tap).length > 1) read.problems.push(`${at}blocks: only one block can have tap.`);
  if (blocks.some(block => block.tap && block.late)) read.problems.push(`${at}blocks: a late block cannot be tapped.`);
  if (blocks.length && blocks.filter(block => !block.late).length < 2) {
    read.problems.push(`${at}blocks: at least 2 blocks must be there from the start.`);
  }
  return blocks;
}

function readFragment(html: string, css: string, at: string, read: Reader): void {
  if (html.length > FILL_LIMITS.html) read.problems.push(`${at}html is over ${FILL_LIMITS.html} characters.`);
  if (css.length > FILL_LIMITS.css) read.problems.push(`${at}css is over ${FILL_LIMITS.css} characters.`);
  read.problems.push(...sceneProblems({ html, css, script: '' }, []).map(problem => `${at}${problem}`));
  if (/\sid\s*=/i.test(html)) read.problems.push(`${at}html: use classes, not ids.`);
  if (/<img\b/i.test(html)) read.problems.push(`${at}html: give a picture as a visual of its own with image.`);
  if (/url\(|@/i.test(css)) read.problems.push(`${at}css: url() and @ rules are not allowed.`);
  if (/position\s*:\s*fixed/i.test(css)) read.problems.push(`${at}css: position fixed is not allowed.`);
  let depth = 0;
  for (const mark of css.replace(/"[^"]*"|'[^']*'/g, '')) {
    depth += mark === '{' ? 1 : mark === '}' ? -1 : 0;
    if (depth < 0) break;
  }
  if (depth !== 0) read.problems.push(`${at}css: the braces do not match.`);
  if (html.replace(/<[^>]*>/g, '').trim().length < 2) read.problems.push(`${at}html shows no words of the screen.`);
}

function readVisual(value: unknown, at: string, read: Reader): ShotVisual | undefined {
  if (!isFields(value)) {
    read.problems.push(`${at.slice(0, -1)} must be an object.`);
    return undefined;
  }
  const label = read.text(value, 'label', at, FILL_LIMITS.label);
  const given = ['image', 'blocks', 'html'].filter(key => value[key] !== undefined);
  if (given.length !== 1) {
    read.problems.push(`${at.slice(0, -1)} needs exactly one of image, blocks or html.`);
    return undefined;
  }
  if (value.image !== undefined) {
    const path = typeof value.image === 'string' ? value.image.trim() : '';
    if (!IMAGE_FILE.test(path)) {
      read.problems.push(`${at}image must be the path of a listed PNG, JPEG, WebP or SVG.`);
      return undefined;
    }
    if (isLogoPath(path)) read.problems.push(`${at}image is a logo; put it in logo and show the product here.`);
    let focus: { x: number; y: number } | undefined;
    if (value.focus !== undefined) {
      const { x, y } = isFields(value.focus) ? value.focus : ({} as Fields);
      const inside = (n: unknown): n is number => typeof n === 'number' && n >= 0 && n <= 100;
      if (inside(x) && inside(y)) focus = { x, y };
      else read.problems.push(`${at}focus needs x and y from 0 to 100, in percent of the picture.`);
    }
    return {
      kind: 'image',
      path,
      ...(label ? { label } : {}),
      ...(focus ? { focus } : {}),
      ...(value.cutout === true ? { cutout: true } : {}),
      ...(value.pixelArt === true ? { pixelArt: true } : {}),
      ...(value.tap === true ? { tap: true } : {}),
    };
  }
  const screen = read.text(value, 'screen', at, FILL_LIMITS.label, true) ?? '';
  if (value.blocks !== undefined) {
    return { kind: 'ui', screen, ...(label ? { label } : {}), blocks: readBlocks(value.blocks, at, read) };
  }
  const html = typeof value.html === 'string' ? value.html : '';
  const css = typeof value.css === 'string' ? value.css : '';
  readFragment(html, css, at, read);
  return { kind: 'html', screen, ...(label ? { label } : {}), html, css };
}

export function readTheme(value: unknown): { theme?: UiTheme; problem?: string } {
  if (value === undefined) return {};
  const theme = isFields(value) ? value : {};
  const { background, text, accent } = theme;
  if (![background, text, accent].every(color => typeof color === 'string' && HEX.test(color))) {
    return { problem: 'theme needs background, text and accent as #RRGGBB.' };
  }
  return { theme: { background, text, accent } as UiTheme };
}

export function readFill(
  value: Fields,
  layouts: readonly ShotLayout[],
  role: ShotRole
): { fill?: ShotFill; layout?: ShotLayout; problems: string[] } {
  const read = new Reader();
  const layout = layouts.find(entry => entry.id === value.layout);
  if (!layout) {
    return { problems: [`layout must be one of ${layouts.map(entry => entry.id).join(', ')}.`] };
  }
  const headline = read.text(value, 'headline', '', FILL_LIMITS.headline, true) ?? '';
  const longest = headline.split(' ').reduce((most, word) => Math.max(most, word.length), 0);
  if (longest > 16) read.problems.push('headline has a word of over 16 characters, which cannot be shown large.');
  const line = read.text(value, 'line', '', FILL_LIMITS.line);
  const cta = read.text(value, 'cta', '', FILL_LIMITS.cta);
  const url = read.text(value, 'url', '', FILL_LIMITS.url);
  const logo = typeof value.logo === 'string' && value.logo.trim() ? value.logo.trim() : undefined;
  if (logo && !IMAGE_FILE.test(logo)) read.problems.push('logo must be the path of a listed PNG, JPEG, WebP or SVG.');
  const given = value.visuals === undefined ? [] : value.visuals;
  const visuals: ShotVisual[] = [];
  if (!Array.isArray(given)) read.problems.push('visuals must be a list.');
  else {
    given.forEach((entry, index) => {
      const visual = readVisual(entry, `visuals[${index}].`, read);
      if (visual) visuals.push(visual);
    });
    const [least, most] = layout.visuals;
    if (role === 'middle' && !given.length) read.problems.push(NEEDS_PRODUCT);
    else if (role === 'middle' && most === 0) read.problems.push(`${layout.id} shows no product. ${NEEDS_PRODUCT}`);
    else if (given.length < least || given.length > most) {
      const want = least === most ? `${least}` : `${least} to ${most}`;
      read.problems.push(`${layout.id} takes ${want} visuals, and ${given.length} were given.`);
    }
    if (layout.imagesOnly && visuals.some(visual => visual.kind !== 'image')) {
      read.problems.push(`${layout.id} takes only pictures; use another layout for a rebuilt screen.`);
    }
  }
  if (read.problems.length) return { layout, problems: read.problems };
  return {
    layout,
    fill: {
      layout: layout.id,
      headline,
      visuals,
      ...(line ? { line } : {}),
      ...(cta ? { cta } : {}),
      ...(url ? { url } : {}),
      ...(logo ? { logo } : {}),
    },
    problems: [],
  };
}
