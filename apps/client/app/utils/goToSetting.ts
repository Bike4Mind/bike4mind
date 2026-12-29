const PULSE_MS = 1100;

/**
 * Takes the user to a setting elsewhere in the same dialog: centers it, focuses it and pulses it twice.
 * `focusTarget` is for a setting whose focusable control is only part of what should be highlighted.
 */
export function goToSetting(setting: HTMLElement | null, focusTarget: HTMLElement | null = setting): void {
  if (!setting) return;
  const reducedMotion = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false;
  setting.scrollIntoView?.({ block: 'center', behavior: reducedMotion ? 'auto' : 'smooth' });
  focusTarget?.focus({ preventScroll: true });
  const color = 'var(--joy-palette-warning-500)';
  if (reducedMotion) {
    const outline = { outline: `2px solid ${color}`, outlineOffset: '2px' };
    setting.animate?.([outline, outline], { duration: PULSE_MS * 2 });
    return;
  }
  setting.animate?.([{ boxShadow: `0 0 0 0 ${color}` }, { boxShadow: '0 0 0 0.75rem transparent' }], {
    duration: PULSE_MS,
    iterations: 2,
    easing: 'ease-out',
  });
}
