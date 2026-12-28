import { useCallback, useMemo } from 'react';
import type { PendingDecision } from '@shared/pendingDecisions';
import { refreshKeyOf } from './AgentPeekDrawer';
import type { AgentState, AgentView } from './roster';
import { usePendingDecisions, type DecisionSession, type PendingDecisions } from './usePendingDecisions';

/** The states a decision can sit behind; the transcript of any other agent is never read. */
const WAITING_STATES: ReadonlySet<AgentState> = new Set(['needs-you', 'failed', 'stopped', 'paused']);

export interface TreeDecisions extends Pick<PendingDecisions, 'unsettled'> {
  /** Each agent with something open, in roster order. */
  byId: ReadonlyMap<string, PendingDecision[]>;
  loadError: string | null;
  /** Read again now, after a resolve that may have left nothing to refetch on. */
  refresh(): void;
}

/** Every pending decision across the roster's agents (usePendingDecisions). */
export function useTreeDecisions(agents: readonly AgentView[], enabled = true): TreeDecisions {
  const sessions = useMemo(
    () =>
      enabled
        ? agents
            .filter(agent => !agent.redacted)
            .map((agent): DecisionSession => ({
              id: agent.id,
              workerTask: agent.workerTask,
              waiting: WAITING_STATES.has(agent.state),
              refreshKey: refreshKeyOf(agent),
              processing: agent.state === 'working',
            }))
        : [],
    [agents, enabled]
  );
  const { byId, errors, unsettled, refresh: refreshSessions } = usePendingDecisions(sessions);
  const refresh = useCallback(() => refreshSessions(), [refreshSessions]);
  const [loadError = null] = errors.values();
  return { byId, loadError, unsettled, refresh };
}
