/**
 * The muted-blue glass look first used by the New version available pill (ClientOutdatedBanner): a
 * see-through primary fill and border, with text.primary ink in light mode and white in dark mode.
 * Shared so every surface that wears it (that pill, the Temporary chat button) stays one style.
 */

/** Alpha of the resting primary-channel fill; utils/themes/contrast.test.ts gates the ink against it. */
export const PRIMARY_GLASS_TINT = 0.16;

export const primaryGlassFill = (alpha: number = PRIMARY_GLASS_TINT): string =>
  `rgba(var(--joy-palette-primary-mainChannel) / ${alpha})`;

export const PRIMARY_GLASS_BORDER = 'rgba(var(--joy-palette-primary-mainChannel) / 0.6)';
