import { mixHex } from '../localGeneration/sceneStyle';
import { film, room } from './cinematicSet';
import { COMMON_CSS, COMMON_KIT, COMMON_SCRIPT } from './common';
import { contrastRatio, mainColor } from './drawing';
import type { DirectLook, LookFrame } from './types';

/** One warm lamp in a dark room; every shot is lit from these. */
const PALETTE = {
  black: '#080504',
  umber: '#2e180b',
  lamp: '#ffb45e',
  hot: '#fff1d6',
  ivory: '#f8eedc',
} as const;

const ACCENT_CONTRAST = 5;
const LETTERBOX = 0.1;

const letterbox = ({ width, height }: LookFrame): number => (width > height ? Math.round(height * LETTERBOX) : 0);

/** The product's main colour, lightened until it reads on the set. */
function accentOf(colors: readonly string[]): string {
  const main = mainColor(colors);
  if (!main) return PALETTE.lamp;
  for (let step = 0; step < 10; step++) {
    const mixed = mixHex(main, PALETTE.ivory, step / 10);
    if (contrastRatio(mixed, PALETTE.umber) >= ACCENT_CONTRAST) return mixed;
  }
  return PALETTE.ivory;
}

const SET_CSS = `#scene { background: ${PALETTE.black}; color: ${PALETTE.ivory}; font-family: "EB Garamond", serif; font-weight: 400; }
.fill { position: absolute; inset: 0; }
.w { display: inline-block; white-space: nowrap; margin-right: -0.12em; }
.l { display: inline-block; }
.halo { position: absolute; border-radius: 50%; background: radial-gradient(circle, rgba(255, 170, 82, 0.62) 0%, rgba(214, 112, 40, 0.3) 34%, rgba(150, 70, 24, 0.1) 58%, rgba(120, 50, 16, 0) 72%); }
.shaft { position: absolute; opacity: 0.6; background: conic-gradient(from 164deg at 50% 50%, rgba(255, 190, 110, 0) 0deg, rgba(255, 200, 126, 0.5) 16deg, rgba(255, 190, 110, 0) 32deg, rgba(255, 190, 110, 0) 360deg); -webkit-mask-image: radial-gradient(circle closest-side, transparent 4%, #000 22%, transparent 100%); mask-image: radial-gradient(circle closest-side, transparent 4%, #000 22%, transparent 100%); }
.space { position: absolute; inset: 0; perspective: 1700px; }
.slab { position: absolute; transform-style: preserve-3d; }
.face { position: absolute; inset: 0; overflow: hidden; background: #1b100a; box-shadow: 0 40px 90px rgba(0, 0, 0, 0.65); }
.face::after { content: ""; position: absolute; inset: 0; mix-blend-mode: screen; background: linear-gradient(200deg, rgba(255, 190, 110, 0.34), rgba(255, 160, 80, 0.07) 55%, rgba(255, 160, 80, 0)); box-shadow: inset 0 0 0 2px rgba(255, 214, 150, 0.65); }
.edge { position: absolute; top: 0; height: 100%; background: linear-gradient(180deg, ${PALETTE.hot}, ${PALETTE.lamp} 45%, #8a4316); }
.sweep { position: absolute; top: -20%; height: 140%; left: 0; width: 46%; background: linear-gradient(90deg, rgba(255, 214, 150, 0), rgba(255, 232, 196, 0.5), rgba(255, 214, 150, 0)); }
#bloom { position: absolute; inset: 0; opacity: 0; background: radial-gradient(ellipse at center, rgba(255, 243, 220, 0.95) 0%, rgba(255, 196, 120, 0.7) 38%, rgba(200, 104, 40, 0.3) 100%); }
#dust i { position: absolute; left: 0; top: 0; border-radius: 50%; background: radial-gradient(circle, rgba(255, 232, 196, 1) 0%, rgba(255, 190, 120, 0.5) 45%, rgba(255, 170, 90, 0) 70%); }
#grain { position: absolute; left: 0; top: 0; }
#vignette { background: radial-gradient(ellipse at center, rgba(0, 0, 0, 0) 62%, rgba(0, 0, 0, 0.42) 100%); }
.letterbox { position: absolute; left: 0; width: 100%; background: #000; }
`;

