// Measures what the caller hears: the gap between the last moment they were speaking and the
// agent's audio starting. It includes any spoken filler, so it is the perceived latency, not the
// time to the model's real answer (the LLM proxy's "turn timings" log line covers that).
// Marks are wall clock, so a turn lines up with the LLM proxy's arrivedAt and splits there.

const SPEECH_VAD_THRESHOLD = 0.5;
// The SDK's 0..1 input volume; above room noise, but echo of the agent can still cross it.
const SPEECH_INPUT_LEVEL = 0.05;
// A mic level counts as speech only once it holds this long, so a click or a bump is not speech.
const MIN_SPEECH_RUN_MS = 150;
// A quieter stretch this short is a dip between syllables, not the end of a run.
const MAX_SPEECH_DIP_MS = 150;
// The caller must still be heard this recently when the interruption event lands to have caused it.
const MAX_BARGE_IN_SILENCE_MS = 300;
// ElevenLabs reacts to a barge-in well within this; a longer run began as echo of the agent.
const MAX_BARGE_IN_DETECTION_MS = 2_000;
const MAX_SAMPLES = 500;
// A gap this long is the agent re-engaging after silence, not an answer to speech.
const MAX_RESPONSE_GAP_MS = 15_000;
const MAX_STOP_MS = 10_000;
// The activity endpoint rejects a longer connect, and with it the whole metrics line.
const MAX_CONNECT_MS = 600_000;
const RECENT_TURNS = 10;

export interface VoiceTurnMarks {
  speechEndAt: number;
  /** The reply's first audio chunk arrived. */
  audioAt: number;
  /** The output worklet started producing its samples; absent when the SDK's playback events are unavailable. */
  playedAt?: number;
  /** Spoken user transcripts so far in this conversation; the LLM proxy logs the same count as `userTurn`. */
  userTurn: number;
  conversationId: string | null;
}

export interface VoiceInterruptionMarks {
  /** Start of the caller's speech that the interruption answered; null when none was heard. */
  bargeInAt: number | null;
  interruptedAt: number;
  silentAt: number;
  conversationId: string | null;
}

export type VoiceConnectStage = 'micReady' | 'sessionCreated';

export type VoiceSpeechSource = 'agent-vad' | 'mic-level';

export interface VoiceLatencySummary {
  /** Where the speech end came from; the agent's VAD events only arrive if its client_events enable them. */
  speechSource: VoiceSpeechSource | null;
  turns: number;
  p50Ms: number | null;
  p95Ms: number | null;
  playedP50Ms: number | null;
  playedP95Ms: number | null;
  interruptions: number;
  /** Interruption event to the output running dry. */
  stopP50Ms: number | null;
  stopP95Ms: number | null;
  /** Start of the caller's barge-in to the output running dry. */
  bargeInStopP50Ms: number | null;
  bargeInStopP95Ms: number | null;
  connectMs: number | null;
  /** The first connect's stages, ms from its start; `connectMs` is when ElevenLabs answered. */
  connectStages: Partial<Record<`${VoiceConnectStage}Ms`, number>>;
  conversationId: string | null;
  recentTurns: VoiceTurnMarks[];
  recentInterruptions: VoiceInterruptionMarks[];
}

export interface VoiceLatencyTracker {
  startConnect: () => void;
  connectStage: (stage: VoiceConnectStage) => void;
  connected: (conversationId?: string) => void;
  /** ElevenLabs' VAD score for the caller's audio; once one arrives, mic levels are ignored. */
  vadScore: (score: number, muted: boolean) => void;
  micLevel: (level: number, muted: boolean) => void;
  userSpoke: (transcript: string) => void;
  modeChanged: (mode: 'speaking' | 'listening') => void;
  /** The output worklet started (true) or ran out of (false) samples to play. */
  playback: (playing: boolean) => void;
  interrupted: () => void;
  summary: () => VoiceLatencySummary;
}

function percentile(sorted: number[], p: number): number | null {
  if (sorted.length === 0) return null;
  return sorted[Math.min(sorted.length - 1, Math.ceil(p * sorted.length) - 1)];
}

function pushRecent<T>(list: T[], item: T): void {
  list.push(item);
  if (list.length > RECENT_TURNS) list.shift();
}

function addSample(samples: number[], value: number, max: number): boolean {
  if (value < 0 || value > max || samples.length >= MAX_SAMPLES) return false;
  samples.push(Math.round(value));
  return true;
}

function percentiles(samples: number[]): [number | null, number | null] {
  const sorted = [...samples].sort((a, b) => a - b);
  return [percentile(sorted, 0.5), percentile(sorted, 0.95)];
}

