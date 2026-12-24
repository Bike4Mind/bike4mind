import '../../registerMongoosePlugins';
import mongoose from 'mongoose';
import BaseRepository from '@bike4mind/db-core';
import { applyAgentExecutionToolRetention } from '../../utils/turnScopedToolRetention';

// --- Status ---
// Canonical tuple lives in `@bike4mind/common` so the wire schema
// (`ChildExecutionSnapshotSchema`) can type `status` as a Zod enum rather than
// `z.string()`. Re-exported here to preserve every existing import path.
import {
  AGENT_EXECUTION_STATUSES,
  ACTIVE_AGENT_EXECUTION_STATUSES,
  type AgentExecutionStatus,
  type GenerateImageToolCall,
  type AudioGenerationToolCall,
  type AuthOrigin,
  AuthOriginSchema,
  type ILoopRunReflection,
  type LoopGateOutcome,
  type LoopReflectionEntry,
  LOOP_RUN_OUTCOMES,
  type LoopRunOutcome,
  WORK_ITEM_PRIORITIES,
  type WorkItemPriority,
  type PromptMeta,
  CONFIDENCE_GATE_MODES,
  type ConfidenceGateMode,
  PUBLIC_LAKE_SCOPES,
  type PublicLakeScope,
} from '@bike4mind/common';
export { AGENT_EXECUTION_STATUSES, ACTIVE_AGENT_EXECUTION_STATUSES, type AgentExecutionStatus };

// --- Iteration Billing ---

/** An execution `markAbandoned` flipped; `lastUpdatedAt` is its updatedAt before the sweep wrote. */
export type AbandonedExecution = { id: string; userId: string; linkedQuestId?: string; lastUpdatedAt: Date };

export interface IIterationBilling {
  iteration: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  credits: number;
  model: string;
  timestamp: Date;
}

// --- Pending Permission ---

/**
 * A tool call the agent's pre-execution gate withheld: the provider was never
 * invoked, and a placeholder tool_result holds its slot in the checkpointed
 * conversation until the user approves and the executor replays it by `id`.
 */
export interface IGatedToolCall {
  id: string;
  name: string;
  input: unknown;
}

export interface IPendingPermission {
  toolName: string;
  toolInput: unknown;
  toolCallId?: string;
  /**
   * Every call the gate withheld in the paused iteration, including the one this
   * request names. Carried here rather than in a top-level field so the pause and
   * the work it is holding back are written and cleared in one operation.
   */
  gatedToolCalls?: IGatedToolCall[];
  /**
   * Set by the WebSocket approval handler before it re-invokes the executor. The
   * resumed executor replays `gatedToolCalls` only when this is true, which is what
   * keeps a one-time approval from leaking into `approvedTools`.
   */
  approved?: boolean;
  requestedAt: Date;
}

// --- Pending Confidence Gate ---

/**
 * Persisted when a low-confidence iteration trips the confidence gate.
 * Mirrors the role of `pendingPermission`: while it is set, the
 * execution sits in `paused` status until the client responds via the
 * `gate_response` WebSocket command, at which point the continuation Lambda
 * either resumes iteration or marks the run complete with the partial
 * answer. Surfaced on `reconnect_result` so a client returning to a paused
 * execution can re-render the gate UI.
 */
export interface IPendingGate {
  iteration: number;
  confidence: number;
  reason: string;
  requestedAt: Date;
}

/** A resolved confidence gate, kept on the execution by `clearPendingGate`. */
export type IGateRecord = IPendingGate & {
  resolution: LoopGateOutcome;
  resolvedAt: Date;
  resolvedBy?: string;
};
/**
 * The finished result a completion-time `block` pause holds back (see `low_confidence_completion`
 * in agentExecutor). The executor's per-invocation state (images, side effects, retrieval) is gone
 * by the time the user answers, so `gate_response: stop` finalizes from this snapshot to persist
 * the same result a normal completion would. Cleared with `pendingGate`.
 */
export interface IPendingCompletion {
  answer?: string;
  /** `answer` plus any DAG child artifact blocks, as written to the Quest. */
  replyText: string;
  totalTokens: number;
  totalIterations: number;
  reachedMaxIterations: boolean;
  /** Whether the answer landed below the iteration ceiling, so Continue has room to reconsider it. */
  canReconsider: boolean;
  lowConfidence: { confidence: number; reason: string };
  generatedImages: string[];
  finishReason?: string;
  allSideEffects: { type: string; payload: unknown }[];
  retrievalSummary?: PromptMeta['retrieval'];
}

// --- Confidence Telemetry ---

/**
 * Per-execution confidence-gate telemetry (issue #56 M1.1). Accumulated across
 * every iteration the gate evaluates so we can measure the gate's real fire
 * rate in production before investing in signal-quality work.
 *
 * Stored as raw accumulators rather than a pre-computed average: `avgConfidence`
 * is derived as `confidenceSum / evaluatedCount` at read time, which is exact
 * and drift-free. Incrementing a stored mean via `$inc` cannot be done
 * correctly, so we never persist one.
 *
 * Counters are advanced with atomic `$inc`/`$min` (see `recordIterationConfidence`
 * / `recordGateEmitted`) so they stay correct across continuation Lambdas, which
 * restart with fresh memory and increment the same persisted document.
 */
export interface IConfidenceTelemetry {
  /** Iterations for which the gate produced a confidence signal and evaluated it. */
  evaluatedCount: number;
  /** Times the gate actually fired and paused the run for human review. */
  emittedCount: number;
  /** Lowest per-iteration confidence observed across the run (1 until first eval). */
  minConfidence: number;
  /** Sum of per-iteration confidences; `avgConfidence = confidenceSum / evaluatedCount`. */
  confidenceSum: number;
}

/**
 * Read-facing confidence-telemetry summary exposed on list items. `avgConfidence`
 * is derived from the stored `confidenceSum`; the raw sum never leaves the model.
 */
export type ConfidenceTelemetrySummary = {
  evaluatedCount: number;
  emittedCount: number;
  minConfidence: number;
  avgConfidence: number;
};

// --- Opti Plan Ledger ---

/** One planned sub-problem in an opti decomposition: its family and short title. */
export interface IOptiPlanStep {
  family: string;
  title: string;
}

/**
 * Durable ledger for the autonomous optimizer loop (#680). The opti guards previously tracked this
 * in per-Lambda-invocation memory, so it reset whenever a run spanned a continuation -- letting a
 * repeat decompose or re-solve slip through after the boundary. It is persisted here, rehydrated per
 * invocation, and written in the SAME atomic `updateOne` as the checkpoint (see updateCheckpoint /
 * updateCheckpointAndStatus). Because every continuation path resumes from a checkpoint, riding the
 * checkpoint write gives the ledger the checkpoint's exact durability at every boundary.
 *
 * Do NOT reconstruct this from `checkpoint.steps`: that transcript front-trims past ~4 iterations
 * (ReActAgent trimSteps), so on the long runs that actually continue the early decompose is gone.
 * Opti-only: absent on non-opti executions (no schema default).
 */
export interface IOptiPlanState {
  /**
   * True once the decompose tool has run (recorded for the ledger's active check). The re-plan
   * block itself keys on a LOADED plan (`steps.length > 0`), not this flag alone -- a failed or
   * unparseable first decompose sets this with no captured steps and must stay re-runnable.
   */
  decomposeUsed: boolean;
  /** Ordered plan captured from the decompose result (empty until a plan loads). */
  steps: IOptiPlanStep[];
  /** Successful schedule/solve calls per family. */
  solved: Record<string, number>;
  /** First winning-result digest per family, for the completion summary. */
  results: Record<string, string>;
}

// --- Waiting On Subagent ---

/**
 * Persisted when the parent execution dispatched a child subagent to its own Lambda
 * and ran out of time before the child finished. Captures everything the continuation
 * Lambda needs to surgically replace the placeholder tool result with the actual child
 * answer and resume iteration without breaking the LLM's message coherence (Anthropic
 * rejects consecutive same-role messages, so we replace in place instead of appending).
 */
export interface IWaitingOnChild {
  childExecutionId: string;
  agentName: string;
  toolUse: {
    id: string;
    name: string;
    arguments: string;
  };
  dispatchedAt: Date;
}

// --- DAG Decomposition (web coordinate_task fan-out) ---

/**
 * Persisted shape of a single decomposed task. Structurally compatible with
 * `DecomposeTaskInput['tasks'][number]` in `@bike4mind/agents` but defined
 * inline so this low-level model package doesn't take a dependency on the
 * agents package.
 */
export interface IDagNodeSpec {
  id: string;
  description: string;
  // Keep in sync with `DecomposedTaskSchema.agentType` in
  // `@bike4mind/agents/src/dag/schemas.ts` - this enum is mirrored inline
  // to avoid the database package depending on `@bike4mind/agents`.
  agentType: 'explore' | 'plan' | 'general-purpose' | 'review' | 'test';
  dependsOn: string[];
  onFailure: 'cascade' | 'isolate';
}

/**
 * Persisted on the coordinator/parent execution after the coordinator
 * agent emits a decomposition. The continuation Lambda reads this on
 * resume to rebuild the dependency graph and the markdown report fed
 * back into the parent agent as the `coordinate_task` tool result.
 */
export interface IDagSpec {
  tasks: IDagNodeSpec[];
  /** ID of the coordinate_task tool_use the parent emitted, so the
   *  resume path knows which observation to replace. */
  toolUseId: string;
}

/**
 * Set on the parent when it dispatches DAG children and runs out of time
 * (or the dispatch path naturally hands off). Mirrors `IWaitingOnChild`
 * shape so the resume path can find what it's waiting on without
 * cross-referencing every child every tick.
 */
export interface IWaitingOnDagChildren {
  /** dagNodeId values of children not yet terminal. */
  pendingNodeIds: string[];
  /** tool_use.id from the parent's coordinate_task invocation. */
  toolUseId: string;
  dispatchedAt: Date;
}

// --- Subagent Config (for Lambda-dispatched children) ---

/**
 * Snapshotted onto a child execution doc when its parent dispatched it to a separate
 * Lambda. The dispatched Lambda reads this to resolve the agent definition (via
 * `ServerAgentStore`) and reconstruct the same agent the parent would have spawned
 * in-process. Variables/attachedFiles are propagated verbatim.
 */
export interface ISubagentConfig {
  agentName: string;
  thoroughness: 'quick' | 'medium' | 'very_thorough';
  maxIterations: number;
  variables?: Record<string, string>;
  attachedFiles?: Array<{ fabFileId: string; filename: string; mimeType?: string }>;
}

// --- Main Interface ---

export interface IAgentExecution {
  id: string;
  userId: string;
  organizationId?: string;
  sessionId: string;
  /**
   * MEANS DIFFERENT THINGS PER DISPATCH LINEAGE - never read it as a Quest id:
   * - `agentExecute.handleStart` (WS client dispatch) writes `cmd.questId`, which is actually the
   *   sessionId (a back-ref hack from the client - see that file's own comment refusing to fall
   *   back to it for the Lambda payload).
   * - Subagent and DAG children inherit whichever value their parent carried.
   *
   * Because the meaning depends on the creator, no consumer can safely interpret it. Use
   * `linkedQuestId` below, which is unambiguous on every lineage. A backfill that assumed either
   * meaning universally would corrupt the other lineage's rows.
   */
  questId: string;
  /**
   * The REAL Quest id, unambiguous on every dispatch lineage. Written at execution-create time by
   * `runQuestNode.ts`, and patched on just after create by `agentExecute.handleStart` (whose Quest
   * is written after the execution doc, so it cannot set it inline). Inherited by subagent and DAG
   * children. Survives a resumed/checkpointed Lambda invocation, where the start payload is absent
   * - which is the whole reason it is persisted rather than only forwarded.
   *
   * Used to link `LakeAccessEvent` audit rows back to this execution's turn
   * (`ToolContext.questId`); never used for anything else. Absent when the dispatch-time Quest
   * write failed (best-effort, logged, does not block dispatch).
   */
  linkedQuestId?: string;
  query: string;
  model: string;

  /**
   * Knowledge / file context forwarded from the client dispatch.
   * Snapshotted at execution-create time so the materialized first-iteration
   * context is stable across Lambda handoffs. Session-level knowledge
   * (`session.knowledgeIds`) is re-read from the live session on each
   * invocation and merged at materialization time.
   */
  messageFileIds?: string[];
  sessionFabFileIds?: string[];

  /**
   * LLM runtime knobs the client selected for this run. Forwarded once at
   * dispatch and persisted so continuation Lambdas reconstruct the same agent.
   */
  temperature?: number;
  maxTokens?: number;
  thinking?: { enabled: boolean; budget_tokens?: number };

  /**
   * The user's selected image-generation config (model, size, quality, etc.),
   * forwarded once at dispatch and persisted so the `image_generation` /
   * `edit_image` tools have a model to run with on every iteration, including
   * continuation Lambdas. Consumed ONLY by
   * `buildSubagentToolConfig` to tool config, never injected into the ReActAgent
   * context, so it stays out of the checkpoint (the prior `structuredClone`
   * failure that motivated removing imageConfig). Absent when the user never
   * selected an image model; the tool then falls back to its built-in default.
   * `Partial` because the client may omit fields, notably `model`, which is
   * required on the base `GenerateImageToolCall` but defaulted by the tool.
   */
  imageConfig?: Partial<GenerateImageToolCall>;

  /**
   * The user's selected audio-generation config (TTS provider/voice/format/
   * language, SFX duration/prompt-influence), forwarded once at dispatch and
   * persisted so the `audio_generation` tool resolves the saved settings on
   * every iteration including continuation Lambdas. Same lifecycle as
   * `imageConfig`: consumed ONLY by `buildSubagentToolConfig`, never injected
   * into the ReActAgent context. Absent when the user never touched the Audio
   * tab; the tool then falls back to its built-in defaults. `Partial` because
   * the client may omit fields.
   */
  audioConfig?: Partial<AudioGenerationToolCall>;

