import { escapeHtml } from '../../localGeneration/sceneStyle';
import { wordSpans } from './compose';
import type { ShotDress, ShotLayout, ShotParts } from './types';

// Not look.leave: its wash of light ends every shot on a nearly blank frame.
const arrive = ({ first }: ShotParts): string => (first ? '' : 'look.arrive();\n');
const STAND = `const stand = (i, side) => { const el = v(i); if (el && el.classList.contains('slab')) look.stand(el, side); };\n`;
const GLOW = `const chosen = at => { const el = v(0) && v(0).querySelector('.b[data-tap], .fragment [data-tap]'); if (el) look.glow(el, at); };\n`;
const title = (at: number): string => `look.title('.words', ${at}, 0.5);\nshowLine(${at + 0.7});\n`;

const layouts: readonly ShotLayout[] = [
  {
    id: 'trailer-open',
    role: 'opening',
    about: 'the product (or the logo) stands as a lit panel and turns to face the viewer; wide quiet title beside it',
    visuals: [0, 1],
    html: p =>
      `<div class="safe stage"><div class="lead">${p.fill.visuals.length ? p.logo : ''}${p.say}</div>${p.cell(0) || p.logo}</div>`,
    css: `.stage { grid-template-columns: 5fr 7fr; }
.lead { display: flex; flex-direction: column; justify-content: center; gap: 30px; }
.lead > .logo { flex: none; height: 100px; justify-content: flex-start; }
.lead > .logo > img { object-position: left; }
.lead > .say { height: auto; flex: 0 1 74%; min-height: 0; }
@N .stage { grid-template-columns: 1fr; grid-template-rows: 5fr 7fr; gap: 60px; }
@N .lead { gap: 18px; }
@N .lead > .say { flex: 1 1 0; }
@N .lead > .logo { height: 80px; }`,
    script: () =>
      `${STAND}stand(0, wide ? 'right' : 'middle');\ndrift('.stage > .logo');\nuse(0, T(0.6));\n${title(0.1)}`,
  },
  {
    id: 'first-light',
    role: 'opening',
    about: 'one large picture or screen, the camera drawing slowly back from it, with the title below',
    visuals: [1, 1],
    html: p => `<div class="safe stage">${p.cell(0)}${p.say}</div>`,
    css: `.stage { grid-template-rows: 8fr 3fr; gap: 26px; }
.say { z-index: 2; align-items: center; text-align: center; --most: 92; }
.v > .face { -webkit-box-reflect: unset; }
@N .stage { grid-template-rows: 8fr 5fr; gap: 56px; }`,
    script: () =>
      `${STAND}stand(0, 'middle');\nfree('.cell');\ntl.fromTo('.cell', { scale: 1.12 }, { scale: 1, duration: seconds, ease: 'power2.out' }, 0);\nuse(0, T(0.6), false);\n${title(0.2)}`,
  },
  {
    id: 'in-the-room',
    role: 'middle',
    about: 'the product in use: a standing panel on the left is typed into, pressed and glows; title on the right',
    visuals: [1, 1],
    html: p => `<div class="safe stage">${p.cell(0)}${p.say}</div>`,
    css: `.stage { grid-template-columns: 6fr 4fr; }
.say { --most: 96; }
@N .stage { grid-template-columns: 1fr; grid-template-rows: 4fr 8fr; gap: 30px; }
@N .stage > .say { order: -1; }`,
    script: p =>
      `${arrive(p)}${STAND}${GLOW}stand(0, wide ? 'left' : 'middle');\nuse(0);\nchosen(T(0.45) + 0.1);\n${title(0.15)}`,
  },
  {
    id: 'slow-push',
    role: 'middle',
    about: 'one picture nearly fills the frame and the camera moves in on focus; short title above',
    visuals: [1, 1],
    imagesOnly: true,
    html: p => `<div class="safe stage">${p.say}${p.cell(0, 'fill')}</div>`,
    css: `.stage { grid-template-rows: 2fr 9fr; gap: 24px; }
.say { align-items: center; text-align: center; --most: 78; }
@N .stage { grid-template-rows: 3fr 9fr; }`,
    script: p => `${arrive(p)}${STAND}stand(0, 'middle');\nuse(0, T(0.62), false);\n${title(0.15)}`,
  },
  {
    id: 'gallery',
    role: 'middle',
    about: 'two or three pictures or screens stand in the room, and the light finds them one after another',
    visuals: [2, 3],
    html: p =>
      `<div class="safe stage n${p.fill.visuals.length}">${p.say}<div class="set">${p.cell(0, 'fill')}${p.cell(1, 'fill')}${p.cell(2, 'fill')}</div></div>`,
    css: `.stage { grid-template-rows: 2fr 8fr; gap: 28px; }
.say { align-items: center; text-align: center; --most: 84; }
@N .stage { grid-template-rows: 3fr 8fr; }`,
    script: p => `${arrive(p)}${STAND}stand(0, 'left');\nstand(1, v(2) ? 'middle' : 'right');\nstand(2, 'right');
tl.fromTo(q('.set > .cell').slice(1), { opacity: 0, scale: 0.94 }, { opacity: 1, scale: 1, duration: 0.7, ease: 'power3.out', stagger: 0.3 }, 0.2);
use(0, T(0.4), false);\nuse(1, T(0.6), false);\nuse(2, T(0.75), false);\n${title(0.15)}`,
  },
  {
    id: 'dissolve',
    role: 'middle',
    about: 'before and after: the first picture or screen falls out of focus as the second comes into it; label both',
    visuals: [2, 2],
    html: p =>
      `<div class="safe stage">${p.say}<div class="pile">${p.cell(0, 'named')}${p.cell(1, 'named after')}</div></div>`,
    css: `.stage { grid-template-columns: 4fr 6fr; }
.say { --most: 92; }
@N .stage { grid-template-columns: 1fr; grid-template-rows: 3fr 9fr; gap: 24px; }`,
    script: p => `${arrive(p)}${STAND}stand(0, 'middle');\nstand(1, 'middle');\nfree('.pile > .cell', 'occlusion');
const turn = T(0.46), first = q('.pile > .cell')[0];
tl.fromTo(first, { autoAlpha: 1, filter: 'blur(0px)' }, { autoAlpha: 0, filter: 'blur(14px)', duration: 0.5, ease: 'sine.in', immediateRender: false }, turn);
tl.fromTo('.after', { autoAlpha: 0, filter: 'blur(14px)' }, { autoAlpha: 1, filter: 'blur(0px)', duration: 0.6, ease: 'sine.out' }, turn + 0.3);
use(0, T(0.16), false);\nuse(1, T(0.82), false);\n${title(0.15)}`,
  },
  {
    id: 'end-title',
    role: 'closing',
    about: 'the logo in the lamplight, a wide title and a thin-lined call to action, with an optional product panel',
    visuals: [0, 1],
    html: p =>
      `<div class="safe stage n${p.fill.visuals.length}"><div class="ends">${p.logo}${p.say}${p.cta}${p.url}</div>${p.cell(0)}</div>`,
    css: `.n1 { grid-template-columns: 1fr 1fr; }
.ends > .logo { flex: none; height: 26%; }
.ends > .say { flex: 0 1 32%; min-height: 0; align-items: center; text-align: center; --most: 84; }
@N .n1 { grid-template-columns: 1fr; grid-template-rows: 1fr 1fr; }`,
    script: p =>
      `${arrive(p)}${STAND}stand(0, wide ? 'right' : 'middle');\ndrift('.ends > .logo', 1, 1.05);\n${title(0.2)}if (q('.cta').length) look.rise('.cta', 0.9);\nif (q('.url').length) look.rise('.url', 1.1);\nuse(0, T(0.6));`,
  },
];

export const cinematicShots: ShotDress = {
  ground: 'dark',
  words: headline => `<div class="words titles">${wordSpans(headline)}</div>`,
  tag: label => `<div class="tag">${escapeHtml(label)}</div>`,
  cta: text => `<div class="cta">${escapeHtml(text)}</div>`,
  url: text => `<div class="url">${escapeHtml(text)}</div>`,
  frame: (content, { id, cutout, attributes }) =>
    cutout
      ? `<div id="${id}" class="v cut" ${attributes}>${content}</div>`
      : `<div id="${id}" class="v slab" ${attributes}><div class="face">${content}</div></div>`,
  css: `.hold { perspective: 1700px; }
.v.slab > .face { width: 100%; height: 100%; background: var(--ui-bg); }
.words { width: 100%; }
.line { color: var(--ivory); }
.tag { color: var(--ivory); letter-spacing: 0.06em; }
.over .tag { padding: 0.2em 0.7em; background: rgba(8, 5, 4, 0.88); }
.cta { padding: 0.5em 1.2em; border: 3px solid var(--accent); background: rgba(8, 5, 4, 0.72); color: var(--ivory); letter-spacing: 0.06em; }
.url { color: var(--ivory); letter-spacing: 0.05em; }
`,
  layouts,
};
