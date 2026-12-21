/**
 * Load one agent execution's trace, authorized for a given caller.
 *
 * Shared by the SPA-internal route (`pages/api/agent-executions/[id]`) and the public
 * one (`pages/api/v1/agent-executions/[id]`), so the two cannot disagree about who may
 * read a run or about where `answer` / `steps` come from. The public route projects
 * this onto its snake_case wire shape; the internal one adds child-execution snapshots.
 */

import { agentExecutionRepository, sessionRepository, type AgentExecutionStatus } from '@bike4mind/database';
import type { IAgentExecution } from '@bike4mind/database/models/billing/AgentExecutionModel';
import { planStepProgress, redactAgentStepsForViewer, type IAgentStep, type PlanStepProgress } from '@bike4mind/common';
import { isSessionOwnedByUser } from '@server/utils/sessionOwnership';
import { toUserFacingFailureMessage } from '@bike4mind/server-utils/utils/agentFailureMessage';

export type AgentExecutionTrace = {
  id: string;
  status: AgentExecutionStatus;
  sessionId: string | null;
  /** The caller owns the session or started the run; false for a share holder, whose `steps` are redacted. */
  isOwner: boolean;
  answer: string | null;
  /**
   * Failure reason, already safe to hand an external caller; null unless the run
   * failed. See `toCallerSafeError` for what that guarantee rests on.
   */
  error: string | null;
  steps: IAgentStep[];
  totalIterations: number | null;
  /** Null unless the run is working through a captured plan; see `AgentExecutionStepProgressSchema`. */
  stepProgress: PlanStepProgress | null;
  createdAt: Date;
  updatedAt: Date;
};

/**
 * Reduce a stored failure to something publishable.
 *
 * `markFailed` stores whatever the executor threw, and most call sites hand it a raw
 * exception message. Those routinely carry infrastructure identifiers - a Bedrock
 * denial names the assumed role ARN, i.e. the AWS account id, the role and the stage -
 * and this trace feeds a public, API-key-reachable route. The WebSocket transport
 * sanitizes at send time (`toUserFacingFailureMessage` in the executor's catch-all);
 * nothing sanitized this path.
 *
 * Only a message a writer explicitly flagged `callerSafe` is published verbatim. That
 * flag exists because a blanket sanitize is not sufficient either: the two
 * permission-gate messages the contract promises will name the gated tool match none
 * of the recognized categories and would collapse to "Agent execution failed",
 * breaking the documented `tools` pre-approval remedy. Unflagged is the default, so a
 * new failure path leaks nothing until someone deliberately opts it in.
 */
function toCallerSafeError(error: { message?: string; callerSafe?: boolean } | null | undefined): string | null {
  if (!error?.message) return null;
  return error.callerSafe ? error.message : toUserFacingFailureMessage(error.message);
}

/**
 * Returns null for "not found OR not yours" - the caller turns that into a 404 either
 * way, so an execution id cannot be probed for existence.
 */
export async function loadAgentExecutionTrace(
  id: string,
  userId: string,
  options?: LoadAgentExecutionOptions
): Promise<AgentExecutionTrace | null> {
  return (await loadAgentExecutionWithTrace(id, userId, options))?.trace ?? null;
}

export type LoadAgentExecutionOptions = {
  /**
   * Let the user who started the run see it even when its session is gone or no longer
   * shared with them. The cancel route sets it, matching the WebSocket `abort` check.
   */
  starterBypassesSession?: boolean;
};

/**
 * `loadAgentExecutionTrace` plus the raw document it read, for a caller that acts on
 * the run (the cancel route) and would otherwise read it a second time.
 */
export async function loadAgentExecutionWithTrace(
  id: string,
  userId: string,
  options?: LoadAgentExecutionOptions
): Promise<{ execution: IAgentExecution; trace: AgentExecutionTrace } | null> {
  const execution = await agentExecutionRepository.findById(id);
  if (!execution) return null;

  // Ownership via the session - mirrors the access check on /api/quests/[id], and lets
  // a shared session's members read the run, minus the tool output, tool input and confidence
  // text of the owner's turns. The user who started the run counts as its owner too: it is their own.
  let isOwner = execution.userId === userId;
  const skipSessionCheck = isOwner && options?.starterBypassesSession;
  if (execution.sessionId && !skipSessionCheck) {
    const session = await sessionRepository.findById(execution.sessionId);
    if (!session) return null;
    if (!isSessionOwnedByUser(session, userId)) return null;
    isOwner = isOwner || session.userId === userId;
  } else if (execution.userId !== userId) {
    // No session linkage (legacy/edge cases): fall back to a direct owner check so we
    // never leak another user's reasoning trace.
    return null;
  }

  // `result` is stored as Mongoose Mixed; `markComplete` writes
  // `{ answer, steps, totalTokens, totalIterations, reachedMaxIterations }`.
  const result = execution.result as
    { answer?: string; steps?: IAgentStep[]; totalIterations?: number } | null | undefined;

  // Fall back to the live checkpoint for non-terminal executions: `result` is only
  // populated on `markComplete`, so an in-flight run would otherwise read as empty.
  // The checkpoint carries the same shape and is what `markComplete` snapshots.
  const checkpoint = execution.checkpoint as { steps?: IAgentStep[]; iteration?: number } | null | undefined;

  const trace: AgentExecutionTrace = {
    id,
    status: execution.status,
    sessionId: execution.sessionId ?? null,
    isOwner,
    answer: result?.answer ?? null,
    error: toCallerSafeError(execution.error),
    steps: redactAgentStepsForViewer(result?.steps ?? checkpoint?.steps ?? [], isOwner),
    totalIterations: result?.totalIterations ?? checkpoint?.iteration ?? null,
    stepProgress: planStepProgress(execution.optiPlanState),
    createdAt: execution.createdAt,
    updatedAt: execution.updatedAt,
  };
  return { execution, trace };
}
