import { mixHex } from '../localGeneration/sceneStyle';
import { COMMON_CSS, COMMON_KIT, COMMON_SCRIPT } from './common';
import { contrastRatio, mainColor } from './drawing';
import { PAINT_SCRIPT } from './paperPaint';
import type { DirectLook } from './types';

interface Palette {
  desk: string;
  cream: string;
  /** Larger sheets, so the cream pieces stand out on them. */
  sand: string;
  ink: string;
  accent: string;
  mustard: string;
  teal: string;
}

const CREAM = '#f6ecd6';
const INK = '#2c2420';
const BRICK = '#b4442d';
const FADE = '#8a6f58';

/** The product's main colour as a faded print, dark enough for cream words. */
function printAccent(colors: readonly string[]): string {
  const main = mainColor(colors);
  if (!main) return BRICK;
  const faded = mixHex(main, FADE, 0.16);
  for (let step = 0; step < 10; step++) {
    const mixed = mixHex(faded, INK, step / 10);
    if (contrastRatio(mixed, CREAM) >= 4.5) return mixed;
  }
  return INK;
}

const collagePalette = (colors: readonly string[]): Palette => ({
  desk: '#cfae83',
  cream: CREAM,
  sand: '#e7d3ac',
  ink: INK,
  accent: printAccent(colors),
  mustard: '#e3ae4a',
  teal: '#3c706c',
});

/** The colour of words on a paper of this colour. */
const inkOn = (palette: Palette, paper: string): string =>
  contrastRatio(palette.ink, paper) >= contrastRatio(palette.cream, paper) ? palette.ink : palette.cream;

const PAPERS = ['cream', 'sand', 'ink', 'accent', 'mustard', 'teal'] as const satisfies readonly (keyof Palette)[];

const css = (palette: Palette): string => `#scene { background: ${palette.desk}; color: ${palette.ink}; ${PAPERS.map(
  name => `--${name}: ${palette[name]};`
).join(' ')} }
${COMMON_CSS}.desk { position: absolute; inset: -4%; }
.paper { position: relative; isolation: isolate; }
.tape, .pin, .badge, .postmark { position: absolute; isolation: isolate; }
.tape { width: 170px; height: 46px; }
.pin { width: 38px; height: 38px; }
.badge { width: 142px; height: 142px; display: flex; align-items: center; justify-content: center; font: 900 72px/1 "Playfair Display", serif; }
.postmark { width: 370px; height: 190px; }
.desk > canvas, .paper > canvas, .tape > canvas, .pin > canvas, .badge > canvas, .postmark > canvas { position: absolute; z-index: -1; max-width: none; pointer-events: none; }
${PAPERS.map(name => `[data-color="${name}"] { color: ${inkOn(palette, palette[name])}; }`).join('\n')}
.words { display: flex; flex-direction: column; align-items: flex-start; gap: 0.08em; font-family: "Playfair Display", serif; font-weight: 900; line-height: 1.1; }
.words > .paper { padding: 0.09em 0.36em 0.14em; white-space: nowrap; }
.slip { font-family: "Space Mono", monospace; font-weight: 700; padding: 0.35em 0.75em; white-space: nowrap; }
.print { padding: 18px; }
.print > img { display: block; width: 100%; height: 100%; object-fit: cover; filter: sepia(0.14) saturate(0.92); }
.marker { position: absolute; left: 0; top: 0; width: 100%; height: 100%; overflow: visible; visibility: hidden; pointer-events: none; }
.marker path { fill: none; stroke-linecap: round; stroke-linejoin: round; stroke-dasharray: 1 1; }
.bridge { position: absolute; inset: -6%; z-index: 40; }
`;

