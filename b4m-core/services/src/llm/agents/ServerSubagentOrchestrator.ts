import { ReActAgent, selectSubagentTools, humanizeToolName } from '@bike4mind/agents';
import type { AgentResult, AgentStep, ThoroughnessLevel, ServerAgentDefinition } from '@bike4mind/agents';
import {
  DELEGATION_TOOLS,
  classifyToolPermission,
  getTextModelCost,
  getTurnsCost,
  type ModelInfo,
  type ThinkingVisibility,
  type TurnUsage,
  usdToCreditsExpected,
} from '@bike4mind/common';
import { resolveDeprecatedModelId } from '@bike4mind/llm-adapters';
import type { ICompletionBackend, ICompletionOptionTools } from '@bike4mind/llm-adapters';
import type { Logger } from '@bike4mind/observability';
import { usdToCreditsStochastic } from '@bike4mind/utils';
import { MemberCreditCapError } from '../../creditService';
import { confirmingServerOf, withoutConfirmPrompt } from '../mcpPendingAction';
import { isModelRequiresSubscriptionError, isOrgModelNotAllowedError, type ModelAdmission } from '../modelAdmission';

/** Maximum delegation depth rendered inline in the UI. Children at this
 * depth and beyond have `delegate_to_agent` stripped so nesting stays bounded. */
export const MAX_SUBAGENT_DEPTH = 3;

/** Tools denied only when a subagent has reached the depth cap. */
const DEPTH_CAP_DENIED = ['delegate_to_agent'];

/**
 * Tools that pass the child permission gate. The delegation tools pass it exactly as they pass
 * the parent's; they are not ungated, since each builds its own orchestrator carrying the same
 * `toolPermissions`, so the grandchild's calls are classified in turn. `decompose_task` is
 * coordinate_task's in-memory capture tool (coordinateTask.ts) and touches nothing.
 */
const CHILD_GATE_EXEMPT_TOOLS: ReadonlySet<string> = new Set([...DELEGATION_TOOLS, 'decompose_task']);

/** The parent run's tool-permission lists, as loaded at the start of its invocation. */
export type SubagentToolPermissions = {
  approvedTools: readonly string[];
  deniedTools: readonly string[];
};

/**
 * Wrap each tool so a call the parent's permission gate would not let through is refused
 * instead of run. A child has no approver to pause for, so `needs_approval` is a refusal
 * that tells the model to hand the step back to the parent, whose gate can ask the user.
 *
 * Confirming MCP servers' tools (github, atlassian) are the exception, but only for the agent that
 * claims the server via `exclusiveMcpServers` (`claimedServers`). Those tools are agent-only, so the
 * parent never holds them and could never take the step back. Their writes only preview and
 * execute on the user's Confirm click, which is the approval the gate would otherwise ask for.
 * Custom agents can claim these servers too. A denied tool is still refused.
 */
export function gateSubagentTools(
  tools: ICompletionOptionTools[],
  permissions: SubagentToolPermissions,
  logger: Logger,
  claimedServers: readonly string[] = []
): ICompletionOptionTools[] {
  return tools.map(tool => {
    const toolName = tool.toolSchema.name;
    if (CHILD_GATE_EXEMPT_TOOLS.has(toolName)) return tool;

    const toolFn: ICompletionOptionTools['toolFn'] = async (parameters, apiKey) => {
      const verdict = classifyToolPermission(toolName, permissions.approvedTools, permissions.deniedTools);
      const confirmingServer = confirmingServerOf(toolName);
      const isClaimedConfirmingTool = confirmingServer !== undefined && claimedServers.includes(confirmingServer);
      if (verdict === 'allowed' || (verdict === 'needs_approval' && isClaimedConfirmingTool)) {
        const result = await tool.toolFn(parameters, apiKey);
        // A gated child has no Confirm card, so a write preview must not point the model at one.
        return confirmingServer ? withoutConfirmPrompt(result) : result;
      }

      logger.warn(`[SubagentOrchestrator] Refused subagent call to "${toolName}" (${verdict})`);
      return verdict === 'denied'
        ? `Error: ${toolName} was not run because the user denied it for this session. Do not retry it.`
        : `Error: ${toolName} was not run because it needs the user's approval, which a subagent cannot ask for. ` +
            `Do not retry it; finish what you can and report that this step needs ${toolName} so the parent agent can run it.`;
    };
    return { ...tool, toolFn };
  });
}

/** Timeout per thoroughness level - very_thorough gets more time for multi-page enumeration */
export const SUBAGENT_TIMEOUT_BY_THOROUGHNESS: Record<ThoroughnessLevel, number> = {
  quick: 2 * 60 * 1000, // 2 minutes
  // 3 min: reduced from 5min to prevent cascading timeouts across multiple delegations.
  // 30-45s was recommended; 3 min is a conservative midpoint to preserve
  // graceful partial-result recovery while still tightening the budget.
  medium: 3 * 60 * 1000,
  very_thorough: 10 * 60 * 1000, // 10 minutes
};

/**
 * Buffer the parent must keep in reserve when polling a Lambda-dispatched child.
 * If the parent's remaining Lambda time drops below this, we self-dispatch via
 * the continuation queue so the parent can resume in a fresh Lambda once the
 * child completes. Sized to leave room for the handoff write + SQS round-trip.
 *
 * Exported so the Agent Executor's resume-after-handoff poller uses the same
 * threshold - if the two drift apart, the parent could self-dispatch from the
 * orchestrator's poll loop and then immediately again from the resume loop
 * (or vice versa), wasting Lambda invocations.
 */
export const PARENT_DEADLINE_BUFFER_MS = 90 * 1000;

/**
 * Wall-clock the parent must have remaining in order to safely run a subagent
 * in-process. If remaining time is below this, the orchestrator dispatches the
 * child to its own Lambda instead - even if the parent has enough time to
 * START the child, an in-process run that exceeds remaining time would be
 * killed mid-execution without producing partial results.
 */
const PARENT_INPROCESS_SAFETY_MS = 60 * 1000;

/** Polling backoff for Lambda-dispatched subagents. Start at 2s, double up to 30s. */
const POLL_INITIAL_MS = 2_000;
const POLL_MAX_MS = 30_000;

/**
 * Snapshot of subagent runtime knobs persisted on a child execution doc when the
 * child is dispatched to its own Lambda. Mirrors `ISubagentConfig` in the database
 * model but kept structurally separate to avoid a cross-package type dependency.
 */
export interface SubagentDispatchConfig {
  agentName: string;
  thoroughness: ThoroughnessLevel;
  maxIterations: number;
  variables?: Record<string, string>;
  attachedFiles?: Array<{ fabFileId: string; filename: string; mimeType?: string }>;
}

