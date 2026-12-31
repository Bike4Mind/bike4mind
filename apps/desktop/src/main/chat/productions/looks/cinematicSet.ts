import { boxCss, num, px } from './drawing';
import type { LookFrame } from './types';

function seeded(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let mixed = Math.imul(state ^ (state >>> 15), state | 1);
    mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), mixed | 61);
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296;
  };
}

const SEED = 23;
const DUST_COUNT = 34;
const GRAIN_PX = 1.5;
const GRAIN_DRIFT_PX = 180;
const GRAIN_STEPS_PER_SECOND = 12;

function dust({ width, height, seconds }: LookFrame, random: () => number) {
  const short = Math.min(width, height);
  const motes = Array.from({ length: DUST_COUNT }, () => {
    const near = random() ** 3;
    const size = short * (0.004 + near * 0.022);
    const x = random() * width;
    const y = random() * height;
    const reach = short * (0.05 + near * 0.22);
    const light = near > 0.4 ? 0.28 : 0.45 + random() * 0.45;
    const move = [x, y, x + (random() - 0.3) * reach, y - random() * reach, light * 0.35, light].map(num);
    return { size, move };
  });
  return {
    html: `<div id="dust" class="fill" aria-hidden="true" data-layout-ignore>${motes
      .map(({ size }) => `<i style="width: ${px(size)}; height: ${px(size)};"></i>`)
      .join('')}</div>`,
    script: `const motes = document.querySelectorAll('#dust i');
${JSON.stringify(motes.map(({ move }) => move))}.forEach(([x, y, toX, toY, dim, bright], i) => {
  tl.fromTo(motes[i], { x, y }, { x: toX, y: toY, duration: ${seconds}, ease: 'none' }, 0);
  tl.fromTo(motes[i], { opacity: i % 2 ? dim : bright }, { opacity: i % 2 ? bright : dim, duration: ${seconds}, ease: 'sine.inOut' }, 0);
});
`,
  };
}

function grain(frame: LookFrame, random: () => number) {
  const width = frame.width + GRAIN_DRIFT_PX;
  const height = frame.height + GRAIN_DRIFT_PX;
  const steps = Array.from({ length: Math.ceil(frame.seconds * GRAIN_STEPS_PER_SECOND) }, () => [
    -Math.floor(random() * GRAIN_DRIFT_PX),
    -Math.floor(random() * GRAIN_DRIFT_PX),
  ]);
  return {
    html: `<canvas id="grain" aria-hidden="true" data-layout-ignore width="${Math.ceil(width / GRAIN_PX)}" height="${Math.ceil(height / GRAIN_PX)}" style="width: ${width}px; height: ${height}px;"></canvas>`,
    script: `const film = document.getElementById('grain');
const filmInk = film.getContext('2d');
const filmDots = filmInk.createImageData(film.width, film.height);
let filmSeed = ${SEED};
for (let i = 0; i < filmDots.data.length; i += 4) {
  filmSeed = (Math.imul(filmSeed, 1664525) + 1013904223) >>> 0;
  const speck = filmSeed >>> 24;
  filmDots.data.fill(speck < 128 ? 0 : 255, i, i + 3);
  filmDots.data[i + 3] = Math.abs(speck - 128) * 0.2;
}
filmInk.putImageData(filmDots, 0, 0);
${JSON.stringify(steps)}.forEach(([x, y], i) => tl.set(film, { x, y }, i / ${GRAIN_STEPS_PER_SECOND}));
`,
  };
}

/** The film over every shot: dust in the light, grain, edges falling off, and the letterbox. */
export function film(frame: LookFrame, bar: number) {
  const random = seeded(SEED);
  const motes = dust(frame, random);
  const noise = grain(frame, random);
  const bars = bar
    ? `<div class="letterbox" data-layout-ignore style="top: 0; height: ${bar}px;"></div><div class="letterbox" data-layout-ignore style="top: ${frame.height - bar}px; height: ${bar}px;"></div>`
    : '';
  return {
    html: `${motes.html}<div id="vignette" class="fill" data-layout-ignore></div><div id="bloom" data-layout-ignore></div>${noise.html}${bars}`,
    script: `${motes.script}${noise.script}`,
  };
}

/** A dark room with one lamp: a lit wall, a polished floor and shafts of light turning slowly. */
export function room({ width: w, height: h, seconds }: LookFrame) {
  const lamp = { x: w * 0.5, y: h * 0.3 };
  const floor = h * (w > h ? 0.76 : 0.72);
  const halo = Math.min(w, h) * 1.5;
  const shafts = [-34, -8, 21];
  return {
    html: `<div class="fill" data-layout-ignore style="background: radial-gradient(ellipse ${px(w * 0.85)} ${px(h * 0.8)} at ${px(lamp.x)} ${px(lamp.y)}, #9c5522 0%, #592c12 32%, #24120a 66%, #0e0705 100%);"></div>
<div class="fill" data-layout-ignore style="top: ${px(floor)}; background: radial-gradient(ellipse ${px(w * 0.6)} ${px(h * 0.3)} at ${px(lamp.x)} 0px, rgba(255, 176, 92, 0.55), rgba(140, 66, 24, 0.22) 55%, rgba(20, 10, 6, 0) 100%), linear-gradient(180deg, #2c160a, #0c0604);"></div>
<div id="lamp" class="halo" data-layout-ignore style="${boxCss({ x: lamp.x - halo / 2, y: lamp.y - halo / 2, w: halo, h: halo })}"></div>
${shafts.map((_, i) => `<div id="shaft${i}" class="shaft" data-layout-ignore style="${boxCss({ x: lamp.x - h * 0.75, y: lamp.y - h * 0.75, w: h * 1.5, h: h * 1.5 })}"></div>`).join('')}`,
    script: `tl.fromTo('#lamp', { scale: 0.92 }, { scale: 1.12, duration: ${seconds}, ease: 'sine.inOut' }, 0);
${shafts.map((angle, i) => `tl.fromTo('#shaft${i}', { rotation: ${angle} }, { rotation: ${angle + (i % 2 ? -9 : 9)}, duration: ${seconds}, ease: 'none' }, 0);`).join('\n')}
`,
  };
}
