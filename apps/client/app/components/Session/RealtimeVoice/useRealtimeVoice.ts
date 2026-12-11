import { create } from 'zustand';
import { Conversation } from '@elevenlabs/client';
import type { Mode } from '@elevenlabs/client';
import axios from 'axios';
import { api } from '@client/app/contexts/ApiContext';
import { MAX_SESSION_SECONDS } from '@bike4mind/server-utils/voice/voiceSessionLimits';
import { randomUuid, type IChatHistoryItem } from '@bike4mind/common';
import type { ConnectTimings } from '@bike4mind/server-utils/voice/connectTimings';
import { playEndCue, playReadyCue, primeCallCues, releaseCallCues } from './callCues';
import { beginConnectProbe, endConnectProbe, markConnectStep, markSessionRequest } from './connectProbe';
import { addAgentLine, addUserLine, applyCorrection, type VoiceTurn } from './realtimeTurns';
import { getPreferredVoiceId } from './realtimeVoices';
import { createTurnWriter } from './turnWriter';
import { executeVoiceTool } from '../VoiceSessionModal/voiceToolExecutor';

interface SessionsResponse {
  sessionId: string;
  isNewSession: boolean;
  conversationToken: string;
  /** The agent accepts a voice chosen for the call. */
  voiceOverride?: boolean;
}

export type RealtimeVoicePhase = 'idle' | 'connecting' | 'connected' | 'error';

interface RealtimeVoiceState {
  /** Whether the call screen is up. It stays up after a failed call so the error can be read. */
  open: boolean;
  phase: RealtimeVoicePhase;
  /** Whether the agent is speaking or listening. */
  mode: Mode | null;
  muted: boolean;
  /** The agent's voice is silenced; its answers still arrive as text. */
  agentMuted: boolean;
  /** Whether the agent takes a voice chosen by the caller. Known once a call has been provisioned. */
  canPickVoice: boolean;
  /** The voice this call was started with; null is the agent's own. */
  callVoiceId: string | null;
  /** When the call went live; kept after a drop so the time it lasted can still be shown. */
  connectedAt: number | null;
  /** A live call was cut off by an error, as opposed to one that never got going. */
  dropped: boolean;
  /** The notebook the dropped call was writing to; the drop belongs to it. */
  droppedSessionId: string | null;
  errorMessage: string | null;
  /** The start request is out; another start is ignored until it is answered. */
  requesting: boolean;
  /**
   * Opens the call screen and starts a call billed to `sessionId`, or to a new notebook of its own.
   * The call's exchanges are saved to that notebook as chat messages.
   */
  start: (sessionId?: string, options?: StartOptions) => Promise<void>;
  /** Hangs up, if a call is up, and closes the call screen. */
  end: () => void;
  toggleMute: () => void;
  toggleAgentMute: () => void;
  /** Silences the call both ways while a voice sample plays, then restores the caller's own mutes. */
  setSamplePlaying: (playing: boolean) => void;
  /** Says `text` to the agent as the caller. False when no call is live or the text is blank. */
  sendText: (text: string) => boolean;
  dismissDropped: () => void;
}

