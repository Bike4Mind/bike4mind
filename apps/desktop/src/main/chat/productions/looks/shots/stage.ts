/**
 * Runs in every filled shot, ahead of its layout's script: sizes words, pictures and rebuilt screens to the cells the
 * layout gives them, and shows a visual being used. Sizes are settled again once fonts and pictures have loaded.
 */
export const STAGE_SCRIPT = `
const sceneEl = document.getElementById('scene');
const seconds = Number(document.getElementById('root').dataset.duration);
const wide = shotFrame.width > shotFrame.height, phone = shotFrame.aspectRatio === '9:16';
const T = part => Number((part * seconds).toFixed(2));
const q = (selector, root = document) => [...root.querySelectorAll(selector)];
const v = i => document.getElementById('v' + i);
const padding = el => { const s = getComputedStyle(el); return { x: parseFloat(s.paddingLeft) + parseFloat(s.paddingRight), y: parseFloat(s.paddingTop) + parseFloat(s.paddingBottom) }; };
const largest = (from, to, fits) => { for (let size = from; size > to; size -= 2) if (fits(size)) return size; fits(to); return to; };
const fitWords = say => {
  const words = say.firstElementChild, line = say.querySelector('.line');
  if (line) line.style.width = '';
  const most = Number(getComputedStyle(say).getPropertyValue('--most')) || 130;
  largest(most, 40, size => {
    words.style.fontSize = size + 'px';
    if (line) line.style.fontSize = Math.round(Math.min(50, Math.max(phone ? 40 : 34, size * 0.36))) + 'px';
    const tall = words.offsetHeight + (line ? line.offsetHeight + parseFloat(getComputedStyle(line).marginTop) : 0);
    return tall <= say.clientHeight && Math.max(...q('span', words).map(el => el.offsetWidth)) <= say.clientWidth;
  });
  // Balanced text leaves its box as wide as before, which shows on a strip of paper.
  if (line && line.classList.contains('paper')) {
    const range = document.createRange();
    range.selectNodeContents(line.firstChild);
    line.style.width = Math.ceil(Math.max(...[...range.getClientRects()].map(row => row.width)) + padding(line).x + 6) + 'px';
  }
};
const trims = new Map();
// A dialog photographed on an empty backdrop is cropped to the dialog, or the frame would show mostly backdrop.
const trimOf = img => {
  const whole = { x: 0, y: 0, w: 1, h: 1 };
  // The size is known before the pixels are; measured then, the crop would be kept wrong for the whole render.
  if (!img.complete || !img.naturalWidth) return whole;
  if (trims.has(img)) return trims.get(img);
  let box = whole;
  try {
    const n = 96, c = document.createElement('canvas'); c.width = c.height = n;
    const g = c.getContext('2d'); g.drawImage(img, 0, 0, n, n);
    const data = g.getImageData(0, 0, n, n).data, at = (x, y) => data.slice((y * n + x) * 4, (y * n + x) * 4 + 3);
    const away = (a, b) => Math.abs(a[0] - b[0]) + Math.abs(a[1] - b[1]) + Math.abs(a[2] - b[2]), base = at(0, 0);
    if ([at(n - 1, 0), at(0, n - 1), at(n - 1, n - 1)].every(corner => away(corner, base) < 24)) {
      let x0 = n, y0 = n, x1 = -1, y1 = -1;
      for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) if (away(at(x, y), base) > 36) { x0 = Math.min(x0, x); x1 = Math.max(x1, x); y0 = Math.min(y0, y); y1 = Math.max(y1, y); }
      const pad = 2;
      x0 = Math.max(0, x0 - pad); y0 = Math.max(0, y0 - pad); x1 = Math.min(n, x1 + 1 + pad); y1 = Math.min(n, y1 + 1 + pad);
      if (x1 - x0 > n * 0.15 && y1 - y0 > n * 0.15 && (x1 - x0) * (y1 - y0) < n * n * 0.7) box = { x: x0 / n, y: y0 / n, w: (x1 - x0) / n, h: (y1 - y0) / n };
    }
  } catch { /* An unreadable picture is shown whole. */ }
  trims.set(img, box);
  return box;
};
const fitPicture = (el, w, h) => {
  const img = el.querySelector('.pic > img'), pic = img.parentElement, view = pic.parentElement;
  const cut = el.classList.contains('cut'), box = cut ? { x: 0, y: 0, w: 1, h: 1 } : trimOf(img);
  const nw = img.naturalWidth || 1600, nh = img.naturalHeight || 1000, iw = nw * box.w, ih = nh * box.h, shape = iw / ih;
  let width = w, height = h;
  if (cut) { width = Math.min(w, h * shape); height = width / shape; }
  else {
    // How much larger than whole a picture of another shape may grow to fill its cell; the rest is cropped away.
    const grow = 'fill' in el.closest('.cell').dataset ? 2.2 : box.w < 1 || box.h < 1 ? 1 : 1.3;
    if (shape > w / h) height = Math.min(h, (w / shape) * grow); else width = Math.min(w, h * shape * grow);
  }
  el.style.width = width + 'px';
  el.style.height = height + 'px';
  const scale = Math.max(view.clientWidth / iw, view.clientHeight / ih), pw = nw * scale, ph = nh * scale;
  const fx = el.dataset.focus ? Number(img.dataset.x) / 100 : box.x + box.w / 2, fy = el.dataset.focus ? Number(img.dataset.y) / 100 : box.y + box.h / 2;
  const from = (room, size, part, start, length) => Math.min(-size * start, Math.max(room - size * (start + length), room / 2 - size * part));
  Object.assign(pic.style, { width: pw + 'px', height: ph + 'px', left: from(view.clientWidth, pw, fx, box.x, box.w) + 'px', top: from(view.clientHeight, ph, fy, box.y, box.h) + 'px', transformOrigin: fx * 100 + '% ' + fy * 100 + '%' });
};
const fitScreen = (el, w, h) => {
  const ui = el.querySelector('.ui'), blocks = q('.b', ui);
  el.style.width = w + 'px';
  blocks.forEach(block => { block.style.display = ''; });
  delete ui.dataset.compact;
  const least = phone ? 34 : wide ? 27 : 31;
  const fit = (minimum = least) => largest(Math.min(60, Math.round(w / 13)), minimum, size => { ui.style.fontSize = size + 'px'; return el.offsetHeight <= h; });
  fit();
  if (el.offsetHeight > h) {
    ui.dataset.compact = '';
    fit();
  }
  // Drop supporting rows first. Keep the inputs, action and result of the interaction.
  for (const block of blocks.filter(block => !('keep' in block.dataset)).reverse()) {
    if (el.offsetHeight <= h) break;
    block.style.display = 'none';
    fit();
  }
  if (el.offsetHeight > h) fit(24);
  return el.offsetHeight <= h;
};
const fitFragment = (el, w, h) => {
  const part = el.querySelector('.fragment'), pad = padding(el);
  part.style.zoom = 1;
  const zoom = Math.min((w - pad.x) / 760, (h - pad.y) / Math.max(1, part.offsetHeight));
  part.style.zoom = zoom;
  el.style.width = 760 * zoom + pad.x + 'px';
};
const fitVisual = el => {
  const hold = el.closest('.hold'), w = hold.clientWidth, h = hold.clientHeight;
  if (!w || !h) return true;
  if (el.querySelector('.ui')) return fitScreen(el, w, h);
  if (el.querySelector('.pic')) fitPicture(el, w, h);
  else fitFragment(el, w, h);
  return true;
};
const fitTag = el => { largest(phone ? 44 : 40, 26, size => { el.style.fontSize = size + 'px'; return el.offsetWidth <= el.parentElement.clientWidth; }); };
// A logo drawn for another background gets a plate it can be read on.
const plate = img => {
  if (!img.naturalWidth) return;
  try {
    const c = document.createElement('canvas'); c.width = c.height = 48;
    const g = c.getContext('2d'); g.drawImage(img, 0, 0, 48, 48);
    const data = g.getImageData(0, 0, 48, 48).data, ground = sceneEl.querySelector('.logo').dataset.ground === 'dark';
    let seen = 0, lost = 0, light = 0;
    for (let i = 0; i < data.length; i += 4) {
      if (data[i + 3] < 90) continue;
      const l = (0.2126 * data[i] + 0.7152 * data[i + 1] + 0.0722 * data[i + 2]) / 255;
      seen++; light += l;
      if (ground ? l < 0.3 : l > 0.72) lost++;
    }
    if (seen && lost / seen > 0.25) img.parentElement.dataset.plate = light / seen > 0.5 ? 'dark' : 'light';
  } catch { /* An unreadable picture stays as it is. */ }
};
const settle = (validate = false) => {
  q('.say').forEach(fitWords);
  q('.tag, .cta, .url').forEach(fitTag);
  const fits = q('.v').map(fitVisual);
  // The ones lying on a picture are as wide as that picture allows.
  q('.over > .tag').forEach(fitTag);
  q('.logo > img').forEach(plate);
  if (look.redraw) look.redraw();
  if (validate && fits.includes(false)) {
    throw new Error('A rebuilt screen does not fit this aspect ratio. Use a layout with more room or simplify the screen.');
  }
};
const drift = (target, from = 1, to = 1.035) => { const list = typeof target === 'string' ? q(target) : [target]; list.forEach(el => el.setAttribute('data-layout-allow-overflow', '')); if (list.length) tl.fromTo(list, { scale: from }, { scale: to, duration: seconds, ease: 'none' }, 0); };
const free = (target, what = 'overflow') => q(target).forEach(el => el.setAttribute('data-layout-allow-' + what, ''));
const showLine = (at = 0.6) => { if (q('.line').length) tl.fromTo('.line', { opacity: 0, y: 24 }, { opacity: 1, y: 0, duration: 0.3, ease: 'power3.out' }, at); };
const zoomIn = (i, at, scale, duration = 1) => { const pic = v(i) && v(i).querySelector('.pic'); if (pic) tl.fromTo(pic, { scale: 1 }, { scale, duration, ease: 'power2.inOut', immediateRender: at <= 0 }, Math.max(0, at)); };
// The visual being used: typing, a press and what it changes, or a move in on the part that matters.
const use = (i, at = T(0.45), moves = true) => {
  const el = v(i);
  if (!el) return;
  const hit = el.querySelector('[data-tap]'), spot = el.querySelector('.spot'), typed = el.querySelector('.typed');
  if (moves) drift(el.closest('.hold'));
  if (typed) look.type(typed, 0.3, Math.max(0.4, Math.min(at - 0.9, typed.textContent.length * 0.055)));
  if (el.querySelector('.pic')) {
    if (el.dataset.focus) zoomIn(i, Math.max(0.3, at - 1.3), wide ? 1.5 : 1.8, 1.1);
    else zoomIn(i, 0, 1.09, seconds);
  }
  const press = hit || (spot && 'press' in spot.dataset ? spot : null);
  if (press) look.tap(press, at, Math.min(0.8, at));
  if (press === spot && spot) tl.fromTo(spot.firstElementChild, { scale: 0.3, opacity: 0.9 }, { scale: 2.2, opacity: 0, duration: 0.6, ease: 'power2.out', immediateRender: false }, at + 0.05);
  if (hit) tl.fromTo(hit, { outlineColor: ACCENT + '00' }, { outlineColor: ACCENT + 'ff', duration: 0.15, immediateRender: false }, at + 0.08);
  q('.swap', el).forEach(pair => look.swap(pair.children[0], pair.children[1], at + 0.12));
  const late = q('.late', el);
  if (late.length) tl.fromTo(late, { opacity: 0, y: 26 }, { opacity: 1, y: 0, duration: 0.3, ease: 'power3.out', stagger: 0.18 }, at + 0.3);
};
`;

