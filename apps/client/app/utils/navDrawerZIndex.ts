// The Notebook layout's nav drawer and its tablet overlay stack at this level. Joy has no `drawer` z-index token,
// so the fallback is what applies today. Fixed UI that must sit under the drawer (HelpSuggestionBanner,
// PreviewSleepBanner) derives from this rather than restating it.
export const NAV_DRAWER_Z_INDEX = 'var(--joy-zIndex-drawer, 1200)';