export interface StartOptions {
  /** Called once the server has picked the notebook; `isNew` when it made one for this call. */
  onSessionResolved?: (sessionId: string, isNew: boolean) => void;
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
// The live call's transcript; it turns the provider's lines into saved exchanges.
let transcript: Transcript | null = null;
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

function reportActivity(sessionId: string, connectTimings?: ConnectTimings | null): void {
  const body = connectTimings ? { connectTimings } : {};
  api.post(`/api/voice/v2/sessions/${sessionId}/activity`, body).catch(() => {});
}

type SavedTurnListener = (sessionId: string, quest: IChatHistoryItem) => void;
const savedTurnListeners = new Set<SavedTurnListener>();

/** Hears every exchange the server saves, so the open chat can show it without a refetch. */
export function onRealtimeTurnSaved(listener: SavedTurnListener): () => void {
  savedTurnListeners.add(listener);
  return () => {
    savedTurnListeners.delete(listener);
  };
}

interface Transcript {
  user: (text: string) => void;
  agent: (text: string) => void;
  correct: (original: string, corrected: string) => void;
}

function createTranscript(sessionId: string): Transcript {
  let turns: VoiceTurn[] = [];
  const writer = createTurnWriter(async turn => {
    const res = await api.post<{ quest: IChatHistoryItem }>(`/api/voice/realtime/sessions/${sessionId}/turns`, {
      turnId: turn.id,
      prompt: turn.prompt,
      reply: turn.reply,
    });
    savedTurnListeners.forEach(listener => listener(sessionId, res.data.quest));
  });
  const apply = (change: { turns: VoiceTurn[]; turn: VoiceTurn } | null) => {
    if (!change) return;
    turns = change.turns;
    writer.write(change.turn);
  };
  return {
    user: text => apply(addUserLine(turns, text, randomUuid())),
    agent: text => apply(addAgentLine(turns, text, randomUuid())),
    correct: (original, corrected) => apply(applyCorrection(turns, original, corrected)),
  };
}

// Tools the agent declares as client tools run here, as the caller, so they are billed and rate-limited
// like any other use. A thrown error reaches the agent as a failed call it can explain.
const clientTools = {
  web_search: async (params: Record<string, unknown>): Promise<string> => {
    const outcome = await executeVoiceTool('web_search', params);
    if (!outcome.success) throw new Error(outcome.error);
    return outcome.result ?? '';
  },
};

// iOS ignores an audio element's volume, which is all the SDK's setVolume changes, so the agent's
// audio elements (the SDK's web audio adapter appends them to <body>) are muted as well.
let agentAudioObserver: MutationObserver | null = null;

function muteAgentAudio(node: Node, muted: boolean): void {
  if (node instanceof HTMLAudioElement && node.srcObject) node.muted = muted;
}

function silenceAgent(silent: boolean): void {
  conversation?.setVolume({ volume: silent ? 0 : 1 });
  agentAudioObserver?.disconnect();
  agentAudioObserver = null;
  if (typeof document === 'undefined') return;
  document.body.childNodes.forEach(node => muteAgentAudio(node, silent));
  if (!silent) return;
  // A track attached later, on a reconnect, would come in unmuted.
  agentAudioObserver = new MutationObserver(records =>
    records.forEach(record => record.addedNodes.forEach(node => muteAgentAudio(node, true)))
  );
  agentAudioObserver.observe(document.body, { childList: true });
}

/** Closes the transport, stops the timers and settles the hold of whatever call is up. */
function hangUp(): void {
  agentAudioObserver?.disconnect();
  agentAudioObserver = null;
  generation++;
  endConnectProbe();
  transcript = null;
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
  agentMuted: false,
  canPickVoice: false,
  callVoiceId: null,
  connectedAt: null,
  dropped: false,
  droppedSessionId: null,
  errorMessage: null,
  requesting: false,

  start: async (sessionId, options) => {
    // A second press that lands before the button re-renders.
    if (get().requesting) return;
    // Before the first await, while the click that started the call still counts as a gesture.
    primeCallCues();
    hangUp();
    beginConnectProbe();
    const mine = generation;
    const stale = () => mine !== generation;
    set({
      open: true,
      phase: 'connecting',
      mode: null,
      muted: false,
      agentMuted: false,
      callVoiceId: null,
      connectedAt: null,
      dropped: false,
      droppedSessionId: null,
      errorMessage: null,
      requesting: true,
    });

    let boot: SessionsResponse;
    try {
      await settled;
      if (stale()) return;
      markConnectStep('settled');
      const res = await api.post<SessionsResponse>('/api/voice/realtime/sessions', {
        sessionId,
      });
      boot = res.data;
    } catch (err) {
      if (stale()) return;
      endConnectProbe();
      set({ phase: 'error', errorMessage: formatStartError(err), requesting: false });
      return;
    }
    // Hung up while the request was out: the hold it opened still has to be settled.
    if (stale()) {
      settle(boot.sessionId);
      return;
    }
    markConnectStep('session');
    set({ requesting: false });
    liveSessionId = boot.sessionId;
    transcript = createTranscript(boot.sessionId);
    options?.onSessionResolved?.(boot.sessionId, boot.isNewSession);
    // An agent that does not take the override refuses the whole call, so it is sent only when allowed.
    const voiceId = boot.voiceOverride ? getPreferredVoiceId() : null;
    set({ canPickVoice: boot.voiceOverride === true, callVoiceId: voiceId });

    try {
      const started = await Conversation.startSession({
        conversationToken: boot.conversationToken,
        connectionType: 'webrtc',
        // The agent marks its tone with tags such as [friendly]; they are for the voice, not for reading.
        stripAudioTags: true,
        clientTools,
        ...(voiceId ? { overrides: { tts: { voiceId } } } : {}),
        onConnect: () => {
          if (stale()) return;
          set({ phase: 'connected', connectedAt: Date.now() });
          markConnectStep('connected');
          // Read only now: the browser files a request's timing a while after its response is handled.
          markSessionRequest('/api/voice/realtime/sessions');
          reportActivity(boot.sessionId, endConnectProbe());
          heartbeatTimer = setInterval(() => reportActivity(boot.sessionId), VOICE_HEARTBEAT_MS);
          // The hold covers a call this long and no longer.
          capTimer = setTimeout(() => get().end(), MAX_SESSION_SECONDS * 1000);
          // Last, so a sound that fails to play cannot cut the connect handling short.
          playReadyCue();
        },
        onDisconnect: details => {
          if (stale()) return;
          hangUp();
          // The provider drops a call it cannot start right after connecting, and reports that as
          // the agent hanging up.
          const connectedAt = get().connectedAt;
          const neverStarted = connectedAt === null || Date.now() - connectedAt < START_GRACE_MS;
          if (details.reason === 'error' || neverStarted) {
            set({
              phase: 'error',
              mode: null,
              dropped: !neverStarted,
              droppedSessionId: neverStarted ? null : boot.sessionId,
              errorMessage: 'The call was disconnected.',
            });
          } else {
            set({ open: false, phase: 'idle', mode: null });
          }
        },
        onMessage: ({ source, message }) => {
          if (stale() || !message.trim()) return;
          if (source === 'user') transcript?.user(message);
          else transcript?.agent(message);
        },
        onAgentResponseCorrection: ({ original_agent_response, corrected_agent_response }) => {
          if (!stale()) transcript?.correct(original_agent_response, corrected_agent_response);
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
    set({
      open: false,
      phase: 'idle',
      mode: null,
      muted: false,
      agentMuted: false,
      callVoiceId: null,
      connectedAt: null,
      dropped: false,
      droppedSessionId: null,
      errorMessage: null,
      requesting: false,
    });
  },

  toggleMute: () => {
    if (!conversation) return;
    const muted = !get().muted;
    conversation.setMicMuted(muted);
    set({ muted });
  },

  toggleAgentMute: () => {
    if (!conversation) return;
    const agentMuted = !get().agentMuted;
    silenceAgent(agentMuted);
    set({ agentMuted });
  },

  setSamplePlaying: playing => {
    if (!conversation) return;
    conversation.setMicMuted(playing || get().muted);
    silenceAgent(playing || get().agentMuted);
  },

  sendText: text => {
    const trimmed = text.trim();
    if (get().phase !== 'connected' || !conversation || !trimmed) return false;
    conversation.sendUserMessage(trimmed);
    // The provider does not echo typed text back as a caller line.
    transcript?.user(trimmed);
    return true;
  },

  dismissDropped: () => set({ dropped: false, droppedSessionId: null }),
}));

export const isRealtimeCallActive = (phase: RealtimeVoicePhase): boolean =>
  phase === 'connecting' || phase === 'connected';

// Every way a call stops (hang-up, the agent ending it, an error) leaves the active phases here.
useRealtimeVoiceStore.subscribe((state, previous) => {
  if (!isRealtimeCallActive(previous.phase) || isRealtimeCallActive(state.phase)) return;
  // A call that never went live had no ready cue to pair with.
  if (previous.connectedAt !== null) playEndCue();
  else releaseCallCues();
});

/** 0..1 loudness of the caller's microphone or of the agent's voice; 0 when no call is up. */
export const getRealtimeCallVolume = (source: 'input' | 'output'): number => {
  if (!conversation) return 0;
  return source === 'input' ? conversation.getInputVolume() : conversation.getOutputVolume();
};