/**
 * Terminal status shapes the orchestrator's poll loop expects from `pollChildStatus`.
 * Aligns loosely with `AgentExecutionStatus` but kept here so the orchestrator stays
 * decoupled from the database package.
 */
export interface ChildExecutionStatus {
  status:
    | 'pending'
    | 'running'
    | 'continuing'
    | 'awaiting_permission'
    | 'awaiting_subagent'
    | 'awaiting_dag_children'
    | 'paused'
    | 'completed'
    | 'failed'
    | 'aborted';
  result?: { answer?: string; steps?: AgentStep[]; totalCredits?: number; iterations?: number };
  error?: string;
  abortedAt?: Date;
}

/**
 * Side-channel ref the orchestrator uses to signal the executor that the parent
 * ran out of time mid-poll on a synchronous Lambda-dispatched child. Set on the
 * SHARED ref, NOT thrown - `ReActAgent.executeToolWithQueueFallback` swallows
 * tool exceptions and converts them to "Error: ..." observation strings, so a
 * throw would silently degrade into a regular observation.
 *
 * The executor reads this ref AFTER `runIteration()` returns and, if populated,
 * persists `awaiting_subagent` state + self-dispatches via the continuation queue.
 */
export interface SubagentHandoffSignal {
  awaitingSubagent?: {
    childExecutionId: string;
    agentName: string;
  };
}

/** What a running subagent has spent on its own model calls, and the requests that make it up. */
export interface SubagentSpend {
  credits: number;
  turnUsage?: TurnUsage[];
}

/**
 * Lifecycle hooks that let a caller (e.g., the Agent Executor Lambda) persist
 * subagent execution state alongside the parent's. Optional - when omitted, the
 * orchestrator runs in-process with no external bookkeeping (matches the
 * ChatCompletionProcess flow).
 */
export interface ServerSubagentTracker {
  /**
   * Called once when the subagent is about to start. Returns an opaque tracking
   * id (e.g., child AgentExecutionDoc id) that the orchestrator passes back to
   * subsequent hooks so callers can correlate events.
   */
  onStart(info: {
    agentName: string;
    task: string;
    model: string;
    thoroughness: ThoroughnessLevel;
    maxIterations: number;
    /** Whether this child will run as a background execution (independent of the parent's lifecycle). */
    isBackground: boolean;
    /**
     * True when the child will be dispatched to its own Lambda (either background OR
     * sync-with-handoff). Trackers should create the child doc in `pending` status so
     * the dispatched Lambda can CAS-claim it. When false (in-process), the tracker can
     * create with `running` directly since the agent runs immediately in this Lambda.
     */
    willDispatchToLambda: boolean;
    /**
     * The execution id of the direct parent that is spawning this child.
     * Defaults to the top-level execution id when omitted. Set by
     * `createDelegateToAgentTool` for grandchildren so the tracker can emit the
     * correct parent scope on WS events and persist the right `parentExecutionId`
     * in the DB, enabling correct store placement on the client.
     */
    parentExecutionId?: string;
  }): Promise<string>;

  /**
   * Called for each notable agent step so callers can stream nested progress
   * to the parent's UI.
   *
   * Best-effort delivery: the orchestrator dispatches step events with
   * fire-and-forget `.catch()` so a slow consumer cannot stall the agent loop.
   * Implementations must tolerate out-of-order arrival under backpressure.
   *
   * `readSpend` prices what the run has spent up to the moment it is called. It copies the agent's state, so
   * call it at most once per iteration.
   */
  onStep?(info: {
    childExecutionId: string;
    agentName: string;
    step: AgentStep;
    iteration: number;
    readSpend: () => SubagentSpend;
  }): Promise<void>;

  /**
   * Called for each token delta emitted by the subagent's streaming LLM call
   * within a single iteration. Lets the UI render partial responses live
   * instead of blacking out for 3-5s between steps. Same best-effort delivery
   * contract as `onStep` - fire-and-forget, slow consumer can drop events.
   * `iteration` is 0-indexed, matching the wire convention used by `onStep`.
   */
  onTextDelta?(info: { childExecutionId: string; agentName: string; iteration: number; delta: string }): Promise<void>;

  /**
   * Humanized in-flight status string for the child (e.g. "Searching...",
   * "Working..."). Fired alongside `onStep` for every `action` step the
   * child agent emits. Trackers forward this to the client via a `subagent_progress`
   * WS event keyed by `childExecutionId` so the UI can render what the child is
   * doing right now instead of a static "running" label. Optional - when omitted,
   * the orchestrator falls back to the legacy parent `onProgress` channel for
   * backward compatibility with callers that don't render per-child status.
   */
  onChildProgress?(info: { childExecutionId: string; status: string }): Promise<void>;

  /** Called once on successful completion of the subagent. */
  onComplete(info: { childExecutionId: string; result: ServerAgentExecutionResult }): Promise<void>;

  /**
   * Called once on failure (including timeouts). `partialResult` is included when
   * the orchestrator was able to recover partial output before the failure.
   */
  onFailure(info: {
    childExecutionId: string;
    error: string;
    isTimeout: boolean;
    partialResult?: ServerAgentExecutionResult;
  }): Promise<void>;

  /**
   * Called when the child needs to run in its own Lambda invocation rather than
   * in-process - either because `background: true` was requested OR because the
   * parent's remaining Lambda time is insufficient for the child's thoroughness
   * budget. Implementations should persist `subagentConfig` on the child doc and
   * publish to the dispatch queue.
   */
  onLambdaDispatch?(info: {
    childExecutionId: string;
    subagentConfig: SubagentDispatchConfig;
    isBackground: boolean;
    /** Delegation depth of the child being dispatched. The dispatched Lambda
     * must forward this to its orchestrator so the depth cap fires at the correct level. */
    depth?: number;
  }): Promise<void>;

  /**
   * Poll the child execution's current status. Used during the synchronous
   * Lambda-dispatched path to wait for the child to finish. Returning `null` means
   * "child doc disappeared" - orchestrator treats this as a failure.
   */
  pollChildStatus?(childExecutionId: string): Promise<ChildExecutionStatus | null>;

  /** Propagate an abort from the parent to the dispatched child. */
  abortChild?(childExecutionId: string): Promise<void>;
}

/**
 * Dependencies required by the server-side orchestrator
 */