  /**
   * When true, the executor fires `LLMEvents.CompletionCompleted` on terminal
   * `completed` status so the same memento-evaluation handler used by the
   * chat-completion flow runs against the user's prompt. Top-level executions
   * only - subagent / DAG children inherit the parent's run and don't emit
   * their own memento event.
   */
  enableMementos?: boolean;
  /**
   * When true, the executor appends the Lattice tools to the agent's toolbelt
   * (parity with the chat-completion flow's `enableLattice` consumption) so the
   * ReAct loop can offload structured data into a queryable model rather than
   * carrying it in the context window. Persisted at dispatch so it survives
   * Lambda handoffs / continuations (the tool list is rebuilt on every
   * invocation, so the flag must be re-read each time).
   */
  enableLattice?: boolean;
  /**
   * The loop that dispatched this run. Its presence gives the run the `loop_ticket_*` tools
   * (re-read on every invocation, like `enableLattice`).
   */
  loopId?: string;
  /**
   * The loop whose budgets a background subagent of a loop run spends against. It gives the child none of a loop
   * run's behavior (tools, reflection, dispatch): it only puts the child's credits into the loop's spend sums.
   */
  loopSpendId?: string;
  /**
   * Most credits this run may spend (`totalCreditsUsed`), set by the loop scheduler from the loop's and
   * owner's remaining daily budgets. The executor stops before an iteration that would cross it.
   */
  creditCap?: number;
  /**
   * What a running background subagent of a capped loop run has spent so far, billed or not. `totalCreditsUsed`
   * reaches the same figure only once the subagent ends and is billed, so take the higher of the two, never the sum.
   */
  liveCreditsUsed?: number;
  /** A loop run's ticket and its priority at dispatch; the p2 daily cap counts runs by `ticketPriority`. */
  workItemId?: string;
  ticketPriority?: WorkItemPriority;
  /** A ticket's last run before its run limit, on the loop's escalation model (`loopRunModel`). */
  escalated?: boolean;
  /** A triage run sets the priority of untriaged tickets; it works no ticket and leaves the loop memory alone. */
  loopRunKind?: 'triage';
  /** A loop ticket run's stage and run number (`runCount` after its claim) at dispatch; `loopAttempt > 1` is a retry. */
  loopStage?: string;
  loopAttempt?: number;
  /** How the loop run ended, stamped at fold. Read only by the loop stats. */
  loopOutcome?: LoopRunOutcome;
  /** A cloud loop run's reflection, written after it ends (apps/workers agentExecutor.loopReflection.ts). */
  loopReflection?: ILoopRunReflection;
  /** Loop runs: names of tools the run called but did not have, and of tools that threw (each deduped, at most 20). */
  toolsUnavailable?: string[];
  toolsErrored?: string[];
  /** The untriaged tickets a triage run was shown; its fold sets p2 on any it left without a priority. */
  triageWorkItemIds?: string[];
  /** Tickets a loop run has created with the loop ticket tools, across its executor continuations. */
  loopTicketCreates?: number;
  /** Directives and overseer actions a loop run has issued, across its executor continuations. */
  loopDirectiveCreates?: number;
  /**
   * Set on a loop run a desktop runner works (packages/server-utils/src/utils/loopRunner.ts). No executor runs it:
   * the runner posts its progress and outcome, and its lease (`runnerLeaseUntil`) keeps it alive.
   */
  runner?: 'desktop';
  /** A desktop run's lease; the loop scheduler fails the run and reopens its ticket once it lapses. */
  runnerLeaseUntil?: Date;
  /** How long a finished desktop run took on its machine (ms). */
  runnerDurationMs?: number;
  /**
   * The caller's per-request artifact intent, mirroring the chat surface's `enableArtifacts` body
   * field. Combined with the admin `EnableArtifacts` setting by `resolveArtifactsEnabled`, so only
   * an explicit `false` opts out and `undefined` leaves the admin setting as the only gate.
   * Persisted at dispatch so it survives Lambda handoffs / continuations, and inherited by
   * subagent / DAG children so a delegating run cannot route around the opt-out.
   */
  enableArtifacts?: boolean;
  /**
   * The orchestration profile's deniedTools, persisted when the profile is resolved (new
   * executions). Continuations re-read it because a pinned profile itself does not
   * survive a Lambda handoff - `startPayload.agentId` is gone on a resume, so a persisted
   * agent's denials would otherwise evaporate from the first permission card or handoff.
   * Same durability pattern as `enableLattice` above. Distinct from `deniedTools` below,
   * which is the per-execution user-approval denial list.
   */
  profileDeniedTools?: string[];
  /** Whether the start payload pinned an agent; absent on executions predating this marker. */
  profileIsPinned?: boolean;
  /**
   * Confidence-gate settings resolved on the first invocation (agent -> admin defaults -> built-in).
   * Continuations re-read them because the resolved profile does not survive a Lambda handoff.
   * Absent on executions predating this field.
   */
  confidenceGate?: { threshold: number; mode: ConfidenceGateMode; selfReport: boolean };
  /**
   * The toolbelt names the first invocation resolved (profile + payload, ambient Smart Tools
   * included, denials already subtracted). Continuations replay this instead of recomputing,
   * because the start payload that carried the ambient picks is gone after a Lambda handoff.
   * Absent on legacy rows, which keep the recompute.
   */
  resolvedEnabledTools?: string[];
  /**
   * Tools the caller's credentials may not be offered on this run (an API key without the
   * datalake scopes - see `dataLakeToolsDeniedFor`). Set once at creation and re-read on every
   * invocation, since the tool list is rebuilt per Lambda.
   */
  scopeDeniedTools?: string[];
  /**
   * No user MCP servers, connectors or agent delegation on this run, whatever its notebook says: the run-level twin
   * of `ISession.disableUserIntegrations`, set for an MCP-key run and inherited by its children.
   */
  disableUserIntegrations?: boolean;
  /**
   * The `b4m_live_` key that started the run, when one did. Server-derived (`req.apiKeyInfo`);
   * forwarded to ToolContext.apiKeyId so a tool-driven lake write is audited under the key.
   */
  apiKeyId?: string;
  /** Connected app of the exchange key that started the run; absent for every other caller. */
  oauthClientId?: string;
  /**
   * How the request that started the run was authenticated, forwarded to ToolContext.authOrigin and
   * inherited by child and DAG-node runs. Optional only for runs started before the field existed;
   * read it through `executionTurnAuth` (packages/server-utils/src/auth/turnAuth.ts), which fails those closed.
   */
  authOrigin?: AuthOrigin;
  /**
   * The key that started the run lacks the admin scope, so the executor withholds the owner's admin
   * role on the user it reloads (see withholdAdminRole). Inherited by child and DAG-node runs.
   * Absent means not withheld, matching QuestStartBodySchema.adminRoleWithheld.
   */
  adminRoleWithheld?: boolean;
  /**
   * Resolved at creation from the credential and `public_lakes` (requestPublicLakeScope): `all` turns
   * off the follow filter on unscoped lake reach. Inherited by child and DAG-node runs; absent on a
   * web-app run, which keeps the follow filter.
   */
  publicLakeScope?: PublicLakeScope;
  /** IDs of mementos injected into the first-iteration prompt. Written once at iteration 0;
   * read by persistRunAsQuest so all terminal paths (continuation, gate-stop, abort) get the badge. */
  usedMementoIds?: string[];
  /**
   * Memory gates resolved once at execution start and persisted so the read, write, and
   * stop-at-gate paths all observe one verdict via `resolveExecutionMementoGates` (#1525).
   * Absent for per-request opt-outs (`enableMementos === false`) and legacy executions.
   */
  resolvedMementoGates?: { v1: boolean; v2: boolean; v2OptInLookupFailed: boolean };

  // Execution state
  status: AgentExecutionStatus;
  checkpoint?: unknown; // Serialized AgentCheckpoint from @bike4mind/agents
  result?: unknown; // Final AgentResult on completion
  error?: {
    message: string;
    stack?: string;
    /**
     * Typed signal that the failure was a subagent timeout (deadline watchdog
     * fired, not a generic LLM/network failure). Set explicitly on the timeout
     * write path so consumers don't have to substring-match `message`.
     * Optional for forward compatibility with docs written before this
     * field existed; consumers MUST treat `undefined` as "not known to be a
     * timeout", not "definitely not a timeout".
     */
    timedOut?: boolean;
    /**
     * Marks `message` as already phrased for an external caller, so the public
     * projection may publish it verbatim. Absent/false means the message is a raw
     * internal exception and MUST be sanitized before it leaves the process - see
     * `loadAgentExecutionTrace`. Fail-closed by design: a new failure path that
     * forgets this flag gets sanitized, not leaked.
     */
    callerSafe?: boolean;
  };
  /**
   * Coarse classifier for failures that operators / dashboards filter on.
   * `'abandoned'` is set by the scheduled / admin-triggered sweep on stale
   * executions so they can be distinguished from real executor errors.
   * `'insufficient_credits'` is set when the executor refuses to start a run because the payer's balance
   * cannot cover it, or stops one mid-run because it cannot cover the next iteration; the loop scheduler pauses
   * on it. `'credit_cap'` is set when a run stops before an iteration that would cross its `creditCap`.
   * `'spend_cap'` is set when a new account's spend cap stops a run, or the org's per-member cap refuses one
   * (error message `MEMBER_CREDIT_CAP_MESSAGE`; the loop scheduler pauses only on the latter).
   * Schema is untyped at the Mongoose level so future variants can be added
   * without a migration; the TS union is the source of truth.
   */
  /** 'blocked': a desktop loop run that completed but handed its ticket to the user. */
  failureReason?: 'abandoned' | 'insufficient_credits' | 'credit_cap' | 'spend_cap' | 'blocked';

  /**
   * Set when the abandoned-sweep's post-abandonment quest settlement fails for
   * this execution. The execution is already terminal at that point, so
   * `findStaleActiveIds` can never select it again - this is the only way a
   * later tick can find it and retry. Cleared on a successful settle.
   */
  questSettlementFailedAt?: Date;

  // Permission state
  approvedTools: string[];
  deniedTools: string[];
  pendingPermission?: IPendingPermission;

  /**
   * Confidence-gate state. Set when iteration confidence drops below
   * the gate threshold; cleared when the client responds via `gate_response`.
   */
  pendingGate?: IPendingGate;

  /** Every gate this run resolved, oldest first; `pendingGate` moves here on `gate_response`. */
  gateHistory?: IGateRecord[];
  /** Set alongside `pendingGate` only when the pause holds a finished answer. */
  pendingCompletion?: IPendingCompletion;

  /**
   * Confidence-gate telemetry (issue #56 M1.1). Accumulated every iteration the
   * gate evaluates; backs the fire-rate metrics surfaced in the admin tab.
   * Optional at the type level because it is a system-managed accumulator no
   * caller sets at create time - the schema default guarantees it at runtime.
   */
  confidenceTelemetry?: IConfidenceTelemetry;

  /**
   * Consecutive gate-evaluated iterations below the confidence threshold. The gate
   * pauses on a streak, not one weak iteration, and the streak has to outlive the
   * Lambda that started it, so it lives here rather than in executor memory. Advanced
   * by `recordIterationConfidence`, reset by `setPendingGate`. Optional because docs
   * written before it existed lack it; `$inc` treats the missing field as 0.
   */
  lowConfidenceStreak?: number;

  /**
   * Confidence of the most recent gate-evaluated iteration, written with `lowConfidenceStreak` by
   * `recordIterationConfidence`. A final-answer iteration runs no tools and so is never evaluated;
   * this is the score the answer was built on. Absent until the gate first evaluates an iteration.
   */
  lastConfidence?: number;

  /**
   * Admin-only scripted per-iteration gate confidence; semantics are documented on
   * `confidence_overrides` in `AgentExecutionStartRequestSchema` (@bike4mind/common).
   */
  confidenceOverrides?: number[];

  /**
   * Durable plan ledger. Present only on runs that capture a plan; rehydrated each invocation
   * so contributed tool-map guards keep their state across continuation Lambdas.
   */
  optiPlanState?: IOptiPlanState;

  // Billing
  iterationBilling: IIterationBilling[];
  totalCreditsUsed: number;

  // Lambda handoff
  lambdaInvocationCount: number;

  // Subagent tracking
  parentExecutionId?: string;
  childExecutionIds: string[];

  /**
   * When the parent dispatched this child to a separate Lambda invocation (background or
   * sync timeout-coordination), this captures the agent + runtime knobs the dispatched
   * Lambda needs to resolve the agent definition and spawn the same agent.
   */
  subagentConfig?: ISubagentConfig;

  /**
   * Background children are treated as top-level for cap/billing purposes but keep a
   * link back to the parent that spawned them for audit + abort cascade.
   *
   * `parentExecutionId` is left unset for background children so the existing
   * "exclude children from cap" query naturally counts them. This separate field
   * preserves the lineage.
   */
  isBackgroundExecution?: boolean;
  spawnedByExecutionId?: string;

  /**
   * Set on the parent when it dispatched a synchronous child to its own Lambda and
   * ran out of time mid-poll. The continuation Lambda uses this to inject the child's
   * terminal answer into the parent's tool history.
   */
  waitingOnChild?: IWaitingOnChild;

  /**
   * Separate from `lambdaInvocationCount`. Subagent handoffs (awaiting_subagent ->
   * continuing) shouldn't consume the runaway-iteration budget that
   * `lambdaInvocationCount` protects. Defaults to 0 in the schema; optional in the
   * interface so existing creates that don't set it still typecheck.
   */
  subagentHandoffCount?: number;

  // --- DAG decomposition (coordinate_task) ---

  /** Set on a child execution that represents a node in a coordinator-emitted DAG. */
  dagNodeId?: string;

  /** DAG node ids this node waits on (NOT execution ids - decoupled from execution doc id format). */
  blockedBy?: string[];

  /** Set on the coordinator/parent execution: the full decomposition + the tool_use id of the coordinate_task invocation. */
  dagSpec?: IDagSpec;

  /** Set on the parent when it transitions to `awaiting_dag_children`. */
  waitingOnDagChildren?: IWaitingOnDagChildren;

  // Abort
  abortedAt?: Date;

  // Connection tracking (for WebSocket streaming)
  connectionId?: string;

  /**
   * WS connections watching this run via the `subscribe` command. The executor fans frames out to them,
   * but never uses them for decisions (unlike `connectionId`, which drives `hasApprover`).
   */
  viewerConnectionIds?: string[];

  // Timing
  startedAt?: Date;
  completedAt?: Date;
  createdAt: Date;
  updatedAt: Date;
}

// --- Schema ---

const IterationBillingSchema = new mongoose.Schema(
  {
    iteration: { type: Number, required: true },
    inputTokens: { type: Number, required: true },
    outputTokens: { type: Number, required: true },
    cacheReadTokens: { type: Number, default: 0 },
    cacheWriteTokens: { type: Number, default: 0 },
    credits: { type: Number, required: true },
    model: { type: String, required: true },
    timestamp: { type: Date, required: true },
  },
  { _id: false }
);

const GatedToolCallSchema = new mongoose.Schema(
  {
    id: { type: String, required: true },
    name: { type: String, required: true },
    input: { type: mongoose.Schema.Types.Mixed },
  },
  { _id: false, minimize: false }
);

const PendingPermissionSchema = new mongoose.Schema(
  {
    toolName: { type: String, required: true },
    toolInput: { type: mongoose.Schema.Types.Mixed },
    toolCallId: { type: String },
    gatedToolCalls: { type: [GatedToolCallSchema], default: undefined },
    approved: { type: Boolean },
    requestedAt: { type: Date, required: true },
  },
  // A zero-argument tool records `toolInput: {}`; without `minimize: false` that reads back as
  // `undefined` and the permission card renders as if the arguments were unknown.
  { _id: false, minimize: false }
);

const PendingGateSchema = new mongoose.Schema(
  {
    iteration: { type: Number, required: true },
    confidence: { type: Number, required: true },
    reason: { type: String, required: true },
    requestedAt: { type: Date, required: true },
  },
  { _id: false }
);

const GateRecordSchema = new mongoose.Schema(
  {
    iteration: { type: Number, required: true },
    confidence: { type: Number, required: true },
    reason: { type: String, required: true },
    requestedAt: { type: Date, required: true },
    resolution: { type: String, enum: ['resumed', 'rejected'], required: true },
    resolvedAt: { type: Date, required: true },
    resolvedBy: { type: String },
  },
  { _id: false }
);

