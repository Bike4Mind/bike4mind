import { escapeHtml } from '../../localGeneration/sceneStyle';
import { evenLines } from './compose';
import type { ShotDress, ShotLayout } from './types';

/** Two flat blocks that take the same ink, so words may cross the line between them. */
const blocks = (back: string, split: string): string =>
  `<div class="block" data-color="${back}"></div><div class="block split" data-color="${split}"></div>`;

// Not look.arrive and look.leave: their panel fills the frame with one flat colour at every cut.
const split = (from: 'left' | 'right' | 'top' | 'bottom'): string => `look.wipe('.split', '${from}', 0, 0.3);\n`;
const SLAM = `look.slam('.words > span', 0.1, 0.16);\nshowLine(0.6);\n`;
const ROW = '@W .words { flex-direction: row; flex-wrap: wrap; column-gap: 0.24em; }';
/** Everything holds still between beats, so the card jolts when it is pressed. */
const hit = (index: number, part: number): string =>
  `use(${index}, T(${part}), false);\nif (v(${index})) look.kick(v(${index}), T(${part}) + 0.1);\n`;

const layouts: readonly ShotLayout[] = [
  {
    id: 'poster-slam',
    role: 'opening',
    about: 'enormous headline beside the product (or the logo) on a hard card, the frame split into two colours',
    visuals: [0, 1],
    html: p =>
      `${blocks('yellow', 'red')}<div class="safe stage">${p.say}${p.cell(0) || (p.logo && `<div class="card plain">${p.logo}</div>`)}</div>`,
    css: `.stage { grid-template-columns: 5fr 6fr; }
.split { left: 60%; }
.plain { background: #ffffff; padding: 50px; margin: 30px; }
@N .stage { grid-template-columns: 1fr; grid-template-rows: 5fr 7fr; }
@N .split { left: 0; top: 46%; }`,
    script: () =>
      `look.wipe('.split', wide ? 'right' : 'bottom', 0, 0.3);\nlook.kick('.words', 0.23);\nlook.kick('.v, .plain', 0.47);\nshowLine(0.6);\n${hit(0, 0.55)}`,
  },
  {
    id: 'headline-bar',
    role: 'opening',
    about: 'one large picture or screen over a black bar that carries the headline from edge to edge',
    visuals: [1, 1],
    html: p => `${blocks('cobalt', 'ink')}<div class="safe stage">${p.cell(0, 'fill')}${p.say}</div>`,
    css: `.stage { grid-template-rows: 8fr 3fr; gap: 40px; }
.stage, .stage .words { color: var(--white); }
.say { --most: 200; }
.split { top: 52%; }
${ROW}
@N .stage { grid-template-rows: 8fr 6fr; }
@N .split { top: 45%; }`,
    script: () =>
      `${split('left')}tl.fromTo('.hold', { scale: 1.06 }, { scale: 1, duration: 0.35, ease: 'expo.out' }, 0);\nlook.kick('.words', 0.47);\nshowLine(0.6);\n${hit(0, 0.6)}`,
  },
  {
    id: 'on-the-beat',
    role: 'middle',
    about:
      'the product in use: a hard card on the left is typed into, pressed and jolts; headline slams in on the right',
    visuals: [1, 1],
    html: p => `${blocks('red', 'yellow')}<div class="safe stage">${p.cell(0)}${p.say}</div>`,
    css: `.stage { grid-template-columns: 6fr 5fr; }
.split { left: 42%; }
@N .stage { grid-template-columns: 1fr; grid-template-rows: 4fr 8fr; }
@N .stage > .say { order: -1; }
@N .split { left: 0; bottom: 58%; }`,
    script: () => `look.wipe('.split', wide ? 'right' : 'top', 0, 0.3);\n${SLAM}${hit(0, 0.45)}`,
  },
  {
    id: 'blow-up',
    role: 'middle',
    about: 'one picture nearly fills the frame and is punched in on focus; short headline above',
    visuals: [1, 1],
    imagesOnly: true,
    html: p => `${blocks('white', 'spot')}<div class="safe stage">${p.say}${p.cell(0, 'fill')}</div>`,
    css: `.stage { grid-template-rows: 2fr 8fr; gap: 28px; }
.say { --most: 180; }
.split { top: 40%; }
${ROW}
@N .stage { grid-template-rows: 3fr 8fr; }`,
    script: () => `${split('bottom')}${SLAM}${hit(0, 0.6)}`,
  },
  {
    id: 'line-up',
    role: 'middle',
    about: 'two or three cards shoot in from the sides one after another under the headline',
    visuals: [2, 3],
    html: p =>
      `${blocks('yellow', 'cobalt')}<div class="safe stage n${p.fill.visuals.length}">${p.say}<div class="set">${p.cell(0, 'fill')}${p.cell(1, 'fill')}${p.cell(2, 'fill')}</div></div>`,
    css: `.stage { grid-template-rows: 3fr 8fr; gap: 30px; }
.say { --most: 200; }
.split { top: 52%; }
${ROW}`,
    script: () =>
      `${split('right')}free('.set .cell');\nlook.slide(q('.set > .cell').slice(1), 0.1, 'right', 0.23);\n${SLAM}${hit(0, 0.4)}${hit(1, 0.6)}${hit(2, 0.76)}`,
  },
  {
    id: 'hard-swap',
    role: 'middle',
    about: 'before and after: a hard wipe replaces the first picture or screen with the second; label both',
    visuals: [2, 2],
    html: p =>
      `${blocks('cobalt', 'red')}<div class="safe stage">${p.say}<div class="pile">${p.cell(0, 'named')}${p.cell(1, 'named after')}</div></div>`,
    css: `.stage { grid-template-columns: 5fr 6fr; }
.stage, .stage .words { color: var(--white); }
.split { left: 50%; }
@N .stage { grid-template-columns: 1fr; grid-template-rows: 3fr 8fr; }
@N .split { left: 0; top: 40%; }`,
    script: () => `look.wipe('.split', wide ? 'right' : 'bottom', 0, 0.3);\n${SLAM}free('.pile > .cell', 'occlusion');
const turn = T(0.48);
tl.fromTo('.after', { clipPath: 'inset(-40% 145% -40% -40%)' }, { clipPath: 'inset(-40% -40% -40% -40%)', duration: 0.3, ease: 'expo.inOut' }, turn);
tl.fromTo(q('.pile > .cell')[0], { clipPath: 'inset(-40% -40% -40% -40%)' }, { clipPath: 'inset(-40% -40% -40% 145%)', duration: 0.3, ease: 'expo.inOut' }, turn);
look.kick(v(1), turn + 0.35);\nuse(0, T(0.16), false);\nuse(1, T(0.8), false);`,
  },
  {
    id: 'last-word',
    role: 'closing',
    about: 'logo on a hard card, enormous headline and a black call to action, with an optional product card',
    visuals: [0, 1],
    html: p =>
      `${blocks('spot', 'yellow')}<div class="safe stage n${p.fill.visuals.length}"><div class="ends">${p.logo && `<div class="card plain">${p.logo}</div>`}${p.say}${p.cta}${p.url}</div>${p.cell(0)}</div>`,
    css: `.split { top: 44%; }
.n1 { grid-template-columns: 1fr 1fr; }
.ends { gap: 30px; }
.plain { flex: none; height: 24%; width: 44%; padding: 24px; background: #ffffff; }
.n1 .plain { width: 80%; }
.ends > .say { flex: 0 1 44%; min-height: 0; align-items: center; --most: 190; }
.ends .words { align-items: center; }
@N .plain { width: 84%; }
@N .n1 { grid-template-columns: 1fr; grid-template-rows: 1fr 1fr; }`,
    script: () =>
      `${split('bottom')}look.kick('.plain', 0.23);\nlook.slam('.words > span', 0.3, 0.16);\nshowLine(0.8);\nif (q('.cta').length) look.slam('.cta', 0.94);\nif (q('.url').length) look.slam('.url', 1.17);\n${hit(0, 0.6)}`,
  },
];