export interface ServerOrchestratorDeps {
  /** `chargedModel` prices the `totalCredits` fallback for a run on `substituteId`. */
  substituteIdentity?: { substituteId: string; identityId: string; displayName?: string; chargedModel?: ModelInfo };
  userId: string;
  llm: ICompletionBackend;
  logger: Logger;
  /** Parent's already-built tools (both B4M native + MCP) */
  parentTools: ICompletionOptionTools[];
  /**
   * Tools a subagent can opt into ONLY by explicitly naming them (or a matching
   * wildcard) in its `allowedTools`. Unlike `parentTools`, these are NOT granted
   * under the "no allowedTools ⇒ allow all" default — they require a deliberate
   * opt-in (see `filterOptInTools`). Kept separate from `parentTools` so they
   * never leak into the parent's own toolbelt; used for launch-gated capabilities
   * like Lattice that a delegated agent may need but that shouldn't be forced on
   * every run. Deduped against `parentTools` when merged, so enabling the
   * capability on the parent run doesn't double-register the tool.
   */
  optInTools?: ICompletionOptionTools[];
  /** Abort signal from the parent request (user cancellation, Lambda timeout) */
  signal?: AbortSignal;
  /** Available models for credit computation */
  availableModels?: ModelInfo[];
  /** Callback to send progress updates to the client during subagent execution */
  onProgress?: (status: string) => Promise<void>;
  /** Extended thinking configuration to propagate to subagents */
  thinking?: { enabled: boolean; budget_tokens: number };
  /** Reasoning visibility for the caller; each subagent withholds what it may not see. */
  thinkingVisibility?: ThinkingVisibility;
  /**
   * Artifact-emission guidance appended to every spawned subagent's system
   * prompt (optional). Set by the Agent Executor when the admin `EnableArtifacts`
   * setting is on so subagents - including DAG worker nodes - emit `<artifact>`
   * tags in their answers, which the parent then surfaces on the completion.
   * Omitted (unchanged behavior) when artifacts are off or the caller is a
   * context that doesn't inject it (e.g. ChatCompletionProcess).
   */
  artifactEmissionPrompt?: string;
  /**
   * Resolve a fresh LLM backend for the given model ID.
   * Used when agentDef.model requires a different provider than the parent's backend
   * (e.g., agent needs Bedrock but parent uses OpenAI).
   */
  resolveBackend?: (modelId: string) => ICompletionBackend | null;
  /**
   * Optional tracker for persisting subagent execution lifecycle (Phase 2).
   * Used by the Agent Executor Lambda to record child AgentExecutionDocs;
   * unused by ChatCompletionProcess where subagents stay in-process only.
   */
  tracker?: ServerSubagentTracker;
  /**
   * Returns the parent Lambda's remaining wall-clock time in milliseconds.
   * When provided, the orchestrator uses this to decide whether to run a subagent
   * in-process or dispatch it to its own Lambda. Omit (or have it return Infinity)
   * for callers that never run under a Lambda deadline.
   */
  getRemainingTimeMs?: () => number;
  /**
   * Mutable side-channel ref the orchestrator populates when the parent runs out of
   * time mid-poll on a sync Lambda-dispatched child. See `SubagentHandoffSignal`.
   */
  handoffSignal?: SubagentHandoffSignal;
  /**
   * Current delegation depth of this orchestrator instance.
   * 1 = direct child of the top-level execution, 2 = grandchild, etc.
   * When depth >= MAX_SUBAGENT_DEPTH, `delegate_to_agent` is stripped from the
   * child's tool list to enforce the UI depth cap. Defaults to 1.
   */
  depth?: number;
  /**
   * Returns true when the delegating user is at or over their organization's
   * per-member credit cap. Checked before any in-process delegation starts -
   * unlike the Lambda-dispatched path (`processSubagentDispatch`), an in-process
   * run has no separate pre-flight gate of its own. Omitted (no-op) by callers
   * with no organization context (Slack, voice API, embed) or that already gate
   * the whole request upstream (ChatCompletionProcess's credit reservation).
   * May return a Promise: a caller whose only fresh usage figure lives in the
   * database (rather than an in-memory snapshot already known not to be stale)
   * needs to read it at call time, not just close over one fetched earlier.
   */
  checkMemberCreditCap?: () => boolean | Promise<boolean>;
  /**
   * Returns true when the payer's balance cannot cover the first iteration of a subagent on
   * `model`. Checked before an in-process delegation only: a Lambda-dispatched child runs the
   * same admission in `processSubagentDispatch`. Omitted when credits are not enforced.
   */
  checkInsufficientCredits?: (model: string) => boolean | Promise<boolean>;
  /**
   * Set when the parent runs under the agent executor's permission gate: every child tool
   * call is then classified against these lists and refused unless `allowed` (see
   * `gateSubagentTools`). Omitted by ungated parents (ChatCompletionProcess), whose
   * children stay ungated like the parent itself.
   */
  toolPermissions?: SubagentToolPermissions;
  /**
   * The delegating user's model admission. When set, an in-process delegation asserts the
   * resolved model before it runs, matching the dispatched path's own check in
   * `processSubagentDispatch` (apps/workers agentExecutor.ts). User/org agent definitions are
   * already filtered by `admitAgentDefinitions`; this is what covers a built-in's pinned model.
   */
  modelAdmission?: Pick<ModelAdmission, 'assert'>;
}

/**
 * Options for spawning a server-side subagent
 */
export interface ServerSpawnOptions {
  task: string;
  agentDef: ServerAgentDefinition;
  thoroughness?: ThoroughnessLevel;
  variables?: Record<string, string>;
  attachedFiles?: Array<{ fabFileId: string; filename: string; mimeType?: string }>;
}

/**
 * Result of a background dispatch - no execution result is available yet; the
 * caller surfaces the child execution id to the LLM so it can be referenced later.
 */
export interface BackgroundDispatchResult {
  childExecutionId: string;
  agentName: string;
  thoroughness: ThoroughnessLevel;
}

/**
 * Result from a server-side subagent execution
 */
export interface ServerAgentExecutionResult extends AgentResult {
  agentName: string;
  thoroughness: ThoroughnessLevel;
  summary: string;
  /** Model the delegation actually ran on, for cost attribution by the caller. */
  model: string;
  /**
   * True when the run's spend is billed by its tracked child execution (the tracker's
   * `onComplete`/`onFailure` for an in-process run, the child's own Lambda for a dispatched
   * one), so the delegating tool must not report it for billing again.
   */
  billedByTracker?: boolean;
}

/** Thrown before an in-process delegation the payer's balance cannot start. */
export class InsufficientSubagentCreditsError extends Error {
  constructor() {
    super('Insufficient credits to run subagent');
    this.name = 'InsufficientSubagentCreditsError';
  }
}

type PricedUsage = Pick<
  AgentResult['completionInfo'],
  'totalInputTokens' | 'totalOutputTokens' | 'totalCacheReadTokens' | 'totalCacheWriteTokens' | 'turnUsage'
>;

const SPENT_RESULT = Symbol('subagentSpentResult');

/** The usage a delegateToAgent run spent before it threw, so the caller can bill it. */
export function spentResultOf(error: unknown): ServerAgentExecutionResult | undefined {
  return error instanceof Error
    ? (error as Error & { [SPENT_RESULT]?: ServerAgentExecutionResult })[SPENT_RESULT]
    : undefined;
}