const css = (
  accent: string,
  bar: number
): string => `${SET_CSS}${COMMON_CSS}#scene { --bar: ${bar}px; --safe-top: calc(var(--bar) + 3%); --safe-bottom: max(var(--bar) + 3%, var(--caption-space)); --ivory: ${PALETTE.ivory}; --lamp: ${PALETTE.lamp}; --accent: ${accent}; }
.titles { font-family: "EB Garamond", serif; font-weight: 400; text-transform: uppercase; letter-spacing: 0.1em; line-height: 1.18; text-wrap: balance; color: var(--ivory); }
.slab > .face { position: relative; box-shadow: 0 40px 90px rgba(0, 0, 0, 0.65); -webkit-box-reflect: below 8px linear-gradient(180deg, transparent 66%, rgba(0, 0, 0, 0.3)); }
.slab > .face::after { pointer-events: none; background: linear-gradient(200deg, rgba(255, 190, 110, 0.2), rgba(255, 160, 80, 0.03) 45%, rgba(255, 160, 80, 0)); }
.slab > .face > img { display: block; width: 100%; height: auto; }
`;

function script(frame: LookFrame): string {
  const set = room(frame);
  const over = film(frame, letterbox(frame));
  return `${COMMON_SCRIPT}
stageEl.insertAdjacentHTML('afterbegin', ${JSON.stringify(set.html)});
stageEl.insertAdjacentHTML('beforeend', ${JSON.stringify(over.html)});
const floor = stageEl.children[1];
document.querySelectorAll('.face').forEach(el => el.setAttribute('data-board', ''));
{
${set.script}${over.script}
}
const unit = Math.min(frame.width, frame.height) / 1080;
const LEAN = { left: 1, right: -1, middle: -0.6 };
const stand = (target, side = 'middle') => all(target).forEach(slab => {
  const lean = LEAN[side], face = slab.querySelector('.face');
  const settle = () => { floor.style.top = middle(slab, stageEl).y + slab.offsetHeight / 2 + 'px'; };
  settle();
  document.fonts.ready.then(settle);
  window.addEventListener('load', settle);
  slab.setAttribute('data-layout-allow-overflow', '');
  face.setAttribute('data-layout-allow-overflow', '');
  for (const left of ['0', '100%']) {
    const edge = document.createElement('div');
    edge.className = 'edge';
    edge.setAttribute('data-layout-ignore', '');
    Object.assign(edge.style, { left, width: 26 * unit + 'px', transformOrigin: '0 50%', transform: 'rotateY(90deg)' });
    slab.prepend(edge);
  }
  const sweep = document.createElement('div');
  sweep.className = 'sweep';
  sweep.setAttribute('data-layout-ignore', '');
  face.append(sweep);
  tl.fromTo(sweep, { xPercent: -130, skewX: -14 }, { xPercent: 260, skewX: -14, duration: 1.3, ease: 'sine.inOut' }, 0.35);
  tl.fromTo(slab, { rotationY: lean * 24, rotationX: 3, z: -110 }, { rotationY: lean * 8, rotationX: 0, z: 20, duration: seconds, ease: 'power2.out' }, 0);
});
const focus = (target, at = 0, duration = 0.5) => { tl.fromTo(all(target), { filter: 'blur(9px)' }, { filter: 'blur(0px)', duration, ease: 'sine.inOut', immediateRender: at === 0 }, at); };
const title = (target, at, spread = 0.7) => all(target).forEach(el => {
  const words = el.textContent.trim().split(/\\s+/);
  el.setAttribute('data-layout-allow-occlusion', '');
  el.textContent = '';
  words.forEach((word, i) => {
    const box = document.createElement('span');
    box.className = 'w';
    for (const letter of word) { const span = document.createElement('span'); span.className = 'l'; span.textContent = letter; box.append(span); }
    if (i) el.append(' ');
    el.append(box);
  });
  tl.fromTo(el.querySelectorAll('.l'), { opacity: 0, color: '#ffffff', textShadow: '0px 0px 38px rgba(255, 186, 100, 1)' }, { opacity: 1, color: '${PALETTE.ivory}', textShadow: '0px 2px 16px rgba(8, 4, 2, 0.8)', duration: 0.8, ease: 'power2.out', stagger: { amount: spread } }, at);
});
const rise = (target, at, gap = 0.16) => { tl.fromTo(all(target), { opacity: 0, y: 46 * unit }, { opacity: 1, y: 0, duration: 0.7, ease: 'power3.out', stagger: gap }, at); };
const glow = (target, at) => { tl.fromTo(all(target), { boxShadow: '0px 0px 0px 0px rgba(255, 180, 94, 0)' }, { boxShadow: '0px 0px 46px 7px rgba(255, 180, 94, 0.9)', duration: 0.6, ease: 'sine.out', immediateRender: false }, at); };
const push = (target, from = 1, to = 1.05) => { all(target).forEach(el => el.setAttribute('data-layout-allow-overflow', '')); tl.fromTo(all(target), { scale: from }, { scale: to, duration: seconds, ease: 'none' }, 0); };
// Weaker than where leave ends, so the product can be seen in the shot's first frame.
const arrive = () => { tl.fromTo('#bloom', { opacity: 0.35 }, { opacity: 0, duration: 0.5, ease: 'power2.out' }, 0); };
const leave = () => { tl.fromTo('#bloom', { opacity: 0 }, { opacity: 0.85, duration: 0.4, ease: 'power2.in', immediateRender: false }, seconds - 0.4); };
return { stand, focus, title, rise, glow, push, arrive, leave, tap, type, swap };`;
}

