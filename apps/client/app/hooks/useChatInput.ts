import { create } from 'zustand';
import { createJSONStorage, persist } from 'zustand/middleware';
import type { IResolvedPromptDispatch } from '@bike4mind/common';
import { legacySafeDraftStorage, prepareActiveDraftWrite, preserveUnownedDrafts } from '../utils/legacyDraftRecovery';
import {
  CHAT_INPUT_DRAFTS_STORAGE_KEY,
  getSignedInUserId,
  onIdentityReset,
  onUserSignedIn,
} from '../utils/identityScopedStorage';

// Stable draft key for a brand-new / unsaved notebook that has no session id yet.
// Lets the in-progress text ride the persisted `drafts` map (session-scoped) so a
// full-page reload before the first send doesn't lose it. Cleared once the notebook
// resolves to a real session id. See useMessageDraft.
// Single-slot by design: because it persists to localStorage, two tabs both composing
// a new notebook share this key and will clobber each other's draft. Acceptable (rare,
// and no worse than before, when nothing was persisted); per-tab isolation would need
// sessionStorage or a tab-scoped suffix.
export const NEW_NOTEBOOK_DRAFT_KEY = '__new_notebook__';

interface ChatInputStore {
  // Current active session's input value (for real-time editing)
  chatInputValue: string;
  setChatInputValue: (value: string) => void;

  // Per-session draft storage (persisted to localStorage), readable only by draftsOwnerId
  drafts: Record<string, string>;
  draftsOwnerId: string | null;
  /** Preserves unowned work separately before starting this user's active draft map. */
  claimDrafts: (userId: string) => boolean;
  draftRecoveryError: string | null;
  setDraft: (sessionId: string, value: string) => void;
  getDraft: (sessionId: string) => string;
  clearDraft: (sessionId: string) => void;

  // Command history navigation state (uses notebook's actual chat history)
  historyIndex: number;
  tempInput: string; // Store current input when navigating history

  // Programmatic submit: set a prompt string that SessionBottom auto-sends
  programmaticSubmit: string | null;
  setProgrammaticSubmit: (prompt: string | null) => void;

  // Briefcase launch: a resolved one-click prompt dispatch that SessionBottom
  // auto-sends with per-message required tools. Distinct from programmaticSubmit
  // (a bare string) so the existing string consumers stay untouched.
  programmaticLaunch: IResolvedPromptDispatch | null;
  setProgrammaticLaunch: (dispatch: IResolvedPromptDispatch | null) => void;

  // Briefcase single-flight: shared across all launcher instances so every
  // launcher disables while any launch orchestration is in flight (a per-hook
  // flag would leave sibling launchers clickable-but-silently-dropped).
  briefcaseLaunchInFlight: boolean;
  setBriefcaseLaunchInFlight: (inFlight: boolean) => void;

  // Bumped to ask the mounted composer to focus itself (e.g. after a prefill
  // that doesn't change session/mount, so useAutoFocus's mount effect won't
  // refire on its own). A counter rather than a boolean so two requests in a
  // row are both observable as distinct changes.
  focusRequestId: number;
  requestFocus: () => void;

  // Actions
  resetHistoryNavigation: () => void;
}

export const useChatInput = create<ChatInputStore>()(
  persist(
    (set, get) => ({
      chatInputValue: '',
      setChatInputValue: (value: string) => set({ chatInputValue: value }),

      // Per-session draft storage
      drafts: {},
      draftsOwnerId: null,
      draftRecoveryError: null,

      claimDrafts: (userId: string) => {
        try {
          prepareActiveDraftWrite();
          if (!get().draftsOwnerId && Object.keys(get().drafts).length > 0) {
            preserveUnownedDrafts(get().drafts);
          }
        } catch {
          set({ draftRecoveryError: 'Older drafts could not be preserved. Retry recovery before saving new drafts.' });
          return false;
        }
        if (get().draftsOwnerId === userId) {
          set({ draftRecoveryError: null });
          return true;
        }
        set({ drafts: {}, draftsOwnerId: userId, draftRecoveryError: null });
        return true;
      },

      setDraft: (sessionId: string, value: string) => {
        const userId = getSignedInUserId();
        if (!sessionId || !userId) return;
        if (!get().claimDrafts(userId)) return;
        set(state => ({
          drafts: {
            ...state.drafts,
            [sessionId]: value,
          },
        }));
      },

      getDraft: (sessionId: string) => {
        const { drafts, draftsOwnerId } = get();
        if (!sessionId || !draftsOwnerId || draftsOwnerId !== getSignedInUserId()) return '';
        return drafts[sessionId] || '';
      },

      clearDraft: (sessionId: string) => {
        if (!sessionId || !get().draftsOwnerId || get().draftsOwnerId !== getSignedInUserId()) return;
        set(state => {
          const { [sessionId]: _, ...remainingDrafts } = state.drafts;
          return { drafts: remainingDrafts };
        });
      },

      // Command history navigation state
      historyIndex: -1, // -1 means not navigating history
      tempInput: '',

      // Programmatic submit (consumed by SessionBottom)
      programmaticSubmit: null,
      setProgrammaticSubmit: (prompt: string | null) => set({ programmaticSubmit: prompt }),

      // Briefcase launch (consumed by SessionBottom's useSendMessage subscriber)
      programmaticLaunch: null,
      setProgrammaticLaunch: dispatch => set({ programmaticLaunch: dispatch }),

      // Briefcase single-flight (shared across launcher instances)
      briefcaseLaunchInFlight: false,
      setBriefcaseLaunchInFlight: inFlight => set({ briefcaseLaunchInFlight: inFlight }),

      // Composer focus request
      focusRequestId: 0,
      requestFocus: () => set(state => ({ focusRequestId: state.focusRequestId + 1 })),

      // Reset history navigation (called when user types)
      resetHistoryNavigation: () => {
        set({ historyIndex: -1, tempInput: '' });
      },
    }),
    {
      name: CHAT_INPUT_DRAFTS_STORAGE_KEY,
      storage: createJSONStorage(() => legacySafeDraftStorage),
      // Only persist the drafts, not the transient state
      partialize: state => ({ drafts: state.drafts, draftsOwnerId: state.draftsOwnerId }),
    }
  )
);

onIdentityReset(({ sessionExpired }) => {
  const state = useChatInput.getState();
  if (!sessionExpired && !state.draftsOwnerId && Object.keys(state.drafts).length > 0) {
    try {
      preserveUnownedDrafts(state.drafts);
    } catch {
      useChatInput.setState({
        chatInputValue: '',
        draftRecoveryError: 'Older drafts could not be preserved. Retry recovery before saving new drafts.',
      });
      return;
    }
  }
  useChatInput.setState(
    sessionExpired
      ? { chatInputValue: '' }
      : { drafts: {}, draftsOwnerId: null, chatInputValue: '', draftRecoveryError: null }
  );
});
onUserSignedIn(userId => useChatInput.getState().claimDrafts(userId));