/**
 * Server-side SubagentOrchestrator
 *
 * Simplified version of the CLI's SubagentOrchestrator, designed for
 * server/Lambda environments. No hooks, no background execution,
 * no permission prompts, no filesystem-based agent loading.
 */
export class ServerSubagentOrchestrator {
  private deps: ServerOrchestratorDeps;

  constructor(deps: ServerOrchestratorDeps) {
    this.deps = deps;
  }

  /**
   * Pick the model a subagent runs on, together with a backend that can serve it.
   *
   * The two must always travel together. Pairing a model id with a provider that
   * cannot serve it - e.g. an agent defaulting to a Bedrock inference-profile id
   * (`global.anthropic.*`) on a deployment whose catalog carries only the
   * direct-vendor rows - sends a foreign id to the parent's provider, which
   * rejects it (404 not_found_error) and kills the subagent before its first
   * step. So we walk `fallbackModels` and finally degrade to the parent's model
   * as well as its backend. Degrading is always preferable: a subagent on a
   * weaker model still returns work, whereas a 404 loses the whole delegation.
   *
   * `resolveBackend` signals "not serviceable" three ways, all treated alike:
   * null (no catalog row backs the id), `UnsupportedAdapterFamilyError` (a
   * family this build cannot construct - deliberately loud so it is not confused
   * with a missing credential), and `<provider> API key is expired`. The latter
   * two THROW, so the loop catches per candidate - letting one escape would
   * discard every remaining rung including the degradation this exists for.
   * See `getLlmByModel` + `backendForAdapterFamily` in @bike4mind/llm-adapters.
   *
   * A candidate the caller's plan does not cover (the free-tier gate) is skipped the same way, so a free
   * account's subagent degrades instead of failing. Every other admission refusal is left for
   * `assertModelAdmitted` to raise.
   */
  private async resolveAgentRuntime(
    agentDef: ServerAgentDefinition
  ): Promise<{ llm: ICompletionBackend; model: string }> {
    const parent = { llm: this.deps.llm, model: this.deps.llm.currentModel };
    if (!agentDef.model) return parent;
    // An agent can stay pinned to a retired id; map it to the successor before any backend lookup.
    const pinnedModel = resolveDeprecatedModelId(agentDef.model, 'subagentOrchestrator');
    if (pinnedModel === parent.model) return parent;

    // No resolver wired: serviceability can't be tested, so keep the historical
    // same-provider assumption. Every production construction site now passes one
    // (delegateToAgent, coordinateTask, and the dispatched-subagent handler), so
    // this is the harness/test path - if a new caller omits it, an agent on a
    // foreign model id reaches this branch and 404s exactly as before.
    if (!this.deps.resolveBackend) return { llm: parent.llm, model: pinnedModel };

    const candidates = [
      pinnedModel,
      ...(agentDef.fallbackModels ?? []).map(m => resolveDeprecatedModelId(m, 'subagentOrchestrator')),
    ];
    for (const model of candidates) {
      // The parent's own backend already serves this id; no need to build another.
      if (model === parent.model) return parent;
      if (await this.isPaidOnlyForCaller(model)) {
        this.deps.logger.warn(
          `🤖⚠️ [SubagentOrchestrator] "${model}" needs a paid plan or is not allowed by the organization; ` +
            'trying the next candidate'
        );
        continue;
      }
      let backend: ICompletionBackend | null;
      try {
        backend = this.deps.resolveBackend(model);
      } catch (err) {
        // An expired key or unknown adapter family means this candidate is not
        // serviceable here - the same signal as null, so keep walking.
        this.deps.logger.warn(
          `🤖⚠️ [SubagentOrchestrator] "${model}" is not serviceable ` +
            `(${err instanceof Error ? err.message : String(err)}); trying the next candidate`
        );
        continue;
      }
      if (!backend) continue;
      backend.currentModel = model;
      if (model === pinnedModel) {
        this.deps.logger.info(
          `🤖🔄 [SubagentOrchestrator] Resolved fresh backend for agent model "${model}" ` +
            `(parent uses "${parent.model}")`
        );
      } else {
        this.deps.logger.warn(
          `🤖⚠️ [SubagentOrchestrator] "${pinnedModel}" is not serviceable; ` +
            `"${agentDef.name}" falling back to "${model}"`
        );
      }
      return { llm: backend, model };
    }

    this.deps.logger.warn(
      `🤖⚠️ [SubagentOrchestrator] No serviceable model for "${agentDef.name}" ` +
        `(tried ${candidates.join(', ')}); running on the parent's model "${parent.model}"`
    );
    return parent;
  }

  private async isPaidOnlyForCaller(model: string): Promise<boolean> {
    try {
      await this.deps.modelAdmission?.assert(model);
      return false;
    } catch (err) {
      return isModelRequiresSubscriptionError(err) || isOrgModelNotAllowedError(err);
    }
  }

  /** Throws the admission error itself, the same message the dispatched path records on its failed child. */
  private async assertModelAdmitted(agentName: string, model: string): Promise<void> {
    try {
      await this.deps.modelAdmission?.assert(model);
    } catch (err) {
      this.deps.logger.warn('[ModelAdmission] Refusing subagent model', {
        agent: agentName,
        model,
        reason: err instanceof Error ? err.message : String(err),
      });
      throw err;
    }
  }

  /** The USD cost of a run's token usage (priced on the requested model for a substituted run, else `effectiveModel`); undefined for an unknown model. */
  private usageCostUsd(usage: PricedUsage, effectiveModel: string): number | undefined {
    const sub = this.deps.substituteIdentity;
    const modelInfo =
      sub?.chargedModel && effectiveModel === sub.substituteId
        ? sub.chargedModel
        : this.deps.availableModels?.find(m => m.id === effectiveModel);
    if (!modelInfo) return undefined;
    const { totalInputTokens, totalOutputTokens, totalCacheReadTokens, totalCacheWriteTokens, turnUsage } = usage;
    // Cache-aware so this fallback stays on the same basis as the cache-aware
    // costUsd recorded by delegateToAgent's onCredits (see #151) - otherwise a
    // fallback-computed credit sits next to a cache-aware cost in the same row.
    // Per request when the agent reports it: long-context tiers are chosen per request.
    return turnUsage?.length
      ? getTurnsCost(modelInfo, turnUsage)
      : getTextModelCost(
          modelInfo,
          totalInputTokens,
          totalOutputTokens,
          totalCacheReadTokens ?? 0,
          totalCacheWriteTokens ?? 0,
          totalInputTokens + (totalCacheReadTokens ?? 0) + (totalCacheWriteTokens ?? 0)
        );
  }

