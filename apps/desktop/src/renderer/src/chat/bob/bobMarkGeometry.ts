export interface MarkShapes {
  viewBox: number;
  tile: { radius: number };
  round: { cx: number; cy: number; r: number };
  square: { x: number; y: number; size: number; radius: number };
}

const FULL: MarkShapes = {
  viewBox: 96,
  tile: { radius: 22 },
  round: { cx: 30, cy: 48, r: 13 },
  square: { x: 53, y: 35, size: 26, radius: 3 },
};

const FAVICON: MarkShapes = {
  viewBox: 16,
  tile: { radius: 3 },
  round: { cx: 4.5, cy: 8, r: 2.5 },
  square: { x: 9, y: 5.5, size: 5, radius: 0 },
};

const FAVICON_CUT_BELOW = 32;

export function markShapes(size: number): MarkShapes {
  return size < FAVICON_CUT_BELOW ? FAVICON : FULL;
}

function roundRectPath(x: number, y: number, w: number, r: number): string {
  if (!r) return `M${x} ${y}H${x + w}V${y + w}H${x}Z`;
  return (
    `M${x + r} ${y}H${x + w - r}A${r} ${r} 0 0 1 ${x + w} ${y + r}V${y + w - r}A${r} ${r} 0 0 1 ${x + w - r} ${y + w}` +
    `H${x + r}A${r} ${r} 0 0 1 ${x} ${y + w - r}V${y + r}A${r} ${r} 0 0 1 ${x + r} ${y}Z`
  );
}

/** The tile with both eyes cut out, for a single evenodd fill. */
export function symbolCutoutPath(s: MarkShapes): string {
  const { cx, cy, r } = s.round;
  return (
    roundRectPath(0, 0, s.viewBox, s.tile.radius) +
    `M${cx - r} ${cy}A${r} ${r} 0 1 0 ${cx + r} ${cy}A${r} ${r} 0 1 0 ${cx - r} ${cy}Z` +
    roundRectPath(s.square.x, s.square.y, s.square.size, s.square.radius)
  );
}
