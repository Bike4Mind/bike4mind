// Measures what the caller hears: the gap between the last moment they were speaking and the
// agent's audio starting. It includes any spoken filler, so it is the perceived latency, not the
// time to the model's real answer (the LLM proxy's "turn timings" log line covers that).
// Marks are wall clock, so a turn lines up with the LLM proxy's arrivedAt and splits there.

const SPEECH_VAD_THRESHOLD = 0.5;
const MAX_SAMPLES = 500;
// A gap this long is the agent re-engaging after silence, not an answer to speech.
const MAX_RESPONSE_GAP_MS = 15_000;
const RECENT_TURNS = 10;

export interface VoiceTurnMarks {
  speechEndAt: number;
  audioAt: number;
}

export interface VoiceLatencySummary {
  turns: number;
  p50Ms: number | null;
  p95Ms: number | null;
  connectMs: number | null;
  conversationId: string | null;
  recentTurns: VoiceTurnMarks[];
}

export interface VoiceLatencyTracker {
  startConnect: () => void;
  connected: (conversationId?: string) => void;
  vadScore: (score: number, muted: boolean) => void;
  modeChanged: (mode: 'speaking' | 'listening') => void;
  summary: () => VoiceLatencySummary;
}

function percentile(sorted: number[], p: number): number | null {
  if (sorted.length === 0) return null;
  return sorted[Math.min(sorted.length - 1, Math.ceil(p * sorted.length) - 1)];
}

export function createVoiceLatencyTracker(now: () => number = Date.now): VoiceLatencyTracker {
  const samples: number[] = [];
  const recentTurns: VoiceTurnMarks[] = [];
  let mode: 'speaking' | 'listening' = 'listening';
  let lastSpeechAt: number | null = null;
  let connectStartedAt: number | null = null;
  let connectMs: number | null = null;
  let conversationId: string | null = null;

  return {
    startConnect: () => {
      connectStartedAt = now();
    },
    connected: id => {
      if (connectStartedAt !== null && connectMs === null) connectMs = Math.round(now() - connectStartedAt);
      if (id) conversationId = id;
    },
    vadScore: (score, muted) => {
      if (!muted && mode === 'listening' && score >= SPEECH_VAD_THRESHOLD) lastSpeechAt = now();
    },
    modeChanged: next => {
      if (next === 'speaking' && mode === 'listening' && lastSpeechAt !== null) {
        const audioAt = now();
        const gap = audioAt - lastSpeechAt;
        if (gap <= MAX_RESPONSE_GAP_MS && samples.length < MAX_SAMPLES) {
          samples.push(Math.round(gap));
          recentTurns.push({ speechEndAt: lastSpeechAt, audioAt });
          if (recentTurns.length > RECENT_TURNS) recentTurns.shift();
        }
        lastSpeechAt = null;
      }
      mode = next;
    },
    summary: () => {
      const sorted = [...samples].sort((a, b) => a - b);
      return {
        turns: sorted.length,
        p50Ms: percentile(sorted, 0.5),
        p95Ms: percentile(sorted, 0.95),
        connectMs,
        conversationId,
        recentTurns: [...recentTurns],
      };
    },
  };
}
