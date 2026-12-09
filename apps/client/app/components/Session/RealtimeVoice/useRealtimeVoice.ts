import { create } from 'zustand';
import { Conversation } from '@elevenlabs/client';
import type { Mode } from '@elevenlabs/client';
import axios from 'axios';
import { api } from '@client/app/contexts/ApiContext';
import { MAX_SESSION_SECONDS } from '@bike4mind/server-utils/voice/voiceSessionLimits';

interface SessionsResponse {
  sessionId: string;
  isNewSession: boolean;
  conversationToken: string;
}

export type RealtimeVoicePhase = 'idle' | 'connecting' | 'connected' | 'error';

interface RealtimeVoiceState {
  /** Whether the call screen is up. It stays up after a failed call so the error can be read. */
  open: boolean;
  phase: RealtimeVoicePhase;
  /** Whether the agent is speaking or listening. */
  mode: Mode | null;
  muted: boolean;
  errorMessage: string | null;
  /** Opens the call screen and starts a call billed to `sessionId`, or to a notebook of its own. */
  start: (sessionId?: string) => Promise<void>;
  /** Hangs up, if a call is up, and closes the call screen. */
  end: () => void;
  toggleMute: () => void;
}

type ConversationHandle = Awaited<ReturnType<typeof Conversation.startSession>>;

// Connected-time billing reads these reports: the first marks the call connected and each one
// advances its last activity, so a tab closed mid-call is billed up to its last beat.
const VOICE_HEARTBEAT_MS = 30_000;
const START_GRACE_MS = 3_000;

// Module-level so the call outlives the toolbar button that started it.
let conversation: ConversationHandle | null = null;
// Notebook whose credit hold the live call opened; /end settles it.
let liveSessionId: string | null = null;
// Notebook the server made for a call started outside one, reused so each such call does not add another.
let ownSessionId: string | null = null;
// Bumped by every start and every hang-up. A start and the SDK callbacks it registered act only
// while their generation is current, so a superseded call cannot touch the live one.
let generation = 0;
let heartbeatTimer: ReturnType<typeof setInterval> | null = null;
let capTimer: ReturnType<typeof setTimeout> | null = null;
// /end settles whatever hold its notebook has open, so one landing after the next call's start
// would settle that call's hold. Starts wait for this chain.
let settled: Promise<unknown> = Promise.resolve();

function settle(sessionId: string | null): void {
  if (!sessionId) return;
  settled = settled.then(() => api.post(`/api/voice/v2/sessions/${sessionId}/end`, {})).catch(() => {});
}

function reportActivity(sessionId: string): void {
  api.post(`/api/voice/v2/sessions/${sessionId}/activity`, {}).catch(() => {});
}

/** Closes the transport, stops the timers and settles the hold of whatever call is up. */
function hangUp(): void {
  generation++;
  if (heartbeatTimer) clearInterval(heartbeatTimer);
  if (capTimer) clearTimeout(capTimer);
  heartbeatTimer = null;
  capTimer = null;
  const ended = conversation;
  conversation = null;
  void ended?.endSession().catch(() => {});
  const sessionId = liveSessionId;
  liveSessionId = null;
  settle(sessionId);
}

function formatStartError(err: unknown): string {
  if (axios.isAxiosError(err)) {
    const data = err.response?.data as { error?: string } | undefined;
    if (data?.error) return data.error;
  }
  return 'Could not start the call. Try again.';
}

function formatConnectError(err: unknown): string {
  const name = (err as { name?: string })?.name;
  if (name === 'NotAllowedError') {
    return 'Microphone access denied. Allow this site to use the microphone, then try again.';
  }
  if (name === 'NotFoundError' || name === 'OverconstrainedError') return 'No microphone detected.';
  if (name === 'NotReadableError') return 'The microphone is in use by another app.';
  return 'Could not connect the call. Try again.';
}

export const useRealtimeVoiceStore = create<RealtimeVoiceState>((set, get) => ({
  open: false,
  phase: 'idle',
  mode: null,
  muted: false,
  errorMessage: null,

  start: async sessionId => {
    hangUp();
    const mine = generation;
    const stale = () => mine !== generation;
    set({ open: true, phase: 'connecting', mode: null, muted: false, errorMessage: null });

    let boot: SessionsResponse;
    try {
      await settled;
      if (stale()) return;
      const res = await api.post<SessionsResponse>('/api/voice/realtime/sessions', {
        sessionId: sessionId ?? ownSessionId ?? undefined,
      });
      boot = res.data;
    } catch (err) {
      if (!stale()) set({ phase: 'error', errorMessage: formatStartError(err) });
      return;
    }
    if (boot.isNewSession) ownSessionId = boot.sessionId;
    // Hung up while the request was out: the hold it opened still has to be settled.
    if (stale()) {
      settle(boot.sessionId);
      return;
    }
    liveSessionId = boot.sessionId;

    let connectedAt = 0;
    try {
      const started = await Conversation.startSession({
        conversationToken: boot.conversationToken,
        connectionType: 'webrtc',
        onConnect: () => {
          if (stale()) return;
          connectedAt = Date.now();
          set({ phase: 'connected' });
          reportActivity(boot.sessionId);
          heartbeatTimer = setInterval(() => reportActivity(boot.sessionId), VOICE_HEARTBEAT_MS);
          // The hold covers a call this long and no longer.
          capTimer = setTimeout(() => get().end(), MAX_SESSION_SECONDS * 1000);
        },
        onDisconnect: details => {
          if (stale()) return;
          hangUp();
          // The provider drops a call it cannot start right after connecting, and reports that as
          // the agent hanging up.
          const neverStarted = !connectedAt || Date.now() - connectedAt < START_GRACE_MS;
          if (details.reason === 'error' || neverStarted) {
            set({ phase: 'error', mode: null, errorMessage: 'The call was disconnected.' });
          } else {
            set({ open: false, phase: 'idle', mode: null });
          }
        },
        onModeChange: ({ mode }) => {
          if (!stale()) set({ mode });
        },
      });
      // Hung up while connecting: hangUp() had no handle to close then.
      if (stale()) {
        void started.endSession().catch(() => {});
        return;
      }
      conversation = started;
    } catch (err) {
      if (stale()) return;
      hangUp();
      set({ phase: 'error', mode: null, errorMessage: formatConnectError(err) });
    }
  },

  end: () => {
    hangUp();
    set({ open: false, phase: 'idle', mode: null, muted: false, errorMessage: null });
  },

  toggleMute: () => {
    if (!conversation) return;
    const muted = !get().muted;
    conversation.setMicMuted(muted);
    set({ muted });
  },
}));

/** 0..1 loudness of the caller's microphone or of the agent's voice; 0 when no call is up. */
export const getRealtimeCallVolume = (source: 'input' | 'output'): number => {
  if (!conversation) return 0;
  return source === 'input' ? conversation.getInputVolume() : conversation.getOutputVolume();
};