// `minConfidence` starts at 1 (the max possible) so the first `$min` update
// with an observed confidence always wins. Do NOT default it to 0, or `$min`
// would latch to 0 forever.
const ConfidenceTelemetrySchema = new mongoose.Schema(
  {
    evaluatedCount: { type: Number, default: 0 },
    emittedCount: { type: Number, default: 0 },
    minConfidence: { type: Number, default: 1 },
    confidenceSum: { type: Number, default: 0 },
  },
  { _id: false }
);

const OptiPlanStateSchema = new mongoose.Schema(
  {
    decomposeUsed: { type: Boolean, default: false },
    steps: {
      type: [
        new mongoose.Schema(
          { family: { type: String, required: true }, title: { type: String, required: true } },
          { _id: false }
        ),
      ],
      default: [],
    },
    // Mixed maps (family -> count / digest). Persisted via whole-subdoc $set on change, so Mongoose
    // deep-change tracking on Mixed is not relied upon.
    solved: { type: mongoose.Schema.Types.Mixed, default: {} },
    results: { type: mongoose.Schema.Types.Mixed, default: {} },
  },
  // `minimize: false` so an empty `solved`/`results` (`{}`) still persists and reads back as `{}`,
  // matching the non-optional type -- otherwise Mongoose drops empty objects and the read boundary
  // would return `undefined` for a field the type says is always present.
  { _id: false, minimize: false }
);

const WaitingOnChildSchema = new mongoose.Schema(
  {
    childExecutionId: { type: String, required: true },
    agentName: { type: String, required: true },
    toolUse: {
      id: { type: String, required: true },
      name: { type: String, required: true },
      arguments: { type: String, required: true },
    },
    dispatchedAt: { type: Date, required: true },
  },
  { _id: false }
);

const DagNodeSpecSchema = new mongoose.Schema(
  {
    id: { type: String, required: true },
    description: { type: String, required: true },
    agentType: {
      type: String,
      enum: ['explore', 'plan', 'general-purpose', 'review', 'test'],
      required: true,
    },
    dependsOn: { type: [String], default: [] },
    onFailure: {
      type: String,
      enum: ['cascade', 'isolate'],
      default: 'cascade',
    },
  },
  { _id: false }
);

const DagSpecSchema = new mongoose.Schema(
  {
    tasks: { type: [DagNodeSpecSchema], required: true },
    toolUseId: { type: String, required: true },
  },
  { _id: false }
);

const WaitingOnDagChildrenSchema = new mongoose.Schema(
  {
    pendingNodeIds: { type: [String], required: true },
    toolUseId: { type: String, required: true },
    dispatchedAt: { type: Date, required: true },
  },
  { _id: false }
);

const SubagentConfigSchema = new mongoose.Schema(
  {
    agentName: { type: String, required: true },
    thoroughness: { type: String, enum: ['quick', 'medium', 'very_thorough'], required: true },
    maxIterations: { type: Number, required: true },
    variables: { type: mongoose.Schema.Types.Mixed },
    attachedFiles: {
      type: [
        {
          fabFileId: { type: String, required: true },
          filename: { type: String, required: true },
          mimeType: { type: String },
          _id: false,
        },
      ],
      default: undefined,
    },
  },
  { _id: false }
);

const AgentExecutionSchema = new mongoose.Schema(
  {
    userId: { type: String, required: true },
    organizationId: { type: String },
    sessionId: { type: String, required: true },
    questId: { type: String, required: true },
    linkedQuestId: { type: String },
    query: { type: String, required: true },
    model: { type: String, required: true },

    // Forwarded knowledge / file context
    messageFileIds: { type: [String], default: undefined },
    sessionFabFileIds: { type: [String], default: undefined },

    // LLM runtime knobs
    temperature: { type: Number },
    maxTokens: { type: Number },
    thinking: {
      type: new mongoose.Schema(
        {
          enabled: { type: Boolean, required: true },
          budget_tokens: { type: Number },
        },
        { _id: false }
      ),
      required: false,
    },

    // User's selected image-generation config. Explicit
    // typed sub-schema (not Mixed) covering every field the image_generation /
    // edit_image tools read, so persistence is auditable and nothing leaks an
    // un-cloneable value. All optional - a config may carry only a model.
    imageConfig: {
      type: new mongoose.Schema(
        {
          model: { type: String },
          editModel: { type: String },
          n: { type: Number },
          quality: { type: String },
          size: { type: String },
          style: { type: String },
          response_format: { type: String },
          width: { type: Number },
          height: { type: Number },
          aspect_ratio: { type: String },
          output_format: { type: String },
          background: { type: String },
          prompt_upsampling: { type: Boolean },
          seed: { type: Number },
          safety_tolerance: { type: Number },
        },
        { _id: false }
      ),
      required: false,
    },

    // User's selected audio-generation config. Explicit typed sub-schema (not
    // Mixed) covering every field the audio_generation tool reads, mirroring
    // imageConfig above. All optional - a config may carry only a provider.
    audioConfig: {
      type: new mongoose.Schema(
        {
          ttsProvider: { type: String },
          voice: { type: String },
          format: { type: String },
          languageCode: { type: String },
          durationSeconds: { type: Number },
          promptInfluence: { type: Number },
        },
        { _id: false }
      ),
      required: false,
    },

    // Feature-parity flags
    enableMementos: { type: Boolean },
    enableLattice: { type: Boolean },
    loopId: { type: String },
    loopSpendId: { type: String },
    creditCap: { type: Number },
    liveCreditsUsed: { type: Number },
    workItemId: { type: String },
    ticketPriority: { type: String, enum: WORK_ITEM_PRIORITIES },
    escalated: { type: Boolean },
    loopRunKind: { type: String, enum: ['triage'] },
    loopStage: { type: String },
    loopAttempt: { type: Number },
    loopOutcome: { type: String, enum: LOOP_RUN_OUTCOMES },
    loopReflection: {
      type: new mongoose.Schema(
        {
          reflection: { type: String, required: true },
          nextIntendedAction: { type: String, required: true },
          credits: { type: Number, required: true },
          createdAt: { type: Date, required: true },
        },
        { _id: false }
      ),
      default: undefined,
    },
    toolsUnavailable: { type: [String], default: undefined },
    toolsErrored: { type: [String], default: undefined },
    triageWorkItemIds: { type: [String], default: undefined },
    loopTicketCreates: { type: Number },
    loopDirectiveCreates: { type: Number },
    runner: { type: String, enum: ['desktop'] },
    runnerLeaseUntil: { type: Date },
    runnerDurationMs: { type: Number },
    enableArtifacts: { type: Boolean },
    publicLakeScope: { type: String, enum: PUBLIC_LAKE_SCOPES },
    // `default: undefined` so an absent field stays absent (a bare [String] would
    // materialize [] on every doc, indistinguishable from "profile denies nothing").
    profileDeniedTools: { type: [String], default: undefined },
    profileIsPinned: { type: Boolean },
    confidenceGate: {
      type: new mongoose.Schema(
        {
          threshold: { type: Number, required: true, min: 0, max: 1 },
          mode: { type: String, enum: CONFIDENCE_GATE_MODES, required: true },
          selfReport: { type: Boolean, required: true },
        },
        { _id: false }
      ),
      default: undefined,
    },
    resolvedEnabledTools: { type: [String], default: undefined },
    scopeDeniedTools: { type: [String], default: undefined },
    disableUserIntegrations: { type: Boolean },
    apiKeyId: { type: String },
    oauthClientId: { type: String },
    authOrigin: { type: String, enum: AuthOriginSchema.options },
    adminRoleWithheld: { type: Boolean },
    usedMementoIds: [{ type: String }],
    // Memory gates resolved once at execution start and persisted so read/write/
    // stop-at-gate all agree even if the underlying flags flip mid-run. Typed
    // sub-schema (not Mixed) so the three booleans are enforced at the DB layer.
    resolvedMementoGates: {
      type: new mongoose.Schema(
        {
          v1: { type: Boolean, required: true },
          v2: { type: Boolean, required: true },
          v2OptInLookupFailed: { type: Boolean, required: true },
        },
        { _id: false }
      ),
      required: false,
    },

    // Execution state
    status: {
      type: String,
      enum: AGENT_EXECUTION_STATUSES,
      required: true,
      default: 'pending',
    },
    checkpoint: { type: mongoose.Schema.Types.Mixed },
    result: { type: mongoose.Schema.Types.Mixed },
    error: {
      type: {
        message: { type: String, required: true },
        stack: { type: String },
        timedOut: { type: Boolean },
        callerSafe: { type: Boolean },
      },
      required: false,
    },
    failureReason: { type: String },
    questSettlementFailedAt: { type: Date },

    // Permission state
    approvedTools: { type: [String], default: [] },
    deniedTools: { type: [String], default: [] },
    pendingPermission: { type: PendingPermissionSchema, required: false },

    // Confidence-gate state
    pendingGate: { type: PendingGateSchema, required: false },
    gateHistory: { type: [GateRecordSchema], default: undefined },
    pendingCompletion: { type: mongoose.Schema.Types.Mixed, required: false },

    // Confidence-gate telemetry (#56 M1.1). `default: () => ({})` instantiates
    // the subdoc so its field defaults (evaluatedCount 0, minConfidence 1, ...)
    // apply to every new execution.
    confidenceTelemetry: { type: ConfidenceTelemetrySchema, default: () => ({}) },
    lowConfidenceStreak: { type: Number, default: 0 },
    lastConfidence: { type: Number },
    // `default: undefined` so a normal run carries no field rather than an empty script.
    confidenceOverrides: { type: [Number], default: undefined },
    // Opti-only; no default so non-opti executions don't carry an empty ledger.
    optiPlanState: { type: OptiPlanStateSchema, required: false },

    // Billing
    iterationBilling: { type: [IterationBillingSchema], default: [] },
    totalCreditsUsed: { type: Number, default: 0 },

    // Lambda handoff
    lambdaInvocationCount: { type: Number, default: 1 },

    // Subagent tracking
    parentExecutionId: { type: mongoose.Schema.Types.ObjectId },
    childExecutionIds: { type: [mongoose.Schema.Types.ObjectId], default: [] },
    subagentConfig: { type: SubagentConfigSchema, required: false },
    isBackgroundExecution: { type: Boolean },
    spawnedByExecutionId: { type: mongoose.Schema.Types.ObjectId },
    waitingOnChild: { type: WaitingOnChildSchema, required: false },
    subagentHandoffCount: { type: Number, default: 0 },

    // DAG decomposition (coordinate_task)
    dagNodeId: { type: String },
    blockedBy: { type: [String], default: undefined }, // undefined -> not a DAG child; [] -> root node
    dagSpec: { type: DagSpecSchema, required: false },
    waitingOnDagChildren: { type: WaitingOnDagChildrenSchema, required: false },

    // Abort
    abortedAt: { type: Date },

    // Connection tracking
    connectionId: { type: String },
    viewerConnectionIds: { type: [String], default: undefined },

    // Timing
    startedAt: { type: Date },
    completedAt: { type: Date },
  },
  {
    timestamps: true,
    // `minimize: false` because `checkpoint` and `result` are opaque LLM wire payloads read back
    // verbatim and replayed to a provider. Mongoose's default `minimize` strips empty objects on
    // `toObject()`/`toJSON()` (the read side - the stored document is fine), so a checkpointed
    // `tool_use` block for a zero-argument tool (`input: {}`) came back with no `input` at all and
    // Anthropic rejected the resumed request with
    // "messages.N.content.0.tool_use.input: Field required". An empty object is meaningful here,
    // never noise. Same reasoning as `OptiPlanStateSchema` above.
    minimize: false,
    toJSON: { virtuals: true },
    toObject: { virtuals: true },
  }
);

// Checkpoints, in-flight steps and results never store turn-scoped tool output.
applyAgentExecutionToolRetention(AgentExecutionSchema);

// --- Indexes ---

AgentExecutionSchema.index({ userId: 1, createdAt: -1 }); // List user's executions
AgentExecutionSchema.index({ sessionId: 1, status: 1 }); // Find active execution in session
AgentExecutionSchema.index({ questId: 1 }); // Lookup by quest
AgentExecutionSchema.index({ status: 1, createdAt: 1 }); // Find pending/running
AgentExecutionSchema.index({ status: 1, updatedAt: 1 }); // listStuck + findStaleActiveIds (abandoned-sweep)
// findFailedQuestSettlementIds (abandoned-sweep retry pass). Sparse: only executions whose
// settlement failed carry this field, so a dense index would mostly index nulls.
AgentExecutionSchema.index({ questSettlementFailedAt: 1 }, { sparse: true });
// Subagent lookup + child-snapshot replay. `findChildExecutions` does
// `.find({ parentExecutionId }).sort({ createdAt: 1 })`; the compound index lets
// MongoDB serve the sort from the index instead of an in-memory sort on every
// reconnect / "Show reasoning" open. The `parentExecutionId` prefix still covers
// plain subagent lookups, so no separate single-field index is needed.
AgentExecutionSchema.index({ parentExecutionId: 1, createdAt: 1 });
// countActiveByUserId - covers both the "no parent" and "background top-level" branches
AgentExecutionSchema.index({ userId: 1, status: 1, parentExecutionId: 1, isBackgroundExecution: 1 });
AgentExecutionSchema.index({ spawnedByExecutionId: 1, status: 1 }); // Abort cascade to background children
AgentExecutionSchema.index({ parentExecutionId: 1, dagNodeId: 1 }); // Sibling lookup during DAG completion handler
AgentExecutionSchema.index({ runnerLeaseUntil: 1 }, { sparse: true }); // listExpiredRunnerRuns
// countLoopRunsByPriority (the loop p2 daily cap)
AgentExecutionSchema.index(
  { loopId: 1, ticketPriority: 1, createdAt: 1 },
  { partialFilterExpression: { ticketPriority: { $exists: true } } }
);
// The loop stats read of a loop's runs in a window (listLoopRunsSince), triage and goal runs included.
AgentExecutionSchema.index({ loopId: 1, createdAt: 1 }, { partialFilterExpression: { loopId: { $exists: true } } });
// The loop budget sums' background-child branch (sumCreditsByLoop, sumLoopCreditsForUser).
AgentExecutionSchema.index(
  { loopSpendId: 1, createdAt: 1 },
  { partialFilterExpression: { loopSpendId: { $exists: true } } }
);
AgentExecutionSchema.index({ createdAt: 1 }, { expireAfterSeconds: 7776000 }); // 90-day TTL - preserves billing/audit data
// Per-app run outcome counts. Partial, so it holds only exchange-key runs.
// Pre-built by 20261115120000_ensure-side-app-attribution-indexes.
AgentExecutionSchema.index(
  { oauthClientId: 1, createdAt: -1 },
  { name: 'oauthClient_createdAt', partialFilterExpression: { oauthClientId: { $exists: true } } }
);

// --- List filters & summary projection (history viewer) ---

const LOOP_TOOL_FAILURES_MAX = 20;
/** Runs the loop stats read per loop and window; a bigger loop's figures come from a prefix. */
const LOOP_STATS_RUNS = 5000;