export const cinematicLook: DirectLook = {
  id: 'cinematic',
  name: 'Cinematic',
  summary:
    'a film trailer: the product stands as a lit object in a dark room with one warm lamp, slow camera moves, wide ' +
    'quiet serif titles',
  imageStyle:
    'cinematic film still, a dark room lit by one warm amber lamp, deep umber shadows, soft shafts of light with dust, ' +
    'polished floor reflections, shallow depth of field, fine film grain, anamorphic framing',
  guide: `Palette: near-black umber room, amber lamplight, ivory words. The product's colour appears in its own interface and in thin accent lines; never flood the room with it.
Type: EB Garamond capitals, widely spaced, few words, never bold. Interface text keeps the product's own font.
Texture: film grain, dust in the light, edges falling off, a polished floor that reflects. The room, grain and letterbox are drawn for you.
Layout: one subject per shot, large and slightly turned, with dark space around it. In a wide frame keep everything inside the letterbox: 10% at the top and bottom is black.
The product: a real screen stands in the room as a thick lit panel, large enough to read, and is used while the camera moves: a row is chosen and glows, a result rises into place. A detail close-up of one real control can fill a shot. Screenshots and art stand as the same kind of panel. A dark interface may be lifted a little so it does not sink into the room.
Motion: slow and continuous for the whole shot; the panel turns towards the viewer, focus is pulled, light travels along the words. Nothing bounces or pops.
Transitions: a shot ends in a wash of warm light and the next opens out of it, or cut on movement.
Sound: a low hit on a cut, soft whooshes, a riser before the title, slow orchestral build.
Never stand abstract stone, suns or shapes where the product should be.`,
  kit: `The room, lamp, shafts of light, dust, grain and letterbox are already there; do not draw a background. The floor meets the foot of the panel. These names are taken: ids lamp, shaft0 to shaft2, dust, vignette, bloom, grain; classes fill, w, l, edge, sweep, halo, shaft.
- .space: a full-frame wrapper with perspective. Put panels in it.
- .slab with one .face inside: a standing panel. Position and size the .slab (left, top, width); the interface goes in .face with its own background, or an <img>.
- .titles: wide serif capitals. Place it yourself and set font-size. Use div and span for interface text, not p or h2.
- Colours in CSS: var(--ivory), var(--lamp), var(--accent). var(--bar) is the letterbox height, 0 in tall and square frames.
In the script:
- look.stand('#panel', 'right'): turns the panel slowly for the whole shot. right, left or middle, for where it stands.
- look.title(target, at): light finds the words letter by letter.
- look.rise(target, at): parts of the interface come up one after another. look.glow(target, at): warm light on a chosen part.
- look.focus(target, at): pulls focus. look.push('#wrapper'): a slow move in.
- look.leave() at the end of a shot and look.arrive() in the next one: the wash of light between them.
${COMMON_KIT}`,
  example: {
    about:
      'A middle shot for an invented ferry app called Harborline: its Sailings screen stands in the room and the last boat is booked.',
    sharedCss: `.ui { font-family: "Inter", sans-serif; background: #f4f7f8; color: #10303a; padding: 44px; display: flex; flex-direction: column; gap: 22px; }
.top { display: flex; justify-content: space-between; align-items: baseline; font-weight: 800; font-size: 54px; }
.top span + span { font-size: 32px; font-weight: 500; color: #45606a; }
.sailing { display: flex; align-items: center; gap: 30px; padding: 26px 30px; border-radius: 18px; background: #ffffff; font-size: 42px; font-weight: 700; }
.sailing small { font-size: 32px; font-weight: 500; color: #45606a; }
.book { margin-left: auto; padding: 18px 30px; border-radius: 12px; background: #0b6b7d; color: #ffffff; font-size: 32px; font-weight: 700; }
.done { background: #10303a; }
.either { margin-left: auto; display: grid; justify-items: end; }
.either > * { grid-area: 1 / 1; }`,
    scene: {
      html: `<div id="words" class="titles">The last boat home</div>
<div class="space">
  <div id="panel" class="slab" data-product="Sailings screen"><div class="face ui">
    <div class="top"><span>Sailings</span><span>Tonight</span></div>
    <div class="sailing"><span>18:10</span><small>North Quay</small><span class="book">Book</span></div>
    <div class="sailing"><span>20:40</span><small>North Quay</small><span class="book">Book</span></div>
    <div id="last" class="sailing"><span>23:15</span><small>North Quay</small><span class="either"><span id="book" class="book">Book</span><span id="booked" class="book done">Booked</span></span></div>
  </div></div>
</div>`,
      css: `#words { position: absolute; left: 6%; top: 30%; width: 32%; font-size: 84px; }
#panel { left: 42%; top: calc(var(--safe-top) + 3%); width: 50%; }
#scene[data-aspect="9:16"] #words { left: var(--safe-left); top: var(--safe-top); width: 69%; font-size: 70px; }
#scene[data-aspect="9:16"] #panel { left: 8.5%; top: 28%; width: 66%; }
#scene[data-aspect="9:16"] .ui { padding: 34px 32px; gap: 18px; }
#scene[data-aspect="9:16"] .top span + span { font-size: 40px; }
#scene[data-aspect="9:16"] .sailing { padding: 24px 20px; gap: 18px; font-size: 46px; }
#scene[data-aspect="9:16"] .sailing small { font-size: 40px; white-space: nowrap; }
#scene[data-aspect="9:16"] .book { padding: 18px 20px; font-size: 40px; }`,
      script: `look.arrive();
look.stand('#panel', shotFrame.width > shotFrame.height ? 'right' : 'middle');
look.title('#words', 0.3);
look.glow('#last', 1.9);
look.tap('#book', 2.4);
look.swap('#book', '#booked', 2.5);
look.leave();`,
    },
  },
  build(colors, frame) {
    return { css: css(accentOf(colors), letterbox(frame)), script: script(frame), handoverSeconds: 0.5 };
  },
};
