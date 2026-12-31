import { mixHex } from '../localGeneration/sceneStyle';
import { COMMON_CSS, COMMON_KIT, COMMON_SCRIPT } from './common';
import { contrastRatio, mainColor } from './drawing';
import type { DirectLook } from './types';

const YELLOW = '#ffd60a';
const RED = '#ff4326';
const COBALT = '#2431ff';
const INK = '#0c0c0c';
/** League Gothic is embedded in HyperFrames, so it draws the same offline on every platform. */
const FONT_STACK = '"League Gothic", Oswald, sans-serif';
const SPOT_CONTRAST = 6;

/** The product's main colour, light enough for ink type on it. */
function spotColor(colors: readonly string[]): string {
  const own = mainColor(colors);
  if (!own) return RED;
  for (let step = 0; step < 10; step++) {
    const lighter = mixHex(own, '#ffffff', step / 10);
    if (contrastRatio(lighter, INK) >= SPOT_CONTRAST) return lighter;
  }
  return RED;
}

const palette = (colors: readonly string[]) => ({
  yellow: YELLOW,
  red: RED,
  cobalt: COBALT,
  ink: INK,
  white: '#ffffff',
  spot: spotColor(colors),
});
type Palette = ReturnType<typeof palette>;

const ON_DARK: readonly string[] = ['cobalt', 'ink'];

const css = (colors: Palette): string => `#scene { background: ${colors.yellow}; color: ${colors.ink}; ${Object.entries(
  colors
)
  .map(([name, color]) => `--${name}: ${color};`)
  .join(' ')} }
${COMMON_CSS}.block { position: absolute; inset: 0; }
${Object.keys(colors)
  .map(
    name =>
      `[data-color="${name}"] { background: var(--${name}); color: ${ON_DARK.includes(name) ? colors.white : colors.ink}; }`
  )
  .join('\n')}
.big { display: flex; flex-direction: column; align-items: flex-start; font-family: ${FONT_STACK}; font-weight: 400; font-size: 160px; line-height: 0.92; text-transform: uppercase; letter-spacing: 0.012em; }
.big > span { flex: none; white-space: nowrap; -webkit-text-stroke: 0.018em currentColor; paint-order: stroke fill; }
.card { box-shadow: -22px 22px 0 ${colors.ink}; }
.cross { position: absolute; inset: 0; z-index: 40; }
`;

