import { create } from 'zustand';
import type { ComposerDailyAllowance } from '@client/app/utils/composerTurns';

type DailyAllowance = ComposerDailyAllowance & {
  userId: string;
  /** The model the turn billed. Low-cost models can have their own daily ceiling, so the figure holds for this one only. */
  modelId: string;
};

interface DailyAllowanceState {
  current: DailyAllowance | null;
  record: (allowance: DailyAllowance) => void;
  clear: () => void;
}

/**
 * The free-tier daily allowance the server reported on the latest composer turn. Written by the send (LLMCommand),
 * read by DailyLimitHeadsUp. Null when the last turn had no daily cap (paid, admin, org-billed, credits off).
 */
export const useDailyAllowance = create<DailyAllowanceState>(set => ({
  current: null,
  record: current => set({ current }),
  clear: () => set({ current: null }),
}));