  /** Fills `totalCredits` from token usage when the agent did not report it. */
  private priceCompletion(completionInfo: AgentResult['completionInfo'], effectiveModel: string): void {
    if (completionInfo.totalCredits === undefined) {
      const usdCost = this.usageCostUsd(completionInfo, effectiveModel);
      if (usdCost !== undefined) {
        completionInfo.totalCredits = usdToCreditsStochastic(usdCost);
      } else if (this.deps.availableModels) {
        // Model absent from availableModels: credits stay unset and the delegation's
        // cost is lost from the usage events. Warn so the miss rate is observable (#152).
        this.deps.logger.warn(
          `[SubagentOrchestrator] cannot compute credits: model "${effectiveModel}" not in availableModels`
        );
      }
    }
  }

  async delegateToAgent(options: ServerSpawnOptions): Promise<ServerAgentExecutionResult> {
    const { task, agentDef, thoroughness, variables, attachedFiles } = options;

    if (await this.deps.checkMemberCreditCap?.()) {
      this.deps.logger.warn('[Credits] Member credit cap reached; refusing in-process delegation', {
        agent: agentDef.name,
      });
      throw new MemberCreditCapError();
    }

    // Resolved BEFORE the dispatch decision below: the Lambda paths persist
    // `effectiveModel` on the child doc, and the child re-resolves its backend
    // from that id alone - so an unserviceable id has to be replaced here or
    // the child Lambda dies on "Failed to create LLM backend".
    const { llm: effectiveLlm, model: effectiveModel } = await this.resolveAgentRuntime(agentDef);
    await this.assertModelAdmitted(agentDef.name, effectiveModel);
    const effectiveThoroughness = thoroughness || agentDef.defaultThoroughness;
    const maxIterations = agentDef.maxIterations[effectiveThoroughness];

    // If the parent's remaining Lambda time is insufficient for an in-process run of
    // this subagent's thoroughness budget, dispatch the child to its own Lambda and
    // poll instead. Parent-owned timeouts always rule: running in-process when we know
    // the parent will be killed mid-execution would lose all work + tracker state.
    if (this.shouldDispatchToLambda(effectiveThoroughness)) {
      return this.dispatchAndPollSubagent({
        agentDef,
        task,
        thoroughness: effectiveThoroughness,
        maxIterations,
        variables,
        attachedFiles,
        effectiveModel,
      });
    }

    if (await this.deps.checkInsufficientCredits?.(effectiveModel)) {
      this.deps.logger.warn('[Credits] Balance cannot cover a subagent iteration; refusing in-process delegation', {
        agent: agentDef.name,
        model: effectiveModel,
      });
      throw new InsufficientSubagentCreditsError();
    }

    // Build denied list: agent's deniedTools + depth cap enforcement.
    // Allow delegate_to_agent at depth < MAX_SUBAGENT_DEPTH so children can
    // spawn grandchildren; deny it at the cap to bound recursion.
    const currentDepth = this.deps.depth ?? 1;
    const deniedTools = [
      ...(agentDef.deniedTools || []),
      ...(currentDepth >= MAX_SUBAGENT_DEPTH ? DEPTH_CAP_DENIED : []),
    ];

    // Filter parent's tools for the subagent, then merge in any opt-in tools the
    // agent explicitly requested (e.g. Lattice). Opt-in tools require an explicit
    // `allowedTools` match — they're never granted by the allow-all default — and
    // are deduped against the parent set. The save tool's lake companions are not paired here:
    // `allowedTools` is an explicit whitelist, which the agent paths never pair past (pairDataLakeTools).
    const selectedTools = selectSubagentTools(
      this.deps.parentTools,
      this.deps.optInTools ?? [],
      agentDef.allowedTools,
      deniedTools
    );
    const filteredTools = this.deps.toolPermissions
      ? gateSubagentTools(
          selectedTools,
          this.deps.toolPermissions,
          this.deps.logger,
          agentDef.exclusiveMcpServers ?? []
        )
      : selectedTools;

    // Substitute variables in system prompt
    let systemPrompt = agentDef.systemPrompt;
    // Use split/join instead of regex to avoid injection via special replacement patterns
    systemPrompt = systemPrompt.split('$TASK').join(task);
    if (variables) {
      for (const [key, value] of Object.entries(variables)) {
        systemPrompt = systemPrompt.split(`$${key}`).join(value);
      }
    }

    this.deps.logger.info(
      `🤖🚀 [SubagentOrchestrator] Spawning "${agentDef.name}" with ${filteredTools.length} tools, ` +
        `model: ${effectiveModel}, ` +
        `thoroughness: ${effectiveThoroughness}, max iterations: ${maxIterations}`,
      // Surface the namespaced MCP tool names (e.g. atlassian__*) so both spawn
      // paths (in-process delegate + Lambda re-dispatch) show WHICH MCP tools
      // the subagent got, not just a count. This is the log that read "0 tools"
      // when MCP wiring was missing.
      { mcpToolNames: filteredTools.map(t => t.toolSchema?.name).filter((n): n is string => !!n && n.includes('__')) }
    );

    // Notify tracker (if any) BEFORE constructing the agent so the child execution
    // doc exists by the time the first `onStep` callback fires.
    let childExecutionId: string | undefined;
    if (this.deps.tracker) {
      try {
        childExecutionId = await this.deps.tracker.onStart({
          agentName: agentDef.name,
          task,
          model: effectiveModel,
          thoroughness: effectiveThoroughness,
          maxIterations,
          isBackground: false,
          willDispatchToLambda: false,
        });
      } catch (err) {
        // Tracker failures must not abort the agent - fall back to untracked execution.
        this.deps.logger.warn(
          `🤖⚠️ [SubagentOrchestrator] tracker.onStart failed; continuing without tracking: ${
            err instanceof Error ? err.message : String(err)
          }`
        );
      }
    }

    const effectiveModelInfo = this.deps.availableModels?.find(m => m.id === effectiveModel);
    const agent = new ReActAgent({
      userId: this.deps.userId,
      logger: this.deps.logger,
      llm: effectiveLlm,
      model: effectiveModel,
      ...(this.deps.substituteIdentity && effectiveModel === this.deps.substituteIdentity.substituteId
        ? {
            modelIdentityId: this.deps.substituteIdentity.identityId,
            modelDisplayName: this.deps.substituteIdentity.displayName,
          }
        : {}),
      tools: filteredTools,
      maxIterations,
      systemPrompt,
      thinking: this.deps.thinking,
      thinkingVisibility: this.deps.thinkingVisibility,
      modelBackend: effectiveModelInfo?.backend,
      modelAdapterFamily: effectiveModelInfo?.adapterFamily,
      // Appended AFTER `systemPrompt` in getSystemPrompt(); only present when the
      // host opted into artifacts, so subagents emit <artifact> tags to bubble up.
      ...(this.deps.artifactEmissionPrompt && { artifactEmissionPrompt: this.deps.artifactEmissionPrompt }),
    });

    // Wire up progress updates so the client sees live status during subagent
    // execution. Prefer the tracker's per-child channel (`onChildProgress` ->
    // `subagent_progress` WS event) when available so `SubagentStepNest` can
    // render the humanized status under the correct child. Fall back to
    // the parent's `onProgress` channel only when no tracker is wired, since
    // routing child status through the parent's `progress` event clobbers the
    // parent's own status and drops the child correlation.
    if (this.deps.tracker?.onChildProgress && childExecutionId) {
      const onChildProgress = this.deps.tracker.onChildProgress;
      const childId = childExecutionId;
      agent.on('action', (step: AgentStep) => {
        const action = humanizeToolName(step.metadata?.toolName);
        const status = action ? `${action}...` : 'Working...';
        // Match the `onStep` forwarding pattern: log on failure rather than
        // swallow silently. A WS send failure here is best-effort UX (the user
        // briefly sees a stale label) but the agent run continues either way -
        // log so the failure is at least visible in CloudWatch.
        onChildProgress({ childExecutionId: childId, status }).catch(err => {
          this.deps.logger.warn(`🤖⚠️ [SubagentOrchestrator] tracker.onChildProgress failed: ${err}`);
        });
      });
    } else if (this.deps.onProgress) {
      const onProgress = this.deps.onProgress;
      agent.on('action', (step: AgentStep) => {
        const action = humanizeToolName(step.metadata?.toolName);
        const status = action ? `${action}...` : 'Working...';
        onProgress(status).catch(() => {});
      });
    }

    // Wire up structured step streaming for nested progress.
    // Distinct from `onProgress` (humanized text) so the parent can render typed
    // step events with parent/child correlation.
    if (this.deps.tracker?.onStep && childExecutionId) {
      const tracker = this.deps.tracker;
      const childId = childExecutionId;
      const agentName = agentDef.name;
      const readSpend = (): SubagentSpend => {
        const usage = agent.toCheckpoint();
        return {
          credits:
            usage.totalCredits > 0
              ? usage.totalCredits
              : usdToCreditsExpected(this.usageCostUsd(usage, effectiveModel) ?? 0),
          turnUsage: usage.turnUsage,
        };
      };
      const forwardStep = (step: AgentStep) => {
        // `getIteration()` is a cheap accessor - `toCheckpoint()` would
        // deep-clone messages/steps/confidenceLog on every step event.
        // ReActAgent increments `iterations` to 1 before emitting the first
        // step, so `getIteration()` returns 1 during iteration 1. The wire
        // convention (mirrored in `agentExecutor.ts` parent emission) is
        // 0-indexed, so subtract 1 to keep parent and child on the same axis.
        const iteration = Math.max(0, agent.getIteration() - 1);
        tracker.onStep!({ childExecutionId: childId, agentName, step, iteration, readSpend }).catch(err => {
          this.deps.logger.warn(`🤖⚠️ [SubagentOrchestrator] tracker.onStep failed: ${err}`);
        });
      };
      agent.on('thought', forwardStep);
      agent.on('action', forwardStep);
      agent.on('observation', forwardStep);
      agent.on('final_answer', forwardStep);

      // Forward streaming text deltas so the parent's UI can render partial
      // responses live. Skipped when the tracker doesn't implement
      // onTextDelta so legacy trackers keep the same payload volume.
      if (tracker.onTextDelta) {
        const onTextDelta = tracker.onTextDelta.bind(tracker);
        agent.on('text_delta', ({ delta, iteration }) => {
          onTextDelta({ childExecutionId: childId, agentName, iteration, delta }).catch(err => {
            this.deps.logger.warn(`🤖⚠️ [SubagentOrchestrator] tracker.onTextDelta failed: ${err}`);
          });
        });
      }
    }

    // Combine parent abort signal with a per-subagent timeout (scaled by thoroughness)
    // to prevent indefinite hangs from slow MCP tools or network issues.
    const timeoutMs = SUBAGENT_TIMEOUT_BY_THOROUGHNESS[effectiveThoroughness];
    const timeoutSignal = AbortSignal.timeout(timeoutMs);
    const combinedSignal = this.deps.signal ? AbortSignal.any([this.deps.signal, timeoutSignal]) : timeoutSignal;

    // Append structured file context so the subagent has exact filenames and fabFileIds
    let taskWithFiles = task;
    if (attachedFiles?.length) {
      const fileLines = attachedFiles.map(
        f => `  - "${f.filename}" (${f.mimeType || 'unknown'}) → fabFileId: ${f.fabFileId}`
      );
      taskWithFiles += `\n\n[ATTACHED FILES — Use these fabFileId values when calling upload tools. Use the exact filename and fabFileId provided.]\n${fileLines.join('\n')}`;
    }

    const billedByTracker = childExecutionId !== undefined;
    const startTime = Date.now();
    try {
      const result = await agent.run(taskWithFiles, { maxIterations, signal: combinedSignal, maxHistoryIterations: 4 });
      const duration = Date.now() - startTime;

      this.priceCompletion(result.completionInfo, effectiveModel);

      const summary = this.summarizeResult(result, agentDef);

      this.deps.logger.info(
        `🤖✅ [SubagentOrchestrator] Agent "${agentDef.name}" completed in ${duration}ms, ` +
          `${result.completionInfo.iterations} iterations, ${result.completionInfo.totalTokens} tokens, ` +
          `${result.completionInfo.totalCredits ?? 0} credits` +
          `${summary}`
      );

      const finalResult: ServerAgentExecutionResult = {
        ...result,
        agentName: agentDef.name,
        thoroughness: effectiveThoroughness,
        summary,
        model: effectiveModel,
        billedByTracker,
      };

      if (this.deps.tracker && childExecutionId) {
        try {
          await this.deps.tracker.onComplete({ childExecutionId, result: finalResult });
        } catch (err) {
          this.deps.logger.warn(
            `🤖⚠️ [SubagentOrchestrator] tracker.onComplete failed: ${err instanceof Error ? err.message : String(err)}`
          );
        }
      }

      return finalResult;
    } catch (error) {
      // Graceful timeout handling: return partial results instead of losing all work
      const isAbortError = error instanceof Error && (error.name === 'AbortError' || error.message.includes('aborted'));

      // The tokens spent before the run ended are billed like a completed run's, whether it timed
      // out or failed.
      const usage = agent.toCheckpoint();
      const spent: AgentResult['completionInfo'] = {
        totalTokens: usage.totalTokens,
        totalInputTokens: usage.totalInputTokens,
        totalOutputTokens: usage.totalOutputTokens,
        totalCacheReadTokens: usage.totalCacheReadTokens,
        totalCacheWriteTokens: usage.totalCacheWriteTokens,
        turnUsage: usage.turnUsage,
        totalCredits: usage.totalCredits > 0 ? usage.totalCredits : undefined,
        iterations: 0,
        toolCalls: agent.getToolCallCount(),
        reachedMaxIterations: false,
      };
      this.priceCompletion(spent, effectiveModel);

      if (isAbortError) {
        const duration = Date.now() - startTime;
        this.deps.logger.warn(
          `⚠️ [SubagentOrchestrator] Agent "${agentDef.name}" timed out after ${duration}ms, returning partial results`
        );

        // Build partial result from whatever the agent accumulated
        const partialAnswer =
          agent
            .getSteps()
            .filter(s => s.type === 'observation' || s.type === 'thought')
            .map(s => s.content)
            .join('\n\n') || 'Agent timed out before producing results.';

        const partialResult: AgentResult = {
          finalAnswer: partialAnswer,
          steps: agent.getSteps(),
          completionInfo: spent,
        };

        const summary = this.summarizeResult(partialResult, agentDef);
        const partialServerResult: ServerAgentExecutionResult = {
          ...partialResult,
          agentName: agentDef.name,
          thoroughness: effectiveThoroughness,
          summary: `⚠️ **Partial results (timed out after ${Math.round(duration / 1000)}s)**\n\n${summary}`,
          model: effectiveModel,
          billedByTracker,
        };

        if (this.deps.tracker && childExecutionId) {
          try {
            await this.deps.tracker.onFailure({
              childExecutionId,
              error: error instanceof Error ? error.message : String(error),
              isTimeout: true,
              partialResult: partialServerResult,
            });
          } catch (err) {
            this.deps.logger.warn(
              `🤖⚠️ [SubagentOrchestrator] tracker.onFailure failed: ${err instanceof Error ? err.message : String(err)}`
            );
          }
        }

        return partialServerResult;
      }

      // Non-abort error - notify tracker, then rethrow, carrying what the run spent for its payer.
      const failedResult: ServerAgentExecutionResult = {
        finalAnswer: '',
        steps: agent.getSteps(),
        completionInfo: spent,
        agentName: agentDef.name,
        thoroughness: effectiveThoroughness,
        summary: '',
        model: effectiveModel,
        billedByTracker,
      };
      if (error instanceof Error) Object.assign(error, { [SPENT_RESULT]: failedResult });
      if (this.deps.tracker && childExecutionId) {
        try {
          await this.deps.tracker.onFailure({
            childExecutionId,
            error: error instanceof Error ? error.message : String(error),
            isTimeout: false,
            partialResult: failedResult,
          });
        } catch (err) {
          this.deps.logger.warn(
            `🤖⚠️ [SubagentOrchestrator] tracker.onFailure failed: ${err instanceof Error ? err.message : String(err)}`
          );
        }
      }
      throw error;
    } finally {
      // Defensive cleanup: the agent goes out of scope so listeners are
      // collected with it, but explicit removal avoids any chance of stray
      // emissions (e.g., async tool callbacks finishing after `run()` returns).
      agent.removeAllListeners();
    }
  }

