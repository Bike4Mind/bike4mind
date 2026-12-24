import type { AgentStep } from '@bike4mind/agents';
import { SPEND_FROZEN_ERROR_CODE, type ModelInfo } from '@bike4mind/common';
import type { Logger } from '@bike4mind/observability';
import { nextIterationCredits, uncoveredIterationCredits } from './agentExecutor.billing';
import type { AggregationGraceReason } from './agentExecutorUtils/truncatedReply';

export function aggregationGraceReasonOf(
  policy: UnrunnableModelPolicy & { isOverCap: boolean; modelAccessOk: boolean }
): AggregationGraceReason | undefined {
  if (!policy.isAggregationOnlyWake) return undefined;
  if (!policy.modelAccessOk) return 'model-configuration-unavailable';
  if (policy.hasModel && !policy.isRunnable) return 'model-unavailable';
  return policy.isOverCap ? 'credit-cap' : undefined;
}

/**
 * The loop belongs to `processExecution`, whose balance read and side effects are injected so
 * the policy below can be unit-tested without the executor's Mongo and AWS imports.
 */

/**
 * The first loop iteration of an aggregation-only wake, which returns already-paid-for child
 * results and is exempt from the per-iteration gate. -1 everywhere else.
 */
export function aggregationWakeStartIteration(isAggregationOnlyWake: boolean, iterationIndex: number): number {
  return isAggregationOnlyWake ? iterationIndex : -1;
}

export interface IterationGatePolicy {
  enforceCredits: boolean;
  /** Without a resolved model the next iteration cannot be priced. */
  hasModel: boolean;
  iterationIndex: number;
  wakeStartIteration: number;
}

/** Whether the loop re-checks the payer's balance before this iteration. */
export function shouldGateIteration(policy: IterationGatePolicy): boolean {
  return policy.enforceCredits && policy.hasModel && policy.iterationIndex !== policy.wakeStartIteration;
}

export interface UnrunnableModelPolicy {
  hasModel: boolean;
  isRunnable: boolean;
  isAggregationOnlyWake: boolean;
}

/**
 * Whether the run must be refused because its model is disabled or no longer entitled. An
 * aggregation-only wake is exempt: its children have already been paid for.
 */
export function refusesUnrunnableModel(policy: UnrunnableModelPolicy): boolean {
  return policy.hasModel && !policy.isRunnable && !policy.isAggregationOnlyWake;
}

export interface IterationCreditGateArgs {
  executionId: string;
  iterationIndex: number;
  modelInfo: ModelInfo;
  /** Input tokens the run's last request sent; the next iteration is priced at that size. */
  lastInputTokens: number;
  /** Live balance of whoever pays for the run, re-read so a snapshot cannot go stale. */
  readBalance: () => Promise<number>;
  /**
   * The new-account spend cap's refusal message for an iteration of `requiredCredits`, or null
   * (creditService.checkNewAccountSpendCap). Read only once the balance covers the iteration.
   */
  checkSpendCap: (requiredCredits: number) => Promise<string | null>;
  /** Only read when the gate stops the run, so a live iteration never pays for a snapshot. */
  snapshot: () => { steps: AgentStep[]; partialAnswer: string | undefined };
}

export interface IterationCreditGateDeps {
  markFailed(
    executionId: string,
    error: { message: string; failureReason?: 'insufficient_credits' | 'credit_cap' | 'spend_cap' }
  ): Promise<void>;
  sendWs(action: string, payload: Record<string, unknown>): Promise<void>;
  persistRunAsQuest(executionId: string, message: string): Promise<void>;
  logger: Pick<Logger, 'warn'>;
}

/**
 * Stops the run when the payer's live balance cannot cover the next iteration, or when the
 * iteration would take a new account over its spend cap. Returns true when it stopped, so the
 * caller can leave the loop.
 */
export async function stopUnfundedIteration(
  args: IterationCreditGateArgs,
  deps: IterationCreditGateDeps
): Promise<boolean> {
  const balance = await args.readBalance();
  const uncoveredCredits = uncoveredIterationCredits(balance, args.modelInfo, args.lastInputTokens);
  if (uncoveredCredits !== undefined) {
    deps.logger.warn('[Credits] Balance cannot cover the next iteration; stopping execution', {
      balance,
      requiredCredits: uncoveredCredits,
      iterationIndex: args.iterationIndex,
    });
    await stopOutOfCredits(args, deps);
    return true;
  }

  const spendCapMessage = await args.checkSpendCap(nextIterationCredits(args.modelInfo, args.lastInputTokens));
  if (spendCapMessage === null) return false;
  // Not insufficient_credits: the payer has credits; the new account's spend cap stopped the run.
  await stopRun(args, deps, {
    message: spendCapMessage,
    failureReason: 'spend_cap',
    stopped: `Stopped: ${spendCapMessage}`,
  });
  return true;
}

