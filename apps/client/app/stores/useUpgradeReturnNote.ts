import { create } from 'zustand';
import type { UpgradeReturn } from '@client/app/utils/upgradeReturn';

type UpgradeReturnNote = UpgradeReturn & {
  /** From the Stripe session, so absent until that lookup answers. */
  planName?: string;
  credits?: number;
  /** The chat has already moved to the model, so one picked afterwards is left alone. */
  modelApplied: boolean;
};

interface UpgradeReturnNoteState {
  current: UpgradeReturnNote | null;
  start: (upgrade: UpgradeReturn) => void;
  setPlan: (plan: { planName?: string; credits?: number }) => void;
  markModelApplied: () => void;
  clear: () => void;
}

/** A finished upgrade the chat still has to welcome. Written by StripeCheckoutSuccessHandler, read by UpgradeReturnNote. */
export const useUpgradeReturnNote = create<UpgradeReturnNoteState>(set => ({
  current: null,
  start: upgrade => set({ current: { ...upgrade, modelApplied: false } }),
  setPlan: ({ planName, credits }) =>
    set(state => (state.current ? { current: { ...state.current, planName, credits } } : state)),
  markModelApplied: () => set(state => (state.current ? { current: { ...state.current, modelApplied: true } } : state)),
  clear: () => set({ current: null }),
}));
