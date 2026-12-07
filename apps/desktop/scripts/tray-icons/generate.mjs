#!/usr/bin/env node
// Draws the menu-bar Bike4Mind logo icons (build/tray/*Template.png, 16 px and @2x), traced from
// build/icon.svg so the menu bar always matches the app icon. macOS tints a "Template" image to
// suit a light or dark menu bar, so these are black on clear: the logo's coloured ink (the disc
// with its petals cut out, the side bars and the dots) becomes black. The four states differ by a
// corner badge alone. No dependencies: the SVG paths are flattened and rasterised by supersampled
// even-odd coverage, and written as PNGs with node's zlib.
//
//   node scripts/tray-icons/generate.mjs
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { deflateSync } from 'node:zlib';

const HERE = dirname(fileURLToPath(import.meta.url));
const OUT = join(HERE, '../../build/tray');
const BRAND_SVG = join(HERE, '../../build/icon.svg');
const UNITS = 16;
const SAMPLES = 6;
const CURVE_STEPS = 12;
// The brand viewBox is 380 units square; the 16-unit canvas covers all of it.
const VIEW_SIZE = 380;

const segmentDistance = (x, y, ax, ay, bx, by) => {
  const t = Math.max(0, Math.min(1, ((x - ax) * (bx - ax) + (y - ay) * (by - ay)) / ((bx - ax) ** 2 + (by - ay) ** 2)));
  return Math.hypot(x - (ax + t * (bx - ax)), y - (ay + t * (by - ay)));
};

/** Flattens an SVG path (absolute M/L/H/V/C/Z, as Figma exports it) into closed polygons. */
function parsePath(d) {
  const tokens = d.match(/[MLHVCZ]|-?(?:\d+\.?\d*|\.\d+)(?:e-?\d+)?/g) ?? [];
  const polygons = [];
  let polygon = [];
  let command = '';
  let x = 0;
  let y = 0;
  let index = 0;
  const next = () => Number(tokens[index++]);
  while (index < tokens.length) {
    if (/[A-Za-z]/.test(tokens[index])) command = tokens[index++];
    switch (command) {
      case 'M':
        if (polygon.length) polygons.push(polygon);
        x = next();
        y = next();
        polygon = [[x, y]];
        command = 'L';
        break;
      case 'L':
        x = next();
        y = next();
        polygon.push([x, y]);
        break;
      case 'H':
        x = next();
        polygon.push([x, y]);
        break;
      case 'V':
        y = next();
        polygon.push([x, y]);
        break;
      case 'C': {
        const [x1, y1, x2, y2, x3, y3] = [next(), next(), next(), next(), next(), next()];
        for (let step = 1; step <= CURVE_STEPS; step += 1) {
          const t = step / CURVE_STEPS;
          const u = 1 - t;
          polygon.push([
            u ** 3 * x + 3 * u * u * t * x1 + 3 * u * t * t * x2 + t ** 3 * x3,
            u ** 3 * y + 3 * u * u * t * y1 + 3 * u * t * t * y2 + t ** 3 * y3,
          ]);
        }
        x = x3;
        y = y3;
        break;
      }
      case 'Z':
        if (polygon.length) polygons.push(polygon);
        polygon = [];
        command = '';
        break;
      default:
        throw new Error(`unsupported path command "${command}" in ${BRAND_SVG}`);
    }
  }
  if (polygon.length) polygons.push(polygon);
  return polygons;
}

/** Even-odd fill test, with each scanline's crossings cached since samples share their rows. */
function evenOddFill(polygons) {
  const edges = polygons.flatMap((points) => points.map((point, i) => [point, points[(i + 1) % points.length]]));
  const rows = new Map();
  return (x, y) => {
    let crossings = rows.get(y);
    if (!crossings) {
      crossings = [];
      for (const [[ax, ay], [bx, by]] of edges) {
        if (ay > y !== by > y) crossings.push(ax + ((y - ay) / (by - ay)) * (bx - ax));
      }
      rows.set(y, crossings);
    }
    let count = 0;
    for (const crossing of crossings) if (crossing < x) count += 1;
    return count % 2 === 1;
  };
}

