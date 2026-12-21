import { create } from 'zustand';
import { createJSONStorage, persist } from 'zustand/middleware';
import { z } from 'zod';
import type { AmbientGlowChoice } from '@shared/appearance';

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

const preferenceSchema = z.object({ enabled: z.boolean() });

type AmbientGlowPreference = {
  enabled: boolean;
  setEnabled: (enabled: boolean) => void;
  choose: (enabled: boolean) => void;
};

export const useAmbientGlowPreference = create<AmbientGlowPreference>()(
  persist(
    set => ({
      enabled: true,
      setEnabled: enabled => set({ enabled }),
      choose: enabled => {
        set({ enabled });
        recordChoice({ enabled, source: 'settings' });
      },
    }),
    {
      name: 'b4m.appearance.ambientGlow',
      storage: createJSONStorage(() => localStorage),
      partialize: state => ({ enabled: state.enabled }),
      merge: (stored, current) => {
        const parsed = preferenceSchema.safeParse(stored);
        return parsed.success ? { ...current, ...parsed.data } : current;
      },
    }
  )
);

function recordChoice(choice: AmbientGlowChoice): void {
  window.b4m.appearance.recordAmbientGlowChoice(choice).catch((error: unknown) => {
    console.warn('[appearance] ambient glow choice not sent', error);
  });
}

export const useAmbientGlow = (): boolean => useAmbientGlowPreference(state => state.enabled);
