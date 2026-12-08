/** Stages of one voice turn in the LLM proxy, in the order they normally complete. */
export type TurnStage =
  | 'tokenVerified'
  | 'holdChecked'
  | 'dedupChecked'
  | 'userLoaded'
  | 'settingsLoaded'
  | 'questCreated'
  | 'modelRequested'
  | 'firstModelChunk'
  | 'fillerSent'
  | 'firstText'
  | 'done';

export interface TurnTimer {
  /** Records the stage once; a repeat keeps the first time. */
  mark: (stage: TurnStage) => void;
  /** Milliseconds from the start of the turn to each stage reached so far. */
  timings: () => Partial<Record<TurnStage, number>>;
}

export function createTurnTimer(now: () => number = () => performance.now()): TurnTimer {
  const startedAt = now();
  const marks: Partial<Record<TurnStage, number>> = {};
  return {
    mark: stage => {
      if (marks[stage] === undefined) marks[stage] = Math.round(now() - startedAt);
    },
    timings: () => ({ ...marks }),
  };
}

/**
 * How many real user turns ElevenLabs' history holds, the current one included. The client counts its
 * user transcripts the same way (voiceLatency.ts userSpoke), so the two logs join on this number.
 */
export function spokenUserTurns(messages: ReadonlyArray<{ role: string; content?: unknown }>): number {
  // Silence markers ("...") carry no letter or digit, as in currentTurnUserMessage in @bike4mind/voice.
  return messages.filter(m => m.role === 'user' && typeof m.content === 'string' && /[\p{L}\p{N}]/u.test(m.content))
    .length;
}
