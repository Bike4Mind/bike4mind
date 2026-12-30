import { randomUUID } from 'crypto';
import type { ICompletionBackend, ICompletionOptionTools } from '@bike4mind/llm-adapters';
import type { Logger } from '@bike4mind/observability';
import { pairDataLakeTools, type ThinkingVisibility } from '@bike4mind/common';
import { ReActAgent } from '../../ReActAgent';
import { ReplSession } from '../../rlm/ReplSession';
import { makeCodeExecuteTool } from '../../rlm/codeExecuteTool';
import { recordReplSandboxUnavailable } from '../../rlm/replSandboxMetrics';
import type { AgentResult } from '../../types';
import { buildActQuery, buildActSystemPrompt } from './prompts';
import { resolveToolbeltProfile } from './toolbelts';
import type { ActContext, ActResult } from './types';

/**
 * Per-`code_execute` cap for a wake's REPL. Must equal `PER_CALL_REPL_TIMEOUT_MS`
 * in the client's `rlm/timeouts.ts`, so one step's stall costs a step in both
 * surfaces rather than the whole run in one of them.
 *
 * A literal rather than an import because the dependency only runs one way:
 * `timeouts.ts` centralises the ladder but lives in `apps/client`, which this
 * package cannot reach. Exported so the coupling is enforced from the side
 * that CAN see both - `timeoutLadder.test.ts` asserts the two are equal, which
 * is what makes this a shared rung rather than a coincidence.
 */
export const WAKE_PER_CALL_REPL_TIMEOUT_MS = 25_000;

/**
 * Maps a ReActAgent run result into the wake cycle's `ActResult`.
 *
 * Pure - the testable core of the executor. Action steps become `actionsTaken`,
 * observation steps + the final answer become `observations`, and token spend
 * comes from the run's completion info. `succeeded` reflects that the call was
 * made (per-step success detection is a later refinement); `costUsd` is left 0
 * here - credit->USD conversion happens upstream of this layer.
 */
export function agentResultToActResult(result: AgentResult): ActResult {
  const actionsTaken = result.steps
    .filter(s => s.type === 'action')
    .map(s => ({
      tool: s.metadata?.toolName ?? 'unknown',
      input: s.metadata?.toolInput,
      succeeded: true,
    }));

  const observations = result.steps
    .filter(s => s.type === 'observation')
    .map(s => ({ kind: 'tool_result', summary: s.content }));
  if (result.finalAnswer) {
    observations.push({ kind: 'final_answer', summary: result.finalAnswer });
  }

  return {
    actionsTaken,
    observations,
    tokensSpent: result.completionInfo.totalTokens,
    costUsd: 0,
  };
}

/**
 * Materializes a profile's named tools into executable tools, scoped to the
 * agent's owner. Host-supplied and async (it resolves the owner user + builds
 * the toolbelt). `ownerUserId` comes from the charter at call time. `trustedText` is the user-written
 * charter text (goal, linked persona) whose URLs the fetch tools may open; see UrlProvenance.
 * `apiKeyModelAdmission` is the charter's context for the tools' model admission, and `billingOrganizationId` its
 * stored payer.
 */
export type ToolMaterializer = (
  enabledToolNames: string[],
  ownerUserId: string,
  trustedText?: string[],
  apiKeyModelAdmission?: ActContext['charter']['apiKeyModelAdmission'],
  billingOrganizationId?: ActContext['charter']['billingOrganizationId']
) => Promise<ICompletionOptionTools[]>;

/** What a mission inherits from its linked host agent at act time. */
export interface LinkedAgentContext {
  /** The agent's system prompt - leads the act prompt so the persona stays intact. */
  systemPrompt?: string;
  /** Tool whitelist; when non-empty, the mission profile is intersected with it. */
  allowedTools?: string[];
  /** Tool blacklist; always subtracted. */
  deniedTools?: string[];
}

/**
 * Intersect a mission profile's tool names with the linked agent's policy: profile intersected with
 * allowedTools (when the whitelist is non-empty), minus deniedTools, then the save tool's lake
 * companions (`pairDataLakeTools`) with deniedTools subtracted again so a denied companion stays denied.
 * A companion never exceeds a non-empty whitelist, and create is never paired: a mission act has
 * no approval gate, so only a profile that names create itself gets it.
 * Pure - the deterministic seam between agent configuration and mission tools.
 */
export function applyAgentToolPolicy(profileToolNames: string[], linked?: LinkedAgentContext | null): string[] {
  if (!linked) return pairDataLakeTools(profileToolNames, { withCreate: false });
  const allowlist = linked.allowedTools?.length ? linked.allowedTools : undefined;
  const allowed = allowlist ? new Set(allowlist) : null;
  const denied = new Set(linked.deniedTools ?? []);
  const permitted = profileToolNames.filter(name => (!allowed || allowed.has(name)) && !denied.has(name));
  return pairDataLakeTools(permitted, { allowlist, withCreate: false }).filter(name => !denied.has(name));
}

export interface ReActRunActConfig {
  llm: ICompletionBackend;
  model: string;
  logger: Logger;
  /**
   * Turns a profile's `enabledToolNames` into real tools. The heavyweight
   * builder lives in the host; until it is wired, a builder returning `[]`
   * yields a tool-less reasoning act.
   */
  buildTools: ToolMaterializer;
  /**
   * Mission inheritance: resolves the linked host agent's persona + tool policy
   * when the charter carries `linkedAgentId`. Looked up fresh each wake so
   * agent edits propagate to in-flight missions. Optional - standalone deep
   * agents skip it.
   */
  loadLinkedAgent?: (linkedAgentId: string) => Promise<LinkedAgentContext | null>;
  /** The owner's thinking visibility, applied to the act's steps and answer. Omitted means `raw`. */
  resolveThinkingVisibility?: (ownerUserId: string) => Promise<ThinkingVisibility>;
}