export function createVoiceLatencyTracker(now: () => number = Date.now): VoiceLatencyTracker {
  const samples: number[] = [];
  const playedSamples: number[] = [];
  const stopSamples: number[] = [];
  const bargeInStopSamples: number[] = [];
  const recentTurns: VoiceTurnMarks[] = [];
  const recentInterruptions: VoiceInterruptionMarks[] = [];
  let connectStartedAt: number | null = null;
  let connectSettled = false;
  let connectMs: number | null = null;
  const connectStages: VoiceLatencySummary['connectStages'] = {};
  let conversationId: string | null = null;
  let speechSource: VoiceSpeechSource | null = null;

  // Per-conversation state; a reconnect's new conversation starts it over.
  let mode: 'speaking' | 'listening' = 'listening';
  let lastSpeechAt: number | null = null;
  let runStartedAt: number | null = null;
  let lastHeardAt: number | null = null;
  let userTurns = 0;
  let answeredUserTurns = 0;
  // The latest answer still waiting for its audio to start playing.
  let unplayedTurn: VoiceTurnMarks | null = null;
  let playing = false;
  let pendingInterruption: { bargeInAt: number | null; interruptedAt: number } | null = null;

  const resetConversation = () => {
    mode = 'listening';
    lastSpeechAt = null;
    runStartedAt = null;
    lastHeardAt = null;
    userTurns = 0;
    answeredUserTurns = 0;
    unplayedTurn = null;
    playing = false;
    pendingInterruption = null;
  };

  const speechFrame = (speaking: boolean, muted: boolean, minRunMs: number) => {
    if (muted) {
      runStartedAt = null;
      lastHeardAt = null;
      return;
    }
    if (!speaking) return;
    const t = now();
    if (runStartedAt === null || lastHeardAt === null || t - lastHeardAt > MAX_SPEECH_DIP_MS) runStartedAt = t;
    lastHeardAt = t;
    if (mode === 'listening' && t - runStartedAt >= minRunMs) lastSpeechAt = t;
  };

  return {
    startConnect: () => {
      connectStartedAt = now();
    },
    connectStage: stage => {
      if (connectStartedAt === null || connectSettled || connectStages[`${stage}Ms`] !== undefined) return;
      const ms = Math.round(now() - connectStartedAt);
      if (ms <= MAX_CONNECT_MS) connectStages[`${stage}Ms`] = ms;
    },
    connected: id => {
      if (connectStartedAt !== null && !connectSettled) {
        connectSettled = true;
        const ms = Math.round(now() - connectStartedAt);
        if (ms <= MAX_CONNECT_MS) connectMs = ms;
      }
      // A reconnect is a new ElevenLabs conversation: a fresh history (so the proxy's count starts over),
      // and none of the dropped one's reply, playback or interruption carries over.
      if (id && id !== conversationId) resetConversation();
      if (id) conversationId = id;
    },
    vadScore: (score, muted) => {
      speechSource = 'agent-vad';
      speechFrame(score >= SPEECH_VAD_THRESHOLD, muted, 0);
    },
    micLevel: (level, muted) => {
      if (speechSource === 'agent-vad') return;
      speechSource = 'mic-level';
      speechFrame(level >= SPEECH_INPUT_LEVEL, muted, MIN_SPEECH_RUN_MS);
    },
    userSpoke: transcript => {
      // Same rule as spokenUserTurns in server/voice/turnTimings.ts: a silence marker is not a turn.
      if (/[\p{L}\p{N}]/u.test(transcript)) userTurns += 1;
    },
    modeChanged: next => {
      if (next === 'speaking' && mode === 'listening') {
        // A reply has started, so an interruption that never saw the output go silent is over.
        pendingInterruption = null;
        // Only audio that follows a new transcript answers the caller; the SDK also flips to speaking
        // after every gap in playback, and a greeting or re-engagement answers nothing.
        if (lastSpeechAt !== null && userTurns > answeredUserTurns) {
          const audioAt = now();
          if (addSample(samples, audioAt - lastSpeechAt, MAX_RESPONSE_GAP_MS)) {
            const turn: VoiceTurnMarks = { speechEndAt: lastSpeechAt, audioAt, userTurn: userTurns, conversationId };
            pushRecent(recentTurns, turn);
            // Earlier audio still playing (an interruption the SDK only fades) would lend this turn its start.
            unplayedTurn = playing ? null : turn;
          }
          answeredUserTurns = userTurns;
        }
        lastSpeechAt = null;
      }
      mode = next;
    },
    playback: next => {
      const t = now();
      if (next && unplayedTurn) {
        if (addSample(playedSamples, t - unplayedTurn.speechEndAt, MAX_RESPONSE_GAP_MS)) unplayedTurn.playedAt = t;
        unplayedTurn = null;
      }
      if (!next && pendingInterruption) {
        const { bargeInAt, interruptedAt } = pendingInterruption;
        if (addSample(stopSamples, t - interruptedAt, MAX_STOP_MS)) {
          if (bargeInAt !== null) addSample(bargeInStopSamples, t - bargeInAt, MAX_STOP_MS);
          pushRecent(recentInterruptions, { bargeInAt, interruptedAt, silentAt: t, conversationId });
        }
        pendingInterruption = null;
      }
      playing = next;
    },
    interrupted: () => {
      // Audio that already ended has nothing left to stop.
      if (!playing || pendingInterruption) return;
      const t = now();
      const minRunMs = speechSource === 'mic-level' ? MIN_SPEECH_RUN_MS : 0;
      const bargedIn =
        runStartedAt !== null &&
        lastHeardAt !== null &&
        t - lastHeardAt <= MAX_BARGE_IN_SILENCE_MS &&
        lastHeardAt - runStartedAt >= minRunMs &&
        t - runStartedAt <= MAX_BARGE_IN_DETECTION_MS;
      pendingInterruption = { bargeInAt: bargedIn ? runStartedAt : null, interruptedAt: t };
    },
    summary: () => {
      const [p50Ms, p95Ms] = percentiles(samples);
      const [playedP50Ms, playedP95Ms] = percentiles(playedSamples);
      const [stopP50Ms, stopP95Ms] = percentiles(stopSamples);
      const [bargeInStopP50Ms, bargeInStopP95Ms] = percentiles(bargeInStopSamples);
      return {
        speechSource,
        turns: samples.length,
        p50Ms,
        p95Ms,
        playedP50Ms,
        playedP95Ms,
        interruptions: stopSamples.length,
        stopP50Ms,
        stopP95Ms,
        bargeInStopP50Ms,
        bargeInStopP95Ms,
        connectMs,
        connectStages: { ...connectStages },
        conversationId,
        recentTurns: recentTurns.map(turn => ({ ...turn })),
        recentInterruptions: recentInterruptions.map(interruption => ({ ...interruption })),
      };
    },
  };
}