  /**
   * Dispatch a subagent to its own Lambda invocation without waiting for it. Returns
   * immediately once the child doc is created and the dispatch is published.
   *
   * The parent's iteration continues with a structured result that surfaces the
   * `childExecutionId` so the client can correlate the eventual `subagent_completed`
   * WS event with the original tool call. Background children outlive their parent -
   * the parent's `completed` WS event may fire before the child finishes.
   */
  async dispatchBackgroundAgent(options: ServerSpawnOptions): Promise<BackgroundDispatchResult> {
    const { task, agentDef, thoroughness, variables, attachedFiles } = options;

    if (!this.deps.tracker?.onStart || !this.deps.tracker.onLambdaDispatch) {
      throw new Error(
        'delegate_to_agent: background mode requires a tracker that implements onStart and onLambdaDispatch'
      );
    }

    // Same resolution as the sync path: the background child re-resolves its
    // backend from the persisted model id, so it must be one this deployment
    // can actually serve. The backend built here is discarded - the child
    // Lambda constructs its own.
    const { model: effectiveModel } = await this.resolveAgentRuntime(agentDef);
    const effectiveThoroughness = thoroughness || agentDef.defaultThoroughness;
    const maxIterations = agentDef.maxIterations[effectiveThoroughness];

    this.deps.logger.info(
      `🤖🚀 [SubagentOrchestrator] Background-dispatching "${agentDef.name}" ` +
        `(model: ${effectiveModel}, thoroughness: ${effectiveThoroughness}, maxIterations: ${maxIterations})`
    );

    const childExecutionId = await this.deps.tracker.onStart({
      agentName: agentDef.name,
      task,
      model: effectiveModel,
      thoroughness: effectiveThoroughness,
      maxIterations,
      isBackground: true,
      willDispatchToLambda: true,
    });

    await this.deps.tracker.onLambdaDispatch({
      childExecutionId,
      subagentConfig: {
        agentName: agentDef.name,
        thoroughness: effectiveThoroughness,
        maxIterations,
        variables,
        attachedFiles,
      },
      isBackground: true,
      depth: this.deps.depth,
    });

    return {
      childExecutionId,
      agentName: agentDef.name,
      thoroughness: effectiveThoroughness,
    };
  }