export const boldTypeShots: ShotDress = {
  ground: 'light',
  words: headline =>
    `<div class="words big">${evenLines(headline)
      .map(line => `<span>${escapeHtml(line)}</span>`)
      .join('')}</div>`,
  tag: label => `<div class="tag">${escapeHtml(label)}</div>`,
  cta: text => `<div class="cta">${escapeHtml(text)}</div>`,
  url: text => `<div class="url">${escapeHtml(text)}</div>`,
  frame: (content, { id, cutout, attributes }) =>
    `<div id="${id}" class="v ${cutout ? 'cut' : 'card'}" ${attributes}>${content}</div>`,
  css: `.stage { padding-left: 22px; padding-bottom: 22px; }
@P .stage { padding-top: 14px; }
.plain:has(.logo[data-plate="dark"]) { background: #14161b; padding: 14px; }
.say { --most: 230; }
.line { font-family: "Inter", sans-serif; font-weight: 700; }
.tag { padding: 0.2em 0.6em; background: var(--ink); color: var(--white); font: 800 40px/1.2 "Inter", sans-serif; }
.v.card { background: var(--ui-bg); }
.cta { padding: 0.5em 1em; background: var(--ink); color: var(--white); font-family: "Inter", sans-serif; font-weight: 900; }
.url { font-family: "Inter", sans-serif; font-weight: 800; }
`,
  layouts,
};