/** Cells, words and rebuilt screens, the same for every template; each template's dress adds its materials. */
export const STAGE_CSS = `.stage { display: grid; gap: 44px 56px; }
.stage > * { min-width: 0; min-height: 0; }
.say { --most: 130; position: relative; display: flex; flex-direction: column; justify-content: center; width: 100%; height: 100%; }
.say .wd { display: inline-block; }
.say.mid { align-items: center; text-align: center; }
.line { margin-top: 0.7em; line-height: 1.3; text-wrap: balance; }
.cell { position: relative; display: flex; flex-direction: column; align-items: center; gap: 20px; }
.hold { position: relative; flex: 1; align-self: stretch; min-height: 0; display: flex; align-items: center; justify-content: center; }
.over { position: absolute; left: 18px; right: 18px; bottom: 18px; display: flex; }
@P .photo .over { left: 96px; }
.tag { flex: none; white-space: nowrap; line-height: 1.2; }
.v { position: relative; flex: none; }
.view { position: relative; width: 100%; height: 100%; overflow: hidden; }
.cut > .view { overflow: visible; }
.pic { position: absolute; }
.pic > img { display: block; width: 100%; height: 100%; }
.pixel { image-rendering: pixelated; }
.spot { position: absolute; width: 90px; height: 90px; margin: -45px 0 0 -45px; }
.spot i { position: absolute; inset: 0; border-radius: 50%; border: 6px solid var(--ui-accent); opacity: 0; }
.ui, .fragment { font-family: "Inter", sans-serif; font-weight: 500; line-height: 1.3; text-align: left; background: var(--ui-bg); color: var(--ui-text); }
.ui { display: flex; flex-direction: column; gap: 0.5em; padding: 0.9em; }
.fragment { width: 760px; position: relative; overflow: hidden; }
.b { display: flex; align-items: center; justify-content: space-between; gap: 0.7em; border-radius: 0.45em; outline: 0.12em solid transparent; }
.b > span { min-width: 0; }
.b .d { flex: none; max-width: 50%; opacity: 0.8; font-size: 0.86em; }
.swap { display: inline-grid; }
.swap > span { grid-area: 1 / 1; }
.swap > span + span { font-weight: 800; }
.d .swap { justify-items: end; }
.bar { font-weight: 800; font-size: 1.12em; padding: 0.1em 0.2em 0.5em; border-bottom: 0.08em solid var(--ui-line); border-radius: 0; }
.row { padding: 0.55em 0.7em; background: var(--ui-soft); }
.me { align-self: flex-end; max-width: 88%; padding: 0.5em 0.75em; background: var(--ui-accent); color: var(--ui-on-accent); }
.reply { align-self: flex-start; max-width: 92%; padding: 0.5em 0.75em; background: var(--ui-soft); }
.field { padding: 0.6em 0.75em; border: 0.08em solid var(--ui-line); min-height: 2.7em; }
.button { justify-content: center; padding: 0.6em 1em; background: var(--ui-accent); color: var(--ui-on-accent); font-weight: 800; }
.stat { align-items: baseline; padding: 0.1em 0.2em; font-weight: 900; font-size: 1.9em; }
.stat .d { font-size: 0.5em; font-weight: 600; }
.ui[data-compact] { gap: 0.3em; padding-block: 0.5em; }
.ui[data-compact] .b { padding-block: 0.22em; }
.ui[data-compact] .field { min-height: 1.9em; }
.logo { position: relative; display: flex; align-items: center; justify-content: center; width: 100%; height: 100%; }
.logo > img { display: block; max-width: 100%; max-height: 100%; width: 100%; height: 100%; object-fit: contain; }
.logo[data-plate] { padding: 3% 5%; border-radius: 28px; }
.logo[data-plate="light"] { background: #ffffff; }
.logo[data-plate="dark"] { background: #14161b; }
.cta, .url { white-space: nowrap; line-height: 1.2; }
.set { display: grid; grid-auto-flow: column; grid-auto-columns: 1fr; gap: 44px; }
.set > *, .pile > * { min-width: 0; min-height: 0; }
.pile { position: relative; display: grid; }
.pile > .cell { grid-area: 1 / 1; }
@N .set { gap: 24px; }
@N .n3 .set { grid-auto-flow: row; grid-template-columns: 1fr 1fr; grid-template-rows: 1.15fr 1fr; }
@N .n3 .set > :first-child { grid-column: 1 / -1; }
@P .n2 .set { grid-auto-flow: row; grid-auto-rows: 1fr; }
@P .photo .hold { margin: 0 -230px 0 -84px; }
@P .set:not(:has(.screen)) { margin: 0 -230px 0 -84px; }
@P .set .photo .hold { margin: 0; }
@P .n3 .set > :last-child .over { left: 18px; }
.ends { display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 26px; }
`;