/** The fields of a loop run the loop stats read. */
export type LoopStatsRun = Pick<
  IAgentExecution,
  | 'id'
  | 'createdAt'
  | 'completedAt'
  | 'status'
  | 'model'
  | 'totalCreditsUsed'
  | 'loopStage'
  | 'loopAttempt'
  | 'loopOutcome'
  | 'toolsUnavailable'
  | 'toolsErrored'
  | 'workItemId'
  | 'loopRunKind'
>;

export interface ExecutionListFilters {
  statuses?: AgentExecutionStatus[];
  models?: string[];
  minCredits?: number;
  maxCredits?: number;
  fromDate?: Date;
  toDate?: Date;
}

export interface ExecutionListPaging {
  limit: number;
  /** Opaque keyset cursor from the previous page's `nextCursor` - encodes both
   * `createdAt` and `_id` so a same-millisecond boundary doesn't drop rows.
   * Format produced by this repo: `<isoCreatedAt>_<objectId>`. */
  before?: string;
}

/**
 * Lean summary projection used by the execution history list. Excludes the
 * checkpoint, full iteration trace, and per-iteration billing array - those
 * are loaded on demand when a row is expanded.
 */
export interface AgentExecutionListItem {
  id: string;
  userId: string;
  organizationId?: string;
  sessionId: string;
  questId: string;
  query: string;
  model: string;
  status: AgentExecutionStatus;
  totalCreditsUsed: number;
  lambdaInvocationCount: number;
  isBackgroundExecution?: boolean;
  spawnedByExecutionId?: string;
  parentExecutionId?: string;
  startedAt?: Date;
  completedAt?: Date;
  createdAt: Date;
  updatedAt: Date;
  abortedAt?: Date;
  totalIterations?: number;
  errorMessage?: string;
  /** Confidence-gate telemetry (#56 M1.1); omitted when the gate never evaluated. */
  confidenceTelemetry?: ConfidenceTelemetrySummary;
}

/**
 * Wire-format variant of {@link AgentExecutionListItem} - `Date` fields become
 * ISO strings after JSON serialization. Client code consumes this type so a
 * future projection change is a type error on both sides instead of silent
 * drift.
 */
export type SerializedAgentExecutionListItem = {
  [K in keyof AgentExecutionListItem]: AgentExecutionListItem[K] extends Date
    ? string
    : AgentExecutionListItem[K] extends Date | undefined
      ? string | undefined
      : AgentExecutionListItem[K];
};

/** Projection shared by every list-style query - keeps wire shape consistent
 *  and avoids loading the large checkpoint / billing fields. */
const EXECUTION_LIST_PROJECTION = {
  userId: 1,
  organizationId: 1,
  sessionId: 1,
  questId: 1,
  query: 1,
  model: 1,
  status: 1,
  totalCreditsUsed: 1,
  lambdaInvocationCount: 1,
  isBackgroundExecution: 1,
  spawnedByExecutionId: 1,
  parentExecutionId: 1,
  startedAt: 1,
  completedAt: 1,
  createdAt: 1,
  updatedAt: 1,
  abortedAt: 1,
  'result.totalIterations': 1,
  'error.message': 1,
  confidenceTelemetry: 1,
} as const;

type ExecutionListLeanDoc = {
  _id: mongoose.Types.ObjectId;
  userId: string;
  organizationId?: string;
  sessionId: string;
  questId: string;
  query: string;
  model: string;
  status: AgentExecutionStatus;
  totalCreditsUsed: number;
  lambdaInvocationCount: number;
  isBackgroundExecution?: boolean;
  spawnedByExecutionId?: mongoose.Types.ObjectId;
  parentExecutionId?: mongoose.Types.ObjectId;
  startedAt?: Date;
  completedAt?: Date;
  createdAt: Date;
  updatedAt: Date;
  abortedAt?: Date;
  result?: { totalIterations?: number };
  error?: { message: string };
  confidenceTelemetry?: IConfidenceTelemetry;
};

/**
 * Derive the read-facing telemetry summary. Returns `undefined` when the gate
 * never evaluated (evaluatedCount 0), so the UI can render a clean "no signal"
 * rather than a misleading `min 1.00 / avg NaN`.
 */
function toConfidenceSummary(telemetry: IConfidenceTelemetry | undefined): ConfidenceTelemetrySummary | undefined {
  if (!telemetry || telemetry.evaluatedCount <= 0) return undefined;
  return {
    evaluatedCount: telemetry.evaluatedCount,
    emittedCount: telemetry.emittedCount,
    minConfidence: telemetry.minConfidence,
    avgConfidence: telemetry.confidenceSum / telemetry.evaluatedCount,
  };
}

function toListItem(doc: ExecutionListLeanDoc): AgentExecutionListItem {
  return {
    id: doc._id.toString(),
    userId: doc.userId,
    organizationId: doc.organizationId,
    sessionId: doc.sessionId,
    questId: doc.questId,
    query: doc.query,
    model: doc.model,
    status: doc.status,
    totalCreditsUsed: doc.totalCreditsUsed,
    lambdaInvocationCount: doc.lambdaInvocationCount,
    isBackgroundExecution: doc.isBackgroundExecution,
    spawnedByExecutionId: doc.spawnedByExecutionId?.toString(),
    parentExecutionId: doc.parentExecutionId?.toString(),
    startedAt: doc.startedAt,
    completedAt: doc.completedAt,
    createdAt: doc.createdAt,
    updatedAt: doc.updatedAt,
    abortedAt: doc.abortedAt,
    totalIterations: doc.result?.totalIterations,
    errorMessage: doc.error?.message,
    confidenceTelemetry: toConfidenceSummary(doc.confidenceTelemetry),
  };
}

/** Encoded keyset cursor: `<isoCreatedAt>_<objectId>`. */
const CURSOR_REGEX = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z)_([a-f0-9]{24})$/i;

function encodeCursor(createdAt: Date, id: mongoose.Types.ObjectId | string): string {
  return `${createdAt.toISOString()}_${id.toString()}`;
}

export function parseExecutionListCursor(cursor: string): { createdAt: Date; id: string } | null {
  const m = CURSOR_REGEX.exec(cursor);
  if (!m) return null;
  const createdAt = new Date(m[1]);
  if (Number.isNaN(createdAt.getTime())) return null;
  return { createdAt, id: m[2] };
}

// --- Repository ---

const MAX_VIEWER_CONNECTIONS = 10;

/**
 * A loop run paused at the confidence gate is parked by the loop scheduler and waits on its owner,
 * possibly for days, so the stale sweeps must not abort it (see `reconcileLoop` in `loopScheduler.ts`).
 * A desktop loop run is ended by its lease instead (`releaseExpiredRunnerLeases`), which also reopens its ticket.
 */
const LOOP_PARKED: mongoose.QueryFilter<IAgentExecution> = {
  status: 'paused',
  loopId: { $exists: true },
  pendingGate: { $exists: true },
};
const NOT_LOOP_PARKED: mongoose.QueryFilter<IAgentExecution> = { $nor: [LOOP_PARKED, { runner: 'desktop' }] };

/** LOOP_PARKED as an aggregation expression; the two must stay in sync. A missing field sorts below null. */
const IS_LOOP_PARKED = {
  $and: [{ $eq: ['$status', 'paused'] }, { $gt: ['$loopId', null] }, { $gt: ['$pendingGate', null] }],
};

/** Created since `since`, or with `inFlight` true also any run still spending (each branch has its own index). */
const sinceOrInFlight = (since: Date, inFlight: boolean | 'since') =>
  inFlight === true
    ? {
        $or: [
          { createdAt: { $gte: since } },
          { status: { $in: [...ACTIVE_AGENT_EXECUTION_STATUSES] }, $nor: [LOOP_PARKED] },
        ],
      }
    : { createdAt: { $gte: since } };

const IS_ACTIVE = { $in: ['$status', [...ACTIVE_AGENT_EXECUTION_STATUSES]] };

/**
 * A run's credits, or its `creditCap` while it is still in flight and that is higher (a budget reservation).
 * A parked run spends nothing until its owner answers, so it counts at what it spent.
 */
const RESERVED_CREDITS = {
  $cond: [
    { $and: [IS_ACTIVE, { $not: [IS_LOOP_PARKED] }] },
    { $max: ['$totalCreditsUsed', '$liveCreditsUsed', '$creditCap'] },
    '$totalCreditsUsed',
  ],
};

/** A run's credits including what it has spent but not yet been billed for (`liveCreditsUsed`). */
const LIVE_CREDITS = {
  $cond: [IS_ACTIVE, { $max: ['$totalCreditsUsed', '$liveCreditsUsed'] }, '$totalCreditsUsed'],
};

const activeRunnerRun = (id: string, userId: string): mongoose.QueryFilter<IAgentExecution> => ({
  _id: id,
  userId,
  runner: 'desktop',
  status: { $in: ACTIVE_AGENT_EXECUTION_STATUSES },
});

class AgentExecutionRepository extends BaseRepository<IAgentExecution> {
  constructor(private agentExecutionModel: mongoose.Model<IAgentExecution>) {
    super(agentExecutionModel);
    this.model = agentExecutionModel;
  }

  async findById(id: string): Promise<IAgentExecution | null> {
    const result = await this.model.findById(id);
    return result?.toObject() ?? null;
  }

  /** A run's `totalCreditsUsed` alone, without loading the document. */
  async findCreditsUsed(id: string): Promise<{ totalCreditsUsed: number } | null> {
    const doc = await this.model.findById(id).select('totalCreditsUsed').lean<{ totalCreditsUsed?: number }>();
    return doc ? { totalCreditsUsed: doc.totalCreditsUsed ?? 0 } : null;
  }

  async findByQuestId(questId: string): Promise<IAgentExecution | null> {
    const result = await this.model.findOne({ questId });
    return result?.toObject() ?? null;
  }

  async findActiveBySessionId(sessionId: string): Promise<IAgentExecution | null> {
    const result = await this.model.findOne({
      sessionId,
      status: { $in: ACTIVE_AGENT_EXECUTION_STATUSES },
    });
    return result?.toObject() ?? null;
  }

  /** The model of the user's most recent run in a session, to continue that conversation on. */
  async findLatestModelBySessionId(sessionId: string, userId: string): Promise<string | null> {
    const latest = await this.model
      .findOne({ sessionId, userId })
      .sort({ createdAt: -1 })
      .select('model')
      .lean<{ model?: string }>();
    return latest?.model ?? null;
  }

  async findChildExecutions(parentExecutionId: string): Promise<IAgentExecution[]> {
    const results = await this.model.find({ parentExecutionId }).sort({ createdAt: 1 });
    return results.map(doc => doc.toObject());
  }

  /**
   * All executions in a session, projected to just the billing fields, for the
   * per-session usage-detail view. Uses the {sessionId, status} index; oldest
   * first so the trace reads top to bottom.
   *
   * Pass organizationId to scope to executions billed to that org - a session's
   * executions can span multiple owners (billing owner is resolved per-request,
   * not pinned to the session), so a non-admin caller must scope to their org
   * or they would see another owner's executions in the same session.
   */
  async findBillingBySessionId(
    sessionId: string,
    organizationId?: string
  ): Promise<
    Array<Pick<IAgentExecution, 'id' | 'status' | 'parentExecutionId' | 'totalCreditsUsed' | 'iterationBilling'>>
  > {
    const results = await this.model
      .find(organizationId ? { sessionId, organizationId } : { sessionId })
      .select('status parentExecutionId totalCreditsUsed iterationBilling')
      .sort({ createdAt: 1 });
    return results.map(doc => doc.toObject());
  }

  /**
   * Credits per loop over its top-level runs, keyed by loop id. Sync children roll up into their parent;
   * background children count through their `loopSpendId`. `sessionIds` are the loops' notebooks:
   * they narrow the scan to the {sessionId, status} index, while `loopId` leaves out any chat a user starts
   * by hand in a loop's notebook. With `since`, only runs created since then count, so a finished run that crossed
   * midnight counts toward the day it started. `reserveInFlight` as in `sumLoopCreditsForUser`: a loop's
   * desktop runs run in parallel with each other and with its cloud run. 'since' reserves only runs created since then.
   */
  async sumCreditsByLoop(
    loopIds: string[],
    sessionIds: string[],
    since?: Date,
    reserveInFlight: boolean | 'since' = false
  ): Promise<Record<string, number>> {
    if (loopIds.length === 0) return {};
    const rows = await this.model.aggregate<{ _id: string; credits: number }>([
      {
        $match: {
          sessionId: { $in: sessionIds },
          $and: [
            {
              $or: [{ loopId: { $in: loopIds }, parentExecutionId: null }, { loopSpendId: { $in: loopIds } }],
            },
            ...(since ? [sinceOrInFlight(since, reserveInFlight)] : []),
          ],
        },
      },
      {
        $group: {
          _id: { $ifNull: ['$loopId', '$loopSpendId'] },
          credits: { $sum: reserveInFlight ? RESERVED_CREDITS : '$totalCreditsUsed' },
        },
      },
    ]);
    return Object.fromEntries(rows.map(row => [row._id, row.credits]));
  }

  /**
   * Credits over all of a user's top-level loop runs, and the background children they spawned, created since `since`. Served by the
   * { userId, createdAt } index. `reserveInFlight` counts a run still in flight at its `creditCap` when
   * that is higher, so parallel capped runs cannot each be admitted against the same remaining budget, and
   * counts one started before `since` too, so a run still spending across midnight is never outside both days.
   */
  async sumLoopCreditsForUser(
    userId: string,
    since: Date,
    reserveInFlight: boolean | 'since' = false
  ): Promise<number> {
    const credits = reserveInFlight ? RESERVED_CREDITS : '$totalCreditsUsed';
    const [row] = await this.model.aggregate<{ credits: number }>([
      {
        $match: {
          userId,
          $and: [
            { $or: [{ loopId: { $exists: true }, parentExecutionId: null }, { loopSpendId: { $exists: true } }] },
            sinceOrInFlight(since, reserveInFlight),
          ],
        },
      },
      { $group: { _id: null, credits: { $sum: credits } } },
    ]);
    return row?.credits ?? 0;
  }

  /** A loop's top-level ticket runs of `priority` since `since`, cloud and desktop, finished or not. */
  async countLoopRunsByPriority(loopId: string, priority: WorkItemPriority, since: Date): Promise<number> {
    return this.model.countDocuments({
      loopId,
      ticketPriority: priority,
      createdAt: { $gte: since },
      parentExecutionId: null,
    });
  }

  /** Adds `count` to a run's `loopTicketCreates` unless that would take it past `max`; false when it would. */
  async reserveLoopTicketCreates(id: string, count: number, max: number): Promise<boolean> {
    const result = await this.model.updateOne(
      { _id: id, $or: [{ loopTicketCreates: { $exists: false } }, { loopTicketCreates: { $lte: max - count } }] },
      { $inc: { loopTicketCreates: count } },
      { runValidators: true }
    );
    return result.matchedCount > 0;
  }

  /** Gives back slots reserveLoopTicketCreates took for tickets that were not created. */
  async releaseLoopTicketCreates(id: string, count: number): Promise<void> {
    await this.model.updateOne(
      { _id: id, loopTicketCreates: { $gte: count } },
      { $inc: { loopTicketCreates: -count } },
      { runValidators: true }
    );
  }

