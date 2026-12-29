/**
 * DAG-orchestration helpers for the agent executor.
 *
 * Kept in a sibling module so the (already large) `agentExecutor.ts` doesn't
 * grow unbounded. The functions here implement the Phase 4a fan-out flow:
 *
 *   coordinate_task tool
 *      └-> creates N child docs (one per DAG node) via DagDispatcher
 *      └-> dispatches roots to agentContinuationQueue (kind: 'dag_node_dispatch')
 *      └-> sets dagHandoffSignal on the orchestrator's side-channel
 *      └-> parent executor: persistDagSpec + transition to awaiting_dag_children
 *      └-> each dispatched node Lambda runs processSubagentDispatch (DAG nodes are
 *         a flavour of subagent - same flow, with dagNodeId + blockedBy fields)
 *      └-> on node completion, onDagNodeTerminal fires:
 *            - atomically dispatch any siblings now unblocked
 *            - if all siblings terminal, self-dispatch the parent (continuation)
 *      └-> resumeAfterDagChildren in parent: aggregate child results into the
 *         shared `buildPipelineResult` markdown, inject via
 *         `replaceLastToolResultObservation`, transition awaiting_dag_children -> running
 */

import {
  buildPipelineResult,
  findCascadeDoomed,
  findReadyTasks,
  type PipelineTaskResult,
  type PipelineTaskStatus,
} from '@bike4mind/agents';
import type { AuthOrigin, ClientSurface, PublicLakeScope } from '@bike4mind/common';
import { resolveDeprecatedModelId } from '@bike4mind/llm-adapters';
import type { DagDispatcher, DagNodeHandle } from '@bike4mind/services/llm';
import { agentExecutionRepository, type AgentExecutionStatus, type IDagSpec } from '@bike4mind/database';
import { Logger } from '@bike4mind/observability';
import { inheritedArtifactFields } from '@bike4mind/server-utils/utils/artifactGate';
import { Resource } from 'sst';
import { SQSClient, SendMessageCommand } from '@aws-sdk/client-sqs';

const sqsClient = new SQSClient({});

/**
 * Build a DagDispatcher backed by MongoDB + the agentContinuationQueue.
 *
 * `nodeDefaults` carries the per-execution context every DAG child inherits
 * from its parent - userId, sessionId, questId, model, organizationId. The
 * executor passes these in from the parent execution doc.
 */
