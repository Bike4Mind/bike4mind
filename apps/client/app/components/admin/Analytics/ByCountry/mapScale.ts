import { ACCENT, INK_MUTED } from '../../shared/chartParts';

/** Opacity steps of the accent, lightest first; the legend shows the same steps (DESIGN_GUIDE data viz). */
export const MAP_SCALE_STEPS = [25, 45, 65, 85, 100] as const;

/** A neutral fill for a country with no users, distinct from the lightest step. */
export const MAP_EMPTY_FILL = `color-mix(in srgb, ${INK_MUTED} 12%, transparent)`;

export const mapStepFill = (percent: number) => `color-mix(in srgb, ${ACCENT} ${percent}%, transparent)`;

/**
 * Square-root steps: one or two large countries would otherwise wash every other market out to the
 * lightest step.
 */
export function countryFill(value: number, max: number): string {
  if (value <= 0 || max <= 0) return MAP_EMPTY_FILL;
  const ratio = Math.sqrt(Math.min(value, max) / max);
  const index = Math.min(MAP_SCALE_STEPS.length - 1, Math.floor(ratio * MAP_SCALE_STEPS.length));
  return mapStepFill(MAP_SCALE_STEPS[index]);
}