/**
 * Ends the run as out of credits: the per-iteration gate's stop, also used when the round output
 * cap (agentExecutor.roundOutputCap.ts) finds the balance cannot buy even a short answer.
 */
export async function stopOutOfCredits(
  args: Pick<IterationCreditGateArgs, 'executionId' | 'snapshot'>,
  deps: IterationCreditGateDeps
): Promise<void> {
  await stopRun(args, deps, {
    message: 'Insufficient credits to continue agent execution',
    failureReason: 'insufficient_credits',
    stopped: 'Stopped: out of credits.',
  });
}

export interface IterationAccountGateArgs {
  executionId: string;
  /** Why the run's user may no longer spend, re-read per iteration; null when they may. */
  readAccessDenial: () => Promise<string | null>;
  snapshot: () => { steps: AgentStep[]; partialAnswer: string | undefined };
}

/**
 * Stops the run when its user's account was blocked (ban, dispute, suspension) or AI-restricted after the run
 * was admitted. Independent of enforceCredits: a blocked account spends nothing either way. Returns true when
 * it stopped.
 */
export async function stopBlockedAccountIteration(
  args: IterationAccountGateArgs,
  deps: IterationCreditGateDeps
): Promise<boolean> {
  const denial = await args.readAccessDenial();
  if (!denial) return false;

  deps.logger.warn('[Account] Account can no longer use AI; stopping execution', { executionId: args.executionId });
  const { steps } = args.snapshot();
  await deps.markFailed(args.executionId, { message: denial });
  await deps.sendWs('failed', { executionId: args.executionId, reason: 'account_blocked', partialResult: steps });
  await deps.persistRunAsQuest(args.executionId, `Stopped: ${denial}`);
  return true;
}

export interface IterationCapGateArgs extends Omit<
  IterationCreditGateArgs,
  'readBalance' | 'checkSpendCap' | 'modelInfo'
> {
  /** Unknown model: the next iteration is priced at 0, so the run stops once its spend reaches the cap. */
  modelInfo: ModelInfo | null | undefined;
  /** The run's `creditCap`, set by the loop scheduler at dispatch. */
  creditCap: number;
  /** The run's live `totalCreditsUsed`, re-read so it includes the iteration that just settled. */
  readSpent: () => Promise<number>;
}

export const RUN_CREDIT_CAP_MESSAGE = "Stopped at this run's credit cap";

const crossesCreditCap = (spent: number, next: number, creditCap: number): boolean =>
  spent >= creditCap || spent + next > creditCap;

/**
 * Stops the run before an iteration that could take its spend past its `creditCap`, whether or not
 * credits are enforced. An iteration already started settles in full, and in-process subagent spend is
 * only seen at the next check, so a run can end above its cap by that much.
 */
export async function stopCappedIteration(args: IterationCapGateArgs, deps: IterationCreditGateDeps): Promise<boolean> {
  const spent = await args.readSpent();
  const next = args.modelInfo ? nextIterationCredits(args.modelInfo, args.lastInputTokens) : 0;
  if (!crossesCreditCap(spent, next, args.creditCap)) return false;

  deps.logger.warn('[Credits] Next iteration could cross the run credit cap; stopping execution', {
    spent,
    nextIterationCredits: next,
    creditCap: args.creditCap,
    iterationIndex: args.iterationIndex,
  });
  await stopRun(args, deps, {
    message: RUN_CREDIT_CAP_MESSAGE,
    failureReason: 'credit_cap',
    stopped: "Stopped: reached this run's credit cap.",
  });
  return true;
}

/**
 * The `stopCappedIteration` rule for a background subagent, which shares the cap of the loop run that spawned it
 * with that run and its other background subagents (`readPoolSpent`). Resolves to the refusal message, or null.
 * Subagents check on their own schedules, so each can end about one iteration past the cap, plus whatever its own
 * in-process delegations spent: those are only seen once they finish.
 */
export function createSharedCapReader(deps: {
  creditCap: number;
  modelInfo: ModelInfo | null | undefined;
  readPoolSpent: () => Promise<number>;
  logger: Pick<Logger, 'warn'>;
}): (lastInputTokens: number) => Promise<string | null> {
  return async lastInputTokens => {
    const spent = await deps.readPoolSpent();
    const next = deps.modelInfo ? nextIterationCredits(deps.modelInfo, lastInputTokens) : 0;
    if (!crossesCreditCap(spent, next, deps.creditCap)) return null;
    deps.logger.warn('[Credits] Next iteration could cross the shared run credit cap; stopping subagent', {
      spent,
      nextIterationCredits: next,
      creditCap: deps.creditCap,
    });
    return RUN_CREDIT_CAP_MESSAGE;
  };
}