const script = (colors: Palette): string => `${COMMON_SCRIPT}
const PAL = ${JSON.stringify(colors)};
const fits = [];
const fit = target => all(target).forEach(box => {
  const draw = () => {
    const lines = [...box.children], width = box.clientWidth, limit = getComputedStyle(box).maxHeight;
    lines.forEach(line => { line.style.fontSize = '100px'; line.style.fontSize = (100 * width) / Math.max(1, line.offsetWidth) + 'px'; });
    const most = limit.endsWith('%') ? (parseFloat(limit) / 100) * box.offsetParent.clientHeight : parseFloat(limit);
    const total = lines.reduce((sum, line) => sum + line.offsetHeight, 0);
    if (most && total > most) lines.forEach(line => { line.style.fontSize = (parseFloat(line.style.fontSize) * most) / total + 'px'; });
  };
  draw();
  fits.push(draw);
});
const refit = () => fits.forEach(draw => draw());
document.fonts.ready.then(refit);
window.addEventListener('load', refit);
// In a tall frame the phone's buttons are close, so a slam grows from its left edge and only as far as there is room.
const tall = frame.height > frame.width;
const slamFrom = el => {
  if (!tall) return 1.9;
  const left = middle(el, stageEl).x - el.offsetWidth / 2, room = (frame.width * 0.715 - left) / Math.max(1, el.offsetWidth);
  return room > 1.15 ? Math.min(1.9, room) : 0.8;
};
const slam = (target, at, gap = 0.14) => all(target).forEach((el, i) => {
  gsap.set(el, { opacity: 0, transformOrigin: tall ? '0% 50%' : '50% 50%' });
  tl.fromTo(el, { scale: () => slamFrom(el), opacity: 0 }, { scale: 1, opacity: 1, duration: 0.24, ease: 'expo.out', immediateRender: false }, at + i * gap);
});
const slide = (target, at, from = 'left', gap = 0.1) => all(target).forEach((el, i) => {
  tl.fromTo(el, { x: ((from === 'right') === (i % 2 === 0) ? 1 : -1) * frame.width * 1.15 }, { x: 0, duration: 0.34, ease: 'expo.out' }, at + i * gap);
});
// Past the edges at rest, or the hard shadow of a card would be cut off.
const SHUT = { left: 'inset(-12% 112% -12% -12%)', right: 'inset(-12% -12% -12% 112%)', top: 'inset(-12% -12% 112% -12%)', bottom: 'inset(112% -12% -12% -12%)' };
const wipe = (target, from, at, duration = 0.24) => { tl.fromTo(all(target), { clipPath: SHUT[from] }, { clipPath: 'inset(-12% -12% -12% -12%)', duration, ease: 'expo.inOut' }, at); };
// Inward in a tall frame, where a jolt outward would push words under the phone's buttons.
const kick = (target, at, scale = 1.045) => { tl.fromTo(all(target), { scale: tall ? 2 - scale : scale }, { scale: 1, duration: 0.3, ease: 'expo.out', immediateRender: false }, at); };
const panel = color => {
  const el = document.createElement('div');
  el.className = 'cross';
  el.style.background = PAL[color] || color;
  el.setAttribute('data-layout-ignore', '');
  stageEl.append(el);
  return el;
};
const arrive = (color, to = 'right') => {
  const el = panel(color), last = [...document.querySelectorAll('.block')].pop();
  // Behind the words and the product, so the shot's first frame already shows them.
  el.style.zIndex = 'auto';
  if (last) last.after(el);
  else stageEl.prepend(el);
  crossing.on = 1;
  tl.set(crossing, { on: 1 }, 0);
  tl.set(crossing, { on: 0 }, 0.23);
  tl.fromTo(el, { clipPath: 'inset(-12% -12% -12% -12%)' }, { clipPath: SHUT[to], duration: 0.22, ease: 'expo.inOut' }, 0);
};
const leave = (color, from = 'left') => {
  const at = seconds - 0.22;
  tl.set(crossing, { on: 1 }, at);
  wipe(panel(color), from, at, 0.18);
};
return { palette: PAL, fit, slam, slide, wipe, kick, arrive, leave, tap, type, swap };`;

