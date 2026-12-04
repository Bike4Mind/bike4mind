/** Stages of one voice turn in the LLM proxy, in the order they normally complete. */
export type TurnStage =
  | 'tokenVerified'
  | 'holdChecked'
  | 'dedupChecked'
  | 'userLoaded'
  | 'settingsLoaded'
  | 'questCreated'
  | 'firstToken'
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