  /** Takes one of a run's `max` directive slots; false when none is left. */
  async reserveLoopDirectiveSlot(id: string, max: number): Promise<boolean> {
    const result = await this.model.updateOne(
      { _id: id, $or: [{ loopDirectiveCreates: { $exists: false } }, { loopDirectiveCreates: { $lt: max } }] },
      { $inc: { loopDirectiveCreates: 1 } },
      { runValidators: true }
    );
    return result.matchedCount > 0;
  }

  /** Gives back a slot reserveLoopDirectiveSlot took for a directive that was not created. */
  async releaseLoopDirectiveSlot(id: string): Promise<void> {
    await this.model.updateOne(
      { _id: id, loopDirectiveCreates: { $gte: 1 } },
      { $inc: { loopDirectiveCreates: -1 } },
      { runValidators: true }
    );
  }

  async setLoopOutcome(id: string, loopOutcome: LoopRunOutcome): Promise<void> {
    await this.model.updateOne({ _id: id }, { $set: { loopOutcome } }, { runValidators: true });
  }

  /** Stores a run's reflection and adds what the reflection call cost to the run's credits, in one write. */
  async setLoopReflection(id: string, loopReflection: ILoopRunReflection): Promise<void> {
    const credits = Number.isFinite(loopReflection.credits) && loopReflection.credits > 0 ? loopReflection.credits : 0;
    await this.model.updateOne(
      { _id: id },
      { $set: { loopReflection: { ...loopReflection, credits } }, $inc: { totalCreditsUsed: credits } },
      { runValidators: true }
    );
  }

  /**
   * The newest reflections shown to a loop's next run: with `workItemId`, that ticket's runs in any stage;
   * without, the loop's goal runs (no ticket, not triage). `sessionId` narrows the scan like `listRecentForLoop`.
   */
  async listLoopReflections(
    loopId: string,
    sessionId: string,
    workItemId: string | null,
    limit: number
  ): Promise<LoopReflectionEntry[]> {
    const docs = await this.model
      .find({
        sessionId,
        loopId,
        parentExecutionId: null,
        loopReflection: { $exists: true },
        ...(workItemId ? { workItemId } : { workItemId: null, loopRunKind: null }),
      })
      .sort({ createdAt: -1 })
      .limit(limit)
      .select({ loopReflection: 1, loopStage: 1 });
    return docs.flatMap(doc =>
      doc.loopReflection
        ? [
            {
              reflection: doc.loopReflection.reflection,
              nextIntendedAction: doc.loopReflection.nextIntendedAction,
              createdAt: doc.loopReflection.createdAt,
              ...(workItemId && doc.loopStage && { stage: doc.loopStage }),
            },
          ]
        : []
    );
  }

  /** Merges tool names into the run's failure lists, each deduped and kept to its first 20. */
  async addLoopToolFailures(id: string, failures: { unavailable: string[]; errored: string[] }): Promise<void> {
    const merged = (field: string, names: string[]) => ({
      $slice: [{ $setUnion: [{ $ifNull: ['$' + field, []] }, { $literal: names }] }, LOOP_TOOL_FAILURES_MAX],
    });
    const set = {
      ...(failures.unavailable.length > 0 && { toolsUnavailable: merged('toolsUnavailable', failures.unavailable) }),
      ...(failures.errored.length > 0 && { toolsErrored: merged('toolsErrored', failures.errored) }),
    };
    if (Object.keys(set).length > 0)
      await this.model.updateOne({ _id: id }, [{ $set: set }], { runValidators: true, updatePipeline: true });
  }

  /** A loop's top-level runs since `since`, newest first, capped (`truncated`): a cut drops the oldest. */
  async listLoopRunsSince(loopId: string, since: Date): Promise<{ runs: LoopStatsRun[]; truncated: boolean }> {
    const docs = await this.model
      .find({ loopId, createdAt: { $gte: since }, parentExecutionId: null })
      .sort({ createdAt: -1 })
      .limit(LOOP_STATS_RUNS)
      .select(
        'createdAt completedAt status model totalCreditsUsed loopStage loopAttempt loopOutcome toolsUnavailable toolsErrored workItemId loopRunKind'
      );
    return { runs: docs.map(doc => doc.toJSON() as LoopStatsRun), truncated: docs.length === LOOP_STATS_RUNS };
  }

  /** A loop's newest top-level runs; `sessionId` (its notebook) narrows the scan like `sumCreditsByLoop`. */
  async listRecentForLoop(
    loopId: string,
    sessionId: string,
    limit: number
  ): Promise<
    Pick<IAgentExecution, 'id' | 'status' | 'failureReason' | 'createdAt' | 'completedAt' | 'totalCreditsUsed'>[]
  > {
    const results = await this.model
      .find({ sessionId, loopId, parentExecutionId: null })
      .sort({ createdAt: -1 })
      .limit(limit)
      .select({ status: 1, failureReason: 1, createdAt: 1, completedAt: 1, totalCreditsUsed: 1 });
    return results.map(doc => ({
      id: doc.id,
      status: doc.status,
      failureReason: doc.failureReason,
      createdAt: doc.createdAt,
      completedAt: doc.completedAt,
      totalCreditsUsed: doc.totalCreditsUsed,
    }));
  }

  /** Credits spent so far by the background children a run spawned, finished or not (a running one by `liveCreditsUsed`). */
  async sumBackgroundChildCredits(spawnedByExecutionId: string): Promise<number> {
    const [row] = await this.model.aggregate<{ credits: number }>([
      {
        $match: {
          spawnedByExecutionId: new mongoose.Types.ObjectId(spawnedByExecutionId),
          isBackgroundExecution: true,
        },
      },
      { $group: { _id: null, credits: { $sum: LIVE_CREDITS } } },
    ]);
    return row?.credits ?? 0;
  }

  /** `$max`, so writes that land out of order never lower the figure. */
  async recordLiveCredits(id: string, credits: number): Promise<void> {
    if (!Number.isFinite(credits) || credits <= 0) return;
    await this.model.updateOne({ _id: id }, { $max: { liveCreditsUsed: credits } }, { runValidators: true });
  }

  /**
   * Find background children spawned by a parent execution. Used by the abort cascade
   * to propagate aborts from the parent to its background children. Returns only
   * children that are still in an active status.
   */
  async findBackgroundChildrenOf(spawnedByExecutionId: string): Promise<IAgentExecution[]> {
    const results = await this.model.find({
      spawnedByExecutionId,
      isBackgroundExecution: true,
      status: { $in: ACTIVE_AGENT_EXECUTION_STATUSES },
    });
    return results.map(doc => doc.toObject());
  }

  /**
   * Count active executions owned by a user. Counts:
   *  - Top-level executions (no `parentExecutionId`)
   *  - Background children (`isBackgroundExecution: true`) - they outlive their parent
   *    and bill independently, so they consume a cap slot.
   *
   * Synchronous in-process subagents (have `parentExecutionId` and no
   * `isBackgroundExecution`) are excluded since they're a transient side effect of an
   * already-counted parent. Desktop loop runs use no executor and have their own cap
   * (`countActiveDesktopByUserId`). A loop run parked at the confidence gate holds no executor while it
   * waits on its owner, possibly for days, so it does not take a slot (`LOOP_PARKED`); resuming it clears the gate.
   */
  async countActiveByUserId(userId: string): Promise<number> {
    return this.model.countDocuments({
      userId,
      status: { $in: ACTIVE_AGENT_EXECUTION_STATUSES },
      runner: { $exists: false },
      $or: [{ parentExecutionId: { $exists: false } }, { isBackgroundExecution: true }],
      $nor: [LOOP_PARKED],
    });
  }

  async countActiveDesktopByUserId(userId: string): Promise<number> {
    return this.model.countDocuments({ userId, runner: 'desktop', status: { $in: ACTIVE_AGENT_EXECUTION_STATUSES } });
  }

  /** Creates a desktop loop run under a pre-generated id, so its ticket can be claimed under that id first. */
  async createRunnerRun(
    id: string,
    fields: Omit<IAgentExecution, 'id' | 'createdAt' | 'updatedAt' | 'runner'>
  ): Promise<IAgentExecution> {
    return (await this.model.create({ ...fields, _id: id, runner: 'desktop' })).toObject();
  }

  /** The owner's desktop run, in any status; null for another user's, a cloud run, or a malformed id. */
  async findRunnerRun(id: string, userId: string): Promise<IAgentExecution | null> {
    if (!mongoose.isObjectIdOrHexString(id)) return null;
    return (await this.model.findOne({ _id: id, userId, runner: 'desktop' }))?.toObject() ?? null;
  }

  /** Extends a live desktop run's lease to `until`; null when the run is not active or its lease already lapsed. */
  async renewRunnerLease(id: string, userId: string, now: Date, until: Date): Promise<IAgentExecution | null> {
    const doc = await this.model.findOneAndUpdate(
      { ...activeRunnerRun(id, userId), runnerLeaseUntil: { $gte: now } },
      { $set: { runnerLeaseUntil: until } },
      { returnDocument: 'after', runValidators: true }
    );
    return doc?.toObject() ?? null;
  }

  /**
   * Appends a desktop run's progress steps (the last 500 kept) and renews its lease, conditional on
   * `checkpoint.seq` (bumped by every append) still being `expected.seq`, so two concurrent posts never
   * interleave. False when the run is gone, its lease lapsed, or another post won.
   */
  async appendRunnerSteps(
    id: string,
    userId: string,
    now: Date,
    expected: { seq: number },
    next: { steps: unknown[]; iteration: number; pendingText: string; leaseUntil: Date }
  ): Promise<boolean> {
    const result = await this.model.updateOne(
      {
        ...activeRunnerRun(id, userId),
        runnerLeaseUntil: { $gte: now },
        'checkpoint.seq': expected.seq,
      },
      {
        $inc: { 'checkpoint.seq': 1 },
        $push: { 'checkpoint.steps': { $each: next.steps, $slice: -500 } },
        $set: {
          'checkpoint.iteration': next.iteration,
          'checkpoint.pendingText': next.pendingText,
          runnerLeaseUntil: next.leaseUntil,
        },
      },
      { runValidators: true }
    );
    return result.modifiedCount > 0;
  }

  /**
   * Tallies a desktop run's completion credits for its loop budgets; the user was already billed for them.
   * Any status: a call still streaming when its run ended still spent them.
   */
  async addRunnerCredits(id: string, userId: string, credits: number): Promise<IAgentExecution | null> {
    const doc = await this.model.findOneAndUpdate(
      { _id: id, userId, runner: 'desktop' },
      { $inc: { totalCreditsUsed: credits } },
      { returnDocument: 'after', runValidators: true }
    );
    return doc?.toObject() ?? null;
  }

  /** Ends an active desktop run with `set` (its status and outcome) and drops its lease; false when it was not active. */
  async finishRunnerRun(id: string, userId: string, set: Partial<IAgentExecution>): Promise<boolean> {
    const result = await this.model.updateOne(
      activeRunnerRun(id, userId),
      {
        $set: { completedAt: new Date(), ...set },
        $unset: { runnerLeaseUntil: '' },
      },
      { runValidators: true }
    );
    return result.modifiedCount > 0;
  }

  /** Active desktop runs whose lease lapsed before `now`, oldest lease first. */
  async listExpiredRunnerRuns(now: Date, limit: number): Promise<IAgentExecution[]> {
    const docs = await this.model
      .find({ runner: 'desktop', status: { $in: ACTIVE_AGENT_EXECUTION_STATUSES }, runnerLeaseUntil: { $lt: now } })
      .sort({ runnerLeaseUntil: 1 })
      .limit(limit);
    return docs.map(doc => doc.toObject());
  }

  /**
   * Auto-abort the user's stale active executions. Several states can leave
   * an execution counted toward MAX_CONCURRENT_EXECUTIONS_PER_USER without
   * any natural exit path:
   *
   * - `awaiting_permission` - user closed tab / refreshed without responding.
   * - `pending` - SQS handler dropped the message; the executor never picked
   *   it up. Common on local dev when the SST live-lambda tunnel disconnects.
   * - `running` / `continuing` - the executor Lambda crashed or timed out
   *   without writing a terminal status.
   * - `paused` - same as above, plus the rare explicit pause that wasn't
   *   resumed.
   *
   * Without a sweep these accumulate and lock the user out (we saw this
   * happen during demo prep). Mongoose's `updatedAt` is the cleanest
   * staleness signal: a healthy run writes to its doc on every
   * iteration_step / checkpoint / status change, so `updatedAt` slipping
   * past the threshold means the executor is effectively dead.
   *
   * **`awaiting_subagent` is deliberately excluded.** A parent in that state
   * is intentionally idle while a child Lambda runs - and the child's own
   * handoff chain can take hours (the documented worst case is 10 handoffs x
   * 15 min = ~2.5h). The parent's `updatedAt` only ticks on the
   * setWaitingOnChild / clearWaitingOnChild transitions, so a healthy
   * orchestration trivially crosses the 20-minute threshold. Sweeping
   * `awaiting_subagent` here would silently auto-abort live subagent
   * orchestrations, then `clearWaitingOnChild` would no-op when the child
   * finishes (it filters on `abortedAt: { $exists: false }`) - orphaning the
   * trace. Dead-parent detection for `awaiting_subagent` requires
   * cross-referencing the child's terminal status; tracked as a follow-up.
   *
   * Threshold is 20 minutes - generous for typical iteration cadence
   * (~10-30s per step, ~5-15 min for max_thorough runs) but short enough
   * that an abandoned run unblocks the next try within the same session.
   *
   * Returns the ids this sweep actually transitioned - not every candidate it
   * considered - so callers can settle the quests they strand; the dispatch
   * handler logs the count for diagnostics.
   *
   * Writes `status: 'aborted'` rather than `failed`/`failureReason: 'abandoned'`
   * intentionally: consumers (e.g. `IterationStream.tsx`, child-observation
   * construction in `agentExecutor.ts`) already branch on `aborted` and would
   * see a UX shift if we changed it here. The operator-facing path
   * (`markAbandoned`) is the one that needs explicit classification because
   * an operator inspecting the doc needs to tell a sweep from a real failure.
   */
  async cleanupStaleActive(userId: string, maxAgeMs: number): Promise<string[]> {
    const cutoff = new Date(Date.now() - maxAgeMs);
    const filter = {
      userId,
      status: { $in: this.sweepableStatuses },
      updatedAt: { $lt: cutoff },
      ...NOT_LOOP_PARKED,
    };
    // Ids are read BEFORE the write because callers have to settle the quests
    // these executions leave behind, and `aborted` is terminal: once written,
    // the doc falls out of `sweepableStatuses` and no later sweep can find it
    // again. Without the ids here, the bubble is stranded permanently.
    const doomed = await this.model.find(filter, { _id: 1 }).lean<Array<{ _id: mongoose.Types.ObjectId }>>();
    if (doomed.length === 0) return [];

    const doomedIds = doomed.map(d => d._id);
    const sweptAt = new Date();
    const result = await this.model.updateMany(
      { ...filter, _id: { $in: doomedIds } },
      {
        $set: {
          status: 'aborted',
          abortedAt: sweptAt,
          completedAt: sweptAt,
          // Use the existing `error` slot so an operator inspecting the doc
          // can tell this was a sweep, not an explicit user abort.
          error: { message: 'Auto-aborted: stale active execution' },
        },
      }
    );
    // The status guard is re-applied above, so an execution that completed
    // naturally between the read and the write keeps its own terminal state -
    // and must not be reported as swept. Its quest can still be `pending` while
    // `persistRunAsQuest` writes the real answer, and settling on that id would
    // stamp an abandoned-run error over a run that actually succeeded.
    if (result.matchedCount === doomed.length) return doomedIds.map(id => id.toString());
    // Lost the race on at least one: re-read the batch by the stamp this sweep
    // just wrote, which is what distinguishes the ones it really took.
    const swept = await this.model
      .find({ _id: { $in: doomedIds }, abortedAt: sweptAt }, { _id: 1 })
      .lean<Array<{ _id: mongoose.Types.ObjectId }>>();
    return swept.map(d => d._id.toString());
  }