export const boldTypeLook: DirectLook = {
  id: 'bold-type',
  name: 'Bold type',
  summary:
    'huge heavy capitals and hard-edged cards slam across flat blocks of bright colour on the beat; the interface is ' +
    'a flat card as bold as the words',
  imageStyle:
    'bold graphic poster, flat blocks of saturated yellow, red and cobalt blue, hard edges, solid black offset ' +
    'shadows, high contrast, no gradients, subject cut out large on one flat colour',
  guide: `Palette: flat yellow, red, cobalt, ink and white, two or three to a shot, changing between shots. The product's main colour is the spot colour, used for one block or strip.
Type: League Gothic capitals, enormous, each line filling the width of its block. Two to five words at a time. Interface text keeps the product's own font.
Texture: none. No gradients, blur, glow, texture or rounded softness beyond what the product's own controls have.
Layout: the frame is split into two or three hard blocks. Words fill one, the product fills another and crosses the line between them. Crop boldly, leave no polite margins.
The product: a real screen as a flat hard-edged card with a solid ink shadow, shown large. Blow one real control up to the size of a headline: the button, the total, the toggle. Screenshots and art sit in the same card.
Motion: everything moves on the beat, 0.47 s apart. Things slam from in front of the frame, shoot in from the sides or are uncovered by a hard wipe in 0.2 to 0.35 s, then hold still; the block jolts on the next beat.
Transitions: a flat panel wipes across the frame in the colour the next shot opens with.
Sound: a drum hit on every slam, clicks on presses, fast electronic music at about 128 bpm.
Words alone never carry a middle shot: every claim is next to the part of the interface that does it.`,
  kit: `- .block: a flat full-frame colour area; set left, top, width or height to split the frame. data-color="yellow|red|cobalt|ink|white|spot" gives any element that colour and readable text.
- .big with one <span> per line: the capitals. Give .big a width, and a max-height in %.
- .card: the solid offset shadow for a screen, screenshot or art. Give it its own background.
- Colours in CSS: var(--yellow), var(--red), var(--cobalt), var(--ink), var(--white), var(--spot).
In the script:
- look.fit('.big'): sizes every line to fill the width. Call it first.
- look.slam(target, at): lands from in front of the frame, one after another. look.slide(target, at, 'right'): shoots in from that side, the next one from the other. Never slide across words.
- look.wipe(target, 'left|right|top|bottom', at): uncovered from that side. look.kick(target, at): jolts on a beat.
- look.leave('red', 'left') at the end of a shot and look.arrive('red') in the next one: the panel between them. It arrives behind the words and the product, so keep those outside the .block elements.
${COMMON_KIT}`,
  example: {
    about:
      'A middle shot for an invented bill splitter called Tallyho: a real bill is split and the amount each owes lands.',
    sharedCss: `.ui { font-family: "Inter", sans-serif; background: #ffffff; color: #161616; padding: 46px; display: flex; flex-direction: column; gap: 24px; }
.head { display: flex; justify-content: space-between; font-weight: 800; font-size: 54px; }
.line { display: flex; justify-content: space-between; padding: 24px 0; border-top: 4px solid #161616; font-size: 42px; font-weight: 600; }
.split { background: #6b2fd6; color: #ffffff; text-align: center; padding: 30px; border-radius: 16px; font-weight: 800; font-size: 46px; }
.owed { padding: 30px 36px; display: flex; justify-content: space-between; align-items: center; font: 800 46px/1 "Inter", sans-serif; }
.owed b { font-size: 84px; }`,
    scene: {
      html: `<div class="block" data-color="yellow"></div>
<div id="side" class="block" data-color="red"></div>
<div id="say" class="big"><span>Split it</span><span>before the</span><span>coffee lands</span></div>
<div id="bill" class="card ui" data-product="Bill screen">
  <div class="head"><span>Friday dinner</span><span>$96.00</span></div>
  <div class="line"><span>Ramen for three</span><span>$72.00</span></div>
  <div class="line"><span>Drinks</span><span>$24.00</span></div>
  <div id="split" class="split">Split between 3</div>
</div>
<div id="owed" class="card owed" data-color="white" data-product="Amount each"><span>Each owes</span><b>$32.00</b></div>`,
      css: `#side { left: 58%; }
#say { position: absolute; left: 4%; top: 8%; width: 40%; max-height: 68%; }
#bill { position: absolute; left: 48%; top: var(--safe-top); width: 45%; }
#owed { position: absolute; left: 53%; top: 61%; width: 43%; }
#scene[data-aspect="9:16"] #side { left: 0; top: 48%; }
#scene[data-aspect="9:16"] #say { left: 13%; top: 16.5%; width: 66%; max-height: 16.5%; }
#scene[data-aspect="9:16"] #bill { left: 8.5%; top: 34.5%; width: 66%; padding: 30px 34px; gap: 12px; }
#scene[data-aspect="9:16"] .head { font-size: 48px; }
#scene[data-aspect="9:16"] .line { font-size: 42px; padding: 16px 0; }
#scene[data-aspect="9:16"] .split { padding: 22px; font-size: 44px; }
#scene[data-aspect="9:16"] #owed { left: 9.5%; top: 58.5%; width: 64.5%; padding: 18px 24px; font-size: 44px; }
#scene[data-aspect="9:16"] .owed b { font-size: 74px; }`,
      script: `look.fit('#say');
look.arrive('yellow');
look.kick('#bill', 0.23);
look.slam('#say > span:not(:first-child)', 0.47, 0.23);
look.tap('#split', 1.88);
look.kick('#bill', 1.97);
look.slam('#owed', 2.34);
look.kick('#say', 2.81);
look.leave('cobalt', 'left');`,
    },
  },
  build(colors) {
    const own = palette(colors);
    return { css: css(own), script: script(own), handoverSeconds: 0.26 };
  },
};
