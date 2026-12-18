import { useMemo } from 'react';
import {
  isActiveStatus,
  selectExecution,
  selectExecutionIdsForSession,
  useAgentExecutionStore,
  type IterationStep,
} from '@client/app/stores/useAgentExecutionStore';

export const DIRECT_STEP_KEYS = ['storyboard', 'shots', 'audio', 'assemble'] as const;
export type DirectStepKey = (typeof DIRECT_STEP_KEYS)[number];
export type DirectStepState = 'pending' | 'running' | 'done' | 'failed';
export type DirectStep = { state: DirectStepState; error?: string };
export type DirectProgress = {
  steps: Record<DirectStepKey, DirectStep>;
  shots: { done: number; total: number };
  /** True once the run has called any production tool. */
  started: boolean;
};

const STEP_OF_TOOL: Partial<Record<string, DirectStepKey>> = {
  production_storyboard: 'storyboard',
  production_generate_shot: 'shots',
  production_add_audio: 'audio',
  production_assemble: 'assemble',
};

// The production tools report a refusal as text starting with this (describeProductionError).
const ERROR_PREFIX = 'Error: ';

type ShotReport = { id?: unknown; pending?: unknown; chosenFileId?: unknown; clipFileId?: unknown };

const parseResult = (content: string): Record<string, unknown> | null => {
  try {
    const value: unknown = JSON.parse(content);
    return value && typeof value === 'object' ? (value as Record<string, unknown>) : null;
  } catch {
    return null;
  }
};

const shotReports = (result: Record<string, unknown> | null): ShotReport[] =>
  Array.isArray(result?.shots)
    ? result.shots.filter((shot): shot is ShotReport => Boolean(shot) && typeof shot === 'object')
    : [];

const isPending = (shot: ShotReport) => Array.isArray(shot.pending) && shot.pending.length > 0;

/**
 * Each Direct step's state from one run's production tool calls and results, in order. A step still running when
 * the run is no longer active failed with the run's error. Shots count finished shots against the storyboard this
 * run wrote, or else against the shots this run generated, or else the production's shot count.
 */
export function directProgress(
  iterations: readonly IterationStep[],
  run: { isActive: boolean; error?: string; shotCount: number }
): DirectProgress {
  const steps = Object.fromEntries(DIRECT_STEP_KEYS.map(key => [key, { state: 'pending' }])) as Record<
    DirectStepKey,
    DirectStep
  >;
  let started = false;
  let storyboardShots: number | null = null;
  const finished = new Map<string, boolean>();

  for (const { step } of iterations) {
    const key = STEP_OF_TOOL[step.metadata?.toolName ?? ''];
    if (!key || (step.type !== 'action' && step.type !== 'observation')) continue;
    started = true;
    if (step.type === 'action') {
      steps[key] = { state: 'running' };
      continue;
    }
    if (step.content.startsWith(ERROR_PREFIX)) {
      steps[key] = { state: 'failed', error: step.content.slice(ERROR_PREFIX.length) };
      continue;
    }
    const result = parseResult(step.content);
    if (key === 'storyboard') {
      storyboardShots = shotReports(result).length;
      finished.clear();
    }
    if (key === 'shots') {
      const reports = shotReports(result);
      for (const shot of reports) {
        if (typeof shot.id === 'string')
          finished.set(shot.id, !isPending(shot) && Boolean(shot.chosenFileId || shot.clipFileId));
      }
      steps[key] = { state: reports.some(isPending) ? 'running' : 'done' };
      continue;
    }
    steps[key] = { state: 'done' };
  }

  if (!run.isActive) {
    for (const key of DIRECT_STEP_KEYS) {
      if (steps[key].state === 'running')
        steps[key] = { state: 'failed', error: run.error ?? 'The run ended before this step finished.' };
    }
  }
  const total = storyboardShots ?? (finished.size || run.shotCount);
  const done = Math.min(total, [...finished.values()].filter(Boolean).length);
  return { steps, shots: { done, total }, started };
}

/** The progress of this session's latest Direct run, from this tab's agent store. */
export function useDirectRunProgress(sessionId: string | null, shotCount: number) {
  const executionId = useAgentExecutionStore(state => {
    const ids = selectExecutionIdsForSession(sessionId)(state);
    return ids[ids.length - 1] ?? null;
  });
  const execution = useAgentExecutionStore(selectExecution(executionId));
  const isActive = execution ? isActiveStatus(execution.status) : false;
  const iterations = execution?.iterations;
  const error = execution?.errorMessage;
  const progress = useMemo(
    () => directProgress(iterations ?? [], { isActive, error, shotCount }),
    [iterations, isActive, error, shotCount]
  );
  return { executionId, isActive, progress };
}
