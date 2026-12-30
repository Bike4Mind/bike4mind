/**
 * Runs inside the scene: draws every paper piece on a canvas from its own seed, so each frame and each render is the
 * same. Pieces arrive as data; no words ever reach this script.
 */
export const PAINT_SCRIPT = `
const seeded = seed => { let a = Math.imul(seed + 11, 2654435761); return () => { a = (a + 1831565813) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; };
const sheet = (w, h) => { const c = document.createElement('canvas'); c.width = Math.ceil(w); c.height = Math.ceil(h); return c; };
const TILE = 384;
const grain = (() => {
  const c = sheet(TILE, TILE), g = c.getContext('2d'), image = g.createImageData(TILE, TILE), r = seeded(7), cells = 12;
  const field = Array.from({ length: cells * cells }, () => r());
  const at = (x, y) => field[(y % cells) * cells + (x % cells)], ease = t => t * t * (3 - 2 * t);
  for (let y = 0; y < TILE; y++) for (let x = 0; x < TILE; x++) {
    const fx = (x / TILE) * cells, fy = (y / TILE) * cells, i = Math.floor(fx), j = Math.floor(fy), s = ease(fx - i), t = ease(fy - j);
    const soft = (at(i, j) * (1 - s) + at(i + 1, j) * s) * (1 - t) + (at(i, j + 1) * (1 - s) + at(i + 1, j + 1) * s) * t;
    const v = (soft - 0.5) * 34 + (r() - 0.5) * 34, k = (y * TILE + x) * 4;
    image.data.set(v < 0 ? [64, 38, 16, -v] : [255, 250, 236, v * 1.3], k);
  }
  g.putImageData(image, 0, 0);
  for (let i = 0; i < 110; i++) {
    const x = 20 + r() * (TILE - 40), y = 20 + r() * (TILE - 40);
    g.strokeStyle = r() < 0.6 ? 'rgba(70,42,20,0.13)' : 'rgba(255,252,240,0.3)';
    g.lineWidth = 0.8 + r() * 0.7;
    g.beginPath(); g.moveTo(x, y); g.quadraticCurveTo(x + (r() - 0.5) * 16, y + (r() - 0.5) * 16, x + (r() - 0.5) * 30, y + (r() - 0.5) * 30); g.stroke();
  }
  return c;
})();
const texture = (g, w, h, ox, oy, strength) => {
  g.save(); g.globalAlpha = strength; g.translate(-ox, -oy); g.fillStyle = g.createPattern(grain, 'repeat'); g.fillRect(ox - 60, oy - 60, w + 120, h + 120); g.restore();
};
const trace = (g, points) => { g.beginPath(); points.forEach(([x, y], i) => (i ? g.lineTo(x, y) : g.moveTo(x, y))); g.closePath(); };
const outline = (w, h, torn, seed, inset, u) => {
  const r = seeded(seed), gap = (torn ? 8 : 170) * u, amp = (torn ? 5 : 3) * u, points = [], i0 = inset;
  const corners = [[i0, i0], [w - i0, i0], [w - i0, h - i0], [i0, h - i0]];
  corners.forEach(([x0, y0], side) => {
    const [x1, y1] = corners[(side + 1) % 4], length = Math.hypot(x1 - x0, y1 - y0) || 1, steps = Math.max(1, Math.round(length / gap));
    let slow = 0;
    for (let i = 0; i < steps; i++) {
      slow = slow * 0.85 + (r() - 0.5) * amp;
      const d = slow + (r() - 0.5) * amp;
      points.push([x0 + ((x1 - x0) * i) / steps + ((y1 - y0) / length) * d, y0 + ((y1 - y0) * i) / steps - ((x1 - x0) / length) * d]);
    }
  });
  return points;
};
const cast = (g, u, draw, lift) => {
  const k = lift || 1;
  g.save(); g.shadowColor = 'rgba(58,32,12,0.34)'; g.shadowBlur = 20 * u * k; g.shadowOffsetX = 5 * u * k; g.shadowOffsetY = 11 * u * k; draw(); g.fill();
  g.shadowColor = 'rgba(48,26,10,0.42)'; g.shadowBlur = 4 * u; g.shadowOffsetX = u; g.shadowOffsetY = 3 * u; g.fill(); g.restore();
};
const dots = (g, w, h, color, step, sizeAt) => {
  g.fillStyle = color; g.beginPath();
  for (let row = 0, y = 0; y < h + step; row++, y += step * 0.5) for (let x = row % 2 ? step / 2 : 0; x < w + step; x += step) {
    const radius = Math.max(0, Math.min(0.62, sizeAt(x / w, y / h))) * step * 0.62;
    if (radius > 0.7) { g.moveTo(x + radius, y); g.arc(x, y, radius, 0, 7); }
  }
  g.fill();
};
const decor = {
  lines(g, w, h, ink, u) { g.strokeStyle = ink; g.globalAlpha = 0.26; g.lineWidth = 2 * u; for (let y = 58 * u; y < h; y += 42 * u) { g.beginPath(); g.moveTo(0, y); g.lineTo(w, y); g.stroke(); } },
  grid(g, w, h, ink, u) { g.strokeStyle = ink; g.globalAlpha = 0.2; g.lineWidth = 1.6 * u; g.beginPath(); for (let x = 20 * u; x < w; x += 36 * u) { g.moveTo(x, 0); g.lineTo(x, h); } for (let y = 20 * u; y < h; y += 36 * u) { g.moveTo(0, y); g.lineTo(w, y); } g.stroke(); },
  stripes(g, w, h, ink, u) { g.strokeStyle = ink; g.globalAlpha = 0.85; g.lineWidth = 17 * u; g.beginPath(); for (let x = -h; x < w; x += 46 * u) { g.moveTo(x, h); g.lineTo(x + h, 0); } g.stroke(); },
  dots(g, w, h, ink, u) { g.globalAlpha = 0.75; dots(g, w, h, ink, 19 * u, (x, y) => 0.75 - x * 0.45 - y * 0.5); },
  map(g, w, h, ink, u, r) {
    g.strokeStyle = ink; g.lineWidth = 2.2 * u; g.globalAlpha = 0.34;
    const cx = w * (0.3 + r() * 0.4), cy = h * (0.3 + r() * 0.4), wave = r() * 6;
    for (let ring = 1; ring < 15; ring++) { g.beginPath(); for (let a = 0; a <= 64; a++) { const t = (a / 64) * Math.PI * 2, d = ring * 44 * u * (1 + 0.17 * Math.sin(3 * t + wave) + 0.1 * Math.sin(5 * t + wave * 2 + ring * 0.2)); g.lineTo(cx + Math.cos(t) * d * 1.3, cy + Math.sin(t) * d); } g.stroke(); }
  }
};
const hill = (g, box, u, color, top, bend, seed) => {
  const r = seeded(seed), points = [[box.x - 30, box.y + box.h + 30]];
  let slow = 0;
  for (let i = 0; i <= 90; i++) { slow = slow * 0.7 + (r() - 0.5) * 5 * u; points.push([box.x - 20 + ((box.w + 40) * i) / 90, box.y + box.h * (top + bend * Math.sin((i / 90) * Math.PI * 1.7 + seed)) + slow]); }
  points.push([box.x + box.w + 30, box.y + box.h + 30]);
  g.save(); g.translate(0, -5 * u); g.fillStyle = '#fbf5e6'; cast(g, u, () => trace(g, points)); g.restore();
  g.fillStyle = color; trace(g, points); g.fill();
};
const round = (g, x, y, radius) => { g.beginPath(); g.arc(x, y, radius, 0, Math.PI * 2); };
const motifs = {
  sunrise(g, b, u, c) {
    const s = Math.min(b.w, b.h), x = b.x + b.w * 0.55, y = b.y + b.h * 0.42;
    g.fillStyle = c.mustard; g.fillRect(b.x, b.y, b.w, b.h);
    g.save(); g.fillStyle = c.cream; g.globalAlpha = 0.55; for (let i = 0; i < 18; i++) { const t = (i / 18) * Math.PI * 2; g.beginPath(); g.moveTo(x, y); g.lineTo(x + Math.cos(t) * s * 2, y + Math.sin(t) * s * 2); g.lineTo(x + Math.cos(t + 0.17) * s * 2, y + Math.sin(t + 0.17) * s * 2); g.fill(); } g.restore();
    g.fillStyle = c.accent; cast(g, u, () => round(g, x, y, s * 0.25));
    g.save(); round(g, x, y, s * 0.25); g.clip(); g.translate(x - s * 0.25, y - s * 0.25); dots(g, s * 0.5, s * 0.5, c.cream, 15 * u, (p, q) => 0.62 - q * 0.8); g.restore();
    hill(g, b, u, c.teal, 0.66, 0.06, 2); hill(g, b, u, c.cream, 0.78, -0.05, 4); hill(g, b, u, c.ink, 0.9, 0.04, 6);
  },
  flower(g, b, u, c) {
    const s = Math.min(b.w, b.h), x = b.x + b.w * 0.5, y = b.y + b.h * 0.42;
    g.fillStyle = c.teal; g.fillRect(b.x, b.y, b.w, b.h);
    g.save(); g.translate(b.x, b.y); g.globalAlpha = 0.35; dots(g, b.w, b.h, c.cream, 24 * u, (p, q) => 0.55 - q * 0.5); g.restore();
    g.save(); g.strokeStyle = c.ink; g.lineWidth = 15 * u; g.lineCap = 'round'; g.beginPath(); g.moveTo(x, y); g.quadraticCurveTo(x + 24 * u, y + s * 0.35, x - 12 * u, b.y + b.h + 20); g.stroke(); g.restore();
    for (const side of [-1, 1]) { g.fillStyle = side < 0 ? c.mustard : c.cream; cast(g, u, () => { g.beginPath(); g.ellipse(x + side * s * 0.17, y + s * 0.4, s * 0.17, s * 0.065, side * -0.5, 0, 7); }); }
    for (const [count, reach, color] of [[9, 0.24, c.cream], [7, 0.16, c.accent]]) for (let i = 0; i < count; i++) { const t = (i / count) * Math.PI * 2 + count; g.fillStyle = color; cast(g, u, () => { g.beginPath(); g.ellipse(x + Math.cos(t) * s * reach * 0.72, y + Math.sin(t) * s * reach * 0.72, s * reach * 0.62, s * reach * 0.36, t, 0, 7); }); }
    g.fillStyle = c.mustard; cast(g, u, () => round(g, x, y, s * 0.075));
  },
  arcs(g, b, u, c) {
    const s = Math.min(b.w * 0.62, b.h), x = b.x + b.w * 0.5, y = b.y + b.h * 0.86;
    g.fillStyle = c.cream; g.fillRect(b.x, b.y, b.w, b.h);
    g.save(); g.translate(b.x, b.y); decor.grid(g, b.w, b.h, c.teal, u); g.restore();
    [c.accent, c.cream, c.mustard, c.cream, c.teal, c.cream, c.ink].forEach((color, i) => { g.fillStyle = color; cast(g, u, () => round(g, x, y, s * (0.72 - i * 0.092))); });
    hill(g, b, u, c.mustard, 0.84, 0.03, 9);
  },
  balloon(g, b, u, c) {
    const s = Math.min(b.w, b.h), x = b.x + b.w * 0.5, y = b.y + b.h * 0.36, q = s * 0.25;
    g.fillStyle = c.teal; g.fillRect(b.x, b.y, b.w, b.h);
    g.save(); g.translate(b.x, b.y); g.globalAlpha = 0.4; dots(g, b.w, b.h, c.cream, 22 * u, (p, t) => t * 0.75 - 0.15); g.restore();
    for (const [cx, cy, k] of [[0.17, 0.26, 1], [0.84, 0.5, 1.2], [0.2, 0.62, 0.8]]) { g.fillStyle = c.cream; const at = [b.x + b.w * cx, b.y + b.h * cy]; cast(g, u, () => { g.beginPath(); for (const [dx, dy, d] of [[-0.075, 0.01, 0.045], [0, -0.02, 0.07], [0.08, 0.012, 0.05]]) { g.moveTo(at[0] + (dx + d) * s * k, at[1] + dy * s * k); g.arc(at[0] + dx * s * k, at[1] + dy * s * k, d * s * k, 0, 7); } }); }
    const shape = () => { g.beginPath(); g.moveTo(x - q * 0.28, y + q * 1.45); g.bezierCurveTo(x - q * 0.5, y + q * 0.95, x - q, y + q * 0.7, x - q, y); g.arc(x, y, q, Math.PI, 0); g.bezierCurveTo(x + q, y + q * 0.7, x + q * 0.5, y + q * 0.95, x + q * 0.28, y + q * 1.45); g.closePath(); };
    g.strokeStyle = c.ink; g.lineWidth = 3 * u; g.beginPath(); for (const side of [-1, 1]) { g.moveTo(x + side * q * 0.24, y + q * 1.4); g.lineTo(x + side * q * 0.17, y + q * 1.9); } g.stroke();
    g.fillStyle = c.accent; cast(g, u, shape, 1.4);
    g.save(); shape(); g.clip(); g.fillStyle = c.cream; g.beginPath(); g.ellipse(x, y + q * 0.1, q * 0.62, q * 1.6, 0, 0, 7); g.fill(); g.fillStyle = c.mustard; g.beginPath(); g.ellipse(x, y + q * 0.1, q * 0.26, q * 1.6, 0, 0, 7); g.fill(); g.restore();
    g.fillStyle = c.ink; cast(g, u, () => { g.beginPath(); g.rect(x - q * 0.2, y + q * 1.85, q * 0.4, q * 0.3); });
    hill(g, b, u, c.mustard, 0.87, 0.04, 3); hill(g, b, u, c.cream, 0.94, -0.02, 5);
  }
};
const perforated = (g, w, h, k) => {
  const side = (x, y, dx, dy, length) => {
    const n = Math.round(length / (k * 3)), step = length / n, t = Math.atan2(dy, dx);
    for (let i = 0; i < n; i++) { const a = (i + 0.5) * step, cx = x + dx * a, cy = y + dy * a; g.lineTo(cx - dx * k, cy - dy * k); g.arc(cx, cy, k, t + Math.PI, t, true); }
    g.lineTo(x + dx * length, y + dy * length);
  };
  g.beginPath(); g.moveTo(0, 0); side(0, 0, 1, 0, w); side(w, 0, 0, 1, h); side(w, h, -1, 0, w); side(0, h, 0, -1, h); g.closePath();
};
const picture = (g, s, u, b) => {
  g.save(); trace(g, outline(s.w - 2 * b, s.h - 2 * b, 0, s.s + 3, 0, u).map(([x, y]) => [x + b, y + b])); g.clip();
  motifs[s.m](g, { x: b, y: b, w: s.w - 2 * b, h: s.h - 2 * b }, u, PAL); g.restore();
};
const place = (g, s, fit) => {
  const image = document.getElementById(s.f), iw = image.naturalWidth, ih = image.naturalHeight;
  if (!iw || !ih) return;
  const k = fit(s.w / iw, s.h / ih);
  g.imageSmoothingQuality = 'high'; g.drawImage(image, (s.w - iw * k) / 2, (s.h - ih * k) / 2, iw * k, ih * k);
};
const kinds = {
  desk(g, s) { g.fillStyle = s.c; g.fillRect(0, 0, s.w, s.h); texture(g, s.w, s.h, s.x, s.y, 0.9); },
  paper(g, s, u, r) {
    const { w, h } = s, edge = outline(w, h, s.t, s.s, 0, u);
    let face = edge;
    g.fillStyle = s.t ? '#fcf7ea' : s.c; cast(g, u, () => trace(g, edge));
    if (s.t) { face = outline(w, h, 1, s.s + 1, 8 * u, u); g.fillStyle = s.c; trace(g, face); g.fill(); }
    if (s.d) { g.save(); trace(g, face); g.clip(); decor[s.d](g, w, h, s.e, u, r); g.restore(); }
    if (s.m) picture(g, s, u, s.b);
    g.save(); trace(g, edge); g.clip(); texture(g, w, h, (s.s * 37) % TILE, (s.s * 53) % TILE, 0.85); g.restore();
  },
  logo(g, s) { place(g, s, Math.min); },
  photo(g, s, u) {
    g.beginPath(); g.rect(0, 0, s.w, s.h); g.clip();
    g.save(); g.filter = 'sepia(0.14) saturate(0.92)'; place(g, s, Math.max); g.restore();
    texture(g, s.w, s.h, (s.s * 37) % TILE, 0, 0.5);
    g.strokeStyle = 'rgba(44,26,12,0.35)'; g.lineWidth = 3 * u; g.strokeRect(0, 0, s.w, s.h);
  },
  tape(g, s, u, r) {
    const { w, h } = s, n = 8, points = [];
    for (let i = 0; i <= n; i++) points.push([i % 2 ? 6 * u : 0, (h * i) / n]);
    for (let i = n; i >= 0; i--) points.push([w - (i % 2 ? 6 * u : 0), (h * i) / n]);
    g.save(); g.globalAlpha = 0.86; g.fillStyle = s.c; g.shadowColor = 'rgba(48,26,10,0.3)'; g.shadowBlur = 5 * u; g.shadowOffsetY = 2 * u; trace(g, points); g.fill(); g.restore();
    g.save(); trace(g, points); g.clip(); g.strokeStyle = 'rgba(255,255,255,0.28)';
    for (let i = 0; i < 7; i++) { g.lineWidth = (1 + r() * 4) * u; const y = r() * h; g.beginPath(); g.moveTo(0, y); g.lineTo(w, y + (r() - 0.5) * 4 * u); g.stroke(); }
    texture(g, w, h, 0, 0, 0.5); g.restore();
  },
  pin(g, s, u) {
    const q = s.w / 2;
    g.fillStyle = 'rgba(48,26,10,0.32)'; g.beginPath(); g.ellipse(q + 11 * u, q + 15 * u, q * 0.95, q * 0.7, 0.6, 0, 7); g.fill();
    const shine = g.createRadialGradient(q * 0.68, q * 0.62, 1, q, q, q);
    shine.addColorStop(0, '#fff6e6'); shine.addColorStop(0.28, s.c); shine.addColorStop(1, s.c);
    g.fillStyle = shine; round(g, q, q, q); g.fill(); g.strokeStyle = 'rgba(44,26,12,0.3)'; g.lineWidth = 2 * u; g.stroke();
    g.strokeStyle = 'rgba(44,26,12,0.25)'; round(g, q * 0.92, q * 0.9, q * 0.55); g.stroke();
  },
  badge(g, s, u) {
    const q = s.w / 2;
    g.fillStyle = s.c;
    cast(g, u, () => { g.beginPath(); for (let a = 0; a <= 144; a++) { const t = (a / 144) * Math.PI * 2, d = q * (0.95 + 0.05 * Math.cos(t * 16)); g.lineTo(q + Math.cos(t) * d, q + Math.sin(t) * d); } g.closePath(); });
    g.save(); g.clip(); texture(g, s.w, s.w, s.s, 0, 0.85); g.restore();
    g.strokeStyle = s.e; g.lineWidth = 3 * u; round(g, q, q, q * 0.78); g.stroke();
  },
  stamp(g, s, u) {
    g.fillStyle = PAL.cream; cast(g, u, () => perforated(g, s.w, s.h, 7 * u)); picture(g, s, u, 22 * u);
    g.save(); perforated(g, s.w, s.h, 7 * u); g.clip(); texture(g, s.w, s.h, s.s, 0, 0.7); g.restore();
  },
  postmark(g, s, u, r) {
    const q = s.h / 2;
    g.strokeStyle = s.c; g.fillStyle = s.c; g.lineWidth = 6 * u;
    round(g, q, q, q * 0.92); g.stroke(); g.lineWidth = 3 * u; round(g, q, q, q * 0.62); g.stroke();
    for (let i = 0; i < 24; i++) { const t = (i / 24) * Math.PI * 2; round(g, q + Math.cos(t) * q * 0.77, q + Math.sin(t) * q * 0.77, 4.5 * u); g.fill(); }
    g.beginPath(); for (let i = 0; i < 10; i++) { const t = (i / 10) * Math.PI * 2 - Math.PI / 2, d = q * (i % 2 ? 0.2 : 0.46); g.lineTo(q + Math.cos(t) * d, q + Math.sin(t) * d); } g.closePath(); g.fill();
    g.lineWidth = 5 * u;
    for (let i = 0; i < 5; i++) { g.beginPath(); for (let x = 2 * q * 0.98; x <= s.w; x += 4 * u) g.lineTo(x, q * (0.5 + i * 0.25) + Math.sin(x / (15 * u)) * 7 * u); g.stroke(); }
    g.globalCompositeOperation = 'destination-out';
    for (let i = 0; i < 420; i++) { g.globalAlpha = 0.3 + r() * 0.7; round(g, r() * s.w, r() * s.h, (0.6 + r() * 2.2) * u); g.fill(); }
  }
};
const paint = s => {
  const image = s.f && document.getElementById(s.f);
  if (image && !image.complete) { image.addEventListener('load', () => paint(s)); return; }
  const c = document.getElementById(s.i), pad = Math.ceil(48 * s.u);
  c.width = Math.ceil(s.w + 2 * pad); c.height = Math.ceil(s.h + 2 * pad); c.style.left = c.style.top = -pad + 'px';
  const g = c.getContext('2d'); g.translate(pad, pad); kinds[s.k](g, s, s.u, seeded(s.s));
};
const posed = (seconds, ease, ahead) => { const n = Math.max(1, Math.round(seconds * 12)), f = gsap.parseEase(ease); return p => (p >= 1 ? 1 : f(Math.min(1, (Math.floor(p * n) + ahead) / n))); };
const enter = (id, at, seconds, from) => {
  tl.set(id, { visibility: 'visible' }, at);
  tl.fromTo(id, { x: 0, y: 0, rotation: 0, scaleX: 1, scaleY: 1, ...from }, { x: 0, y: 0, rotation: 0, scaleX: 1, scaleY: 1, duration: seconds, ease: posed(seconds, 'power2.out', 0), immediateRender: false }, at);
};
const mark = (id, at, seconds) => {
  tl.set(id, { visibility: 'visible' }, at);
  tl.fromTo(id + ' path', { strokeDashoffset: 1 }, { strokeDashoffset: 0, duration: seconds, ease: posed(seconds, 'none', 1), immediateRender: false }, at);
};
const jiggle = (id, turn, by, seed, seconds) => {
  tl.fromTo(id, { rotation: turn }, { rotation: turn + by, duration: seconds, ease: p => (p <= 0 || p >= 1 ? 0 : seeded(seed + Math.floor(p * seconds * 3))() * 2 - 1) }, 0);
};
const pan = (from, to, at, seconds, ease) => { tl.fromTo('#world', { x: from[0], y: from[1] }, { x: to[0], y: to[1], duration: seconds, ease, immediateRender: at === 0 }, at); };
`;