  /**
   * Returns true when the orchestrator should dispatch a child to its own Lambda
   * rather than running in-process. Triggered when the parent's remaining wall-clock
   * minus a safety buffer is less than the child's worst-case thoroughness budget.
   *
   * Returns false when `getRemainingTimeMs` is not provided (no Lambda deadline) so
   * non-Lambda callers (e.g., `ChatCompletionProcess`) keep the existing in-process
   * behaviour.
   */
  private shouldDispatchToLambda(thoroughness: ThoroughnessLevel): boolean {
    if (!this.deps.getRemainingTimeMs) return false;
    const remaining = this.deps.getRemainingTimeMs();
    if (!Number.isFinite(remaining)) return false;
    const budgetMs = SUBAGENT_TIMEOUT_BY_THOROUGHNESS[thoroughness];
    return remaining - PARENT_INPROCESS_SAFETY_MS < budgetMs;
  }

  /**
   * Sync dispatch path: create the child doc, kick the child Lambda, and poll until
   * the child reaches a terminal state. If the parent itself runs out of time mid-poll,
   * set `handoffSignal.awaitingSubagent` and return a placeholder. The executor reads
   * the signal after `runIteration()` returns and persists `awaiting_subagent` state.
   */
  private async dispatchAndPollSubagent(args: {
    agentDef: ServerAgentDefinition;
    task: string;
    thoroughness: ThoroughnessLevel;
    maxIterations: number;
    variables?: Record<string, string>;
    attachedFiles?: Array<{ fabFileId: string; filename: string; mimeType?: string }>;
    effectiveModel: string;
  }): Promise<ServerAgentExecutionResult> {
    const { agentDef, task, thoroughness, maxIterations, variables, attachedFiles, effectiveModel } = args;

    if (!this.deps.tracker?.onStart || !this.deps.tracker.onLambdaDispatch || !this.deps.tracker.pollChildStatus) {
      // Without tracker hooks we have no way to dispatch or poll; the only safe
      // fallback is to NOT delegate. Throw a clear error so callers see why.
      throw new Error(
        'delegate_to_agent: insufficient parent Lambda time for in-process execution and tracker is missing onLambdaDispatch/pollChildStatus — cannot run subagent'
      );
    }

    this.deps.logger.info(
      `🤖🚀 [SubagentOrchestrator] Dispatching "${agentDef.name}" to its own Lambda ` +
        `(remaining parent time too short for in-process); will poll for completion`
    );

    const childExecutionId = await this.deps.tracker.onStart({
      agentName: agentDef.name,
      task,
      model: effectiveModel,
      thoroughness,
      maxIterations,
      isBackground: false,
      willDispatchToLambda: true,
    });

    await this.deps.tracker.onLambdaDispatch({
      childExecutionId,
      subagentConfig: {
        agentName: agentDef.name,
        thoroughness,
        maxIterations,
        variables,
        attachedFiles,
      },
      isBackground: false,
      depth: this.deps.depth,
    });

    await this.deps.onProgress?.(`Dispatched ${agentDef.name} to background, waiting…`);

    // Poll loop - exp backoff capped at POLL_MAX_MS. Honor parent abort, propagate
    // to child. Bail to handoff signal when parent's remaining time runs low.
    let delay = POLL_INITIAL_MS;
    while (true) {
      if (this.deps.signal?.aborted) {
        await this.deps.tracker.abortChild?.(childExecutionId).catch(() => {});
        throw new Error('Parent aborted while waiting on subagent');
      }

      if (this.deps.getRemainingTimeMs && this.deps.getRemainingTimeMs() < PARENT_DEADLINE_BUFFER_MS) {
        // Parent must self-dispatch - signal to the executor and return a placeholder.
        if (this.deps.handoffSignal) {
          this.deps.handoffSignal.awaitingSubagent = {
            childExecutionId,
            agentName: agentDef.name,
          };
        }
        this.deps.logger.info(
          `🤖⏸  [SubagentOrchestrator] Parent deadline approaching; handing off subagent "${agentDef.name}" (childExecutionId: ${childExecutionId})`
        );
        return this.buildPlaceholderResult(agentDef, thoroughness, childExecutionId, effectiveModel);
      }

      const status = await this.deps.tracker.pollChildStatus(childExecutionId);
      if (!status) {
        throw new Error(`Subagent execution ${childExecutionId} disappeared mid-poll`);
      }

      if (status.status === 'completed') {
        return this.buildResultFromChildStatus(agentDef, thoroughness, status, effectiveModel, { partial: false });
      }
      if (status.status === 'aborted') {
        return this.buildResultFromChildStatus(agentDef, thoroughness, status, effectiveModel, {
          partial: true,
          aborted: true,
        });
      }
      if (status.status === 'failed') {
        throw new Error(`Subagent "${agentDef.name}" failed: ${status.error ?? 'unknown error'}`);
      }

      await this.deps.onProgress?.(`Waiting on ${agentDef.name}…`);
      await this.sleep(delay);
      delay = Math.min(delay * 2, POLL_MAX_MS);
    }
  }