function brandGlyph() {
  const svg = readFileSync(BRAND_SVG, 'utf8');
  const paths = [...svg.matchAll(/<path\b([^>]*)>/g)].map(([, attributes]) => ({
    evenOdd: attributes.includes('fill-rule="evenodd"'),
    d: attributes.match(/\sd="([^"]+)"/)?.[1] ?? '',
  }));
  const mark = paths.find((path) => path.evenOdd);
  if (!mark) throw new Error(`no even-odd brand path in ${BRAND_SVG}`);
  // The disc with the petals punched out of it.
  const disc = evenOddFill(parsePath(mark.d));
  // The tapered side bars, drawn in the disc colour on top of the side petals.
  const bars = paths.filter((path) => !path.evenOdd).map((path) => evenOddFill(parsePath(path.d)));
  const dots = [...svg.matchAll(/<circle cx="([\d.]+)" cy="([\d.]+)" r="([\d.]+)" fill="#21E0F3"/g)].map(
    ([, cx, cy, r]) => [Number(cx), Number(cy), Number(r)]
  );
  if (dots.length === 0) throw new Error(`no brand dots in ${BRAND_SVG}`);

  return (x, y) => {
    const sx = (x / UNITS) * VIEW_SIZE;
    const sy = (y / UNITS) * VIEW_SIZE;
    return (
      disc(sx, sy) ||
      bars.some((bar) => bar(sx, sy)) ||
      dots.some(([cx, cy, r]) => Math.hypot(sx - cx, sy - cy) <= r)
    );
  };
}

const glyph = brandGlyph();

// Every badge sits in the top-right corner, cut free of the logo by a moat so it reads at 16 px.
const BADGE = [12.6, 3.4];
const badgeMoat = (x, y) => Math.hypot(x - BADGE[0], y - BADGE[1]) <= 3.4;
const dot = (x, y) => Math.hypot(x - BADGE[0], y - BADGE[1]) <= 2.4;
const ring = (x, y) => Math.abs(Math.hypot(x - BADGE[0], y - BADGE[1]) - 1.9) <= 0.55;
const check = (x, y) =>
  segmentDistance(x, y, 10.6, 3.5, 11.9, 4.8) <= 0.6 || segmentDistance(x, y, 11.9, 4.8, 14.5, 2.0) <= 0.6;
const withBadge = (badge) => (x, y) => badge(x, y) || (!badgeMoat(x, y) && glyph(x, y));

const ICONS = {
  trayIdle: glyph,
  trayWorking: withBadge(ring),
  trayNeedsYou: withBadge(dot),
  trayDone: withBadge(check),
};

function crc32(buffer) {
  let crc = ~0;
  for (const byte of buffer) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit += 1) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
  }
  return ~crc >>> 0;
}

function chunk(type, data) {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([length, body, crc]);
}

function png(size, inside) {
  const rows = [];
  for (let py = 0; py < size; py += 1) {
    const row = Buffer.alloc(1 + size * 4);
    for (let px = 0; px < size; px += 1) {
      let covered = 0;
      for (let sy = 0; sy < SAMPLES; sy += 1) {
        for (let sx = 0; sx < SAMPLES; sx += 1) {
          const x = ((px + (sx + 0.5) / SAMPLES) / size) * UNITS;
          const y = ((py + (sy + 0.5) / SAMPLES) / size) * UNITS;
          if (inside(x, y)) covered += 1;
        }
      }
      row[1 + px * 4 + 3] = Math.round((covered / SAMPLES ** 2) * 255);
    }
    rows.push(row);
  }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(size, 0);
  header.writeUInt32BE(size, 4);
  header[8] = 8; // bit depth
  header[9] = 6; // RGBA
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', header),
    chunk('IDAT', deflateSync(Buffer.concat(rows))),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

mkdirSync(OUT, { recursive: true });
for (const [name, inside] of Object.entries(ICONS)) {
  writeFileSync(join(OUT, `${name}Template.png`), png(16, inside));
  writeFileSync(join(OUT, `${name}Template@2x.png`), png(32, inside));
}
console.log(`wrote ${Object.keys(ICONS).length * 2} icons to ${OUT}`);
