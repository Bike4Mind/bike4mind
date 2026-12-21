import { create } from 'zustand';

/** Where the top bar's Temporary chat pill sits on screen, in viewport px. */
export type TemporaryChatPillAnchor = { centerX: number; bottom: number };

/**
 * Set while a started temporary chat shows its pill in the centre of the desktop top bar
 * (TemporaryChatPill with reportAnchor). ClientOutdatedBanner reads it to drop below the pill
 * instead of covering it; null everywhere else, so the banner keeps its usual place.
 */
export const useTemporaryChatPillAnchor = create<{ anchor: TemporaryChatPillAnchor | null }>(() => ({
  anchor: null,
}));