  private async sleep(ms: number): Promise<void> {
    return new Promise(resolve => setTimeout(resolve, ms));
  }

  private buildPlaceholderResult(
    agentDef: ServerAgentDefinition,
    thoroughness: ThoroughnessLevel,
    childExecutionId: string,
    model: string
  ): ServerAgentExecutionResult {
    const summary =
      `**${agentDef.name} Agent — Dispatched**\n\n` +
      `Subagent dispatched to its own Lambda; parent ran out of time before completion. ` +
      `Resuming on continuation Lambda. (childExecutionId: ${childExecutionId})`;
    return {
      agentName: agentDef.name,
      thoroughness,
      summary,
      model,
      billedByTracker: true,
      finalAnswer: summary,
      steps: [],
      completionInfo: {
        totalTokens: 0,
        totalInputTokens: 0,
        totalOutputTokens: 0,
        iterations: 0,
        toolCalls: 0,
        reachedMaxIterations: false,
      },
    };
  }

  private buildResultFromChildStatus(
    agentDef: ServerAgentDefinition,
    thoroughness: ThoroughnessLevel,
    status: ChildExecutionStatus,
    model: string,
    opts: { partial: boolean; aborted?: boolean }
  ): ServerAgentExecutionResult {
    const result = status.result;
    const partialResult: AgentResult = {
      finalAnswer: result?.answer ?? '',
      steps: result?.steps ?? [],
      completionInfo: {
        totalTokens: 0,
        totalInputTokens: 0,
        totalOutputTokens: 0,
        iterations: result?.iterations ?? 0,
        toolCalls: 0,
        // The dispatched child persists a coerced 0 when it reports nothing, so 0 here is
        // indistinguishable from "not reported". Forward only a positive value to keep
        // zero-credit usage events out of analytics.
        totalCredits:
          typeof result?.totalCredits === 'number' && Number.isFinite(result.totalCredits) && result.totalCredits > 0
            ? result.totalCredits
            : undefined,
        reachedMaxIterations: false,
      },
    };
    const baseSummary = this.summarizeResult(partialResult, agentDef);
    const summary = opts.aborted
      ? `⚠️ **Subagent aborted**\n\n${baseSummary}`
      : opts.partial
        ? `⚠️ **Partial results**\n\n${baseSummary}`
        : baseSummary;
    return {
      ...partialResult,
      agentName: agentDef.name,
      thoroughness,
      model,
      summary,
      billedByTracker: true,
    };
  }

  private summarizeResult(result: AgentResult, agentDef: ServerAgentDefinition): string {
    const { finalAnswer, completionInfo } = result;
    const maxLength = 2000;
    const truncated =
      finalAnswer.length > maxLength ? finalAnswer.slice(0, maxLength) + '\n\n...(truncated)' : finalAnswer;

    const capitalizedName = agentDef.name.charAt(0).toUpperCase() + agentDef.name.slice(1);
    return [
      `**${capitalizedName} Agent Results**\n`,
      `*${agentDef.description}*`,
      `*Execution: ${completionInfo.iterations} iterations, ${completionInfo.toolCalls} tool calls*\n`,
      truncated,
    ].join('\n');
  }
}