async function stopRun(
  args: Pick<IterationCreditGateArgs, 'executionId' | 'snapshot'>,
  deps: IterationCreditGateDeps,
  stop: { message: string; failureReason: 'insufficient_credits' | 'credit_cap' | 'spend_cap'; stopped: string }
): Promise<void> {
  const { steps, partialAnswer } = args.snapshot();
  await deps.markFailed(args.executionId, { message: stop.message, failureReason: stop.failureReason });
  await deps.sendWs('failed', {
    executionId: args.executionId,
    reason: stop.failureReason,
    // The client renders a spend cap stop by its message (IterationStream); the others have fixed copy.
    ...(stop.failureReason === 'spend_cap' && { message: stop.message }),
    partialResult: steps,
  });
  await deps.persistRunAsQuest(
    args.executionId,
    partialAnswer ? `${stop.stopped} Partial response:\n\n${partialAnswer}` : stop.stopped
  );
}

/** The `failed` event reason (and subagent error) for a run stopped by a spend freeze. */
export const SPEND_FROZEN_STOP_REASON = SPEND_FROZEN_ERROR_CODE;

export interface IterationSpendFreezeArgs {
  executionId: string;
  /** The freeze refusal for the run's user, org or API key, re-read per iteration; null when none applies. */
  readFreezeDenial: () => Promise<string | null>;
  snapshot: () => { steps: AgentStep[]; partialAnswer: string | undefined };
}

/**
 * Stops the run when an admin froze its user, organization or API key after the run was admitted. Terminal, like
 * an unfunded iteration: the run is not parked for resumption. Independent of enforceCredits. Returns true when
 * it stopped.
 */
export async function stopSpendFrozenIteration(
  args: IterationSpendFreezeArgs,
  deps: IterationCreditGateDeps
): Promise<boolean> {
  const denial = await args.readFreezeDenial();
  if (!denial) return false;

  deps.logger.warn('[SpendFreeze] Spend is frozen; stopping execution', { executionId: args.executionId });
  const { steps } = args.snapshot();
  await deps.markFailed(args.executionId, { message: denial });
  await deps.sendWs('failed', {
    executionId: args.executionId,
    reason: SPEND_FROZEN_STOP_REASON,
    partialResult: steps,
  });
  await deps.persistRunAsQuest(args.executionId, `Stopped: ${denial}`);
  return true;
}

export const ACCOUNT_CHECK_FAILED_MESSAGE = 'Stopped: the account status could not be verified. Please retry.';

/**
 * Per-iteration account re-check for subagent runs, which the parent's own gate cannot reach while the
 * delegating tool call is in progress. Reads at most once per (child, iteration); calls `onDenied` once with
 * the refusal, or with ACCOUNT_CHECK_FAILED_MESSAGE when the read fails (fail-closed), and stops checking.
 * Tracker `onStep` callbacks are not awaited by the orchestrator, so the abort lands on the next provider
 * call already in flight rather than strictly before it.
 */
export function createSubagentAccountCheck(deps: {
  readAccessDenial: () => Promise<string | null>;
  onDenied: (reason: string) => void;
  logger: Pick<Logger, 'warn' | 'error'>;
}): (childExecutionId: string, iteration: number) => Promise<void> {
  const lastCheckedIteration = new Map<string, number>();
  let denied = false;
  return async (childExecutionId, iteration) => {
    if (denied || lastCheckedIteration.get(childExecutionId) === iteration) return;
    lastCheckedIteration.set(childExecutionId, iteration);
    let reason: string | null;
    try {
      reason = await deps.readAccessDenial();
    } catch (err) {
      deps.logger.error('[Account] Subagent account check failed; stopping fail-closed', {
        childExecutionId,
        error: err instanceof Error ? err.message : String(err),
      });
      reason = ACCOUNT_CHECK_FAILED_MESSAGE;
    }
    if (!reason || denied) return;
    denied = true;
    deps.logger.warn('[Account] Spend refused; stopping subagent', { childExecutionId, reason });
    deps.onDenied(reason);
  };
}

/**
 * The parent loop's account read once an in-process subagent check may have refused the run: a latched refusal
 * (including a failed read) is final and skips the read, so the run stops instead of continuing with its tools
 * aborted.
 */
export function latchedAccountDenial(
  latched: () => string | null,
  read: () => Promise<string | null>
): () => Promise<string | null> {
  return async () => latched() ?? (await read());
}
