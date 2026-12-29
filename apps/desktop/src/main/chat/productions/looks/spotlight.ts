import { mixHex } from '../localGeneration/sceneStyle';
import { COMMON_CSS, COMMON_KIT, COMMON_SCRIPT } from './common';
import { boxCss, contrastRatio, mainColor, num, px } from './drawing';
import type { DirectLook, LookFrame } from './types';

interface Look {
  background: string;
  /** The light from above, and where it lands on the floor. */
  light: string;
  pool: string;
  /** The large disc behind the product. */
  halo: string;
  ink: string;
  soft: string;
  accent: string;
  accentInk: string;
  /** The accent, moved toward the ink until words in it can be read on the background. */
  accentText: string;
}

const STAGE = '#0a0b0f';
const INK = '#f7f8fb';
const SHAPE_CONTRAST = 3;
/** Above the usual 4.5, because the light brightens the stage behind the words. */
const TEXT_CONTRAST = 6.5;

function lift(color: string, ratio: number): string {
  for (let step = 0; step < 10; step++) {
    const mixed = mixHex(color, INK, step / 10);
    if (contrastRatio(mixed, STAGE) >= ratio) return mixed;
  }
  return INK;
}

/** Always the same dark stage and white light; the product's main colour is only the accent. */
function stageLook(colors: readonly string[]): Look {
  const main = mainColor(colors);
  const accent = main ? lift(main, SHAPE_CONTRAST) : INK;
  return {
    background: STAGE,
    light: mixHex('#ffffff', accent, 0.12),
    pool: mixHex(STAGE, accent, main ? 0.36 : 0.18),
    halo: main ? accent : mixHex(STAGE, INK, 0.2),
    ink: INK,
    soft: mixHex(STAGE, INK, 0.88),
    accent,
    // Only ever large bold type, so white needs no more than the large-text ratio.
    accentInk: contrastRatio('#ffffff', accent) >= 3.2 ? '#ffffff' : '#101114',
    accentText: lift(accent, TEXT_CONTRAST),
  };
}

/** A lamp above the middle of the frame turns its beam from one place on the floor to another. */
function spotlight({ width: w, height: h, seconds }: LookFrame) {
  const [from, to] = [0.36, 0.64];
  const short = Math.min(w, h);
  const lamp = -h * 0.12;
  const floor = h * 0.93;
  const beam = { x: w / 2 - short * 0.8, y: lamp, w: short * 1.6, h: (floor - lamp) * 1.3 };
  const pool = { w: short * 1.7, h: short * 0.34 };
  const turn = (x: number) => num((Math.atan2((0.5 - x) * w, floor - lamp) * 180) / Math.PI);
  const move = `duration: ${seconds}, ease: 'none'`;
  return {
    html: `<div class="fill" data-layout-ignore><div id="pool" class="pool" style="left: ${px(-pool.w / 2)}; top: ${px(floor - pool.h / 2)}; width: ${px(pool.w)}; height: ${px(pool.h)};"></div><div id="beam" class="beam" style="${boxCss(beam)}"><div class="cone"></div><div class="cone core"></div></div></div>`,
    script: `tl.fromTo('#beam', { rotation: ${turn(from)} }, { rotation: ${turn(to)}, ${move} }, 0);
tl.fromTo('#pool', { x: ${num(from * w)} }, { x: ${num(to * w)}, ${move} }, 0);\n`,
  };
}

// Inter is embedded in HyperFrames at 400, 700 and 900, so it draws the same offline on every platform.
const css = (
  look: Look
): string => `#scene { background: ${look.background}; color: ${look.ink}; font-family: "Inter", sans-serif; }
.fill { position: absolute; inset: 0; }
.beam { position: absolute; transform-origin: 50% 0; filter: blur(5px); }
.cone { position: absolute; top: 0; bottom: 0; left: 0; right: 0; clip-path: polygon(46% 0, 54% 0, 100% 100%, 0 100%); background: linear-gradient(180deg, ${look.light}68, ${look.light}1c 40%, ${look.light}0c); }
.core { left: 24%; right: 24%; }
.pool { position: absolute; background: radial-gradient(closest-side, ${look.pool}, ${look.pool}00); }
${COMMON_CSS}#scene { --stage: ${look.background}; --ink: ${look.ink}; --soft: ${look.soft}; --accent: ${look.accent}; --accent-ink: ${look.accentInk}; --accent-text: ${look.accentText}; }
.headline { font-family: "Inter", sans-serif; font-weight: 900; letter-spacing: -0.035em; line-height: 1.04; text-wrap: balance; color: var(--ink); }
.window { position: absolute; overflow: hidden; border-radius: 28px; box-shadow: 0 40px 110px rgba(0, 0, 0, 0.65), 0 0 0 2px rgba(255, 255, 255, 0.14); }
.window > img { display: block; width: 100%; height: auto; }
.halo { position: absolute; border-radius: 50%; background: linear-gradient(180deg, ${look.halo} 22%, transparent 96%); }
.mask { display: inline-block; overflow: hidden; vertical-align: top; padding: 0.06em 0.05em 0.16em; margin: -0.06em -0.05em -0.16em; }
.riser { display: inline-block; }
.flood { position: absolute; z-index: 40; border-radius: 50%; background: var(--accent); }
`;

