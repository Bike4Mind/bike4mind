import { create } from 'zustand';

interface TemporaryChatState {
  enabled: boolean;
  /** Set by restore(): the next /new render keeps the choice instead of starting off. */
  restored: boolean;
  setEnabled: (enabled: boolean) => void;
  reset: () => void;
  /** Turns the choice back on after a creating send failed and returned the user to /new. */
  restore: () => void;
  clearRestored: () => void;
}

/**
 * The new chat's Temporary chat choice (TemporaryChatToggle). Read once, at the send that creates the session; it has
 * no effect on a session that already exists. Reset once that session is minted or the user leaves
 * /new, so the next new chat starts as an ordinary notebook.
 */
export const useTemporaryChat = create<TemporaryChatState>(set => ({
  enabled: false,
  restored: false,
  setEnabled: enabled => set({ enabled }),
  reset: () => set({ enabled: false, restored: false }),
  restore: () => set({ enabled: true, restored: true }),
  clearRestored: () => set({ restored: false }),
}));
