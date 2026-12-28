import { create } from 'zustand';
import type { SessionTurnModelSwitch } from '@bike4mind/common';

type DailyLimitSwitch = SessionTurnModelSwitch & {
  sessionId: string;
  /** The composer has already followed this switch, so a model picked afterwards is left alone. */
  applied: boolean;
};

interface DailyLimitSwitchState {
  current: DailyLimitSwitch | null;
  record: (sessionId: string, modelSwitch: SessionTurnModelSwitch) => void;
  markApplied: () => void;
  clear: () => void;
}

/**
 * The latest turn the server moved to a low-cost model, at the daily free limit or when credits ran out. Written by
 * the send (LLMCommand) and read by DailyLimitSwitchNotice, since the user can open another chat before the send
 * resolves.
 */
export const useDailyLimitSwitch = create<DailyLimitSwitchState>(set => ({
  current: null,
  record: (sessionId, modelSwitch) => set({ current: { ...modelSwitch, sessionId, applied: false } }),
  markApplied: () => set(state => (state.current ? { current: { ...state.current, applied: true } } : state)),
  clear: () => set({ current: null }),
}));