  /** @deprecated Use `cleanupStaleActive` instead - kept as a thin alias
   *  during the transition so any caller landing between commits keeps
   *  working. Remove once nothing references it. */
  async cleanupStaleAwaitingPermission(userId: string, maxAgeMs: number): Promise<string[]> {
    return this.cleanupStaleActive(userId, maxAgeMs);
  }

  /**
   * Statuses the abandoned-sweep is willing to transition. Both
   * `awaiting_subagent` and `awaiting_dag_children` are excluded because a
   * healthy parent in either state can legitimately idle for hours while
   * children work - the parent's `updatedAt` only ticks on
   * setWaitingOnChild / dispatch / resume transitions, so a healthy
   * orchestration trivially crosses the staleness threshold.
   */
  private get sweepableStatuses(): AgentExecutionStatus[] {
    return ACTIVE_AGENT_EXECUTION_STATUSES.filter(s => s !== 'awaiting_subagent' && s !== 'awaiting_dag_children');
  }

  /**
   * List active-status executions stuck past the given cutoff. Returns just
   * the IDs so the caller can decide what to do (mark abandoned, render to an
   * admin list, etc.) without loading large checkpoint/billing fields.
   */
  async findStaleActiveIds(opts: { userId?: string; olderThan: Date }): Promise<string[]> {
    const query: Record<string, unknown> = {
      status: { $in: this.sweepableStatuses },
      updatedAt: { $lt: opts.olderThan },
      ...NOT_LOOP_PARKED,
    };
    if (opts.userId) query.userId = opts.userId;
    const docs = await this.model.find(query, { _id: 1 }).lean<Array<{ _id: mongoose.Types.ObjectId }>>();
    return docs.map(d => d._id.toString());
  }

  /**
   * Operator-facing read for stuck executions. Returns the summary projection
   * plus the original `updatedAt` so the UI can render how long each row has
   * been wedged. Ordered oldest-first so the most-stuck rows surface first.
   */
  async listStuck(opts: {
    olderThan: Date;
    statuses?: AgentExecutionStatus[];
    userId?: string;
    limit: number;
  }): Promise<AgentExecutionListItem[]> {
    const statuses = opts.statuses?.length ? opts.statuses : this.sweepableStatuses;
    const query: Record<string, unknown> = {
      status: { $in: statuses },
      updatedAt: { $lt: opts.olderThan },
    };
    if (opts.userId) query.userId = opts.userId;
    const docs = await this.model
      .find(query, EXECUTION_LIST_PROJECTION)
      .sort({ updatedAt: 1 })
      .limit(opts.limit)
      .lean<ExecutionListLeanDoc[]>();
    return docs.map(toListItem);
  }

  /**
   * Transition the given executions to `failed` + `failureReason: 'abandoned'`.
   * Only executions still in a sweepable active status are flipped, so a
   * concurrent natural completion / explicit abort wins the race and we
   * don't clobber its terminal state. A supplied cutoff also preserves active work
   * that refreshed its heartbeat after candidate selection.
   *
   * Uses per-doc `findOneAndUpdate` (status-guarded) so the returned array
   * reflects only the docs we actually wrote to - callers can safely emit a
   * `failed` WS event for every entry without risking a contradictory frame
   * for an execution that just naturally completed between read and write.
   *
   * Chunked to bound `findOneAndUpdate` concurrency - a bug that produces
   * thousands of stale docs would otherwise hammer the connection pool on the
   * first sweep.
   */
  async markAbandoned(ids: string[], olderThan?: Date): Promise<AbandonedExecution[]> {
    if (ids.length === 0) return [];
    const CHUNK_SIZE = 200;
    const now = new Date();
    const projection = { _id: 1, userId: 1, linkedQuestId: 1, updatedAt: 1 } as const;
    const results: AbandonedExecution[] = [];
    for (let i = 0; i < ids.length; i += CHUNK_SIZE) {
      const chunk = ids.slice(i, i + CHUNK_SIZE);
      const updates = await Promise.all(
        chunk.map(id =>
          this.model
            .findOneAndUpdate(
              {
                _id: new mongoose.Types.ObjectId(id),
                status: { $in: this.sweepableStatuses },
                ...(olderThan ? { updatedAt: { $lt: olderThan } } : {}),
              },
              {
                $set: {
                  status: 'failed',
                  failureReason: 'abandoned',
                  completedAt: now,
                  error: { message: 'Abandoned: stale active execution' },
                },
              },
              // returnDocument: 'before' returns the pre-update doc, so `updatedAt` is when the run last made progress
              // rather than the sweep's own write.
              { projection, returnDocument: 'before', lean: true }
            )
            .lean<{ _id: mongoose.Types.ObjectId; userId: string; linkedQuestId?: string; updatedAt: Date } | null>()
        )
      );
      for (const doc of updates) {
        if (doc) {
          results.push({
            id: doc._id.toString(),
            userId: doc.userId,
            linkedQuestId: doc.linkedQuestId,
            lastUpdatedAt: doc.updatedAt,
          });
        }
      }
    }
    return results;
  }

  /**
   * Stamp executions whose post-abandonment quest settlement failed, so the
   * abandoned-sweep's retry pass can find them again by `questSettlementFailedAt`
   * rather than by status - these executions are already terminal.
   */
  async markQuestSettlementFailed(ids: string[]): Promise<void> {
    if (ids.length === 0) return;
    await this.model.updateMany(
      { _id: { $in: ids.map(id => new mongoose.Types.ObjectId(id)) } },
      { $set: { questSettlementFailedAt: new Date() } }
    );
  }

  /** Clear the retry marker once a later pass settles the execution's quest. */
  async clearQuestSettlementFailed(ids: string[]): Promise<void> {
    if (ids.length === 0) return;
    await this.model.updateMany(
      { _id: { $in: ids.map(id => new mongoose.Types.ObjectId(id)) } },
      { $unset: { questSettlementFailedAt: '' } }
    );
  }

  /**
   * Executions carrying an unresolved settlement-retry marker, oldest first so
   * a permanently-failing one surfaces instead of being crowded out by newer
   * candidates. Bounded by `limit` - the retry pass runs every tick, so a
   * capped scan self-corrects on the next run rather than needing to be exact.
   *
   * `olderThan` excludes markers written by the caller's own current pass, so
   * a failure only becomes retry-eligible on a later tick - the same
   * candidate-selection race guard `findStaleActiveIds`/`markAbandoned` use.
   */
  async findFailedQuestSettlementIds(opts: {
    limit: number;
    olderThan: Date;
  }): Promise<Array<{ id: string; failedAt: Date }>> {
    const docs = await this.model
      .find({ questSettlementFailedAt: { $exists: true, $lt: opts.olderThan } }, { _id: 1, questSettlementFailedAt: 1 })
      .sort({ questSettlementFailedAt: 1 })
      .limit(opts.limit)
      .lean<Array<{ _id: mongoose.Types.ObjectId; questSettlementFailedAt: Date }>>();
    return docs.map(d => ({ id: d._id.toString(), failedAt: d.questSettlementFailedAt }));
  }

  async updateStatus(id: string, status: AgentExecutionStatus): Promise<void> {
    const update: Record<string, unknown> = { status };
    if (status === 'completed') {
      update.completedAt = new Date();
    }
    // `startedAt` is set exclusively by `claimExecution` on the initial pending -> running
    // transition, so handoffs (running <-> continuing) preserve the original timestamp.
    await this.model.updateOne({ _id: id }, { $set: update });
  }

  /**
   * Atomic compare-and-swap status transition.
   * Returns true if the update matched (this Lambda won the race).
   * Returns false if another Lambda already transitioned the status.
   *
   * `startedAt` is only set when transitioning out of `pending` so duration
   * calculations remain accurate across continuation handoffs.
   */
  async claimExecution(
    id: string,
    fromStatuses: AgentExecutionStatus[],
    toStatus: AgentExecutionStatus
  ): Promise<boolean> {
    const setOps: Record<string, unknown> = { status: toStatus };
    if (fromStatuses.includes('pending')) {
      setOps.startedAt = new Date();
    }
    const result = await this.model.updateOne({ _id: id, status: { $in: fromStatuses } }, { $set: setOps });
    return result.modifiedCount > 0;
  }

  /**
   * Persist the checkpoint, optionally with the durable optimizer plan ledger (#680) in the SAME
   * atomic `updateOne`. Riding the ledger on the already-awaited checkpoint write gives it exactly
   * the checkpoint's continuation durability (every iteration boundary + handoff) with no separate
   * write to race or lose. `optiPlanState` omitted (non-opti runs) leaves the field untouched.
   */
  async updateCheckpoint(id: string, checkpoint: unknown, optiPlanState?: IOptiPlanState): Promise<void> {
    const set: Record<string, unknown> = { checkpoint };
    if (optiPlanState !== undefined) set.optiPlanState = optiPlanState;
    await this.model.updateOne({ _id: id }, { $set: set });
  }

  /**
   * Persist in-flight steps without disturbing other checkpoint fields.
   *
   * Used by `agentExecutor`'s per-emit step-stream listener so a mid-iteration
   * refresh can replay the in-flight Thought/Action/Observation trace via
   * `handleReconnect`. Without this, `checkpoint.steps` is only written when
   * `runIteration()` returns - for long tool calls (notably `delegate_to_agent`
   * to an in-process subagent), a hard refresh in that window leaves the
   * persisted `checkpoint.steps` empty and the post-refresh UI stuck on the
   * rotating placeholder until the next iteration boundary lands.
   *
   * Uses dot-path `$set` to avoid re-serializing the much larger `messages`
   * array on every emit, which is what `updateCheckpoint(toCheckpoint())`
   * would do. Iteration-boundary `updateCheckpoint` writes remain the source
   * of truth for Lambda continuation; this method only touches
   * `checkpoint.steps`.
   */
  async updateInflightSteps(id: string, steps: unknown[]): Promise<void> {
    await this.model.updateOne({ _id: id }, { $set: { 'checkpoint.steps': steps } });
  }

  /**
   * Persist a checkpoint and transition status in a single atomic write.
   * Used by the timeout handoff path so a Lambda kill cannot leave the
   * document with an updated checkpoint but stale `running` status (which
   * would orphan the execution by failing the continuation Lambda's CAS).
   */
  async updateCheckpointAndStatus(
    id: string,
    checkpoint: unknown,
    status: AgentExecutionStatus,
    optiPlanState?: IOptiPlanState
  ): Promise<void> {
    const set: Record<string, unknown> = { checkpoint, status };
    if (optiPlanState !== undefined) set.optiPlanState = optiPlanState;
    await this.model.updateOne({ _id: id }, { $set: set });
  }

  async updateConnectionId(id: string, connectionId: string): Promise<void> {
    await this.model.updateOne({ _id: id }, { $set: { connectionId } });
  }

  /** Adds a viewer connection (deduped), keeping only the newest MAX_VIEWER_CONNECTIONS. */
  async addViewer(id: string, connectionId: string): Promise<void> {
    await this.model.updateOne(
      { _id: id },
      [
        {
          $set: {
            viewerConnectionIds: {
              $slice: [
                {
                  $concatArrays: [
                    {
                      $filter: {
                        input: { $ifNull: ['$viewerConnectionIds', []] },
                        cond: { $ne: ['$$this', connectionId] },
                      },
                    },
                    [connectionId],
                  ],
                },
                -MAX_VIEWER_CONNECTIONS,
              ],
            },
          },
        },
      ],
      { runValidators: true, updatePipeline: true }
    );
  }

  async removeViewer(id: string, connectionId: string): Promise<void> {
    // The id comes straight from a client (`unsubscribe`); a malformed one would throw a CastError.
    if (!mongoose.isObjectIdOrHexString(id)) return;
    await this.model.updateOne({ _id: id }, { $pull: { viewerConnectionIds: connectionId } }, { runValidators: true });
  }

  async findViewerConnectionIds(id: string): Promise<string[]> {
    const doc = await this.model.findById(id, { viewerConnectionIds: 1 }).lean<{ viewerConnectionIds?: string[] }>();
    return doc?.viewerConnectionIds ?? [];
  }

  /** Walks `parentExecutionId ?? spawnedByExecutionId` up to the top-level run (bounded). */
  async findRootExecutionId(id: string): Promise<string> {
    let current = id;
    for (let hop = 0; hop < 10; hop++) {
      const doc = await this.model
        .findById(current, { parentExecutionId: 1, spawnedByExecutionId: 1 })
        .lean<{ parentExecutionId?: mongoose.Types.ObjectId; spawnedByExecutionId?: mongoose.Types.ObjectId }>();
      const parent = doc?.parentExecutionId ?? doc?.spawnedByExecutionId;
      if (!parent) break;
      current = parent.toString();
    }
    return current;
  }

  /** Written atomically with profile provenance when the orchestration profile resolves; continuations re-read it
   *  (see IAgentExecution.profileDeniedTools). */
  async persistProfileDeniedTools(id: string, profileDeniedTools: string[], profileIsPinned?: boolean): Promise<void> {
    await this.model.updateOne(
      { _id: id },
      { $set: { profileDeniedTools, ...(profileIsPinned !== undefined ? { profileIsPinned } : {}) } }
    );
  }

  /** Written on the first invocation; continuations re-read it (see IAgentExecution.confidenceGate). */
  async persistConfidenceGate(
    id: string,
    confidenceGate: NonNullable<IAgentExecution['confidenceGate']>
  ): Promise<void> {
    await this.model.updateOne({ _id: id }, { $set: { confidenceGate } });
  }

  /** Written once on the first invocation; continuations re-read it
   *  (see IAgentExecution.resolvedEnabledTools). */
  async persistResolvedEnabledTools(id: string, resolvedEnabledTools: string[]): Promise<void> {
    await this.model.updateOne({ _id: id }, { $set: { resolvedEnabledTools } });
  }

  async persistMementoIds(id: string, mementoIds: string[]): Promise<void> {
    await this.model.updateOne({ _id: id }, { $set: { usedMementoIds: mementoIds } });
  }