function script(frame: LookFrame): string {
  const light = spotlight(frame);
  return `${COMMON_SCRIPT}
stageEl.insertAdjacentHTML('afterbegin', ${JSON.stringify(light.html)});
{
${light.script}
}
document.querySelectorAll('.window').forEach(el => el.setAttribute('data-board', ''));
document.querySelectorAll('.halo').forEach(el => {
  el.setAttribute('data-layout-ignore', '');
  tl.fromTo(el, { scale: 0.9 }, { scale: 1.08, duration: seconds, ease: 'sine.out' }, 0);
});
const raise = (target, at, spread = 0.3) => all(target).forEach(el => {
  const words = el.textContent.trim().split(/\\s+/);
  el.textContent = '';
  words.forEach((word, i) => {
    const mask = document.createElement('span'), riser = document.createElement('span');
    mask.className = 'mask';
    riser.className = 'riser';
    riser.textContent = word;
    mask.append(riser);
    if (i) el.append(' ');
    el.append(mask);
  });
  tl.fromTo(el.querySelectorAll('.riser'), { yPercent: 125 }, { yPercent: 0, duration: 0.6, ease: 'power4.out', stagger: { amount: spread } }, at);
});
const show = (target, at, gap = 0.15) => {
  all(target).forEach(el => el.setAttribute('data-layout-allow-overflow', ''));
  tl.fromTo(all(target), { y: frame.height * 0.95, rotationX: 24, transformPerspective: 2200 }, { y: 0, rotationX: 0, transformPerspective: 2200, duration: 0.85, ease: 'power4.out', stagger: gap }, at);
};
const zoom = (windowTarget, target, at, scale = 1.5) => {
  const el = one(windowTarget), to = one(target);
  const shift = axis => -(middle(to, el)[axis] - (axis === 'x' ? el.offsetWidth : el.offsetHeight) / 2) * scale;
  tl.fromTo(el, { x: 0, y: 0, scale: 1 }, { x: () => shift('x'), y: () => shift('y'), scale, duration: 0.8, ease: 'power3.inOut', immediateRender: false }, at);
};
const pop = (target, at, gap = 0.12) => { tl.fromTo(all(target), { scale: 0.7, opacity: 0 }, { scale: 1, opacity: 1, duration: 0.4, ease: 'back.out(1.6)', stagger: gap }, at); };
const flood = () => {
  const el = document.createElement('div'), size = Math.hypot(frame.width, frame.height) * 2.2;
  el.className = 'flood';
  el.setAttribute('data-layout-ignore', '');
  Object.assign(el.style, { width: size + 'px', height: size + 'px', left: (frame.width - size) / 2 + 'px', top: (frame.height - size) / 2 + 'px' });
  stageEl.append(el);
  return el;
};
const arrive = () => {
  const disc = flood();
  // Behind the words and the product, so the shot's first frame already shows them.
  disc.style.zIndex = 'auto';
  ([...document.querySelectorAll('.halo')].pop() || stageEl.children[0]).after(disc);
  crossing.on = 1;
  tl.set(crossing, { on: 1 }, 0);
  tl.set(crossing, { on: 0 }, 0.46);
  tl.fromTo(disc, { scale: 1 }, { scale: 0, duration: 0.45, ease: 'power3.out' }, 0);
};
const leave = () => {
  const at = seconds - 0.45;
  tl.set(crossing, { on: 1 }, at);
  tl.fromTo(flood(), { scale: 0 }, { scale: 1, duration: 0.42, ease: 'power3.in' }, at);
};
return { raise, show, zoom, pop, arrive, leave, tap, type, swap };`;
}

