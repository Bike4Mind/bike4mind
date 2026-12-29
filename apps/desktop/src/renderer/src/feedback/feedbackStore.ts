import { useEffect, useState } from 'react';
import { create } from 'zustand';
import { FeedbackType } from '@bike4mind/common';
import type { DesktopFeedbackType, ReportedError } from '@shared/feedback';

export interface OpenChat {
  sessionId: string;
  model?: string;
}

/** One opening of the feedback dialog, with the chat that was open at that moment. */
export interface FeedbackRequest extends Partial<OpenChat> {
  type: DesktopFeedbackType;
  /** Goes into the diagnostics, never into the user's text. */
  error?: ReportedError;
}

interface FeedbackState {
  request: FeedbackRequest | null;
  /** Published by ChatShell; null when no saved chat is open. */
  openChat: OpenChat | null;
  setOpenChat(chat: OpenChat | null): void;
  openFeedback(options?: { type?: DesktopFeedbackType; error?: ReportedError }): void;
  closeFeedback(): void;
}

export const useFeedbackStore = create<FeedbackState>()(set => ({
  request: null,
  openChat: null,
  setOpenChat: openChat => set({ openChat }),
  openFeedback: ({ type = FeedbackType.BUG, error } = {}) =>
    set(({ openChat }) => ({ request: { type, ...(error ? { error } : {}), ...openChat } })),
  closeFeedback: () => set({ request: null }),
}));

/** Opens the feedback dialog (FeedbackHost) from anywhere in the window. */
export const openFeedback: FeedbackState['openFeedback'] = options => useFeedbackStore.getState().openFeedback(options);

/** True while the dialog is open and until the click or key press that closed it has been handled. */
export function useFeedbackDialogHold(): boolean {
  const open = useFeedbackStore(state => state.request !== null);
  const [held, setHeld] = useState(false);
  useEffect(() => {
    if (open) {
      setHeld(true);
      return;
    }
    const timer = setTimeout(() => setHeld(false), 0);
    return () => clearTimeout(timer);
  }, [open]);
  return open || held;
}