  /**
   * Persist the real Quest id (created at dispatch) so it survives a resumed/checkpointed Lambda
   * invocation - see `IAgentExecution.linkedQuestId`'s doc comment. Best-effort: the caller logs
   * and continues on failure, same as the dispatch-time Quest write it depends on.
   */
  async persistLinkedQuestId(id: string, linkedQuestId: string): Promise<void> {
    await this.model.updateOne({ _id: id }, { $set: { linkedQuestId } });
  }

  /**
   * Persist the memory gates resolved at execution start so continuation Lambdas
   * and the stop-at-gate WS handler read the same verdict rather than re-deriving
   * it from mutable state (see `resolveExecutionMementoGates`). Written once, on
   * the first invocation, before any handoff could resume the execution.
   */
  async persistResolvedMementoGates(
    id: string,
    gates: { v1: boolean; v2: boolean; v2OptInLookupFailed: boolean }
  ): Promise<void> {
    await this.model.updateOne({ _id: id }, { $set: { resolvedMementoGates: gates } });
  }

  async restoreRejectedResume(
    id: string,
    state: {
      status: 'awaiting_permission' | 'paused';
      pendingPermission?: IPendingPermission;
      pendingGate?: IPendingGate;
      pendingCompletion?: IPendingCompletion;
      checkpoint?: unknown;
    }
  ): Promise<boolean> {
    const result = await this.model.updateOne(
      { _id: id, status: 'continuing', abortedAt: { $exists: false } },
      { $set: state }
    );
    return result.modifiedCount > 0;
  }

  /**
   * Mark the pending permission approved without clearing it, so the resumed
   * executor can still read the withheld calls it has to replay. CAS-guarded on
   * `status: 'awaiting_permission'` AND `pendingPermission.approved` not already
   * `true` - the status alone is not enough: `timestamps: true` bumps `updatedAt`
   * on every write, so a `$set` to the same `approved: true` value still reports
   * `modifiedCount > 0` even though nothing changed, and the status does not flip
   * until the resumed executor processes the pause. The `approved` guard is what
   * actually makes a second approval for a pause already consumed return `false`.
   *
   * `approvedTool`, when given, is added to `approvedTools` (via `$addToSet`, so a
   * repeat "remember for session" cannot duplicate the entry) in the SAME update as
   * the CAS - a second write here could land after a process death between the two,
   * leaving a retry's CAS miss with a "remember for session" that never took.
   *
   * `toolCallId`, when given, is filtered on too: a name-only CAS accepts a stale
   * response for a since-replaced pause on the same tool (two withheld calls to
   * the same tool with different arguments re-pause one after the other under the
   * same `toolName`), which would let the wrong call's arguments run unapproved.
   * Omitted only for a pause persisted before this field existed.
   */
  async approvePendingPermission(id: string, opts?: { approvedTool?: string; toolCallId?: string }): Promise<boolean> {
    const update: Record<string, unknown> = { $set: { 'pendingPermission.approved': true } };
    if (opts?.approvedTool) {
      update.$addToSet = { approvedTools: opts.approvedTool };
    }
    const filter: Record<string, unknown> = {
      _id: id,
      status: 'awaiting_permission',
      pendingPermission: { $exists: true },
      'pendingPermission.approved': { $ne: true },
    };
    if (opts?.toolCallId) {
      filter['pendingPermission.toolCallId'] = opts.toolCallId;
    }
    const res = await this.model.updateOne(filter, update);
    return res.modifiedCount > 0;
  }

  /**
   * `approvedTool` has no production caller: the only "remember for session" approval
   * path is `approvePendingPermission`, which folds it into the same CAS write as the
   * approval itself (see that method's doc comment). Denial goes through
   * `denyPendingPermission` instead, which is CAS-guarded the same way approval is -
   * this method's own `matchToolCallId` filter binds a write to a specific pause's
   * identity, but not to the `awaiting_permission` / not-already-approved state, so it
   * is not safe against a concurrent approve/deny race on its own.
   */
  async updatePermissionState(
    id: string,
    update: {
      pendingPermission?: IPendingPermission | null;
      /**
       * Filters the write onto the pause the caller actually read, the same
       * identity guard `approvePendingPermission` applies to approval - without
       * it, a write against one pause could land after a replay already
       * re-paused on a different withheld call for the same tool, clearing that
       * one out from under an approval that was about to land for it.
       */
      matchToolCallId?: string;
    }
  ): Promise<void> {
    const setOps: Record<string, unknown> = {};
    const unsetOps: Record<string, unknown> = {};

    if (update.pendingPermission === null) {
      unsetOps.pendingPermission = '';
    } else if (update.pendingPermission) {
      setOps.pendingPermission = update.pendingPermission;
    }

    const ops: Record<string, unknown> = {};
    if (Object.keys(setOps).length > 0) ops.$set = setOps;
    if (Object.keys(unsetOps).length > 0) ops.$unset = unsetOps;

    if (Object.keys(ops).length > 0) {
      const filter: Record<string, unknown> = { _id: id };
      if (update.matchToolCallId) {
        filter['pendingPermission.toolCallId'] = update.matchToolCallId;
      }
      await this.model.updateOne(filter, ops);
    }
  }

  /**
   * Mirrors `approvePendingPermission`'s CAS, on the deny side. Same filter (status
   * `awaiting_permission`, pause exists, `pendingPermission.approved` not already
   * `true`, and identity-pinned on `toolCallId` when given) so an approval that has
   * already claimed this pause cannot be undone by a denial racing it from another
   * tab - and clears the pause, records the denied tool, and moves the run to
   * `failed` in the SAME write, so a process death between "clear the pause" and
   * "mark failed" can never leave a doc with no pending permission and no terminal
   * status either.
   */
  async denyPendingPermission(
    id: string,
    opts: { toolCallId?: string; deniedTool?: string; errorMessage: string }
  ): Promise<boolean> {
    const filter: Record<string, unknown> = {
      _id: id,
      status: 'awaiting_permission',
      pendingPermission: { $exists: true },
      'pendingPermission.approved': { $ne: true },
    };
    if (opts.toolCallId) {
      filter['pendingPermission.toolCallId'] = opts.toolCallId;
    }
    const update: Record<string, unknown> = {
      $set: {
        status: 'failed',
        // Our own denial text, so the trace API publishes it verbatim (see `toCallerSafeError`).
        error: { message: opts.errorMessage, callerSafe: true },
        completedAt: new Date(),
      },
      $unset: { pendingPermission: '' },
    };
    if (opts.deniedTool) {
      update.$addToSet = { deniedTools: opts.deniedTool };
    }
    const res = await this.model.updateOne(filter, update);
    return res.modifiedCount > 0;
  }

  /**
   * Atomic "pause for confidence gate" transition. Persists the gate
   * context and transitions status to `paused` in a single update so a Lambda
   * kill between the two writes cannot leave the doc in an inconsistent state
   * (status `paused` with no `pendingGate`, or `pendingGate` set without
   * `paused`).
   *
   * Filtered on `abortedAt` non-existence - mirrors `clearWaitingOnChild` /
   * `clearPendingGate`. Race window: the executor's abort-flag check at the
   * top of the iteration loop can miss a `handleAbort` that lands between the
   * check and this call. Without the filter, we would write `status: 'paused'`
   * over a doc that's already logically aborted. Caller checks the return and
   * bails when `false`.
   *
   * A mid-run pause resets `lowConfidenceStreak`: the pause consumes the streak, so after resume
   * the run must build a fresh one before it can pause again. A completion-time pause (`held`) keeps
   * it, so a reconsidered answer that gathers no better evidence is flagged again, and writes the
   * final checkpoint with the result so both reflect the same end-of-run state.
   */
  async setPendingGate(
    id: string,
    pendingGate: IPendingGate,
    held?: { completion: IPendingCompletion; checkpoint: unknown }
  ): Promise<boolean> {
    const result = await this.model.updateOne(
      { _id: id, abortedAt: { $exists: false } },
      {
        $set: {
          pendingGate,
          status: 'paused',
          ...(held ? { pendingCompletion: held.completion, checkpoint: held.checkpoint } : { lowConfidenceStreak: 0 }),
        },
      }
    );
    return result.modifiedCount > 0;
  }

  /**
   * Clear the gate marker, appending it to `gateHistory` with its resolution in the same
   * (pipeline) update. Caller is responsible for any subsequent status
   * transition (continuing -> re-invoke Lambda, completed -> markComplete).
   * Mirrors the `clearWaitingOnChild` `abortedAt`-not-exists guard so a
   * concurrent abort doesn't get resurrected. `checkpoint`, when given, is written in the
   * same update so a resumed run never reads a checkpoint older than the gate decision.
   *
   * Also CAS-guarded on a live gate: `timestamps: true` bumps `updatedAt` on every write, so
   * without the `pendingGate` filter a repeated or racing response would still report a
   * modification and act on the same pause twice.
   */
  async clearPendingGate(
    id: string,
    resolution: IGateRecord['resolution'],
    resolvedBy?: string,
    opts?: { checkpoint?: unknown; keepCompletion?: boolean }
  ): Promise<boolean> {
    const record = { resolution, resolvedAt: '$$NOW', ...(resolvedBy && { resolvedBy: { $literal: resolvedBy } }) };
    const result = await this.model.updateOne(
      { _id: id, status: 'paused', pendingGate: { $exists: true }, abortedAt: { $exists: false } },
      [
        {
          $set: {
            gateHistory: {
              $concatArrays: [{ $ifNull: ['$gateHistory', []] }, [{ $mergeObjects: ['$pendingGate', record] }]],
            },
            // $literal: a pipeline stage would read `$`-prefixed strings in the checkpoint as field paths.
            ...(opts?.checkpoint !== undefined && { checkpoint: { $literal: opts.checkpoint } }),
          },
        },
        { $unset: opts?.keepCompletion ? ['pendingGate'] : ['pendingGate', 'pendingCompletion'] },
      ],
      { updatePipeline: true }
    );
    return result.modifiedCount > 0;
  }

  /**
   * Record one gate-evaluated iteration's confidence (#56 M1.1). Atomic
   * `$inc`/`$min` so the counters stay correct across continuation Lambdas,
   * which restart with fresh memory and increment the same persisted doc.
   * Called for every iteration the gate evaluates - including ones that
   * complete in the same turn or clear the threshold - so `evaluatedCount` is
   * the honest denominator for the gate's fire rate.
   *
   * Also advances `lowConfidenceStreak` in the same write: incremented when
   * `belowThreshold`, reset to 0 otherwise. Returns the updated streak, which is
   * what the gate decides on (0 if the doc is gone).
   *
   * `recordTelemetry: false` advances only the streak: a scripted score
   * (`confidenceOverrides`) must still drive the gate but stay out of the counters.
   */
  async recordIterationConfidence(
    id: string,
    confidence: number,
    { belowThreshold, recordTelemetry = true }: { belowThreshold: boolean; recordTelemetry?: boolean }
  ): Promise<number> {
    const inc: Record<string, number> = {
      ...(recordTelemetry
        ? { 'confidenceTelemetry.evaluatedCount': 1, 'confidenceTelemetry.confidenceSum': confidence }
        : {}),
      ...(belowThreshold ? { lowConfidenceStreak: 1 } : {}),
    };
    const updated = await this.model.findOneAndUpdate(
      { _id: id },
      {
        // Mongo rejects an empty `$inc`, which a scripted above-threshold score would otherwise send.
        ...(Object.keys(inc).length > 0 ? { $inc: inc } : {}),
        ...(recordTelemetry ? { $min: { 'confidenceTelemetry.minConfidence': confidence } } : {}),
        $set: { lastConfidence: confidence, ...(belowThreshold ? {} : { lowConfidenceStreak: 0 }) },
      },
      { returnDocument: 'after', projection: { lowConfidenceStreak: 1 } }
    );
    return updated?.lowConfidenceStreak ?? 0;
  }

  /**
   * Increment the count of times the gate actually fired and paused the run
   * (#56 M1.1). The numerator to `recordIterationConfidence`'s denominator.
   */
  async recordGateEmitted(id: string): Promise<void> {
    await this.model.updateOne({ _id: id }, { $inc: { 'confidenceTelemetry.emittedCount': 1 } });
  }

  async addIterationBilling(id: string, billing: IIterationBilling): Promise<void> {
    await this.model.updateOne(
      { _id: id },
      {
        $push: { iterationBilling: billing },
        $inc: { totalCreditsUsed: billing.credits },
      }
    );
  }

  async markComplete(id: string, result: unknown): Promise<void> {
    await this.model.updateOne(
      { _id: id },
      {
        $set: {
          status: 'completed',
          result,
          completedAt: new Date(),
        },
        $unset: { pendingCompletion: '' },
      }
    );
  }

  async markFailed(
    id: string,
    {
      failureReason,
      ...error
    }: {
      message: string;
      stack?: string;
      timedOut?: boolean;
      callerSafe?: boolean;
      failureReason?: IAgentExecution['failureReason'];
    }
  ): Promise<void> {
    await this.model.updateOne(
      { _id: id },
      {
        $set: {
          status: 'failed',
          error,
          completedAt: new Date(),
          ...(failureReason && { failureReason }),
        },
      }
    );
  }

  /**
   * `markFailed` that skips a terminal execution, so a late or repeated write cannot overwrite a
   * finished run or its original error. Returns whether it wrote.
   */
  async markFailedIfActive(
    id: string,
    { failureReason, ...error }: Parameters<AgentExecutionRepository['markFailed']>[1]
  ): Promise<boolean> {
    const result = await this.model.updateOne(
      { _id: id, status: { $in: ACTIVE_AGENT_EXECUTION_STATUSES } },
      {
        $set: {
          status: 'failed',
          // `error.message` is required and runValidators rejects '' (e.g. `new Error()`), which would leave the run active.
          error: { ...error, message: error.message || 'Unknown error' },
          completedAt: new Date(),
          ...(failureReason && { failureReason }),
        },
      },
      { runValidators: true }
    );
    return result.modifiedCount > 0;
  }

  async markAborted(id: string, partialResult?: unknown): Promise<void> {
    const update: Record<string, unknown> = {
      status: 'aborted',
      abortedAt: new Date(),
      completedAt: new Date(),
    };
    if (partialResult !== undefined) {
      update.result = partialResult;
    }
    await this.model.updateOne({ _id: id }, { $set: update });
  }

  /** `markAborted` only while the status is still one of `fromStatuses`; false when it moved on. */
  async markAbortedIfStatus(id: string, fromStatuses: AgentExecutionStatus[]): Promise<boolean> {
    const now = new Date();
    const result = await this.model.updateOne(
      { _id: id, status: { $in: fromStatuses } },
      { $set: { status: 'aborted', abortedAt: now, completedAt: now } },
      { runValidators: true }
    );
    return result.modifiedCount > 0;
  }

  /** No-op on a run that already finished, so `abortedAt` never lands on a terminal run. */
  async setAbortFlag(id: string): Promise<void> {
    await this.model.updateOne(
      { _id: id, status: { $in: ACTIVE_AGENT_EXECUTION_STATUSES } },
      { $set: { abortedAt: new Date() } }
    );
  }

  async checkAbortFlag(id: string): Promise<boolean> {
    const result = await this.model.findById(id, { abortedAt: 1 }).lean();
    return result?.abortedAt != null;
  }

