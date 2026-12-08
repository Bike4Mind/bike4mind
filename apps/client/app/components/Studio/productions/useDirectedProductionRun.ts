import { useEffect, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { DIRECTOR_TOOLS } from '@bike4mind/common';
import { studioCompositionKeys } from '@client/app/hooks/data/studioCompositions';
import {
  selectActiveDirectedExecutionId,
  useAgentExecutionStore,
  type IterationStep,
} from '@client/app/stores/useAgentExecutionStore';

const DIRECTOR_TOOL_NAMES: ReadonlySet<string> = new Set(DIRECTOR_TOOLS);

const isProductionToolResult = ({ step }: IterationStep): boolean =>
  step.type === 'observation' && DIRECTOR_TOOL_NAMES.has(step.metadata?.toolName ?? '');

/**
 * Whether a Direct run is editing this production, so the editor locks (no autosave) instead of overwriting the
 * agent's writes with its draft. While the run lasts the composition is re-fetched after each production tool result;
 * once it completes, fails or is stopped, the lock holds until the latest server version has loaded. Runs are known
 * from this tab's agent store (see markDirectedSession in useSendMessage).
 */
export function useDirectedProductionRun(compositionId: string) {
  const queryClient = useQueryClient();
  const executionId = useAgentExecutionStore(selectActiveDirectedExecutionId(compositionId));
  const toolResults = useAgentExecutionStore(state => {
    const iterations = executionId ? state.executions[executionId]?.iterations : undefined;
    return iterations?.filter(isProductionToolResult).length ?? 0;
  });

  useEffect(() => {
    if (!executionId || toolResults === 0) return;
    void queryClient.invalidateQueries({ queryKey: studioCompositionKeys.detail(compositionId) });
  }, [queryClient, compositionId, executionId, toolResults]);

  const [lastExecutionId, setLastExecutionId] = useState(executionId);
  const [endedRuns, setEndedRuns] = useState(0);
  const [settledRuns, setSettledRuns] = useState(0);
  if (lastExecutionId !== executionId) {
    setLastExecutionId(executionId);
    if (lastExecutionId) setEndedRuns(count => count + 1);
  }

  useEffect(() => {
    if (endedRuns === 0) return;
    let isCurrent = true;
    void queryClient.invalidateQueries({ queryKey: studioCompositionKeys.detail(compositionId) }).finally(() => {
      if (isCurrent) setSettledRuns(endedRuns);
    });
    return () => {
      isCurrent = false;
    };
  }, [queryClient, compositionId, endedRuns]);

  return { executionId, isLocked: executionId !== null || settledRuns !== endedRuns };
}