const script = (palette: Palette): string => `const PAL = ${JSON.stringify(palette)};
${PAINT_SCRIPT}${COMMON_SCRIPT}
const unit = Math.min(frame.width, frame.height) / 1080;
const tint = (name, fallback) => PAL[name] || name || fallback;
const turnOf = el => Number(el.dataset.turn || 0);
const redraws = [];
const KINDS = ['desk', 'tape', 'pin', 'badge', 'postmark', 'paper'];
let made = 0;
const cut = el => {
  const kind = KINDS.find(name => el.classList.contains(name)), canvas = document.createElement('canvas'), seed = Number(el.dataset.seed || ++made * 13);
  canvas.id = 'cut' + ++made;
  canvas.setAttribute('data-layout-ignore', '');
  if (kind === 'desk') el.setAttribute('data-layout-allow-overflow', '');
  el.append(canvas);
  const plain = { desk: PAL.desk, tape: PAL.mustard, pin: PAL.accent, badge: PAL.accent, postmark: PAL.ink, paper: PAL.cream }[kind];
  const draw = () => {
    const w = el.offsetWidth, h = el.offsetHeight;
    if (!w || !h) return;
    paint({ i: canvas.id, k: kind, w, h, u: unit, s: seed, x: 0, y: 0, c: tint(el.dataset.color, plain), t: 'torn' in el.dataset ? 1 : 0, d: el.dataset.decor, e: kind === 'badge' ? PAL.cream : tint(el.dataset.decorInk, PAL.ink) });
  };
  draw();
  redraws.push(draw);
  if (turnOf(el)) gsap.set(el, { rotation: turnOf(el) });
  if (kind === 'paper' && !('still' in el.dataset)) jiggle(canvas, 0, 0.22, seed, seconds);
};
all(KINDS.map(name => '#scene .' + name).join(', ')).forEach(cut);
const redraw = () => redraws.forEach(draw => draw());
document.fonts.ready.then(redraw);
window.addEventListener('load', redraw);
const HOW = {
  drop: [0.34, { y: -70 * unit, rotation: -7, scaleX: 1.32, scaleY: 1.32 }],
  left: [0.42, { x: -frame.width * 0.7, rotation: -9 }],
  right: [0.42, { x: frame.width * 0.7, rotation: 9 }],
  up: [0.42, { y: frame.height * 0.7, rotation: 6 }],
  flip: [0.34, { scaleX: 0.06, rotation: 4 }],
  stick: [0.17, { scaleX: 1.5, scaleY: 1.5, rotation: 10 }]
};
const place_ = (target, at, how = 'drop', gap = 0.14) => all(target).forEach((el, i) => {
  const [duration, from] = HOW[how], rest = { x: 0, y: 0, rotation: turnOf(el), scaleX: 1, scaleY: 1 }, time = at + i * gap;
  el.style.visibility = 'hidden';
  tl.set(el, { visibility: 'visible' }, time);
  tl.fromTo(el, { ...rest, ...from, rotation: rest.rotation + from.rotation }, { ...rest, duration, ease: posed(duration, 'power2.out', 0), immediateRender: false }, time);
});
const stroke = (target, at, duration, color, width, path) => {
  const el = one(target), space = 'http://www.w3.org/2000/svg', svg = document.createElementNS(space, 'svg'), line = document.createElementNS(space, 'path');
  svg.setAttribute('class', 'marker');
  svg.setAttribute('data-layout-ignore', '');
  line.setAttribute('pathLength', '1');
  line.setAttribute('stroke', color);
  line.setAttribute('stroke-width', String(width * unit));
  svg.append(line);
  if (getComputedStyle(el).position === 'static') el.style.position = 'relative';
  el.append(svg);
  const draw = () => { const w = el.offsetWidth || 1, h = el.offsetHeight || 1; svg.setAttribute('viewBox', '0 0 ' + w + ' ' + h); line.setAttribute('d', path(w, h)); };
  draw();
  redraws.push(draw);
  tl.set(svg, { visibility: 'hidden' }, 0);
  tl.set(svg, { visibility: 'visible' }, at);
  // GSAP rounds px values to whole numbers, which would make the 1-long stroke jump from nothing to all of it.
  tl.fromTo(line, { strokeDashoffset: 1 }, { strokeDashoffset: 0, autoRound: false, duration, ease: posed(duration, 'none', 1), immediateRender: false }, at);
};
const underline = (target, at, color) => stroke(target, at, 0.5, tint(color, PAL.mustard), 13, (w, h) => 'M ' + w * 0.04 + ' ' + h * 1.03 + ' C ' + w * 0.3 + ' ' + h * 0.95 + ', ' + w * 0.62 + ' ' + h * 1.08 + ', ' + w * 0.97 + ' ' + h * 0.99);
const ring = (target, at, color) => stroke(target, at, 0.65, tint(color, PAL.accent), 9, (w, h) => {
  const a = w / 2 + 20 * unit, b = h / 2 + 16 * unit, points = [];
  for (let i = 0; i <= 41; i++) { const t = -2.3 + (i / 40) * Math.PI * 2.3, reach = 1 + 0.03 * Math.sin(i * 0.9) + i * 0.0018; points.push((w / 2 + Math.cos(t) * a * reach) + ' ' + (h / 2 + Math.sin(t) * b * reach)); }
  return 'M ' + points.join(' L ');
});
const bridge = color => {
  const el = document.createElement('div');
  el.className = 'paper bridge';
  Object.assign(el.dataset, { color, torn: '', decor: 'map', decorInk: 'cream', seed: '907', still: '' });
  el.setAttribute('data-layout-ignore', '');
  stageEl.append(el);
  cut(el);
  return el;
};
const arrive = (color = 'teal') => {
  const el = bridge(color), subject = document.querySelector('[data-product], .words, .print');
  const front = subject && (subject.closest('.safe') || subject);
  // Under the words and the product, so the shot's first frame already shows them. The sheet must still fill the frame,
  // whose size is only settled once the page has loaded.
  const tuck = () => {
    const parent = front && front.offsetParent;
    if (!parent || el.nextElementSibling === front || parent.offsetWidth < frame.width || parent.offsetHeight < frame.height) return;
    el.style.zIndex = 'auto';
    front.before(el);
  };
  tuck();
  document.fonts.ready.then(tuck);
  window.addEventListener('load', tuck);
  crossing.on = 1;
  tl.set(crossing, { on: 1 }, 0);
  tl.set(crossing, { on: 0 }, 0.47);
  tl.fromTo(el, { xPercent: 0 }, { xPercent: -125, duration: 0.46, ease: 'power2.inOut' }, 0);
  tl.set(el, { visibility: 'hidden' }, 0.47);
};
const leave = (color = 'teal') => {
  const el = bridge(color), at = seconds - 0.44;
  el.style.visibility = 'hidden';
  tl.set(crossing, { on: 1 }, at);
  tl.set(el, { visibility: 'visible' }, at);
  tl.fromTo(el, { xPercent: 125 }, { xPercent: 0, duration: 0.4, ease: 'power2.out', immediateRender: false }, at);
};
const drift = target => { all(target).forEach(el => el.setAttribute('data-layout-allow-overflow', '')); tl.fromTo(all(target), { x: frame.width * 0.008 }, { x: -frame.width * 0.008, duration: seconds, ease: 'none' }, 0); };
return { palette: PAL, redraw, place: place_, underline, ring, arrive, leave, drift, tap, type, swap };`;

