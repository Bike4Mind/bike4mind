import { escapeHtml } from '../../localGeneration/sceneStyle';
import { wordSpans } from './compose';
import type { ShotDress, ShotLayout, ShotParts } from './types';

const HALO = '<div class="halo"></div>';
// Not look.arrive and look.leave: they fill the frame with one flat colour at every cut.
const arrive = ({ first }: ShotParts): string =>
  first ? '' : `tl.fromTo('.halo', { yPercent: 45 }, { yPercent: 0, duration: 0.8, ease: 'power3.out' }, 0);\n`;
const LINE = 'showLine();';
/** Settles from close and tilted, so the product is already there in the first frame. */
const SETTLE = `const land = (target, side = 0) => { const list = q(target); list.forEach(el => el.setAttribute('data-layout-allow-overflow', '')); if (list.length) tl.fromTo(list, { scale: 1.12, rotationX: 12, rotationY: side * 16, transformPerspective: 1800 }, { scale: 1, rotationX: 0, rotationY: 0, transformPerspective: 1800, duration: 1, ease: 'power3.out' }, 0); };\n`;

const layouts: readonly ShotLayout[] = [
  {
    id: 'launch',
    role: 'opening',
    about: 'headline beside the product (or the logo), which swings to face the viewer in front of the coloured disc',
    visuals: [0, 1],
    html: p =>
      `${HALO}<div class="safe stage"><div class="lead">${p.fill.visuals.length ? p.logo : ''}${p.say}</div>${p.cell(0) || p.logo}</div>`,
    css: `.stage { grid-template-columns: 5fr 7fr; }
.lead { display: flex; flex-direction: column; justify-content: center; gap: 30px; }
.lead > .logo { flex: none; height: 110px; justify-content: flex-start; }
.lead > .logo > img { object-position: left; }
.lead > .say { height: auto; flex: 0 1 78%; min-height: 0; }
.halo { left: 46%; top: 2%; width: 940px; height: 940px; }
@N .stage { grid-template-columns: 1fr; grid-template-rows: 5fr 7fr; gap: 30px; }
@N .lead > .say { flex: 1 1 0; }
@N .lead > .logo { height: 80px; }
@N .halo { left: 8%; top: 26%; width: 900px; height: 900px; }`,
    script: p => `${arrive(p)}${SETTLE}land('.cell .v, .stage > .logo', -1);\nuse(0, T(0.55));\n${LINE}`,
  },
  {
    id: 'big-reveal',
    role: 'opening',
    about: 'one large picture or screen under a centred headline, the camera pulling back from it',
    visuals: [1, 1],
    html: p => `${HALO}<div class="safe stage">${p.say}${p.cell(0)}</div>`,
    css: `.stage { grid-template-rows: 3fr 8fr; gap: 30px; }
.say { align-items: center; text-align: center; --most: 120; }
.halo { left: 22%; top: 16%; width: 1080px; height: 1080px; }
@N .halo { left: 4%; top: 24%; width: 1000px; height: 1000px; }
@N .stage { grid-template-rows: 4fr 8fr; }`,
    script: p =>
      `${arrive(p)}tl.fromTo('.hold', { scale: 1.12, transformOrigin: '50% 0%' }, { scale: 1, duration: 1.4, ease: 'power3.out' }, 0);\nq('.hold').forEach(el => el.setAttribute('data-layout-allow-overflow', ''));\nuse(0, T(0.6), false);\n${LINE}`,
  },
  {
    id: 'live-screen',
    role: 'middle',
    about: 'the product in use: a window on the right is typed into, pressed and changes; headline on the left',
    visuals: [1, 1],
    html: p => `${HALO}<div class="safe stage">${p.say}${p.cell(0)}</div>`,
    css: `.stage { grid-template-columns: 4fr 6fr; }
.halo { left: 45%; top: 4%; width: 900px; height: 900px; }
@N .stage { grid-template-columns: 1fr; grid-template-rows: 4fr 8fr; gap: 30px; }
@N .halo { left: 8%; top: 28%; width: 880px; height: 880px; }`,
    script: p => `${arrive(p)}look.raise('.words', 0.1);\nuse(0);\n${LINE}`,
  },
  {
    id: 'close-up',
    role: 'middle',
    about: 'one picture nearly fills the frame and the camera moves in on focus; short headline above',
    visuals: [1, 1],
    imagesOnly: true,
    html: p => `${HALO}<div class="safe stage">${p.say}${p.cell(0, 'fill')}</div>`,
    css: `.stage { grid-template-rows: 2fr 9fr; gap: 26px; }
.say { --most: 96; }
.halo { left: 24%; top: 20%; width: 1000px; height: 1000px; }
@N .stage { grid-template-rows: 3fr 9fr; }`,
    script: p => `${arrive(p)}look.raise('.words', 0.1);\nuse(0, T(0.62), false);\n${LINE}`,
  },
  {
    id: 'side-by-side',
    role: 'middle',
    about: 'two or three pictures or screens stand turned towards each other and swing flat one after another',
    visuals: [2, 3],
    html: p =>
      `${HALO}<div class="safe stage n${p.fill.visuals.length}">${p.say}<div class="set">${p.cell(0, 'fill')}${p.cell(1, 'fill')}${p.cell(2, 'fill')}</div></div>`,
    css: `.stage { grid-template-rows: 3fr 8fr; gap: 30px; }
.say { align-items: center; text-align: center; --most: 104; }
.halo { left: 26%; top: 20%; width: 920px; height: 920px; }
@P .halo { left: 5%; }`,
    script: p => `${arrive(p)}look.raise('.words', 0.1);
q('.set .hold').forEach((el, i) => { const side = i % 2 ? -1 : 1; el.setAttribute('data-layout-allow-overflow', ''); tl.fromTo(el, { rotationY: side * 28, scale: 0.94, transformPerspective: 1700 }, { rotationY: side * 3, scale: 1, transformPerspective: 1700, duration: 0.9, ease: 'power3.out' }, 0.1 + i * 0.25); });
use(0, T(0.4), false);\nuse(1, T(0.6), false);\nuse(2, T(0.75), false);\n${LINE}`,
  },
  {
    id: 'before-after',
    role: 'middle',
    about: 'the second picture or screen is uncovered over the first by a line of light; label both',
    visuals: [2, 2],
    html: p =>
      `${HALO}<div class="safe stage">${p.say}<div class="pile">${p.cell(0, 'named')}${p.cell(1, 'named after')}<div class="beamline" data-layout-ignore></div></div></div>`,
    css: `.stage { grid-template-rows: 2fr 9fr; gap: 26px; }
.say { --most: 96; }
.beamline { position: absolute; top: 0; bottom: 0; left: 0; width: 8px; border-radius: 4px; background: #ffffff; box-shadow: 0 0 40px 8px var(--accent); }
.halo { left: 24%; top: 20%; width: 1000px; height: 1000px; }
@N .stage { grid-template-rows: 3fr 9fr; }`,
    script: p => `${arrive(p)}look.raise('.words', 0.1);
const turn = T(0.5), after = q('.after')[0], first = q('.pile > .cell')[0], reach = () => q('.pile')[0].clientWidth;
after.setAttribute('data-layout-allow-occlusion', ''); first.setAttribute('data-layout-allow-occlusion', '');
tl.fromTo(after, { clipPath: 'inset(-40% -40% -40% 145%)' }, { clipPath: 'inset(-40% -40% -40% -40%)', duration: 0.9, ease: 'power2.inOut' }, turn);
tl.fromTo(first, { clipPath: 'inset(-40% -40% -40% -40%)' }, { clipPath: 'inset(-40% 145% -40% -40%)', duration: 0.9, ease: 'power2.inOut' }, turn);
tl.fromTo('.beamline', { x: () => reach() * 1.04, opacity: 0 }, { opacity: 1, duration: 0.15 }, turn - 0.1);
tl.to('.beamline', { x: () => -reach() * 0.04, duration: 0.9, ease: 'power2.inOut' }, turn);
tl.to('.beamline', { opacity: 0, duration: 0.2 }, turn + 0.9);
use(0, T(0.16), false);\nuse(1, T(0.8), false);\n${LINE}`,
  },
  {
    id: 'sign-off',
    role: 'closing',
    about: 'logo, headline and call to action on the lit stage, with an optional product picture beside them',
    visuals: [0, 1],
    html: p =>
      `${HALO}<div class="safe stage n${p.fill.visuals.length}"><div class="ends">${p.logo}${p.say}${p.cta}${p.url}</div>${p.cell(0)}</div>`,
    css: `.n1 { grid-template-columns: 1fr 1fr; }
.ends > .logo { flex: none; height: 24%; }
.ends > .say { flex: 0 1 38%; min-height: 0; align-items: center; text-align: center; --most: 100; }
.halo { left: 27%; top: 6%; width: 880px; height: 880px; opacity: 0.5; }
@N .n1 { grid-template-columns: 1fr; grid-template-rows: 1fr 1fr; }
@N .halo { left: 9%; top: 14%; }`,
    script: p =>
      `${arrive(p)}${SETTLE}land('.ends > .logo');\ndrift('.ends > .logo');\nlook.raise('.words', 0.3);\nif (q('.cta').length) look.pop('.cta', 0.9);\nif (q('.url').length) look.pop('.url', 1.1);\nuse(0, T(0.6));\n${LINE}`,
  },
];

export const spotlightShots: ShotDress = {
  ground: 'dark',
  words: headline => `<div class="words headline">${wordSpans(headline)}</div>`,
  tag: label => `<div class="tag">${escapeHtml(label)}</div>`,
  cta: text => `<div class="cta">${escapeHtml(text)}</div>`,
  url: text => `<div class="url">${escapeHtml(text)}</div>`,
  frame: (content, { id, cutout, attributes }) =>
    `<div id="${id}" class="v ${cutout ? 'cut' : 'window'}" ${attributes}>${content}</div>`,
  css: `.words { width: 100%; }
.line { color: var(--soft); font-family: "Inter", sans-serif; font-weight: 500; }
.tag { color: var(--ink); font: 700 40px/1.2 "Inter", sans-serif; }
.over .tag { padding: 0.25em 0.7em; border-radius: 14px; background: var(--stage); }
.cta { padding: 0.55em 1.1em; border-radius: 999px; background: var(--accent); color: var(--accent-ink); font-family: "Inter", sans-serif; font-weight: 900; }
.url { color: var(--ink); font-family: "Inter", sans-serif; font-weight: 700; }
.v.window { background: var(--ui-bg); }
`,
  layouts,
};
