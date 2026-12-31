import { escapeHtml } from '../../localGeneration/sceneStyle';
import { evenLines } from './compose';
import type { ShotDress, ShotLayout } from './types';

const STRIPS = ['cream', 'cream', 'teal'] as const;
const TURNS = [-1.5, 1, -1];

/** The desk with two torn sheets on it, and everything on them drifting together. */
const desk = (inside: string, sheets: readonly [string, string]): string =>
  `<div class="desk"></div><div id="world"><div class="paper back1" data-color="${sheets[0]}" data-torn data-decor="grid" data-decor-ink="teal" data-turn="-3"></div><div class="paper back2" data-color="${sheets[1]}" data-torn data-decor="stripes" data-decor-ink="cream" data-turn="4"></div>${inside}</div>`;

/** Over a wide picture the strips lie in one row, or three short lines would have to be tiny. */
const ROW = '@W .words { flex-direction: row; flex-wrap: wrap; align-items: center; gap: 0.12em 0.3em; }';
const MOVE = `look.drift('#world');\n`;
// In 9:16 a strip that lands from outside its place crosses the phone's own controls.
const lineFrom = (side: 'left' | 'right'): string =>
  `if (q('.line').length) look.place('.line', 0.6, phone ? 'flip' : '${side}');\n`;
const LINE = lineFrom('left');
const STRIPS_LAND = `look.place('.words > .paper', 0.1, phone ? 'flip' : 'drop', 0.12);\n`;
const WORDS = `${STRIPS_LAND}${LINE}`;

const layouts: readonly ShotLayout[] = [
  {
    id: 'desk-open',
    role: 'opening',
    about: 'headline strips beside a taped print of the product (or the logo), a torn sheet sliding in under them',
    visuals: [0, 1],
    html: p =>
      desk(
        `<div class="safe stage">${p.say}${p.cell(0) || (p.logo && `<div class="paper card" data-color="cream" data-turn="2">${p.logo}</div>`)}</div>`,
        ['sand', 'accent']
      ),
    css: `.stage { grid-template-columns: 5fr 7fr; }
.card { padding: 60px; }
@N .stage { grid-template-columns: 1fr; grid-template-rows: 5fr 7fr; gap: 34px; }`,
    script: () =>
      `${MOVE}look.place('.back2', 0.05, 'right');\n${LINE}look.underline('.words > .paper:last-child', 0.5);\nuse(0, T(0.55), false);`,
  },
  {
    id: 'postcard',
    role: 'opening',
    about: 'one large print fills the desk with the headline strips stuck across its top corner',
    visuals: [1, 1],
    imagesOnly: true,
    html: p => desk(`<div class="safe stage">${p.cell(0, 'fill')}${p.say}</div>`, ['teal', 'mustard']),
    css: `.stage > * { grid-area: 1 / 1; }
.say { z-index: 2; justify-content: flex-start; height: 62%; width: 72%; --most: 104; }
@N .stage { grid-template-rows: 5fr 8fr; gap: 30px; }
@N .stage > .say { grid-area: 1 / 1; width: 100%; height: 100%; }
@N .stage > .cell { grid-area: 2 / 1; }`,
    script: () =>
      `${MOVE}free('.v', 'occlusion');\nlook.place('.back1', 0.05, 'left');\n${LINE}look.underline('.words > .paper:last-child', 0.5);\nuse(0, T(0.6), false);`,
  },
  {
    id: 'printed-screen',
    role: 'middle',
    about: 'the product in use: a printed screen on the left is typed into, pressed and changes; headline on the right',
    visuals: [1, 1],
    html: p => desk(`<div class="safe stage">${p.cell(0)}${p.say}</div>`, ['accent', 'sand']),
    css: `.stage { grid-template-columns: 6fr 4fr; }
.say { --most: 104; }
@N .stage { grid-template-columns: 1fr; grid-template-rows: 5fr 8fr; gap: 30px; }
@N .stage > .say { order: -1; }`,
    script: () =>
      `${MOVE}look.place('.back2', 0.05, 'right');\n${STRIPS_LAND}${lineFrom('right')}use(0, T(0.45), false);\nif (v(0).querySelector('[data-tap]')) look.ring(v(0).querySelector('[data-tap]'), T(0.45) + 0.2, 'mustard');`,
  },
  {
    id: 'marked-up',
    role: 'middle',
    about: 'one large print; the camera moves in on focus and a marker circles it when tap is set',
    visuals: [1, 1],
    imagesOnly: true,
    html: p => desk(`<div class="safe stage">${p.say}${p.cell(0, 'fill')}</div>`, ['mustard', 'teal']),
    css: `.stage { grid-template-rows: 2fr 8fr; gap: 26px; }
.say { --most: 88; }
${ROW}
@N .stage { grid-template-rows: 3fr 8fr; }`,
    script: () =>
      `${MOVE}${WORDS}use(0, T(0.55), false);\nif (v(0).querySelector('.spot')) look.ring(v(0).querySelector('.spot'), T(0.55) + 0.2, 'mustard');`,
  },
  {
    id: 'photo-wall',
    role: 'middle',
    about: 'two or three prints are dropped onto the desk one after another, each at its own angle',
    visuals: [2, 3],
    html: p =>
      desk(
        `<div class="safe stage n${p.fill.visuals.length}">${p.say}<div class="set">${p.cell(0, 'fill')}${p.cell(1, 'fill')}${p.cell(2, 'fill')}</div></div>`,
        ['sand', 'teal']
      ),
    css: `.stage { grid-template-rows: 3fr 8fr; gap: 26px; }
.say { --most: 92; }
${ROW}`,
    script: () =>
      `${MOVE}look.place(q('.set .v').slice(1), 0.12, 'drop', 0.28);\n${WORDS}use(0, T(0.4), false);\nuse(1, T(0.6), false);\nuse(2, T(0.75), false);`,
  },
  {
    id: 'paper-swap',
    role: 'middle',
    about: 'before and after: the first print is pulled off the desk as the second slides in; label both',
    visuals: [2, 2],
    html: p =>
      desk(
        `<div class="safe stage">${p.say}<div class="pile">${p.cell(0, 'named')}${p.cell(1, 'named after')}</div></div>`,
        ['teal', 'accent']
      ),
    css: `.stage { grid-template-columns: 5fr 7fr; }
.say { --most: 108; }
@N .stage { grid-template-columns: 1fr; grid-template-rows: 4fr 9fr; gap: 26px; }`,
    script: () => `${MOVE}${WORDS}free('.pile > .cell');\nfree('.pile > .cell', 'occlusion');
const turn = T(0.48);
look.place('.after', turn, 'right');
tl.fromTo(q('.pile > .cell')[0], { x: 0, rotation: 0 }, { x: -shotFrame.width * 1.1, rotation: -8, duration: 0.42, ease: 'steps(5)', immediateRender: false }, turn);
use(0, T(0.16), false);\nuse(1, T(0.8), false);`,
  },
  {
    id: 'last-card',
    role: 'closing',
    about: 'the logo on a pinned card with headline strips and a cut-out call to action, and an optional product print',
    visuals: [0, 1],
    html: p =>
      desk(
        `<div class="safe stage n${p.fill.visuals.length}"><div class="ends">${p.logo && `<div class="paper card" data-color="cream" data-turn="-1.5">${p.logo}<div class="pin"></div></div>`}${p.say}${p.cta}${p.url}</div>${p.cell(0)}</div>`,
        ['sand', 'mustard']
      ),
    css: `.n1 { grid-template-columns: 1fr 1fr; }
.card { flex: none; height: 27%; width: 46%; padding: 26px; }
.n1 .card { width: 80%; }
.card > .pin { left: 50%; top: -14px; }
.ends > .say { flex: 0 1 36%; min-height: 0; --most: 88; }
.ends .words { align-items: center; }
.say { align-items: center; }
.ends .line { align-self: center; }
@N .card { width: 84%; }
@N .n1 { grid-template-columns: 1fr; grid-template-rows: 1fr 1fr; }`,
    script: () =>
      `${MOVE}look.place('.back2', 0.05, 'right');\nlook.place('.words > .paper', 0.25, phone ? 'flip' : 'drop', 0.12);\n${LINE}if (q('.cta').length) look.place('.cta', 0.85, 'stick');\nif (q('.url').length) look.place('.url', 1.05, phone ? 'flip' : 'left');\nuse(0, T(0.6), false);`,
  },
];

