import { create } from 'zustand';
import { onIdentityReset } from '@client/app/utils/identityScopedStorage';
import { clearUpgradeCheckout, type UpgradeReturn } from '@client/app/utils/upgradeReturn';

type PlanDetails = { planName?: string; credits?: number };

type UpgradeReturnNotice = UpgradeReturn &
  PlanDetails & {
    modelApplied: boolean;
    replayPending: boolean;
  };

type UpgradeReturnNoteState = {
  current: UpgradeReturnNotice | null;
  start: (upgrade: UpgradeReturn, plan: PlanDetails) => void;
  markModelApplied: (checkoutSessionId: string) => void;
  claimReplay: (checkoutSessionId: string) => boolean;
  finishReplay: (checkoutSessionId: string, accepted: boolean) => void;
  clear: () => void;
};

/** A verified upgrade the chat still has to welcome. */
export const useUpgradeReturnNote = create<UpgradeReturnNoteState>((set, get) => ({
  current: null,
  start: (upgrade, plan) => set({ current: { ...upgrade, ...plan, modelApplied: false, replayPending: false } }),
  markModelApplied: checkoutSessionId =>
    set(state =>
      state.current?.checkoutSessionId === checkoutSessionId
        ? { current: { ...state.current, modelApplied: true } }
        : state
    ),
  claimReplay: checkoutSessionId => {
    const { current } = get();
    if (current?.checkoutSessionId !== checkoutSessionId || current.replayPending) return false;
    set({ current: { ...current, replayPending: true } });
    return true;
  },
  finishReplay: (checkoutSessionId, accepted) =>
    set(state =>
      state.current?.checkoutSessionId === checkoutSessionId
        ? { current: accepted ? null : { ...state.current, replayPending: false } }
        : state
    ),
  clear: () => set({ current: null }),
}));

onIdentityReset(() => {
  clearUpgradeCheckout();
  useUpgradeReturnNote.getState().clear();
});
