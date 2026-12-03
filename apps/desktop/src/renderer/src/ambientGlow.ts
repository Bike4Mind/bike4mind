/**
 * The soft radial glow first drawn behind the sign-in card, shared by every screen that carries it.
 * Built from the theme's `primary.softBg`, so light and dark mode each get their own tint with no
 * extra colors. Static gradients only: they paint once on a non-scrolling layer.
 */
const GLOW_COLOR = 'var(--joy-palette-primary-softBg)';

/**
 * The full glow: the sign-in screen, empty states and Settings. `centerX` moves it over a screen's
 * content when a side column takes the left of the window.
 */
export const ambientGlow = (centerX = '50%') =>
  `radial-gradient(ellipse at ${centerX} 35%, ${GLOW_COLOR} 0%, transparent 65%)`;

/** A faint wash of the same glow behind the whole chat shell, quiet enough to sit under a busy thread. */
export const AMBIENT_WASH = `radial-gradient(ellipse at 55% 35%, color-mix(in srgb, ${GLOW_COLOR} 45%, transparent) 0%, transparent 65%)`;

/**
 * Marks a view as an empty state. The chat thread region lights the full glow while it holds one
 * (see ChatShell's chat-thread-region), so the glow follows the empty state without extra wiring.
 */
export const EMPTY_STATE_ATTRIBUTE = 'data-empty-state';