export const paperCollageShots: ShotDress = {
  ground: 'light',
  words: headline =>
    `<div class="words">${evenLines(headline)
      .map((line, i, all) => {
        const color = i === all.length - 1 ? STRIPS[2] : STRIPS[0];
        return `<span class="paper" data-color="${color}" data-turn="${TURNS[i % TURNS.length]}">${escapeHtml(line)}</span>`;
      })
      .join('')}</div>`,
  line: text => `<div class="line paper" data-color="cream" data-turn="0.6">${escapeHtml(text)}</div>`,
  tag: label => `<div class="tag slip paper" data-color="mustard" data-turn="-1.5">${escapeHtml(label)}</div>`,
  cta: text => `<div class="cta paper" data-color="accent" data-turn="-1">${escapeHtml(text)}</div>`,
  url: text => `<div class="url slip paper" data-color="cream" data-turn="1">${escapeHtml(text)}</div>`,
  frame: (content, { id, cutout, image, attributes, index, background }) => {
    if (cutout) return `<div id="${id}" class="v cut" ${attributes}>${content}</div>`;
    const turn = [1.2, -1.8, 1.6][index % 3];
    const tape = `<div class="tape" data-turn="${index % 2 ? 5 : -6}"></div>`;
    return `<div id="${id}" class="v paper${image ? ' print' : ''}" data-color="${image ? 'cream' : background}" data-turn="${turn}" ${attributes}>${content}${tape}</div>`;
  },
  css: `#world { position: absolute; inset: 0; }
@P .stage { padding: 26px 24px 0; }
.back1 { position: absolute; left: -4%; top: -6%; width: 64%; height: 98%; }
.back2 { position: absolute; left: 54%; top: 30%; width: 52%; height: 78%; }
.line { align-self: flex-start; padding: 0.4em 0.8em; font-family: "Inter", sans-serif; font-weight: 600; }
.tag { padding: 0.25em 0.7em; }
.cta { padding: 0.5em 1em; font-family: "Inter", sans-serif; font-weight: 900; }
.v > .tape { left: calc(50% - 85px); top: -26px; }
.v.paper .ui { background: transparent; }
.cut { filter: drop-shadow(0 10px 10px rgba(58, 32, 12, 0.4)); }
`,
  layouts,
};