export function makeDagDispatcher(args: {
  connectionId: string;
  /** The coordinating parent; a node is not dispatched once this run is aborted. */
  parentExecutionId: string;
  nodeDefaults: {
    userId: string;
    organizationId?: string;
    sessionId: string;
    questId: string;
    /** The parent's real Quest id, inherited so a DAG child's lake-access audit rows join to the
     *  turn. NOT `questId` above, which holds different things per dispatch lineage (#1867). */
    linkedQuestId?: string;
    /** How the parent run was started (see executionTurnAuth), inherited so a node's tools see the same. */
    authOrigin: AuthOrigin;
    /** The key that started the parent run, so a node's lake writes are audited under it. */
    apiKeyId?: string;
    /** The parent's credential-scope tool denials, inherited so a node cannot regain a tool the key was denied. */
    scopeDeniedTools?: string[];
    /** The parent's run-level integration isolation, inherited so a node cannot regain user MCP servers. */
    disableUserIntegrations?: boolean;
    /** The parent's withheld admin role, inherited so a node cannot regain admin access the key lacks. */
    adminRoleWithheld?: boolean;
    /** The parent's connected app, inherited so a node's run is counted under the same app. */
    oauthClientId?: string;
    /** The parent's public lake scope, inherited so a node reads the same public lakes. */
    publicLakeScope?: PublicLakeScope;
    /** The parent's client and impersonation mark, inherited so a node's feature use is counted like the parent's. */
    client?: ClientSurface;
    impersonated?: boolean;
    /**
     * The parent's permission lists, copied onto each node at creation: a node cannot pause for
     * approval, so `processSubagentDispatch` refuses any tool call these lists do not allow.
     */
    approvedTools: readonly string[];
    deniedTools: readonly string[];
    /** Pulled from the parent execution doc - used for audit lineage. */
    spawnedByExecutionId?: string;
    /**
     * The parent's per-request artifact intent. Inherited so a caller opt-out survives fan-out -
     * see the matching note on `baseFields` in `agentExecutor.ts`. `undefined` leaves the admin
     * `EnableArtifacts` setting as the only gate for the node.
     */
    enableArtifacts?: boolean;
  };
  logger: Logger;
}): DagDispatcher {
  const { connectionId, parentExecutionId, nodeDefaults, logger } = args;

  return {
    async createNode({
      parentExecutionId,
      node,
      thoroughness,
      agentName,
      model,
      maxIterations,
    }): Promise<DagNodeHandle> {
      // Each DAG node is a child AgentExecutionDoc - same shape as a subagent
      // dispatch child, with `dagNodeId` and `blockedBy` populated so the
      // completion handler can resolve the dependency graph.
      //
      // `model` comes from the agent definition's `model` field (resolved by
      // the tool), NOT the parent's session model. processSubagentDispatch
      // uses `child.model` directly when invoking Bedrock - so we must seed
      // it with a model the dispatched Lambda can actually invoke. The
      // parent's session model can be a UI label that doesn't resolve to a
      // provisioned Bedrock inference profile in every stage.
      const child = await agentExecutionRepository.create({
        userId: nodeDefaults.userId,
        organizationId: nodeDefaults.organizationId,
        sessionId: nodeDefaults.sessionId,
        questId: nodeDefaults.questId,
        linkedQuestId: nodeDefaults.linkedQuestId,
        authOrigin: nodeDefaults.authOrigin,
        ...(nodeDefaults.apiKeyId && { apiKeyId: nodeDefaults.apiKeyId }),
        ...(nodeDefaults.scopeDeniedTools?.length && { scopeDeniedTools: nodeDefaults.scopeDeniedTools }),
        ...(nodeDefaults.disableUserIntegrations && { disableUserIntegrations: true }),
        ...(nodeDefaults.adminRoleWithheld && { adminRoleWithheld: true }),
        ...(nodeDefaults.oauthClientId && { oauthClientId: nodeDefaults.oauthClientId }),
        ...(nodeDefaults.publicLakeScope && { publicLakeScope: nodeDefaults.publicLakeScope }),
        ...(nodeDefaults.client && { client: nodeDefaults.client }),
        ...(nodeDefaults.impersonated && { impersonated: true }),
        model: resolveDeprecatedModelId(model, 'agentExecutorDag'),
        query: node.description,
        status: 'pending' as AgentExecutionStatus,
        approvedTools: [...nodeDefaults.approvedTools],
        deniedTools: [...nodeDefaults.deniedTools],
        iterationBilling: [],
        totalCreditsUsed: 0,
        lambdaInvocationCount: 1,
        childExecutionIds: [],
        parentExecutionId,
        dagNodeId: node.id,
        blockedBy: node.dependsOn,
        // Snapshot the agent + thoroughness so the dispatched Lambda can
        // reconstruct the agent (same mechanism subagent dispatch uses).
        // `maxIterations` is the resolved per-thoroughness cap from the agent
        // definition - surfaced here so the `subagent_started` WS event the
        // dispatched Lambda emits reports the real cap, not a placeholder.
        subagentConfig: {
          agentName,
          thoroughness,
          maxIterations,
        },
        ...inheritedArtifactFields(nodeDefaults.enableArtifacts),
      });
      return { childExecutionId: child.id, dagNodeId: node.id };
    },

    async dispatchNode({ childExecutionId, dagNodeId }) {
      if (await agentExecutionRepository.checkAbortFlag(parentExecutionId)) {
        await agentExecutionRepository.markAborted(childExecutionId);
        logger.info('[DAG] Parent aborted, node not dispatched', { parentExecutionId, childExecutionId, dagNodeId });
        return;
      }
      await sqsClient.send(
        new SendMessageCommand({
          QueueUrl: Resource.agentContinuationQueue.url,
          MessageBody: JSON.stringify({
            kind: 'dag_node_dispatch',
            childExecutionId,
            connectionId,
            dagNodeId,
          }),
        })
      );
      logger.info('[DAG] Dispatched node to its own Lambda', { childExecutionId, dagNodeId });
    },
  };
}

/**
 * Abort one child of an aborted parent. A child still in the parked `status` the caller read is
 * marked aborted outright, since no executor is polling its flag; otherwise (running, or claimed
 * or finished since the read) it only gets the flag, so a live executor stops at its next check.
 */