export const paperCollageLook: DirectLook = {
  id: 'paper-collage',
  name: 'Paper collage',
  summary:
    'a warm desk where torn paper, tape and cut-out prints are stuck down by hand; the interface is printed on paper ' +
    'and pieces of it are cut out and moved',
  imageStyle:
    'handmade paper collage photographed from above on a warm tan desk: torn cream, brick red, mustard and teal paper ' +
    'with visible grain and soft shadows, washi tape, cut-out prints with cream borders, warm soft light',
  guide: `Palette: tan desk, cream and sand sheets, brick or the product's main colour as accent, mustard, teal, dark brown ink. The product's colour is the accent paper and the marker; its interface keeps its own colours, as if printed.
Type: Playfair Display 900 for the few big words, each line on its own strip of paper. Space Mono for a typed slip such as a web address. Interface text keeps the product's own font.
Texture: every surface is paper with grain, a rough edge and a soft shadow. Nothing glows, no gradients behind words, no glass.
Layout: two or three large torn sheets run off the frame's edges, and the subject lies on them, turned 1 to 4 degrees and overlapping. The product fills at least half of the frame. Fill the desk; no empty corners.
The product: print a real screen as one sheet, then make its parts separate pieces: a card is dropped onto it, a chosen item gets a marker ring, a button is a cut-out that is pressed, a row slides in from the side. Tape or pin what matters. Screenshots, art and logos are prints with a cream border.
Motion: stop motion. Pieces land in 0.2 to 0.4 s in a few poses and then rest; the marker draws on after they land; the whole desk drifts slightly. No fades and no floating.
Transitions: a torn sheet covers the frame at the end of a shot and pulls away at the start of the next, in the same colour.
Sound: soft pops and paper slides, a tap when something is pinned, warm acoustic music, slow to medium.
Never fill space with flowers, balloons, suns or other decoration: the product's own pieces fill it.`,
  kit: `Add these classes; the paper is painted for you to the size of the element, under its content. Put data-turn="-2" on a piece to rest it at an angle (never CSS rotate).
- .desk: the full-frame desk. First in every scene.
- .paper: any sheet, card or strip. data-color="cream|sand|ink|accent|mustard|teal" or a #RRGGBB of the product; data-torn for a torn edge; data-decor="lines|grid|stripes|dots|map" with data-decor-ink for printed pattern on background sheets.
- .words with one .paper per line: the headline strips. Set font-size on .words.
- .slip with .paper: a typed slip. .print with .paper around an <img>: a photo, art or logo print.
- .tape, .pin, .badge (holds a number), .postmark: small pieces, placed with left and top.
- Colours in CSS: var(--cream), var(--sand), var(--ink), var(--accent), var(--mustard), var(--teal).
In the script:
- look.place(target, at, how): pieces land one after another. how: drop, left, right, up, flip, stick.
- look.underline(target, at), look.ring(target, at): the marker, with an optional colour name.
- look.drift('#world'): the slow drift of everything inside one full-frame wrapper.
- look.leave('teal') at the end of a shot and look.arrive('teal') in the next one: the sheet between them. It is pulled out from under the words and the product.
${COMMON_KIT}`,
  example: {
    about:
      'A middle shot for an invented garden planner called Fernwick: its Week screen is printed, a task is ticked and a new one drops in.',
    sharedCss: `.ui { font-family: "Inter", sans-serif; color: #20352a; }
.bar { display: flex; justify-content: space-between; align-items: center; font-weight: 800; font-size: 62px; }
.button { font: 700 38px/1 "Inter", sans-serif; padding: 26px 34px; border-radius: 18px; background: #2f6b4a; color: #ffffff; }
.task { display: flex; align-items: center; gap: 28px; padding: 40px 34px; font-size: 48px; font-weight: 600; }
.task small { margin-left: auto; font-size: 36px; font-weight: 500; color: #4c6456; }
.box { flex: none; width: 54px; height: 54px; border: 5px solid #2f6b4a; border-radius: 10px; display: grid; place-items: center; }
.box svg { width: 40px; height: 40px; }`,
    scene: {
      html: `<div class="desk"></div>
<div id="world">
  <div class="paper back1" data-color="sand" data-torn data-decor="grid" data-decor-ink="teal" data-turn="-3"></div>
  <div class="paper back2" data-color="accent" data-torn data-decor="stripes" data-decor-ink="cream" data-turn="4"></div>
  <div class="safe">
  <div class="words"><span class="paper" data-color="cream" data-turn="-1.5">Know what</span><span class="paper" data-color="cream" data-turn="1">to plant</span><span id="last" class="paper" data-color="teal" data-turn="-1">this week.</span></div>
  <div id="screen" class="paper ui" data-color="#fdfaf2" data-turn="1.5" data-product="Week screen">
    <div class="tape t" data-turn="-7"></div>
    <div class="bar"><span>This week</span><span id="add" class="button">Add plant</span></div>
    <div id="t1" class="paper task" data-color="#e4efdf"><span class="box"><svg id="tick" viewBox="0 0 16 16"><path d="M3 8.5l3.2 3.2L13 4.5" fill="none" stroke="#2f6b4a" stroke-width="2.6"></path></svg></span><span>Water the basil</span><small>Today</small></div>
    <div class="paper task" data-color="#e4efdf"><span class="box"></span><span>Thin the carrots</span><small>Wed</small></div>
    <div id="new" class="paper task" data-color="mustard" data-turn="-1.5"><span class="box"></span><span>Sow late peas</span><small>Fri</small></div>
  </div>
  </div>
</div>`,
      css: `#world { position: absolute; inset: 0; }
.back1 { position: absolute; left: -4%; top: -6%; width: 66%; height: 96%; }
.back2 { position: absolute; left: 56%; top: 34%; width: 50%; height: 72%; }
.safe { display: flex; align-items: center; gap: 50px; }
.words { flex: none; font-size: 104px; }
#screen { flex: 1; padding: 44px 50px; display: flex; flex-direction: column; gap: 26px; }
.t { left: 42%; top: -26px; }
#scene[data-aspect="9:16"] .safe { flex-direction: column; align-items: stretch; gap: 40px; }
#scene[data-aspect="9:16"] .words { font-size: 76px; }
#scene[data-aspect="9:16"] #screen { flex: none; margin: 0 -30px; padding: 34px 48px; gap: 18px; }
#scene[data-aspect="9:16"] .bar { font-size: 56px; }
#scene[data-aspect="9:16"] .button { font-size: 40px; padding: 22px 26px; }
#scene[data-aspect="9:16"] .task { padding: 26px 20px; gap: 20px; font-size: 44px; }
#scene[data-aspect="9:16"] .task small { font-size: 40px; }`,
      script: `look.arrive('teal');
look.drift('#world');
look.place('.words > .paper', 0.35, 'drop');
look.underline('#last', 1.1);
look.tap('#tick', 1.3);
tl.fromTo('#tick', { opacity: 0 }, { opacity: 1, duration: 0.05 }, 1.35);
look.tap('#add', 2.2);
look.place('#new', 2.4, 'drop');
look.ring('#new', 2.85);
look.leave('accent');`,
    },
  },
  build(colors) {
    const palette = collagePalette(colors);
    return { css: css(palette), script: script(palette), handoverSeconds: 0.5 };
  },
};
