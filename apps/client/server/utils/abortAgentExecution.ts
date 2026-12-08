/**
 * Stop an agent execution and cascade the stop to its children.
 *
 * Transport-free: shared by the `abort` command of the `agent_execute` WebSocket route
 * (`server/websocket/agentExecute.ts`) and `POST /api/v1/agent-executions/{id}/cancel`,
 * so the two cannot drift. Authorization is the caller's job.
 */

import { ACTIVE_AGENT_EXECUTION_STATUSES } from '@bike4mind/common';
import { agentExecutionRepository, type IAgentExecution } from '@bike4mind/database/models/billing/AgentExecutionModel';
import { endAgentRunLiveActivity } from '@bike4mind/server-utils/utils/liveActivityPush';
import type { Logger } from '@bike4mind/observability';

export type AbortAgentExecutionResult = {
  /** The run had already finished; nothing was written to it (only to background children still active). */
  alreadyTerminal: boolean;
  backgroundChildrenAborted: number;
};

export async function abortAgentExecution(
  execution: IAgentExecution,
  logger: Logger
): Promise<AbortAgentExecutionResult> {
  // A finished run has no executor to stop, so it is never written to (no `abortedAt` on a
  // completed run). Background children outlive their parent, so any still active are
  // stopped; with none left, a repeat abort writes nothing.
  if (!ACTIVE_AGENT_EXECUTION_STATUSES.includes(execution.status)) {
    const backgroundChildrenAborted = await abortBackgroundChildren(execution.id, logger);
    return { alreadyTerminal: true, backgroundChildrenAborted };
  }

  const executionId = execution.id;
  await agentExecutionRepository.setAbortFlag(executionId);

  // No executor is currently running for these statuses, so the abort flag won't be
  // polled. Mark aborted directly. `awaiting_subagent` joins the list because the
  // parent is between executor invocations (waiting on a dispatched child).
  // `awaiting_dag_children` joins for the same reason - parent is between invocations.
  // A `pending` run is left to its dispatched executor, which sees `abortedAt` and marks
  // itself aborted before claiming.
  if (
    execution.status === 'awaiting_permission' ||
    execution.status === 'paused' ||
    execution.status === 'awaiting_subagent' ||
    execution.status === 'awaiting_dag_children'
  ) {
    await agentExecutionRepository.markAborted(executionId);
    await endAgentRunLiveActivity(execution, { status: 'stopped' }, logger);
  }

  // Cascade abort to the synchronous child the parent is waiting on, if any.
  // The dispatched child executor polls its own abort flag at each iteration boundary.
  if (execution.waitingOnChild?.childExecutionId) {
    await agentExecutionRepository.setAbortFlag(execution.waitingOnChild.childExecutionId).catch(err => {
      logger.warn('[Abort] Failed to set abort on waiting subagent child', {
        childExecutionId: execution.waitingOnChild!.childExecutionId,
        error: err instanceof Error ? err.message : String(err),
      });
    });
  }

  // Cascade abort to all DAG children of this parent. Running
  // children's executors poll the abort flag; pending children that haven't
  // dispatched yet stay safely in `pending` (their dispatched executor will
  // see `abortedAt` set and exit before claiming).
  if (execution.dagSpec) {
    const dagChildren = await agentExecutionRepository
      .findDagChildrenLean(executionId)
      .catch(() => [] as Array<{ _id: unknown; status: string }>);
    for (const child of dagChildren) {
      const childId = String(child._id);
      await agentExecutionRepository.setAbortFlag(childId).catch(err => {
        logger.warn('[Abort] Failed to set abort on DAG child', {
          childExecutionId: childId,
          error: err instanceof Error ? err.message : String(err),
        });
      });
      // Same logic as subagent / background - terminal-mark statuses that no
      // executor is actively running so they're recorded as aborted, not stuck.
      if (child.status === 'pending' || child.status === 'awaiting_permission' || child.status === 'paused') {
        await agentExecutionRepository.markAborted(childId).catch(() => {});
      }
    }
  }

  const backgroundChildrenAborted = await abortBackgroundChildren(executionId, logger);

  logger.info('[Abort] Abort flag set', {
    executionId,
    backgroundChildren: backgroundChildrenAborted,
    waitingOnChild: execution.waitingOnChild?.childExecutionId,
  });

  return { alreadyTerminal: false, backgroundChildrenAborted };
}

/**
 * Stop every still-active background child of a parent (the query filters to active
 * statuses). Without it, background children keep burning credits unattended after
 * the parent is stopped. Both `running` executors (poll the flag) and
 * `awaiting_permission/paused/awaiting_subagent` (mark aborted directly) are
 * covered by mirroring the parent's status check.
 */
async function abortBackgroundChildren(parentId: string, logger: Logger): Promise<number> {
  const backgroundChildren = await agentExecutionRepository.findBackgroundChildrenOf(parentId).catch(() => []);
  for (const child of backgroundChildren) {
    await agentExecutionRepository.setAbortFlag(child.id).catch(err => {
      logger.warn('[Abort] Failed to set abort on background child', {
        childExecutionId: child.id,
        error: err instanceof Error ? err.message : String(err),
      });
    });
    if (child.status === 'awaiting_permission' || child.status === 'paused' || child.status === 'awaiting_subagent') {
      await agentExecutionRepository.markAborted(child.id).catch(() => {});
    }
  }
  return backgroundChildren.length;
}