export async function abortChildExecution(
  childExecutionId: string,
  status: AgentExecutionStatus,
  logger: Logger
): Promise<void> {
  const terminalStatuses: AgentExecutionStatus[] = ['completed', 'failed', 'aborted'];
  if (terminalStatuses.includes(status)) return;
  try {
    const parked = status === 'pending' || status === 'awaiting_permission' || status === 'paused';
    if (parked && (await agentExecutionRepository.markAbortedIfStatus(childExecutionId, [status]))) return;
    await agentExecutionRepository.setAbortFlag(childExecutionId);
  } catch (err) {
    logger.warn('[Abort] Failed to abort child execution', {
      childExecutionId,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

/**
 * Abort every non-terminal DAG child of an aborted parent. Mirrors the WS abort cascade in
 * `apps/client/server/websocket/agentExecute.ts`, which only runs once the parent has a `dagSpec`;
 * this covers children created in the same iteration the abort landed in. Terminal children
 * (e.g. from an earlier `coordinate_task` in the same run) are left untouched.
 */
export async function abortDagChildren(parentExecutionId: string, logger: Logger): Promise<void> {
  const children = await agentExecutionRepository.findDagChildrenLean(parentExecutionId);
  for (const child of children) {
    await abortChildExecution(String(child._id), child.status, logger);
  }
}

/**
 * Hook fired after a DAG child reaches a terminal state (completed/failed/aborted).
 *
 * Two responsibilities:
 *   1. Find sibling nodes whose `blockedBy` is now fully satisfied and
 *      dispatch them via `agentContinuationQueue` (with CAS protection - the
 *      dispatched Lambda CAS-claims `pending -> running` so a duplicate enqueue
 *      from a racing sibling completion is a no-op).
 *   2. If no more siblings remain in a non-terminal state, self-dispatch the
 *      parent via `agentContinuationQueue` (kind: 'continuation') so it can
 *      enter `resumeAfterDagChildren`.
 *
 * The atomic transitions of the parent (`awaiting_dag_children -> continuing`)
 * happen via `claimExecution` inside the parent's resume Lambda, so two
 * simultaneously-completing last-siblings both enqueueing the parent is
 * harmless - only one resume claim succeeds.
 */
export async function onDagNodeTerminal(args: {
  child: {
    id: string;
    parentExecutionId?: string;
    dagNodeId?: string;
    status: AgentExecutionStatus;
  };
  connectionId: string;
  logger: Logger;
}): Promise<void> {
  const { child, connectionId, logger } = args;

  if (!child.dagNodeId || !child.parentExecutionId) return;
  const parentId = child.parentExecutionId;

  const parent = await agentExecutionRepository.findById(parentId);
  if (!parent?.dagSpec) {
    logger.warn('[DAG] terminal child has no parent dagSpec', {
      childId: child.id,
      parentId,
    });
    return;
  }

  const siblings = await agentExecutionRepository.findDagChildrenLean(parentId);

  // Build a node-id -> spec map so we can look up onFailure policy quickly.
  const specByNodeId = new Map(parent.dagSpec.tasks.map(t => [t.id, t]));

  const terminalStatuses: AgentExecutionStatus[] = ['completed', 'failed', 'aborted'];
  const completedIds = new Set<string>();
  const isolatedFailedIds = new Set<string>(); // failed/aborted AND onFailure: 'isolate'
  const cascadeFailedIds = new Set<string>(); // failed/aborted AND onFailure: 'cascade'
  const pendingIds = new Set<string>();
  let anyRunning = false;

  for (const sib of siblings) {
    if (!sib.dagNodeId) continue;
    if (sib.status === 'completed') {
      completedIds.add(sib.dagNodeId);
    } else if (terminalStatuses.includes(sib.status)) {
      // Failed or aborted - bucket by the node's onFailure policy so we can
      // either let dependents proceed (isolate) or sweep them as cascade.
      const spec = specByNodeId.get(sib.dagNodeId);
      if (spec?.onFailure === 'isolate') {
        isolatedFailedIds.add(sib.dagNodeId);
      } else {
        cascadeFailedIds.add(sib.dagNodeId);
      }
    } else if (sib.status === 'pending') {
      pendingIds.add(sib.dagNodeId);
    } else {
      anyRunning = true;
    }
  }

  // Cascade sweep: any pending node whose dep set transitively contains a
  // cascade-failed node is doomed - explicitly mark it terminal so the DAG
  // can finish and the parent resume can fire. Without this, the parent
  // would sit in `awaiting_dag_children` forever waiting on nodes that
  // can never run.
  //
  // Iterate until the doomed set stabilises (handles transitive cascades
  // through chains of dependents).
  if (cascadeFailedIds.size > 0) {
    while (true) {
      const doomed = findCascadeDoomed(parent.dagSpec, pendingIds, cascadeFailedIds);
      if (doomed.length === 0) break;
      for (const doomedId of doomed) {
        const sib = siblings.find(s => s.dagNodeId === doomedId);
        if (!sib) continue;
        const failedDep = specByNodeId.get(doomedId)?.dependsOn.find(d => cascadeFailedIds.has(d));
        await agentExecutionRepository.markFailed(String(sib._id), {
          message: `Blocked by cascade-failed dependency "${failedDep ?? 'upstream'}"`,
        });
        pendingIds.delete(doomedId);
        cascadeFailedIds.add(doomedId);
        logger.info('[DAG] Marked node cascade-failed', {
          parentId,
          dagNodeId: doomedId,
          failedDep,
        });
      }
    }
  }

  // Dispatch any newly-unblocked roots/inner-nodes.
  //
  // We deliberately DO NOT CAS-claim `pending -> running` here. The dispatched
  // Lambda's own CAS inside `processSubagentDispatch` handles duplicate
  // delivery: if two completion handlers race and both dispatch the same
  // newly-unblocked sibling, only the first dispatched Lambda's CAS wins
  // (the second's claim returns false and it exits gracefully). Pre-claiming
  // here would set the doc to `running` BEFORE the dispatched Lambda runs,
  // causing its `pending -> running` CAS to fail and the agent to never start.
  const ready = findReadyTasks(parent.dagSpec, completedIds, pendingIds, isolatedFailedIds);
  for (const readyNodeId of ready) {
    const sib = siblings.find(s => s.dagNodeId === readyNodeId);
    if (!sib) continue;
    await sqsClient.send(
      new SendMessageCommand({
        QueueUrl: Resource.agentContinuationQueue.url,
        MessageBody: JSON.stringify({
          kind: 'dag_node_dispatch',
          childExecutionId: String(sib._id),
          connectionId,
          dagNodeId: readyNodeId,
        }),
      })
    );
    logger.info('[DAG] Dispatched newly-unblocked node', {
      parentId,
      dagNodeId: readyNodeId,
    });
  }

  // If no more pending and nothing running, the DAG is finished - wake the parent.
  //
  // Note: checkpointDepth is NOT carried here. It lives in the SQS message that triggered the
  // parent Lambda, not in the AgentExecution document, so this hook has no way to read it.
  // The parent resumes at depth 0, effectively getting a fresh depth budget after each DAG wait.
  // This is by design - DAG waits are bounded by child completions, so they can't loop indefinitely
  // on their own. The full fix would persist depth to AgentExecution.
  if (pendingIds.size === 0 && !anyRunning && ready.length === 0) {
    await sqsClient.send(
      new SendMessageCommand({
        QueueUrl: Resource.agentContinuationQueue.url,
        MessageBody: JSON.stringify({
          kind: 'continuation',
          executionId: parentId,
          connectionId,
        }),
      })
    );
    logger.info('[DAG] All children terminal — self-dispatching parent for resume', {
      parentId,
      completed: completedIds.size,
      isolatedFailed: isolatedFailedIds.size,
      cascadeFailed: cascadeFailedIds.size,
    });
  }
}

/**
 * Build the markdown report the parent's `coordinate_task` observation will be
 * replaced with on resume. Reuses the shared `buildPipelineResult` so the
 * synthesized text matches the CLI's coordinator output.
 *
 * `cascade_failed` is detected heuristically: a node whose `blockedBy` includes
 * any non-completed sibling AND whose own status is `pending`. We treat it as
 * skipped (cascade) for v1.
 */
export function buildDagResumeReport(args: {
  dagSpec: IDagSpec;
  children: Array<{
    dagNodeId?: string;
    status: AgentExecutionStatus;
    result?: unknown;
    error?: { message: string; stack?: string };
    blockedBy?: string[];
  }>;
}): { summary: string; success: boolean; failedNodes: string[] } {
  const { dagSpec, children } = args;
  const byNodeId = new Map(children.filter(c => c.dagNodeId).map(c => [c.dagNodeId!, c]));

  const completedIds = new Set(children.filter(c => c.status === 'completed' && c.dagNodeId).map(c => c.dagNodeId!));

  const taskResults: PipelineTaskResult[] = dagSpec.tasks.map(task => {
    const child = byNodeId.get(task.id);
    let status: PipelineTaskStatus = 'pending';
    let result: string | undefined;
    let error: string | undefined;

    if (!child) {
      status = 'pending';
    } else if (child.status === 'completed') {
      status = 'completed';
      result = (child.result as { answer?: string } | undefined)?.answer;
    } else if (child.status === 'failed' || child.status === 'aborted') {
      status = 'failed';
      error = child.error?.message ?? (child.status === 'aborted' ? 'Aborted' : 'Unknown error');
    } else if (child.status === 'pending') {
      // Skipped due to upstream failure if any dep didn't complete.
      const blockedByFailed = task.dependsOn.some(d => !completedIds.has(d));
      if (blockedByFailed) {
        status = 'cascade_failed';
        const failedDep = task.dependsOn.find(d => !completedIds.has(d));
        error = `Blocked by failed dependency "${failedDep}"`;
      } else {
        status = 'pending';
      }
    }

    return {
      id: task.id,
      description: task.description,
      agentType: task.agentType,
      status,
      result,
      error,
    };
  });

  const { summary, success } = buildPipelineResult(taskResults);
  const failedNodes = taskResults.filter(t => t.status === 'failed' || t.status === 'cascade_failed').map(t => t.id);

  return { summary, success, failedNodes };
}

/**
 * Whether this invocation is a DAG parent waking ONLY to aggregate children
 * that have already finished, with no new billable work of its own to start.
 * Shared by the per-member credit cap gate (skip - an aggregation wake should
 * not be blocked, it just returns work the org already paid for) and the
 * resume-trigger check below in `agentExecutor.ts` (fire - inject the
 * aggregated result and clear `waitingOnDagChildren`), so the two decisions
 * can never drift apart.
 */
export function isDagAggregationWake(args: {
  isDagResume: boolean;
  dagSpec: IDagSpec | undefined;
  waitingOnDagChildren: { toolUseId: string } | undefined;
}): boolean {
  return args.isDagResume && args.dagSpec != null && args.waitingOnDagChildren != null;
}

/**
 * The aggregation-wake exemption above only excuses the wake's own read-and-splice
 * work (no new billable work of its own) - it does not license the run to keep
 * iterating past it. If the member reads as over cap at the moment of the wake
 * (per whatever the org's `userDetails[].usedCredits` counter reflects at that
 * point - it does not yet see dispatched-child spend, tracked separately), this
 * caps the parent's own loop to the one iteration that turns the aggregated
 * result into an answer for THIS wake. A no-op (returns `maxIterations`
 * unchanged) outside that exact case.
 *
 * This is a per-wake bound, not a lifetime one: `maxIterations` is recomputed
 * fresh from `iterationIndex` on every invocation, so a run that dispatches a
 * new `coordinate_task` from within its grace iteration gets another one-iteration
 * grant on its next aggregation wake. The real overall ceiling stays the run's
 * original `maxIterations` - each wake just narrows what's left of it to one step.
 *
 * This only bounds the PARENT's own further iterations. A DAG fan-out, or a
 * `background: true` subagent, dispatched from within that one grace iteration
 * is a separate fresh execution gated independently by `processSubagentDispatch`'s
 * own per-member cap check. A plain (non-background) `delegate_to_agent` or
 * `coordinate_task` call runs in-process instead and used to run past this bound
 * uncapped - closed by `checkMemberCreditCap` on the in-process orchestrator path
 * (see `ServerSubagentOrchestrator.delegateToAgent`).
 */
export function clampMaxIterationsForOverCapAggregationWake(args: {
  isAggregationOnlyWake: boolean;
  isOverCap: boolean;
  maxIterations: number;
  iterationIndex: number;
}): number {
  if (args.isAggregationOnlyWake && args.isOverCap) {
    return Math.min(args.maxIterations, args.iterationIndex + 1);
  }
  return args.maxIterations;
}

/**
 * The same one-iteration bound for an aggregation-only wake whose model stopped being runnable
 * (disabled, or the user lost the entitlement) while its children ran. The wrap-up iteration
 * returns their already-paid-for results; without the bound the loop would keep iterating on a
 * model the run is no longer entitled to.
 */
export function clampMaxIterationsForUnrunnableAggregationWake(args: {
  isAggregationOnlyWake: boolean;
  isRunnable: boolean;
  maxIterations: number;
  iterationIndex: number;
}): number {
  if (args.isAggregationOnlyWake && !args.isRunnable) {
    return Math.min(args.maxIterations, args.iterationIndex + 1);
  }
  return args.maxIterations;
}
