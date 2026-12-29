import type { ITurnDiagnostics, TurnPhase } from '@bike4mind/common';
import type { TurnStreamEventKind } from '@bike4mind/llm-adapters';

/**
 * No keepalive or event for this long reads as a dead stream. Only applied to adapters that report
 * keepalives; elsewhere a quiet model and a dead one look the same.
 */
export const DEAD_STREAM_AFTER_MS = 60_000;

const THINK_OPEN = '<think>';
const THINK_CLOSE = '</think>';

/**
 * Tracks what one chat turn is doing, so a silent turn can be told apart from a dead one. Memory
 * only: ChatCompletionProcess copies a snapshot onto the quest where it already saves. It looks at
 * streamed text to measure it and never keeps any.
 */
export class TurnProgress {
  private phase: TurnPhase = 'preparing';
  private phaseSince: number;
  private readonly phaseMs: Partial<Record<TurnPhase, number>> = {};
  private attempts = 0;
  private firstEventAt?: number;
  private lastEventAt?: number;
  private lastSignalAt?: number;
  /** Last sign of life or attempt start, whichever is later: where the current wait began. */
  private quietSince?: number;
  private firstThinkingAt?: number;
  private lastShownAt?: number;
  private modelDoneAt?: number;
  private reportsKeepalive = false;
  /** Same, for the current attempt only: a fallback can move to a provider that reports none. */
  private attemptReportsKeepalive = false;
  private longestSignalGapMs = 0;
  private longestSilenceMs = 0;
  private charsShown = 0;
  private insideThink = false;

  constructor(private readonly startedAt: number) {
    this.phaseSince = startedAt;
  }

  /** One model attempt begins; the wait for its first sign of life starts here. */
  startAttempt(now = Date.now()): void {
    this.attempts += 1;
    this.insideThink = false;
    this.modelDoneAt = undefined;
    this.attemptReportsKeepalive = false;
    this.endWait(now);
    this.enter('waiting_for_model', now);
  }

  /** What a backend saw on the wire, including what never reaches the text callback. */
  recordEvent(kind: TurnStreamEventKind, now = Date.now()): void {
    this.lastSignalAt = now;
    this.endWait(now);
    if (kind === 'bytes') {
      this.reportsKeepalive = true;
      this.attemptReportsKeepalive = true;
      return;
    }
    this.firstEventAt ??= now;
    this.lastEventAt = now;
    if (kind === 'thinking') {
      this.firstThinkingAt ??= now;
      this.enter('thinking', now);
    } else if (kind === 'tool_call') {
      this.enter('tool_call', now);
    }
  }

  /** A streamed chunk. `channel` is the backend's own label; without one, think markers decide. */
  recordChunk(text: string, channel?: string, now = Date.now()): void {
    if (!text) return;
    const reply = channel === 'reasoning' ? '' : this.outsideThink(text);
    if (channel === 'reasoning' || (this.insideThink && !reply.trim())) {
      this.recordEvent('thinking', now);
      return;
    }
    this.recordEvent('event', now);
    if (!reply.trim()) return;
    this.longestSilenceMs = Math.max(this.longestSilenceMs, now - (this.lastShownAt ?? this.startedAt));
    this.lastShownAt = now;
    this.charsShown += reply.length;
    this.enter('writing', now);
  }

  /**
   * The model is done; time after this is our own processing, not silence from the model. A cut-off
   * stream keeps the phase it was cut off in.
   */
  markModelDone({ cutOff = false } = {}, now = Date.now()): void {
    this.modelDoneAt = now;
    if (!cutOff) this.enter('finishing', now);
  }

  /** The attempt failed: what follows is our own backoff, not a silent stream. */
  endAttempt(): void {
    this.attemptReportsKeepalive = false;
  }

  get currentPhase(): TurnPhase {
    return this.phase;
  }

  /** No bytes for so long that the stream is dead. Never true where a quiet model looks the same. */
  isStreamDead(now = Date.now()): boolean {
    if (!this.attemptReportsKeepalive || this.quietSince === undefined || this.modelDoneAt !== undefined) return false;
    // A tool runs between two streams, so its silence says nothing about either.
    if (this.phase === 'tool_call' || this.phase === 'finishing') return false;
    return now - this.quietSince >= DEAD_STREAM_AFTER_MS;
  }

  snapshot(now = Date.now()): ITurnDiagnostics {
    const modelEnd = this.modelDoneAt ?? now;
    const since = (at: number | undefined) => (at === undefined ? undefined : at - this.startedAt);
    const quietMs = this.quietSince === undefined ? 0 : Math.max(0, modelEnd - this.quietSince);
    return {
      observedMs: now - this.startedAt,
      phase: this.phase,
      phaseMs: { ...this.phaseMs, [this.phase]: (this.phaseMs[this.phase] ?? 0) + (now - this.phaseSince) },
      attempts: this.attempts,
      firstEventMs: since(this.firstEventAt),
      lastEventMs: since(this.lastEventAt),
      lastSignalMs: since(this.lastSignalAt),
      quietMs,
      reportsKeepalive: this.reportsKeepalive,
      firstThinkingMs: since(this.firstThinkingAt),
      longestSignalGapMs: Math.max(this.longestSignalGapMs, quietMs),
      longestSilenceMs: Math.max(this.longestSilenceMs, modelEnd - (this.lastShownAt ?? this.startedAt)),
      charsShown: this.charsShown,
    };
  }

  private endWait(now: number): void {
    if (this.quietSince !== undefined) {
      this.longestSignalGapMs = Math.max(this.longestSignalGapMs, now - this.quietSince);
    }
    this.quietSince = now;
  }

  private enter(next: TurnPhase, now: number): void {
    if (next === this.phase) return;
    this.phaseMs[this.phase] = (this.phaseMs[this.phase] ?? 0) + (now - this.phaseSince);
    this.phase = next;
    this.phaseSince = now;
  }

  /** Backends emit each marker whole, so a chunk is split on them without buffering. */
  private outsideThink(text: string): string {
    let rest = text;
    let outside = '';
    while (rest) {
      const marker = this.insideThink ? THINK_CLOSE : THINK_OPEN;
      const at = rest.indexOf(marker);
      if (!this.insideThink) outside += at === -1 ? rest : rest.slice(0, at);
      if (at === -1) break;
      this.insideThink = !this.insideThink;
      rest = rest.slice(at + marker.length);
    }
    return outside;
  }
}
