// Share of the way to the target covered each animation frame: quick to rise, slow to fall.
const RISE_PER_FRAME = 0.25;
const FALL_PER_FRAME = 0.08;

/** One animation frame of a glow's level easing toward `target`. */
export function easeLevel(prev: number, target: number): number {
  return prev + (target - prev) * (target > prev ? RISE_PER_FRAME : FALL_PER_FRAME);
}

/** One animation frame of a glow's level following a raw 0..1 volume from the SDK. */
export function smoothLevel(prev: number, raw: number): number {
  // Speech sits around 0.05-0.3 on the SDK's scale; the square root spreads it over the glow's range.
  return easeLevel(prev, Math.min(1, Math.sqrt(Math.max(0, raw)) * 1.4));
}
