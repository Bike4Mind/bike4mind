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
  /** The run had already finished; nothing was written to it (only to children still active). */
  alreadyTerminal: boolean;
  backgroundChildrenAborted: number;
};

export async function abortAgentExecution(
  execution: IAgentExecution,
  logger: Logger
): Promise<AbortAgentExecutionResult> {
  // A finished run has no executor to stop, so it is never written to (no `abortedAt` on a
  // completed run). Its children can outlive it (e.g. the abandoned-run sweep fails a stale
  // `awaiting_dag_children` parent mid-DAG), so any still active are stopped.
  if (!ACTIVE_AGENT_EXECUTION_STATUSES.includes(execution.status)) {
    await abortWaitingAndDagChildren(execution, logger);
    const backgroundChildrenAborted = await abortBackgroundChildren(execution.id, logger);
    return { alreadyTerminal: true, backgroundChildrenAborted };
  }

  const executionId = execution.id;
  await agentExecutionRepository.setAbortFlag(executionId);
  // Re-read after the flag: an executor handing off to a subagent/DAG between the caller's read
  // and the flag write would otherwise leave its children uncascaded. Its abort-guarded
  // setWaitingOn* writes fail once the flag is set, so one of the two sides always cascades.
  const current = (await agentExecutionRepository.findById(executionId)) ?? execution;

  // No executor is currently running for these statuses, so the abort flag won't be
  // polled. Mark aborted directly. `awaiting_subagent` joins the list because the
  // parent is between executor invocations (waiting on a dispatched child).
  // `awaiting_dag_children` joins for the same reason - parent is between invocations.
  // A `pending` run is left to its dispatched executor, which sees `abortedAt` and marks
  // itself aborted before claiming.
  if (
    current.status === 'awaiting_permission' ||
    current.status === 'paused' ||
    current.status === 'awaiting_subagent' ||
    current.status === 'awaiting_dag_children'
  ) {
    await agentExecutionRepository.markAborted(executionId);
    await endAgentRunLiveActivity(current, { status: 'stopped' }, logger);
  }

  await abortWaitingAndDagChildren(current, logger);

  const backgroundChildrenAborted = await abortBackgroundChildren(executionId, logger);

  logger.info('[Abort] Abort flag set', {
    executionId,
    backgroundChildren: backgroundChildrenAborted,
    waitingOnChild: current.waitingOnChild?.childExecutionId,
  });

  return { alreadyTerminal: false, backgroundChildrenAborted };
}

/**
 * Flag the synchronous child the parent is waiting on, and every still-active DAG child.
 * `setAbortFlag` skips children that already finished.
 */
async function abortWaitingAndDagChildren(execution: IAgentExecution, logger: Logger): Promise<void> {
  // The dispatched child executor polls its own abort flag at each iteration boundary.
  if (execution.waitingOnChild?.childExecutionId) {
    await agentExecutionRepository.setAbortFlag(execution.waitingOnChild.childExecutionId).catch(err => {
      logger.warn('[Abort] Failed to set abort on waiting subagent child', {
        childExecutionId: execution.waitingOnChild!.childExecutionId,
        error: err instanceof Error ? err.message : String(err),
      });
    });
  }

  if (!execution.dagSpec) return;
  const dagChildren = await agentExecutionRepository
    .findDagChildrenLean(execution.id)
    .catch(() => [] as Array<{ _id: unknown; status: string }>);
  for (const child of dagChildren) {
    if (!ACTIVE_AGENT_EXECUTION_STATUSES.includes(child.status as IAgentExecution['status'])) continue;
    const childId = String(child._id);
    await agentExecutionRepository.setAbortFlag(childId).catch(err => {
      logger.warn('[Abort] Failed to set abort on DAG child', {
        childExecutionId: childId,
        error: err instanceof Error ? err.message : String(err),
      });
    });
    // Running children's executors poll the flag. A `pending` DAG child is marked aborted
    // here rather than left to its executor, unlike a `pending` parent or background child.
    // Conditional on the status read above so a child claimed since then is left to its executor.
    if (child.status === 'pending' || child.status === 'awaiting_permission' || child.status === 'paused') {
      await agentExecutionRepository.markAbortedIfStatus(childId, [child.status]).catch(() => false);
    }
  }
}

/**
 * Stop every still-active background child of a parent (the query filters to active
 * statuses). Without it, background children keep burning credits unattended after
 * the parent is stopped. `running`/`continuing`/`pending` executors poll the flag;
 * `awaiting_permission`/`paused`/`awaiting_subagent` are marked aborted directly. This
 * list differs from the parent's (no `awaiting_dag_children`) and the DAG child's.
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
      // Conditional on the status read above so a child claimed since then is left to its executor.
      await agentExecutionRepository.markAbortedIfStatus(child.id, [child.status]).catch(() => false);
    }
  }
  return backgroundChildren.length;
}
