import type { LiveTurnProgress } from '@bike4mind/common';
import type { TurnStreamEventKind } from '@bike4mind/llm-adapters';
import type { LiveToolSteps } from './liveToolSteps';
import type { TurnProgress } from './turnProgress';

/**
 * Turns the server-only TurnProgress into the small value clients get, and asks for a frame only
 * when that value changes, so a keepalive or a chunk costs a comparison and not a frame.
 */
export class LiveTurnProgressReporter {
  private lastSent = '';
  /** Finished tools the model had already answered; more than this means it is reading results. */
  private toolsAnswered = 0;

  constructor(
    private readonly progress: TurnProgress,
    private readonly toolSteps: LiveToolSteps,
    private readonly retryTerms: () => NonNullable<LiveTurnProgress['stalled']>,
    private readonly requestFrame: () => void
  ) {}

  /** A new attempt starts with no tools behind it. */
  startAttempt(): void {
    this.toolsAnswered = 0;
    this.update();
  }

  /** Call after each stream event. */
  onEvent(kind: TurnStreamEventKind): void {
    if (kind === 'thinking' || kind === 'tool_call') this.onOutput();
    else this.update();
  }

  /** Call after each chunk of model output. */
  onOutput(): void {
    this.toolsAnswered = this.toolSteps.counts().finished;
    this.update();
  }

  /** Requests a frame if anything the client shows has changed. Also polled, since silence sends no event. */
  update(): void {
    const value = JSON.stringify(this.toFrame());
    if (value === this.lastSent) return;
    this.lastSent = value;
    this.requestFrame();
  }

  toFrame(): LiveTurnProgress {
    const { running, finished } = this.toolSteps.counts();
    const phase = this.progress.currentPhase;
    if (phase !== 'finishing' && running.length > 0) {
      return {
        phase: 'tool_call',
        tools: { running: running.length, ...(running.length === 1 ? { name: running[0] } : {}) },
      };
    }
    return {
      phase,
      ...(phase !== 'finishing' && finished > this.toolsAnswered ? { readingResults: true } : {}),
      ...(this.progress.isStreamDead() ? { stalled: this.retryTerms() } : {}),
    };
  }
}