/**
 * Build an act executor backed by a ReActAgent. The agent's toolbelt + run
 * budget come from the charter role's profile; the run is driven by the policy
 * decision and mapped back into an `ActResult` for the wake cycle.
 */
export function createReActRunAct(config: ReActRunActConfig): (ctx: ActContext) => Promise<ActResult> {
  return async (ctx: ActContext): Promise<ActResult> => {
    const profile = resolveToolbeltProfile(ctx.charter.identity.role);

    // Mission inheritance: persona + tool policy from the linked host agent.
    const linkedAgentId = ctx.charter.identity.linkedAgentId;
    let linked: LinkedAgentContext | null = null;
    let orphanedLink = false;
    if (linkedAgentId && config.loadLinkedAgent) {
      linked = await config.loadLinkedAgent(linkedAgentId);
      // Linked agent vanished (deleted). Fail CLOSED on tools rather than
      // widening to the raw profile default - the deleted agent may have
      // restricted its toolset, and deletion must never grant tools back.
      if (!linked) orphanedLink = true;
    }
    const toolNamesToBuild = orphanedLink ? [] : applyAgentToolPolicy(profile.enabledToolNames, linked);
    if (orphanedLink) {
      config.logger.warn('[deepAgent.act] linked agent missing — running tool-less', {
        agentId: ctx.charter.identity.agentId,
        linkedAgentId,
      });
    }

    const tools = await config.buildTools(
      toolNamesToBuild,
      ctx.charter.identity.ownerUserId,
      [ctx.charter.goal.description, ...(linked?.systemPrompt ? [linked.systemPrompt] : [])],
      ctx.charter.apiKeyModelAdmission,
      ctx.charter.billingOrganizationId
    );

    // Give the agent a sandboxed JS REPL - the web-safe compute lever. Fresh
    // per wake, in an isolated-vm isolate: the code is LLM-authored and this
    // runtime holds the platform's credentials, so a shared-realm backend
    // would put `process.env` one `constructor` chain away from the guest.
    //
    // If the isolate cannot be built (native addon missing from the deploy
    // bundle) the wake continues WITHOUT code_execute. Dropping the tool
    // costs the agent a capability; running it unsandboxed would cost the
    // platform its secrets.
    let session: ReplSession | undefined;
    let codeExecuteWired = false;
    if (profile.codeExecute) {
      try {
        session = new ReplSession({
          sessionId: `deepagent-${ctx.charter.identity.agentId}-${randomUUID()}`,
          label: `${ctx.charter.identity.role} wake`,
          executor: 'isolated',
          // Named rather than left to the backend's 30s default: a wake runs
          // on the queue Lambda, so a stalled step burns queue time nobody is
          // waiting on and the isolate-disposing host deadline is what ends
          // it. 25s keeps a wake's step bound in line with the HTTP caller's.
          perCallTimeoutMs: WAKE_PER_CALL_REPL_TIMEOUT_MS,
          budget: { maxExecutions: 30, maxSubLlmCalls: 50, maxCostUsd: 2 },
        });
        tools.push(makeCodeExecuteTool({ session, logger: config.logger }));
        codeExecuteWired = true;
      } catch (e) {
        // `session` is deliberately left as-is: if it was constructed and the
        // wiring below it threw, the finally still has to dispose it.
        config.logger.error('[deepAgent.act] code_execute disabled - no isolated REPL sandbox available', {
          agentId: ctx.charter.identity.agentId,
          error: e instanceof Error ? e.message : String(e),
        });
        // The wake still answers, so nothing downstream reports the lost
        // capability. Alarmed in infra/alarms.ts.
        await recordReplSandboxUnavailable('wake', config.logger);
      }
    }

    const toolNames = tools.map(t => t.toolSchema?.name).filter(Boolean);
    config.logger.info('[deepAgent.act] starting', {
      agentId: ctx.charter.identity.agentId,
      role: ctx.charter.identity.role,
      actionKind: ctx.policy.actionKind,
      tools: toolNames,
      codeExecute: codeExecuteWired,
    });

    try {
      const thinkingVisibility = await config.resolveThinkingVisibility?.(ctx.charter.identity.ownerUserId);
      const agent = new ReActAgent({
        userId: ctx.charter.identity.ownerUserId,
        logger: config.logger,
        llm: config.llm,
        model: config.model,
        tools,
        maxIterations: profile.maxIterations,
        maxTotalTokens: profile.maxTotalTokens,
        temperature: profile.temperature,
        systemPrompt: buildActSystemPrompt(ctx, linked?.systemPrompt),
        ...(thinkingVisibility && { thinkingVisibility }),
      });

      // Stream the trajectory to the logs so a wake is watchable live.
      agent.on('action', step =>
        config.logger.info(`[deepAgent.act] → tool ${step.metadata?.toolName ?? '?'}`, {
          inputLength: JSON.stringify(step.metadata?.toolInput ?? {}).length,
        })
      );
      agent.on('observation', step =>
        config.logger.info('[deepAgent.act] <- observation', { resultLength: String(step.content).length })
      );

      const result = await agent.run(buildActQuery(ctx));
      config.logger.info('[deepAgent.act] done', {
        toolCalls: result.completionInfo.toolCalls,
        iterations: result.completionInfo.iterations,
        tokens: result.completionInfo.totalTokens,
      });
      return agentResultToActResult(result);
    } finally {
      await session?.dispose();
    }
  };
}