export const spotlightLook: DirectLook = {
  id: 'app-launch',
  name: 'Spotlight',
  summary:
    'a dark stage with one white beam from above, big tight sans-serif type and the product lit as a clean window in ' +
    'front of a disc of its own colour',
  imageStyle:
    'product launch stage, near-black background, a single white spotlight beam from directly above, one large disc of ' +
    'brand colour behind the subject, crisp studio light, clean and minimal, deep soft shadow',
  guide: `Palette: near-black stage, white words, white light, and the product's main colour as the only accent: the disc behind the product, one word, the transition. The interface keeps its own colours.
Type: Inter 900, tight, large, sentence case, up to seven words. Interface text keeps the product's own font.
Texture: clean. A soft beam and a pool of light on the floor; no grain, no clutter.
Layout: the product window is the largest thing in the frame, in front of the disc. Words stand beside it in a wide frame and above it in a tall one.
The product: a real screen as a crisp window, used live: something is chosen, typed or confirmed. Then move in on the control that matters until it can be read across a room. Screenshots and art go in the same window.
Motion: confident and smooth. Words rise out of a mask, the window comes up from below and settles, the camera moves in once. The beam turns slowly all through the shot.
Transitions: a disc of the accent colour grows to fill the frame and shrinks away in the next shot.
Sound: a whoosh as the window comes up, light clicks on presses, a clean upbeat electronic bed.
An empty stage with words is only for the opening or the closing shot.`,
  kit: `The beam and the floor light are already there; do not draw a background. These names are taken: ids pool, beam; classes fill, beam, cone, core, pool, mask, riser, flood.
- .headline: the big type. Place it yourself and set font-size and width.
- .window: a lit window for the interface or an <img>. Set left, top and width, and give it its own background.
- .halo: the disc behind the product. Set left, top, and equal width and height. Put it before the window.
- Colours in CSS: var(--accent), var(--accent-ink) for text on it, var(--accent-text) for accent words on the stage, var(--ink), var(--soft), var(--stage).
In the script:
- look.raise(target, at): the words of a headline rise into place. look.show('.window', at): the window comes up.
- look.zoom('#window', '#control', at, 1.5): the camera moves in on one control inside the window. Once per window, after show has ended.
- look.pop(target, at): a small part appears.
- look.leave() at the end of a shot and look.arrive() in the next one: the disc between them. It arrives behind the words and the product.
${COMMON_KIT}`,
  example: {
    about:
      'A middle shot for an invented parcel app called Dropby: its Delivery screen comes up and a locker is chosen and confirmed.',
    sharedCss: `.ui { font-family: "Inter", sans-serif; background: #ffffff; color: #1c1930; padding: 48px; display: flex; flex-direction: column; gap: 24px; }
.head { display: flex; justify-content: space-between; align-items: baseline; font-size: 54px; font-weight: 800; }
.head span + span { font-size: 34px; font-weight: 500; color: #57536e; }
.option { display: flex; align-items: center; gap: 28px; padding: 34px 32px; border: 3px solid #d9d6e6; border-radius: 20px; font-size: 42px; font-weight: 600; }
.radio { position: relative; flex: none; width: 46px; height: 46px; border: 4px solid #57536e; border-radius: 50%; }
.radio i { position: absolute; inset: 6px; border-radius: 50%; background: #d8431f; }
.confirm { display: grid; }
.confirm > span { grid-area: 1 / 1; padding: 34px; border-radius: 20px; background: #c23a19; color: #ffffff; text-align: center; font-size: 44px; font-weight: 800; }
.confirm > .done { background: #1c1930; }`,
    scene: {
      html: `<div id="disc" class="halo"></div>
<div id="say" class="headline">Never wait in for a parcel</div>
<div id="screen" class="window ui" data-product="Delivery screen">
  <div class="head"><span>Your delivery</span><span>Today</span></div>
  <div class="option"><span class="radio"></span><span>At the front door</span></div>
  <div id="locker" class="option"><span class="radio"><i id="dot"></i></span><span>Mill Street locker</span></div>
  <div class="option"><span class="radio"></span><span>With a neighbour</span></div>
  <div id="confirm" class="confirm"><span id="ask">Confirm</span><span id="done" class="done">Locker reserved</span></div>
</div>`,
      css: `#disc { left: 47%; top: 6%; width: 900px; height: 900px; }
#say { position: absolute; left: 5%; top: 20%; width: 37%; font-size: 112px; }
#screen { left: 46%; top: var(--safe-top); width: 47%; padding: 40px 48px; gap: 22px; }
.option { padding: 28px 32px; }
.confirm > span { padding: 28px; }
#scene[data-aspect="9:16"] #disc { left: 5%; top: 24%; width: 840px; height: 840px; }
#scene[data-aspect="9:16"] #say { left: var(--safe-left); top: var(--safe-top); width: 69%; font-size: 92px; }
#scene[data-aspect="9:16"] #screen { left: 8.5%; top: 29%; width: 66%; padding: 32px; gap: 16px; }
#scene[data-aspect="9:16"] .head span + span { font-size: 40px; }
#scene[data-aspect="9:16"] .option { padding: 24px 20px; gap: 20px; font-size: 44px; }
#scene[data-aspect="9:16"] .confirm > span { padding: 24px; }`,
      script: `look.arrive();
look.raise('#say', 0.15);
look.tap('#locker', 1.6);
look.pop('#dot', 1.65);
look.tap('#confirm', 2.6);
look.swap('#ask', '#done', 2.7);
look.leave();`,
    },
  },
  build(colors, frame) {
    return { css: css(stageLook(colors)), script: script(frame), handoverSeconds: 0.5 };
  },
};