  /**
   * Lean read for the polling fast-path on dispatched subagents. Returns only
   * the fields needed to decide whether to keep polling or to inject a terminal
   * result - avoids loading the potentially-large `checkpoint`, `steps[]`, and
   * `iterationBilling[]` fields on every tick. Matches the projection-+-`.lean()`
   * pattern used by `checkAbortFlag`.
   */
  async getPollableStatus(id: string): Promise<{
    status: AgentExecutionStatus;
    result?: unknown;
    error?: { message: string; stack?: string; timedOut?: boolean };
    abortedAt?: Date;
  } | null> {
    const doc = await this.model.findById(id, { status: 1, result: 1, error: 1, abortedAt: 1 }).lean<{
      status: AgentExecutionStatus;
      result?: unknown;
      error?: { message: string; stack?: string; timedOut?: boolean };
      abortedAt?: Date;
    }>();
    return doc ?? null;
  }

  async incrementLambdaInvocationCount(id: string): Promise<number> {
    const result = await this.model.findOneAndUpdate(
      { _id: id },
      { $inc: { lambdaInvocationCount: 1 } },
      { returnDocument: 'after', projection: { lambdaInvocationCount: 1 } }
    );
    return result?.lambdaInvocationCount ?? 0;
  }

  /**
   * Atomic write used when the parent runs out of Lambda time mid-poll on a synchronous
   * Lambda-dispatched child. Persists the checkpoint, transitions status to
   * `awaiting_subagent`, and records what the parent is waiting on - all in one update
   * so a Lambda kill cannot leave the doc in an inconsistent state (e.g., status updated
   * but checkpoint stale).
   *
   * Skips the write and returns false when `abortedAt` is set, so an abort that lands
   * before the handoff is never overwritten by a waiting status.
   */
  async setWaitingOnChild(id: string, waitingOnChild: IWaitingOnChild, checkpoint: unknown): Promise<boolean> {
    const result = await this.model.updateOne(
      { _id: id, abortedAt: { $exists: false } },
      { $set: { waitingOnChild, status: 'awaiting_subagent', checkpoint } }
    );
    return result.matchedCount > 0;
  }

  /**
   * Cleared when the continuation Lambda has fetched the child's terminal result and
   * is ready to resume normal iteration. Also transitions status back to `running`.
   *
   * **Filtered on `abortedAt` non-existence** to avoid resurrecting an aborted
   * execution. Race window: parent is `awaiting_subagent`, user aborts (sets
   * `abortedAt` + calls `markAborted` based on the in-memory status). If the
   * continuation Lambda CAS-claimed `awaiting_subagent -> running` between the
   * abort's status read and write, the `markAborted` write may land AFTER the
   * Lambda is already executing. Without this filter, `clearWaitingOnChild`
   * would silently overwrite `status: 'aborted'` back to `running`.
   *
   * Returns `true` when the doc was updated (parent was not aborted), `false`
   * when the update matched 0 documents (parent is aborted - caller should
   * bail instead of resuming iteration).
   */
  async clearWaitingOnChild(id: string): Promise<boolean> {
    const result = await this.model.updateOne(
      { _id: id, abortedAt: { $exists: false } },
      { $unset: { waitingOnChild: '' }, $set: { status: 'running' } }
    );
    return result.modifiedCount > 0;
  }

  /**
   * Increment the subagent-handoff counter. Kept separate from
   * `lambdaInvocationCount` so subagent-induced handoffs don't consume the
   * runaway-iteration budget that `MAX_LAMBDA_HANDOFFS` protects.
   */
  async incrementSubagentHandoffCount(id: string): Promise<number> {
    const result = await this.model.findOneAndUpdate(
      { _id: id },
      { $inc: { subagentHandoffCount: 1 } },
      { returnDocument: 'after', projection: { subagentHandoffCount: 1 } }
    );
    return result?.subagentHandoffCount ?? 0;
  }

  /**
   * Persist the `subagentConfig` snapshot on a child execution doc. Called by the
   * orchestrator after `tracker.onStart` but before the dispatch SQS send, so the
   * dispatched Lambda can reconstruct the agent.
   */
  async setSubagentConfig(id: string, subagentConfig: ISubagentConfig): Promise<void> {
    await this.model.updateOne({ _id: id }, { $set: { subagentConfig } });
  }

  async addChildExecution(parentId: string, childId: string): Promise<void> {
    await this.model.updateOne({ _id: parentId }, { $addToSet: { childExecutionIds: childId } });
  }

  /**
   * Roll a child execution's credit usage up to the parent's `totalCreditsUsed`
   * counter. The child keeps its own `iterationBilling` for audit; the parent
   * just tracks the running total so `completed` events return an accurate
   * grand total without summing children at read time.
   */
  async incrementCreditsUsed(id: string, credits: number): Promise<void> {
    // Reject NaN/Infinity explicitly - `NaN <= 0` is false, so a buggy upstream
    // could otherwise reach `$inc` (MongoDB silently coerces NaN to 0).
    if (!Number.isFinite(credits) || credits <= 0) return;
    await this.model.updateOne({ _id: id }, { $inc: { totalCreditsUsed: credits } });
  }

  /**
   * Paginated, filterable list of a user's executions for the history viewer.
   *
   * Returns top-level executions only - synchronous in-process subagents
   * (`parentExecutionId` set, not background) are hidden because they surface
   * as nested steps inside their parent's iteration trace. Background children
   * are included since they outlive their parent and are independently billed
   * (same boundary used by `countActiveByUserId`).
   *
   * Projection deliberately excludes `checkpoint`, `iterationBilling`, and the
   * heavy parts of `result` - those are large and not needed in list views.
   * Detail fetch (`GET /api/agent-executions/[id]`) supplies the full trace
   * when a row is expanded.
   *
   * Cursor is an opaque `<isoCreatedAt>_<objectId>` keyset - the `_id`
   * tiebreaker prevents row loss when several rows share the same millisecond
   * at a page boundary (reachable when a parent batch-spawns background
   * children in one tick). The `{ userId: 1, createdAt: -1 }` index serves the
   * primary range scan; the per-(createdAt, _id) tiebreak is in-memory but
   * bounded to rows that share that exact millisecond.
   */
  async findByUserIdPaginated(
    userId: string,
    filters: ExecutionListFilters,
    paging: ExecutionListPaging
  ): Promise<{ items: AgentExecutionListItem[]; nextCursor: string | null }> {
    const baseQuery: Record<string, unknown> = {
      userId,
      $or: [{ parentExecutionId: { $exists: false } }, { isBackgroundExecution: true }],
    };
    if (filters.statuses?.length) baseQuery.status = { $in: filters.statuses };
    if (filters.models?.length) baseQuery.model = { $in: filters.models };

    const createdAtRange: Record<string, Date> = {};
    if (filters.fromDate) createdAtRange.$gte = filters.fromDate;
    if (filters.toDate) createdAtRange.$lte = filters.toDate;
    if (Object.keys(createdAtRange).length > 0) baseQuery.createdAt = createdAtRange;

    const credits: Record<string, number> = {};
    if (filters.minCredits != null) credits.$gte = filters.minCredits;
    if (filters.maxCredits != null) credits.$lte = filters.maxCredits;
    if (Object.keys(credits).length > 0) baseQuery.totalCreditsUsed = credits;

    // Compound keyset boundary: rows older than the cursor's createdAt, OR rows
    // at the same createdAt with a strictly-smaller _id. The parent-vs-bg
    // `$or` in baseQuery moves under `$and` so both predicates stay live -
    // two top-level `$or` keys on one query object would clobber each other.
    const query: Record<string, unknown> = { ...baseQuery };
    if (paging.before) {
      const parsed = parseExecutionListCursor(paging.before);
      if (parsed) {
        const tiebreakObjectId = new mongoose.Types.ObjectId(parsed.id);
        const parentOr = query.$or;
        delete query.$or;
        query.$and = [
          { $or: parentOr },
          {
            $or: [
              { createdAt: { $lt: parsed.createdAt } },
              { createdAt: parsed.createdAt, _id: { $lt: tiebreakObjectId } },
            ],
          },
        ];
      }
    }

    // Over-fetch by one to detect "has more" without a separate count query.
    const docs = await this.model
      .find(query, EXECUTION_LIST_PROJECTION)
      .sort({ createdAt: -1, _id: -1 })
      .limit(paging.limit + 1)
      .lean<ExecutionListLeanDoc[]>();

    const hasMore = docs.length > paging.limit;
    const trimmed = hasMore ? docs.slice(0, paging.limit) : docs;

    const items: AgentExecutionListItem[] = trimmed.map(toListItem);

    const lastDoc = trimmed[trimmed.length - 1];
    const nextCursor = hasMore && lastDoc ? encodeCursor(lastDoc.createdAt, lastDoc._id) : null;

    return { items, nextCursor };
  }

  /**
   * `createdAt` of the earliest run, in the same set `findByUserIdPaginated` lists, that was created in
   * `[createdFrom, completedSince)` but finished at or after `completedSince`: a run that straddles a brief
   * window's start. Null when there is none.
   */
  async findEarliestStraddlingRunCreatedAt(
    userId: string,
    completedSince: Date,
    createdFrom: Date
  ): Promise<Date | null> {
    const doc = await this.model
      .findOne(
        {
          userId,
          $or: [{ parentExecutionId: { $exists: false } }, { isBackgroundExecution: true }],
          createdAt: { $gte: createdFrom, $lt: completedSince },
          completedAt: { $gte: completedSince },
        },
        { createdAt: 1 }
      )
      .sort({ createdAt: 1 })
      .lean<{ createdAt: Date }>()
      .exec();
    return doc?.createdAt ?? null;
  }

  /** Top-level runs that finished in `[start, end)`: the ones whose completion push a busy block held. */
  async countRunsFinishedBetween(userId: string, start: Date, end: Date): Promise<number> {
    return this.model
      .countDocuments({
        userId,
        $or: [{ parentExecutionId: { $exists: false } }, { isBackgroundExecution: true }],
        completedAt: { $gte: start, $lt: end },
      })
      .exec();
  }

  // --- DAG decomposition (coordinate_task) ---

  /**
   * Persist the coordinator's decomposition on the parent execution. The
   * `toolUseId` is captured so the resume path knows which placeholder to
   * surgically replace with the aggregated DAG result.
   */
  async setDagSpec(id: string, dagSpec: IDagSpec): Promise<void> {
    await this.model.updateOne({ _id: id }, { $set: { dagSpec } });
  }

  /**
   * Mark the parent as `awaiting_dag_children` and record what it's waiting on.
   * Mirrors `setWaitingOnChild` shape - the resume Lambda uses this to know
   * which child nodes are still in flight without re-scanning all siblings.
   * Same `abortedAt` guard and boolean return as `setWaitingOnChild`.
   */
  async setWaitingOnDagChildren(
    id: string,
    waitingOnDagChildren: IWaitingOnDagChildren,
    checkpoint?: unknown
  ): Promise<boolean> {
    const setOps: Record<string, unknown> = {
      waitingOnDagChildren,
      status: 'awaiting_dag_children',
    };
    if (checkpoint !== undefined) {
      setOps.checkpoint = checkpoint;
    }
    const result = await this.model.updateOne({ _id: id, abortedAt: { $exists: false } }, { $set: setOps });
    return result.matchedCount > 0;
  }

  /**
   * Clear the waiting marker and transition the parent back to `running`.
   * Same `abortedAt`-not-exists filter as `clearWaitingOnChild` - prevents
   * resurrecting an execution the user aborted mid-DAG.
   */
  async clearWaitingOnDagChildren(id: string): Promise<boolean> {
    const result = await this.model.updateOne(
      { _id: id, abortedAt: { $exists: false } },
      { $unset: { waitingOnDagChildren: '' }, $set: { status: 'running' } }
    );
    return result.modifiedCount > 0;
  }

  /**
   * Lean projection of all DAG children of a parent - enough to compute the
   * ready set and the partial-completion report without loading checkpoints
   * or iteration billing on every completion handler tick.
   */
  /**
   * Batch-read just enough of a set of executions to render them as run
   * summaries. Deliberately projected and deliberately batched: the caller
   * (the QuestMaster v5 graph view) polls while a node runs, and a per-node
   * `findById` would be both an N+1 and a full read of `result`, whose `steps`
   * array carries the entire iteration trace. Mirrors the intent of
   * EXECUTION_LIST_PROJECTION - never pull the heavy fields for a list view.
   */
  async findRunSummariesByIds(ids: string[]): Promise<
    Array<{
      id: string;
      questId: string | null;
      status: AgentExecutionStatus;
      answer: string | null;
      totalIterations: number | null;
      totalCreditsUsed: number | null;
      errorMessage: string | null;
      completedAt: Date | null;
    }>
  > {
    const valid = ids.filter(id => mongoose.Types.ObjectId.isValid(id));
    if (!valid.length) return [];

    const docs = await this.model
      .find(
        { _id: { $in: valid.map(id => new mongoose.Types.ObjectId(id)) } },
        {
          _id: 1,
          questId: 1,
          status: 1,
          'result.answer': 1,
          'result.totalIterations': 1,
          totalCreditsUsed: 1,
          'error.message': 1,
          completedAt: 1,
        }
      )
      .lean<
        Array<{
          _id: mongoose.Types.ObjectId;
          questId?: string;
          status: AgentExecutionStatus;
          result?: { answer?: string; totalIterations?: number };
          totalCreditsUsed?: number;
          error?: { message?: string };
          completedAt?: Date;
        }>
      >();

    return docs.map(doc => ({
      id: String(doc._id),
      // The Quest this run wrote. QuestMaster v5 joins a node's artifacts on it -
      // persistAgentArtifacts stamps `sourceQuestId` with the same value.
      questId: doc.questId ?? null,
      status: doc.status,
      answer: typeof doc.result?.answer === 'string' ? doc.result.answer : null,
      totalIterations: typeof doc.result?.totalIterations === 'number' ? doc.result.totalIterations : null,
      totalCreditsUsed: typeof doc.totalCreditsUsed === 'number' ? doc.totalCreditsUsed : null,
      errorMessage: doc.error?.message ?? null,
      completedAt: doc.completedAt ?? null,
    }));
  }

  async findDagChildrenLean(parentExecutionId: string): Promise<
    Array<{
      _id: unknown;
      dagNodeId?: string;
      status: AgentExecutionStatus;
      result?: unknown;
      error?: { message: string; stack?: string };
      blockedBy?: string[];
      totalCreditsUsed: number;
    }>
  > {
    return this.model
      .find(
        { parentExecutionId, dagNodeId: { $exists: true } },
        { _id: 1, dagNodeId: 1, status: 1, result: 1, error: 1, blockedBy: 1, totalCreditsUsed: 1 }
      )
      .lean();
  }
}

// --- Model & Export ---

export const AgentExecutionModel =
  (mongoose.models['AgentExecution'] as unknown as mongoose.Model<IAgentExecution>) ||
  mongoose.model<IAgentExecution>('AgentExecution', AgentExecutionSchema);

export const agentExecutionRepository = new AgentExecutionRepository(AgentExecutionModel);

export default AgentExecutionModel;
