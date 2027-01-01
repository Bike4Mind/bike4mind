import {
  CHAT_MODELS,
  ChatModels,
  IMessage,
  ModelBackend,
  type ModelInfo,
  CompletionInfo,
  getTextModelCost,
  getTurnsCost,
  buildUsagePriceStamp,
  type TurnUsage,
  DEFAULT_PROMPT_CACHE_TTL,
  type PromptCacheTtl,
  resolvePromptCacheTtl,
  sumOneHourCacheWrites,
  withRequestTtlWrites,
  oneHourWritesOf,
  pricingTierForTokens,
  mergeOpenAiNativeUsageObservations,
  type IOpenAiNativeUsageObservations,
  publishesCacheReadRate,
  PUBLISHED_CACHE_READ_BACKENDS,
  CreditHolderType,
  ICreditHolder,
  ISpendFreezeRepository,
  type ApiKeyBillingOwnerType,
  ICreditHolderFlooredDebit,
  ICreditHolderMethods,
  IAdminSettingsRepository,
  IApiKeyRepository,
  ICreditTransactionRepository,
  IOrganizationDocument,
  IOrganizationRepository,
  IUsageEventRepository,
  IUserApiKeyRepository,
  IUserRepository,
  type IUserDocument,
  normalizeMultimodalMessages,
  BadRequestError,
  UnprocessableEntityError,
  type CheapLaneExecutionOptions,
  type CheapLaneTurn,
  EmptyConversationError,
  hasReadableConversationMessage,
  HTTPError,
  CompletionUsageRecordingError,
  UnauthorizedError,
  type CompletionSource,
  UNKNOWN_MODEL_ERROR_CODE,
  MAX_MODEL_ID_LENGTH,
  DEGENERATE_FINISH_REASON,
  estimateStreamedOutputTokens,
  completionsSupportsToolSearch,
  supportsAssistantPrefill,
  ASSISTANT_PREFILL_UNSUPPORTED_ERROR_CODE,
  isClaudeModelId,
  type CreditHoldRecord,
  type ICacheStrategy,
  type ThinkingVisibility,
  createReasoningWithholder,
  reasoningChannelOf,
  type ReasoningWithholder,
  providerSummarizesReasoning,
  withholdsReasoning,
  type ICacheRepository,
  type CompletionRunAttribution,
  isOrgServiceAccountOf,
  readOrgModelPolicy,
} from '@bike4mind/common';
import type { CheapLaneBudget, PlatformBudgetHold } from './llm/chatPayer';
import {
  usdToCredits,
  usdToCreditsStochastic,
  reservationOutputTokens,
  getSettingsMap,
  getSettingsValue,
  getSettingsByNames,
  DEFAULT_OUTPUT_MAX_TOKENS,
  isSafetyRefusalError,
  TooManyRequestsError,
} from '@bike4mind/utils';
import {
  buildApiKeyTable,
  getLlmByModel,
  getAvailableModels,
  geminiThinkingOutputCap,
  reasonsWithinOutputBudget,
  usesGeminiThinkingOutputCap,
  RUNTIME_DISCOVERED_BACKENDS,
  resolveOutputMaxTokens,
  type ICompletionOptions,
  type ICompletionOptionTools,
  isModelProviderConfigured,
  isSubqModel,
  isAdaptiveThinkingByDefault,
} from '@bike4mind/llm-adapters';
import { resolveDeprecatedModelId, resolveSuccessorChain } from '@bike4mind/llm-adapters/resolveDeprecatedModel';
import { sentBelowReasoningFloor } from '@bike4mind/llm-adapters/model-sizing';
import { WORKFLOW_REMINDER_MARKER } from '@bike4mind/agents';
import { Logger } from '@bike4mind/observability';
import { isAuditedProviderRoute } from './billing/auditedProviderRoute';
import { getEffectiveLLMApiKeys } from './apiKeyService';
import { subtractCredits, isMemberCreditCapExceeded, MEMBER_CREDIT_CAP_MESSAGE } from './creditService';
import { assertSpendNotFrozen } from './spendFreezeService/assertSpendNotFrozen';
import { spendFreezeSubjectForHold } from './spendFreezeService/spendFreezeSubjectForHold';
import {
  assertKeyMonthlySpendWithinCap,
  recordKeySpendSafely,
  type KeySpendMeterDb,
} from './billing/keyMonthlySpendCap';
import { notifyOrgEvent } from './organizationService/orgEventObserver';
import { isCurrentOrgMember } from './organizationService/orgAuthority';
import { priceCompletionUsage } from './billing/priceCompletionUsage';
import { timedOutAttemptUsageFields, timedOutUsageOf } from './llm/timedOutAttemptUsage';
import { InsufficientCreditsError } from './llm/ChatCompletionProcess';
import type { LimitEventRecord } from './llm/ChatCompletionFeatures';
import { usageEventStatusForFinish } from './llm/earlyStopStamp';
import { logLlmUsageSettled } from './llm/llmUsageSettledLog';
import { resolveLlmSpendCapLifted } from './llm/llmUsageSettledAccount';
import { createModelAdmission, loadFreeTierAllowedModels, loadModelConfigurations } from './llm/modelAdmission';
import {
  executedModelFields,
  recordShadowTokenUsage,
  reserveShadowTokenBudget,
  resolveShadowRouting,
} from './llm/shadowTier';
import { hasAssistantPrefill, prepareWireTools } from './cliCompletionsToolSearch';
import { withOllamaThinkingDefault } from './llm/ollamaThinkingDefault';
import { conservativeRoundInputUsd } from './llm/chatCreditCap';
import {
  MIN_AFFORDABLE_OUTPUT_TOKENS,
  affordableRoundBudget,
  capRoundOutput,
  estimateInputTokens,
  estimateToolTokens,
  gateEveryRound,
  roundCreditRange,
  type RoundBudget,
} from './completionCreditBudget';
export {
  IMAGE_INPUT_TOKEN_ESTIMATE,
  PDF_PAGE_HOLD_TOKEN_ESTIMATE,
  estimateInputTokens,
  estimateToolTokens,
} from './completionCreditBudget';
import { fallbackThinkingVisibility } from './thinkingVisibility';

/**
 * Asks to claim part of a run's budget alongside a hold: `wantedCredits` is what the first round can
 * cost at its full output budget, `minimumCredits` what even a short answer costs.
 */
export type CompletionRunBudgetClaim = { runId: string; wantedCredits: number; minimumCredits: number };

/** Persistence boundary: implementations commit each callback and its hold transition atomically. */
export type CompletionCreditHolds = {
  /**
   * Debits the hold, and claims run budget when `runClaim` names a budgeted run. Resolves to the credits
   * claimed, which cap everything the completion may charge; undefined when the run has no budget. Throws
   * a 422 (`run_budget_exhausted`) when the run cannot spare `minimumCredits`, before anything is debited.
   */
  reserve(
    hold: Omit<CreditHoldRecord, 'balanceAfterHold'> & { cheapLane?: CheapLaneTurn },
    debit: () => Promise<ICreditHolder>,
    runClaim?: CompletionRunBudgetClaim
  ): Promise<number | undefined>;
  refund(refund: () => Promise<void>): Promise<boolean>;
  /**
   * `settle` returns the credits its ledger row recorded: at most `chargedCredits`, less when the
   * floored debit found a concurrent spend had drained the balance. A run claim is released against it,
   * and `settle` is told the stored claim it released (undefined when the hold made none).
   */
  settle(chargedCredits: number, settle: (released: { runClaimCredits?: number }) => Promise<number>): Promise<boolean>;
  /**
   * Grows this completion's run claim before a tool round, by up to `wantedCredits` and at least
   * `minimumCredits`. Resolves to the credits added: 0 when the run cannot spare them or the hold made
   * no run claim. Never throws on exhaustion; the round gate then ends the loop.
   */
  topUpRunClaim?(claim: { wantedCredits: number; minimumCredits: number }): Promise<number>;
};

/** How a completion's credit settlement ended, reported once through `onSettled`. */
export type CompletionSettlement = {
  /** The id the ledger row and usage event carry. */
  requestId: string;
  /** True only when the ledger row was written and its transaction committed. */
  committed: boolean;
  /** What the ledger recorded; can be below the computed cost when the balance capped it. 0 unless committed. */
  creditsCharged: number;
  /** The provider cost the credits were priced from (the terminal content event's `credits.usdCost`). */
  usdCost?: number;
};

export interface CompletionParams {
  evaluation?: NonNullable<ICompletionOptions['_internal']>['evaluation'];
  userId: string;
  model: string;
  messages: IMessage[];
  options?: {
    temperature?: number;
    maxTokens?: number;
    stream?: boolean;
    /**
     * Tools as sent over the wire. Matches the CompletionTool wire schema
     * (no `toolFn`). The CLI endpoint runs with executeTools: false, so
     * toolFn is never invoked server-side.
     */
    tools?: import('@bike4mind/common').CompletionTool[];
    /**
     * Structured-output contract. See ResponseFormat in
     * b4m-core/common/src/schemas/cliCompletions.ts.
     */
    response_format?: import('@bike4mind/common').ResponseFormat;
    /**
     * Forwarded to the adapter, which the OpenAI (reasoning models), Kimi (K3 only),
     * DeepSeek and Anthropic (direct and Bedrock) backends read. Gemini, xAI and
     * Ollama drop it, so it is a silent no-op there. With `thinking.enabled`, Claude
     * keeps thinking on and uses this as its effort.
     */
    reasoningEffort?: import('@bike4mind/common').ReasoningEffort;
    /** See the `thinking` field of CompletionRequestSchema. */
    thinking?: { enabled: boolean; budget_tokens?: number };
    /** See the `cacheTtl` field of CompletionRequestSchema. */
    cacheTtl?: import('@bike4mind/common').PromptCacheTtl;
  };
  /**
   * Server-side executable tools (each carries a live toolFn). When present, the backend
   * runs its tool loop server-side (executeTools: true) and the completion becomes
   * multi-turn. Distinct from options.tools, the WIRE schema surfaced back to a CLI/API
   * client that executes tools locally - these are resolved server-side by the route from
   * trusted agent config and are never deserialized from the request. Mutually exclusive
   * with options.tools (the two imply opposite executeTools semantics).
   */
  serverTools?: ICompletionOptionTools[];
  /**
   * Per-request ceiling on recursive server-side tool round-trips. Only meaningful with
   * serverTools. Public surfaces (embed) lower this so an anonymous caller cannot drive
   * the full default loop depth on the owner's credits.
   */
  maxToolCalls?: number;
  /**
   * Cancels the in-flight backend stream and tool loop. Wire this to the client
   * connection (e.g. res 'close') so a disconnected caller stops billing the owner.
   */
  abortSignal?: AbortSignal;
  /**
   * Database repositories required for completion execution
   * ALL repositories are required for proper credit tracking and settings
   */
  db: {
    adminSettings: IAdminSettingsRepository;
    apiKeys: IApiKeyRepository;
    creditTransactions: ICreditTransactionRepository;
    users: IUserRepository;
    usageEvents?: IUsageEventRepository;
    /** Required only when `billingOrganizationId` is set (org-billed API keys). */
    organizations?: IOrganizationRepository;
    /**
     * Wire only for API-key-authenticated paths that meter per-key spend (the
     * embed route). When present with `apiKeyInfo.keyId`, settled credits are
     * accumulated on the key via incrementSpend for spend-cap enforcement.
     */
    userApiKeys?: IUserApiKeyRepository;
    /**
     * The monthly per-key meter and cap (billing/keyMonthlySpendCap.ts). When wired, the cap is checked
     * before any hold and settled credits meter onto the key and its OAuth grant; it replaces the
     * userApiKeys increment above, so wire one or the other.
     */
    keySpend?: KeySpendMeterDb;
    /** Required: backs the daily token cap and per-minute limit, which are skipped when absent. */
    cache: Pick<ICacheRepository, 'tryAddWithinLimitFixedWindow' | 'tryIncrementWithinLimitFixedWindow'>;
    /** Records each credit refusal for the admin user timeline; must not throw (see ChatCompletionFeatures). */
    recordLimitEvent: (event: LimitEventRecord) => Promise<void>;
    /** Required so every completion surface wires the freeze check. */
    spendFreezes: Pick<ISpendFreezeRepository, 'findActiveForSubject'>;
  };
  /**
   * Applied to the reloaded caller before model admission, e.g. to withhold an admin role the
   * authenticating API key does not grant. The org-membership check reads the stored role.
   */
  scopeActor?: <U extends { isAdmin?: boolean }>(actor: U) => U;
  /**
   * API key information if authenticated via API key
   * Used for credit transaction tracking and audit logging
   */
  apiKeyInfo?: {
    keyId: string;
    keyName: string;
  };
  /** Whether an API key authenticated the call; needed when `apiKeyInfo` can be absent for one. Defaults to its presence. */
  viaApiKey?: boolean;
  /** Set by the public completions route for every credential it accepts; see FreeTierCall.directApi. */
  directApi?: boolean;
  /**
   * The door's cheap-lane admission. A prompt over the ceiling is refused with a 422 before the hold. With `budget`
   * (the account is out of credits) the platform pays for the completion and the user's balance does not move.
   */
  cheapLane?: CheapLaneExecutionOptions & { budget?: CheapLaneBudget };
  /**
   * When set, this completion's credits are reserved from and settled to the
   * organization's shared pool (`ownerType: Organization`) instead of the
   * requesting user. The user in `userId` stays the actor for attribution and
   * per-member usage tracking. Set by the auth layer for org-billed API keys.
   * Requires `db.organizations`.
   */
  billingOrganizationId?: string;
  /**
   * Model policy of an organization that governs the turn without paying for it (an org-owned embed agent
   * serving an identified end user, who is billed personally). Ignored when `billingOrganizationId` is set.
   */
  governingOrgModelPolicy?: unknown;
  /**
   * Whether the authenticating key bills its owner or an organization. No longer read by the spend freeze check,
   * which keeps the acting user for every key.
   */
  apiKeyBillingOwnerType?: ApiKeyBillingOwnerType;
  /** The caller already ran assertSpendNotFrozen for this request (ahead of its own cap checks); skips the second lookup. */
  spendFreezeChecked?: boolean;
  /** Correlation id for the usage-event dual write. Synthesized when absent. */
  requestId?: string;
  /**
   * The caller's conversation id (desktop chat session, CLI session), as the client sent it.
   * Recorded on the completion_api_usage ledger row so spend can be traced back to a conversation.
   * Untrusted, display-only: never used for authorization or lookups.
   */
  sessionId?: string;
  /**
   * The run this completion belongs to, already verified by the caller as created by this user and
   * billing owner. Recorded on the ledger row (`metadata.run`) and the usage event; never charged.
   */
  run?: CompletionRunAttribution;
  /**
   * Opaque identifier the provider receives instead of the hash of `userId`: set for a platform key's
   * end user (toPlatformEndUserProviderId). `userId` still owns billing and every other check.
   */
  providerEndUserId?: string;
  /**
   * Where this completion request originated. Recorded on the credit
   * transaction (and analytics event) so reports can break down usage by
   * surface (cli, api, etc.). Defaults to 'api' since this service is only
   * called by the public completions endpoints - never by web chat.
   */
  source?: CompletionSource;
  /**
   * Record the analytics usage event even when settlement did not (enforceCredits
   * off, or a settlement miss). The credit ledger/settlement itself stays gated by
   * `enforceCredits` - nothing is ever charged or double-recorded. Used by the embed
   * path, which must meter org usage regardless of the platform-wide toggle. Off by
   * default, so existing callers record only on the settlement-success path as before.
   */
  alwaysRecordUsage?: boolean;
  /** Durable reservation lifecycle, supplied by every hosted completion transport. */
  creditHolds?: CompletionCreditHolds;
  logger?: Logger;
  onChunk: (text: (string | null | undefined)[], info?: CompletionInfo) => Promise<void>;
  /**
   * Called once, after model resolution and the credit hold, immediately before the provider call.
   * The SSE route commits its 200 here, so anything thrown earlier can still be a real HTTP status.
   * A throw from it refunds the hold.
   */
  onReady?: () => void | Promise<void>;
  /**
   * Called once after settlement, before the function returns or rethrows an abort. Not called when
   * the completion failed before settlement or credits were not enforced. A throw is logged and
   * swallowed.
   */
  onSettled?: (settlement: CompletionSettlement) => void;
  /** Entitlement resolver for model admission; omitted means tag-only access. */
  getEntitlements?: (user: IUserDocument) => Promise<string[]>;
  /** Resolved on the reloaded caller; omitted means `raw`. A failed resolution withholds. */
  getThinkingVisibility?: (user: IUserDocument) => Promise<ThinkingVisibility>;
}

const MAX_LEDGER_TOOL_NAMES = 20;
const MAX_LEDGER_TOOL_NAME_LENGTH = 64;

/** Caps the tool names a ledger row carries: tool names are caller-supplied on the wire path. */
export function boundedToolNames(names: Iterable<string>): string[] {
  return [...names].slice(0, MAX_LEDGER_TOOL_NAMES).map(name => name.slice(0, MAX_LEDGER_TOOL_NAME_LENGTH));
}

/**
 * Backends whose server caches prompt prefixes without a client flag; they only get the cache
 * rate when the catalog publishes an explicit cache_read (the default 0.1x multiplier is
 * Anthropic's). Must stay in sync with the adapters that report cache reads into settlement
 * (those calling `splitCacheInclusiveInput`); the Gemini and xAI adapters forward them only for a
 * model that publishes cache_read, the same condition this path checks. Ollama publishes no
 * cache_read. Claude is not listed: buildClaudeCacheStrategy sets its cache_control, and the hold
 * below discounts a Claude read only on Anthropic and only for `cache` flags (client-sent, or the
 * first-round breakpoints withFirstRoundCacheBreakpoints adds, which only raise the hold).
 */
const AUTO_CACHING_BACKENDS: ReadonlySet<ModelBackend> = new Set([
  ModelBackend.OpenAI,
  ModelBackend.Kimi,
  ModelBackend.DeepSeek,
  ModelBackend.SubQ,
  ModelBackend.Gemini,
  ModelBackend.XAI,
]);

/**
 * Claude prompt caching, set here so no CLI or Desktop release is needed. Mirrors the strategy web
 * chat builds in ChatCompletionProcess (system prompt, tools, history, one TTL for all); the Anthropic
 * caching adapter places the breakpoints and budgets them around any client-sent `cache: true`
 * flags. Other backends cache server-side without a flag or ignore the strategy.
 *
 * CLI and Desktop send a growing conversation, so even their first round writes a prefix the next
 * round reads. Any other source with no assistant message yet is a one-shot call: caching it pays
 * the 1.25x write and never reads it back, so it stays off until a prior turn exists.
 */
function buildClaudeCacheStrategy(
  modelInfo: ModelInfo | undefined,
  messages: IMessage[],
  hasTools: boolean,
  source: CompletionSource,
  cacheTtl: PromptCacheTtl
): ICacheStrategy | undefined {
  const isClaude =
    modelInfo?.backend === ModelBackend.Anthropic ||
    (modelInfo?.backend === ModelBackend.Bedrock && isClaudeModelId(modelInfo.id));
  if (!isClaude) return undefined;
  const reusablePrefix =
    messages.length >= 2 && (source === 'cli' || source === 'desktop' || messages.some(m => m.role === 'assistant'));
  // The CLI re-appends a workflow reminder after the history on every request. Anchoring on it would
  // never hit, so the history breakpoint goes on the message before it (as ReActAgent does locally).
  const lastMessage = messages[messages.length - 1];
  const endsWithReminder =
    lastMessage?.role === 'user' &&
    typeof lastMessage.content === 'string' &&
    lastMessage.content.startsWith(WORKFLOW_REMINDER_MARKER);
  return {
    enableCaching: reusablePrefix,
    cacheSystemPrompt: true,
    cacheTools: hasTools,
    cacheConversationHistory: reusablePrefix,
    ...(endsWithReminder ? { historyCacheExcludeTrailingCount: 1 } : {}),
    cacheTTL: cacheTtl,
  };
}

/**
 * A caller-echoed Gemini `thought_signature` is kept only for a Gemini backend; no other provider sees it.
 * Routes like getLlmByModel (@bike4mind/llm-adapters): a catalog adapterFamily wins over the backend.
 */
function withoutForeignThoughtSignatures(
  messages: IMessage[],
  modelInfo: Pick<ModelInfo, 'backend' | 'adapterFamily'> | undefined
): IMessage[] {
  const routesToGemini = modelInfo?.adapterFamily
    ? modelInfo.adapterFamily === 'gemini'
    : modelInfo?.backend === ModelBackend.Gemini;
  if (routesToGemini) return messages;
  return messages.map(message => {
    if (
      !Array.isArray(message.content) ||
      !message.content.some(b => b?.type === 'tool_use' && 'thought_signature' in b)
    )
      return message;
    return {
      ...message,
      content: message.content.map(block => {
        if (block?.type !== 'tool_use' || !('thought_signature' in block)) return block;
        const { thought_signature: _geminiOnly, ...rest } = block;
        return rest;
      }),
    } as IMessage;
  });
}

/**
 * A first round's messages with the breakpoints the server's Claude cache strategy will place
 * (system prompt, history anchor; see AnthropicCachingAdapter) marked as if the client had flagged
 * them, so the hold prices that round's cache write. Only for a round with no assistant message:
 * nothing is cached yet, so every breakpoint can only write. Later rounds keep pricing the client's
 * own flags, and the per-round cap prices a cache miss on any round.
 */
function withFirstRoundCacheBreakpoints(messages: IMessage[], strategy: ICacheStrategy | undefined): IMessage[] {
  if (!strategy?.enableCaching || messages.some(m => m.role === 'assistant')) return messages;
  // Must stay in sync with the history-anchor rule in AnthropicCachingAdapter, or the hold under-prices the write.
  let anchorIndex = strategy.cacheConversationHistory
    ? messages.length - 1 - (strategy.historyCacheExcludeTrailingCount ?? 0)
    : -1;
  while (anchorIndex >= 0 && messages[anchorIndex].role === 'system') anchorIndex--;
  return messages.map((m, index) =>
    index === anchorIndex || (strategy.cacheSystemPrompt && m.role === 'system') ? { ...m, cache: true } : m
  );
}

// Bounds a cold or fabricated cache at about 2.5x the floor (a write costs 1.25x against the 0.5x floor).
const CACHED_INPUT_RESERVATION_FLOOR = 0.5;

/**
 * Prices the input side of the pre-flight reservation. Every request in a tool loop re-sends
 * the whole conversation, but the part before the newest tool results / user text is served
 * from the provider's prompt cache at a fraction of the input rate, so pricing it uncached
 * over-reserves by an order of magnitude and refuses users who can afford many real rounds.
 *
 * Billing rule: a cache read can only cover what an earlier round wrote, which ended before the
 * last assistant message. Anthropic hoists every system message into the `system` param ahead of
 * the conversation, so system messages are their own leading segment: read when one is flagged
 * (or a conversation breakpoint follows them) and an assistant turn exists. Conversation
 * (non-system) messages read up to min(last flagged, message before the last assistant); from
 * there to the last flagged one they bill at cache_write (the new breakpoint writes them, the
 * last assistant message included); the rest is plain input. Auto-caching backends read the
 * system messages that precede the last assistant message (they preserve message order, so a later
 * one is new content) and the conversation up to the message before the last assistant, and bill
 * the rest plain. A conversation with no assistant message yet has nothing cached: an auto-caching
 * backend bills it plain, and on Anthropic every breakpoint writes its whole prefix (the hoisted system
 * messages included), so that prefix is held at cache_write and the tail plain. If the provider misses
 * (cache TTL lapsed) the real cost is higher; settlement charges actual usage, and the per-round cap
 * (conservativeRoundInputUsd) prices that miss so it cannot overdraw.
 *
 * The input side is floored at CACHED_INPUT_RESERVATION_FLOOR of the uncached input cost, so a
 * client-claimed or lapsed cache cannot shrink the hold below it.
 *
 * The pricing tier comes from the total input, since a request's tier is set by its whole prompt
 * and not by the uncached remainder.
 */
function estimateReservationUsd(
  modelInfo: ModelInfo,
  messages: IMessage[],
  estimatedInputTokens: number,
  estimatedOutputTokens: number,
  estimatedToolTokens: number,
  cacheTtl: PromptCacheTtl = DEFAULT_PROMPT_CACHE_TTL
): number {
  const uncachedUsd = getTextModelCost(modelInfo, estimatedInputTokens, estimatedOutputTokens);
  const hasAssistant = messages.some(m => m.role === 'assistant');
  // A first-round Claude on Bedrock is held plain; the per-round cap prices its cache write.
  if (!hasAssistant && modelInfo.backend !== ModelBackend.Anthropic) return uncachedUsd;

  const lastAssistantMessageIndex = messages.reduce((last, m, i) => (m.role === 'assistant' ? i : last), -1);
  const conversation = messages.filter(m => m.role !== 'system');
  const lastAssistantIndex = conversation.reduce((last, m, i) => (m.role === 'assistant' ? i : last), -1);
  const tier = pricingTierForTokens(modelInfo, estimatedInputTokens);

  let readEnd: number;
  let writeEnd = -1;
  let hoistsSystem: boolean;
  if (modelInfo.backend === ModelBackend.Anthropic) {
    const lastFlagged = conversation.reduce((last, m, i) => (m.cache === true ? i : last), -1);
    if (lastFlagged < 0 && !messages.some(m => m.role === 'system' && m.cache === true)) return uncachedUsd;
    readEnd = Math.min(lastFlagged, lastAssistantIndex - 1);
    writeEnd = lastFlagged;
    hoistsSystem = true;
  } else {
    // Mirror the adapter gate exactly: for a backend that forwards cache reads only for a model
    // publishing cache_read on every tier, a single tier carrying one must not discount the hold,
    // or settlement bills full-rate input against a discounted reservation.
    const publishesCacheRead = PUBLISHED_CACHE_READ_BACKENDS.has(modelInfo.backend)
      ? publishesCacheReadRate(modelInfo)
      : tier !== null && modelInfo.pricing[tier]?.cache_read !== undefined;
    if (!AUTO_CACHING_BACKENDS.has(modelInfo.backend) || !publishesCacheRead) return uncachedUsd;
    readEnd = lastAssistantIndex - 1;
    hoistsSystem = false;
  }

  let readTokens = 0;
  let writeTokens = 0;
  // Priced plain: tool schemas carry no flag here, so no discount is assumed. On a first round the
  // server's cacheTools writes them, so the hold runs ~0.25x of tool tokens short; the cap covers it.
  let plainTokens = estimatedToolTokens;
  let conversationIndex = 0;
  messages.forEach((m, index) => {
    const tokens = estimateInputTokens([m]);
    if (m.role === 'system') {
      if (hoistsSystem && !hasAssistant) writeTokens += tokens;
      else if (hoistsSystem || index < lastAssistantMessageIndex) readTokens += tokens;
      else plainTokens += tokens;
      return;
    }
    const i = conversationIndex++;
    if (i <= readEnd) readTokens += tokens;
    else if (i <= writeEnd) writeTokens += tokens;
    else plainTokens += tokens;
  });

  const tieredModel =
    tier === null ? modelInfo : ({ ...modelInfo, pricing: { [tier]: modelInfo.pricing[tier] } } as ModelInfo);
  const cachedInputUsd = getTextModelCost(
    tieredModel,
    plainTokens,
    0,
    readTokens,
    writeTokens,
    undefined,
    oneHourWritesOf(writeTokens, undefined, cacheTtl)
  );
  const uncachedInputUsd = getTextModelCost(tieredModel, estimatedInputTokens, 0);
  const outputUsd = getTextModelCost(tieredModel, 0, estimatedOutputTokens);
  return Math.max(cachedInputUsd, CACHED_INPUT_RESERVATION_FLOOR * uncachedInputUsd) + outputUsd;
}

/**
 * OpenAI's own API accepts these bare names as an alias for whatever dated snapshot is
 * current, but our catalog stores the dated snapshot id itself (ChatModels.GPT4_1 etc. in
 * @bike4mind/common), so a caller using OpenAI's convention otherwise finds no catalog
 * entry. Resolved once, up front, so every downstream use of `model` (backend lookup,
 * cost/credit calc, the completion call itself, logged usage) sees one consistent id.
 *
 * A Map, not a plain object: `model` is caller-controlled, and a plain object lookup
 * keyed by an arbitrary string returns inherited properties for keys like "constructor"
 * or "toString" instead of undefined.
 */
const OPENAI_BARE_MODEL_ALIASES: ReadonlyMap<string, ChatModels> = new Map([
  ['gpt-4.1', ChatModels.GPT4_1],
  ['gpt-4.1-mini', ChatModels.GPT4_1_MINI],
  ['gpt-4.1-nano', ChatModels.GPT4_1_NANO],
]);

function resolveOpenAiBareModelAlias(modelId: string): string {
  return OPENAI_BARE_MODEL_ALIASES.get(modelId) ?? modelId;
}

/**
 * The model id executeCompletion runs and bills: a bare OpenAI alias expanded, then a retired id
 * followed to its successor. Callers that look up the request model in the catalog themselves
 * (logCompletionAnalytics, the embed route) use this so they find the same row. Silent: only
 * executeCompletion logs the sunset redirect, once per request. Call it after getAvailableModels,
 * which installs the catalog's successor map.
 */
export function resolveRequestedModelId(modelId: string): string {
  return resolveSuccessorChain(resolveOpenAiBareModelAlias(modelId));
}

async function resolveCallerThinkingVisibility(
  params: Pick<CompletionParams, 'getThinkingVisibility' | 'userId' | 'db'>,
  actor: IUserDocument | null,
  logger: Logger | undefined
): Promise<ThinkingVisibility> {
  if (!params.getThinkingVisibility) return 'raw';
  try {
    if (actor) return await params.getThinkingVisibility(actor);
  } catch (error) {
    logger?.warn?.('[cliCompletions] thinking visibility resolution failed; using the free level', {
      userId: params.userId,
      error: error instanceof Error ? error.message : String(error),
    });
  }
  return fallbackThinkingVisibility({ adminSettings: params.db.adminSettings });
}

/**
 * One frame with the caller-withheld reasoning removed. Anthropic thinking blocks ride client-tool
 * frames so the caller can echo them unchanged on the next turn, which the provider requires; they
 * are kept when the provider returns them summarized and dropped when they would carry the raw trace.
 */
export function withholdReasoningFromFrame(
  withholder: ReasoningWithholder,
  text: (string | null | undefined)[],
  info: CompletionInfo | undefined,
  model: string
): { text: (string | null | undefined)[]; info: CompletionInfo | undefined } {
  const visibleText = text.map(entry => (entry ? withholder.visible(entry, info?.channel) : entry));
  if (!info?.thinking || providerSummarizesReasoning(model)) return { text: visibleText, info };
  const { thinking: _withheld, ...rest } = info;
  return { text: visibleText, info: rest };
}

/**
 * Shared LLM completion logic for the SSE and embed completion routes.
 */
export async function executeCompletion(params: CompletionParams): Promise<void> {
  const { userId, options, db, logger, onChunk, apiKeyInfo } = params;
  if (params.model.length > MAX_MODEL_ID_LENGTH) {
    throw new BadRequestError(
      `Model id exceeds ${MAX_MODEL_ID_LENGTH} characters. List the models you can call with GET /api/v1/models.`,
      { errorCode: UNKNOWN_MODEL_ERROR_CODE }
    );
  }
  // Callers write multimodal parts in whichever dialect their SDK speaks and the wire
  // schema accepts any of them (z.array(z.any())). Canonicalize once, here, so the
  // token estimate below and every backend translator read the same shape.
  const messages = normalizeMultimodalMessages(params.messages);
  const source: CompletionSource = params.source ?? 'api';
  // One id per request: the usage event and the credit transaction share it so the admin ledger can
  // point at the usage record.
  const requestId = params.requestId ?? `completion-${apiKeyInfo?.keyId ?? userId}-${Date.now()}`;
  // The caller's session id lives under run, not top-level: top-level UsageEvent.sessionId is an ownership-probe input.
  const runLineage = params.run && { ...params.run, sessionId: params.sessionId };
  const completionStartTime = Date.now();

  if (!hasReadableConversationMessage(messages)) {
    throw new EmptyConversationError();
  }

  // Fail-closed before any credit reservation: wire tools (client-executed, executeTools
  // false) and server tools (executeTools true) imply opposite loop semantics - silently
  // picking a winner could bill a server tool loop the client never asked for.
  if (params.serverTools?.length && options?.tools?.length) {
    throw new BadRequestError(
      '[CLI_COMPLETIONS] serverTools (server-executed) and options.tools (wire/client-executed) are mutually exclusive'
    );
  }

  // Resolve the credit holder. Org-billed API keys reserve from and settle to the
  // organization's shared pool; everything else bills the requesting user. The user
  // stays the actor (attribution + per-member usage), only the pool differs.
  let organization: IOrganizationDocument | null = null;
  if (params.billingOrganizationId) {
    if (!db.organizations) {
      throw new Error('[CLI_CREDITS] organizations repository is required to bill an organization API key');
    }
    organization = await db.organizations.findById(params.billingOrganizationId);
    if (!organization) {
      throw new Error(`[CLI_CREDITS] Billing organization ${params.billingOrganizationId} not found`);
    }

    // The billing target is stamped on the API key at MINT time and never revisited, so a key whose
    // minting user has since left (or been removed from) the org kept drawing on that org's shared
    // credit pool indefinitely. Re-verify membership at USE time, against the roster just fetched -
    // no extra query.
    //
    // Fail closed rather than falling back to personal billing: the caller asked to spend the org's
    // credits, and quietly spending their own instead would be a surprising charge they never
    // authorized. An explicit error tells them to re-mint the key.
    //
    // The platform-admin arm lives HERE, not in the predicate: `isCurrentOrgMember` reports roster
    // attachment, not authority, and must stay that way so the two ideas cannot be conflated. But a
    // platform admin mints org-billed keys on a customer org's behalf as a normal support action -
    // pages/api/user-api-keys/index.ts admits them explicitly - and is never on that org's roster,
    // so without this arm such a key would fail on its very first call, not merely after someone
    // left. The org's own service account (an org-owned key's holder) is likewise never on the
    // roster. Only queried on the refusal path, so the happy path keeps its no-extra-query property.
    if (!isCurrentOrgMember(organization, userId)) {
      const actor = await db.users.findById(userId);
      if (!actor?.isAdmin && !isOrgServiceAccountOf(actor, organization.id)) {
        logger?.warn?.('[CLI_CREDITS] API key minter is no longer a member of the billing organization', {
          userId,
          organizationId: organization.id,
        });
        throw new BadRequestError(
          'This API key bills an organization you are no longer a member of. Re-mint the key to continue.'
        );
      }
    }
  }
  const billToOrg = organization !== null;
  const holderId = billToOrg ? organization!.id : userId;
  const holderType = billToOrg ? CreditHolderType.Organization : CreditHolderType.User;
  let holderMethods: ICreditHolderMethods & ICreditHolderFlooredDebit = billToOrg ? db.organizations! : db.users;
  let fetchHolder = (): Promise<ICreditHolder | null> =>
    billToOrg ? db.organizations!.findById(holderId) : db.users.findById(holderId);

  // Get effective API keys (user keys or fallback to admin demo keys)
  const apiKeys = buildApiKeyTable(await getEffectiveLLMApiKeys(userId, { db, getSettingsByNames }));

  let failedListings: readonly ModelBackend[] = [];
  const models = await getAvailableModels(apiKeys, { onFailedListings: failed => (failedListings = failed) });
  // After getAvailableModels: it installs the catalog's own successor map, so a retirement recorded
  // only in the catalog resolves on a cold worker's first request. Same value as
  // resolveRequestedModelId; this call also logs and counts the sunset redirect.
  const model = resolveDeprecatedModelId(resolveOpenAiBareModelAlias(params.model), 'api completions');
  const requestedModelInfo = models.find(m => m.id === (model as ChatModels));
  const catalogued = CHAT_MODELS.includes(model as ChatModels);

  // Catalogued but never runnable; unlike provider_not_configured, retrying cannot help.
  if (requestedModelInfo?.disabled) {
    const reason = requestedModelInfo.disabledReason ? `: ${requestedModelInfo.disabledReason}` : '';
    throw new BadRequestError(
      `Model '${params.model}' is currently unavailable${reason}. List the models you can call with GET /api/v1/models.`,
      { errorCode: UNKNOWN_MODEL_ERROR_CODE }
    );
  }

  // Modality is a property of the model, not its backend: an image/video model routed
  // through a chat backend cannot be served by this text endpoint.
  if (requestedModelInfo && requestedModelInfo.type !== 'text') {
    throw new BadRequestError(
      `Model '${params.model}' (type: ${requestedModelInfo.type}) cannot be used for text completions.`,
      { errorCode: UNKNOWN_MODEL_ERROR_CODE }
    );
  }

  // skipCache: this flag gates money and the serving process may outlive the admin's write to it.
  const settings = await getSettingsMap(db, { names: ['enforceCredits'], skipCache: true });
  const enforceCredits = getSettingsValue('enforceCredits', settings);

  const [storedActor, modelConfigs, freeTierAllowedModels] = await Promise.all([
    db.users.findById(userId),
    loadModelConfigurations(db.adminSettings),
    loadFreeTierAllowedModels(db.adminSettings),
  ]);
  // Fail closed: an admission over no user would skip the account-state gate it exists to apply.
  if (!storedActor) throw new UnauthorizedError('User not found');
  const actor = params.scopeActor ? params.scopeActor(storedActor) : storedActor;
  const orgModelPolicy = readOrgModelPolicy(organization ? organization.modelPolicy : params.governingOrgModelPolicy);
  await createModelAdmission({
    user: actor,
    configs: modelConfigs,
    getEntitlements: params.getEntitlements ? () => params.getEntitlements!(actor) : undefined,
    models,
    enforceCredits: Boolean(enforceCredits),
    freeTierAllowedModels,
    call: { feature: 'chat', viaApiKey: params.viaApiKey ?? Boolean(apiKeyInfo), directApi: params.directApi },
    orgModelPolicy,
  }).assert(model);

  // After the access gate and before every cap and hold, and whether or not credits are enforced.
  if (!params.spendFreezeChecked) {
    await assertSpendNotFrozen(
      spendFreezeSubjectForHold({
        userId,
        organizationId: params.billingOrganizationId ?? null,
        apiKeyId: apiKeyInfo?.keyId,
      }),
      { db: { spendFreezes: db.spendFreezes } }
    );
  }
  if (db.keySpend) await assertKeyMonthlySpendWithinCap(apiKeyInfo?.keyId, db.keySpend);

  if (requestedModelInfo && !supportsAssistantPrefill(requestedModelInfo) && hasAssistantPrefill(messages)) {
    throw new BadRequestError(
      `Model '${params.model}' does not support assistant message prefill. End the conversation with a user message.`,
      { errorCode: ASSISTANT_PREFILL_UNSUPPORTED_ERROR_CODE }
    );
  }

  // Restricted tier: backend, sizing and pricing use the substitute; caller-visible ids stay requested.
  // The stored user, not the scoped actor: a key scope that withholds admin must not shadow an admin.
  const { settings: shadowSettings, modelInfo: shadowModelInfo } = await resolveShadowRouting({
    user: storedActor,
    requested: requestedModelInfo,
    models,
    adminSettings: db.adminSettings,
    orgModelPolicy,
    logger,
  });
  // External completion routes skip the per-user rpm middleware, so the restricted-tier rpm is enforced here.
  if (shadowSettings && db.cache && shadowSettings.requestsPerMin > 0) {
    const { success, expiresAt } = await db.cache.tryIncrementWithinLimitFixedWindow(
      `rate-limit:${userId}:external-completions`,
      shadowSettings.requestsPerMin,
      60_000
    );
    if (!success) {
      const retryAfter = Math.max(1, Math.ceil(Math.max(0, expiresAt.getTime() - Date.now()) / 1000));
      throw new TooManyRequestsError(`Rate limit exceeded. Try again in ${retryAfter} seconds.`, { retryAfter });
    }
  }
  const modelInfo = shadowModelInfo ?? requestedModelInfo;
  if (params.evaluation && (shadowModelInfo || !isAuditedProviderRoute(modelInfo) || params.serverTools?.length)) {
    throw new BadRequestError(
      'Evaluation requires exact audited provider routing without server-side client tool execution.'
    );
  }
  // Credits are priced on the requested model; cost and token sizing stay on the one that runs.
  const chargedModelInfo = shadowModelInfo ? requestedModelInfo : modelInfo;
  const admittedTurn = params.cheapLane?.turn?.model === model ? params.cheapLane.turn : undefined;
  const cheapLane =
    enforceCredits === true && !billToOrg && params.cheapLane?.capped && admittedTurn?.laneModels.includes(model);
  const lanePromptCeiling = cheapLane ? params.cheapLane?.maxPromptTokens : undefined;
  const laneUsage = cheapLane ? { requestMeta: { cheapLane: true } } : {};
  const platformBudget = cheapLane ? params.cheapLane?.budget : undefined;
  let platformHold: PlatformBudgetHold | undefined;
  // A platform-paid completion moves no balance, so it has no durable user hold to record or sweep.
  const durableHolds = platformBudget ? undefined : params.creditHolds;
  const runModel = shadowModelInfo ? shadowModelInfo.id : model;
  const withholdReasoning = withholdsReasoning(await resolveCallerThinkingVisibility(params, actor, logger), runModel);
  const reasoningChannel = reasoningChannelOf(modelInfo ?? { id: runModel });
  // Reasoning the caller may not see is not requested at all when the provider would return it raw.
  const suppressThinking = withholdReasoning && reasoningChannel !== 'never' && !providerSummarizesReasoning(runModel);

  const llm = getLlmByModel(apiKeys, {
    modelInfo,
    logger: logger ?? new Logger(),
    endUserId: userId,
    providerEndUserId: params.providerEndUserId,
  });

  if (!llm) {
    const unknownModel = new BadRequestError(
      `Unknown model '${params.model}'. List the models you can call with GET /api/v1/models.`,
      { errorCode: UNKNOWN_MODEL_ERROR_CODE }
    );
    const providerUnavailable = (message = `Failed to create LLM backend for model: ${params.model}`) =>
      new HTTPError(503, message, {
        errorCode: 'provider_not_configured',
      });
    // Ollama pulls and local checkpoints exist only in their live listing, so a failed one proves no absence.
    if (!catalogued) {
      const failedRuntime = failedListings.filter(b => RUNTIME_DISCOVERED_BACKENDS.includes(b));
      if (failedRuntime.length === 0) throw unknownModel;
      logger?.warn?.('[cliCompletions] live model listing failed; answering 503', { model, failedListings });
      throw providerUnavailable(`Model listing for ${failedRuntime.join(', ')} is unavailable; retry shortly.`);
    }
    if (isSubqModel(model) && failedListings.includes(ModelBackend.SubQ)) {
      throw providerUnavailable('SubQ model listing is unavailable with the configured key.');
    }
    const providerConfigured = await isModelProviderConfigured(model, apiKeys).catch((cause: unknown) => {
      logger?.error?.('[cliCompletions] provider check failed; answering 503', { model, cause });
      return false;
    });
    if (!providerConfigured) throw providerUnavailable();
    // A retired or unlisted model on a configured provider must be changed by the caller.
    // A SubQ listing failure was handled above; a successful list can exclude this version for the effective key.
    logger?.warn?.('[cliCompletions] catalogued model unavailable on a configured provider', { model });
    throw unknownModel;
  }

  llm.currentModel = runModel;

  // Default-on with env-var kill switch. Set B4M_FEATURE_RESPONSE_FORMAT=false
  // to disable in an emergency without a redeploy.
  const responseFormatEnabled = (process.env.B4M_FEATURE_RESPONSE_FORMAT ?? 'true') === 'true';

  // Sized by the same rule as ChatCompletionProcess rather than a local constant.
  // This path used to hardcode `?? 4096`, which silently starved every
  // reasons-inside-the-output-budget model: adaptive Anthropic thinking is spent
  // *within* max_tokens, so a 4096 ceiling let reasoning consume the budget and cut
  // the visible answer mid-sentence. The fallback is DEFAULT_OUTPUT_MAX_TOKENS (4096),
  // so models that do not reason inside the budget are unaffected.
  const maxTokens = modelInfo
    ? resolveOutputMaxTokens({
        requested: options?.maxTokens,
        fallback: DEFAULT_OUTPUT_MAX_TOKENS,
        modelInfo,
        // The declared cap clamps the resolved budget. Passed through as-is: the type says
        // `number`, but that is only a claim about catalog data, and a row that omits it
        // reaches here for real (the embed route's own integration fixture did). No `??`
        // here on purpose - resolveOutputMaxTokens absorbs an absent cap itself, so the
        // two call sites cannot drift on what an unknown cap means. A cap toModelInfo
        // merely derived is absorbed there too, via modelInfo.maxOutputTokensDerived.
        modelMaxOutputTokens: modelInfo.max_tokens,
      })
    : (options?.maxTokens ?? DEFAULT_OUTPUT_MAX_TOKENS);
  // Before any credit reservation, so a refused tool search request costs nothing.
  const wireTools = prepareWireTools(options?.tools, messages, modelInfo);
  // Promote wire tools to ICompletionOptionTools by stamping a no-op toolFn.
  // executeTools: false means the backend never calls toolFn - it only reads
  // toolSchema. The placeholder satisfies the type contract without changing
  // behavior. Cast: wire schema's parameters use Record<string, any> while
  // ICompletionOptionTools requires a stricter property shape - the backend's
  // formatTools() coerces both shapes correctly.
  const noopToolFn: ICompletionOptionTools['toolFn'] = async () => '';
  const promotedTools: ICompletionOptionTools[] | undefined = wireTools.tools.map(t => ({
    ...t,
    toolFn: (t as { toolFn?: ICompletionOptionTools['toolFn'] }).toolFn ?? noopToolFn,
  })) as ICompletionOptionTools[] | undefined;

  // serverTools flips this call into server-side execution: real toolFns pass straight
  // through and the backend's executeToolsBatch loop engages. Absent (or empty), behavior
  // is byte-for-byte the legacy wire path above - executeTools stays false for every
  // existing caller (CLI/API clients execute tools locally).
  const useServerTools = (params.serverTools?.length ?? 0) > 0;

  // Gated on can_think as ChatCompletionProcess gates it: Ollama 400s a non-thinking model
  // asked to think. budget_tokens only sizes legacy thinking; adaptive models take an effort.
  // DeepSeek reasons unless told not to, so withheld reasoning would still be billed.
  const thinking = withOllamaThinkingDefault(
    suppressThinking && modelInfo?.backend === ModelBackend.DeepSeek
      ? { enabled: false, budget_tokens: 0 }
      : options?.thinking?.enabled && modelInfo?.can_think && !suppressThinking
        ? { enabled: true, budget_tokens: options.thinking.budget_tokens ?? 16000 }
        : undefined,
    modelInfo
  );
  const reasoningShortfall =
    modelInfo &&
    sentBelowReasoningFloor({
      requested: options?.maxTokens,
      fallback: DEFAULT_OUTPUT_MAX_TOKENS,
      modelInfo,
      modelMaxOutputTokens: modelInfo.max_tokens,
      thinking,
    });
  if (reasoningShortfall) {
    // Honored as set; logged so an empty reply at max_tokens can be traced to the caller's budget.
    logger?.info?.('[cliCompletions] max_tokens below reasoning floor', { model, ...reasoningShortfall });
  }

  const requestTools = useServerTools ? params.serverTools! : (promotedTools ?? []);
  const cacheTtl = resolvePromptCacheTtl({ model: modelInfo, chatTtl: options?.cacheTtl });
  const cacheStrategy = buildClaudeCacheStrategy(modelInfo, messages, requestTools.length > 0, source, cacheTtl);

  // This path has no complexity classifier and clients rarely send an effort, so an adaptive Claude
  // that thinks unasked would run every request at the provider default (high on Opus 5). Any
  // explicit effort or thinking value from the client wins.
  const reasoningEffort = suppressThinking
    ? undefined
    : (options?.reasoningEffort ??
      (options?.thinking === undefined && modelInfo && isAdaptiveThinkingByDefault(runModel, modelInfo)
        ? 'medium'
        : undefined));
  const explicitReasoning =
    !suppressThinking && (options?.reasoningEffort !== undefined || options?.thinking?.enabled === true);

  const completionOptions: Partial<ICompletionOptions> = {
    temperature: options?.temperature,
    maxTokens,
    stream: options?.stream ?? true,
    // No fallback loop here, so a refusal reaches the caller as finish_reason 'refusal'.
    settleRefusal: true,
    tools: requestTools,
    ...(cacheStrategy ? { cacheStrategy } : {}),
    ...(wireTools.providerTools.length > 0 ? { providerTools: wireTools.providerTools } : {}),
    executeTools: useServerTools,
    ...(useServerTools && params.maxToolCalls !== undefined
      ? { _internal: { maxToolCalls: params.maxToolCalls } }
      : {}),
    ...(params.abortSignal ? { abortSignal: params.abortSignal } : {}),
    ...(reasoningEffort ? { reasoningEffort } : {}),
    ...(explicitReasoning ? { explicitReasoning } : {}),
    ...(responseFormatEnabled && options?.response_format ? { responseFormat: options.response_format } : {}),
    ...(thinking ? { thinking } : {}),
    ...(shadowModelInfo ? { modelIdentityId: model, modelDisplayName: requestedModelInfo?.name } : {}),
  };

  if (options?.response_format) {
    logger?.info?.(
      `[CLI_COMPLETIONS] response_format gate: enabled=${responseFormatEnabled}, type=${options.response_format.type}, hasTools=${(options?.tools?.length ?? 0) > 0}`
    );
  }

  if (params.evaluation) {
    completionOptions._internal = { ...completionOptions._internal, evaluation: params.evaluation };
  }

  const recordRefusal = async (reason: string, required: number, available?: number): Promise<void> => {
    try {
      await db.recordLimitEvent({
        userId,
        kind: 'insufficient_credits',
        model: chargedModelInfo?.id ?? model,
        details: {
          reason,
          requiredCredits: Math.ceil(required),
          ...(available === undefined ? {} : { availableCredits: Math.floor(available) }),
        },
      });
    } catch (error) {
      logger?.warn?.('[USER_LIMIT_EVENT] failed to record', { reason, error });
    }
  };

  const outOfCreditsError = (available: number, required: number) =>
    new InsufficientCreditsError(
      billToOrg
        ? `Your organization does not have enough credits. It has ${available} credits, but this request requires approximately ${required}. Please contact your organization administrator to add more credits.`
        : `Insufficient credits. You have ${available} credits, but this request requires approximately ${required} credits. ` +
            `Try using a smaller model or reducing the prompt size.`,
      'insufficient_credits'
    );

  // Restricted-tier daily token cap; refused like an empty balance.
  if (
    shadowSettings &&
    db.cache &&
    !(await reserveShadowTokenBudget(storedActor!, shadowSettings.dailyTokenCap, { cache: db.cache }))
  ) {
    const required = chargedModelInfo
      ? usdToCredits(getTextModelCost(chargedModelInfo, estimateInputTokens(messages), maxTokens)) || 1
      : 1;
    await recordRefusal('restricted_tier_token_cap', required);
    throw outOfCreditsError(0, required);
  }

  // Credit enforcement: Fail-fast if model info is missing

  if (enforceCredits) {
    if (!modelInfo) {
      throw new Error(
        `[CLI_CREDITS] Configuration error: Model info not found for "${model}". Cannot calculate credit cost.`
      );
    }
  }

  // Atomic credit reservation: Reserve estimated credits BEFORE execution
  // This prevents race conditions where concurrent requests pass the check
  let reservedCredits = 0;
  // Prices a round's input at the dearest rate the provider can bill it (a cold cache writes the whole
  // prefix) and returns the output budget `availableCredits` can pay for on top of it; see
  // completionCreditBudget. Set only when credits are enforced.
  let roundBudgetFor: ((roundMessages: IMessage[], availableCredits: number) => RoundBudget) | null = null;
  // The run budget this completion claimed; undefined outside a budgeted run.
  let runCredits: number | undefined;
  const withinRunClaim = (availableCredits: number, spentCredits: number) =>
    runCredits === undefined ? availableCredits : Math.min(availableCredits, runCredits - spentCredits);
  // Grows the run claim to what a tool round can cost; set only in a budgeted run whose holds can top up.
  let topUpRunClaim: ((roundMessages: IMessage[], spentCredits: number) => Promise<void>) | null = null;
  const refundReservation = async () => {
    if (platformHold) return platformHold.release();
    const refund = async () => {
      await holderMethods.incrementCredits(holderId, reservedCredits);
    };
    if (durableHolds) await durableHolds.refund(refund);
    else await refund();
  };

  if (enforceCredits && modelInfo) {
    // Estimate cost from the input message length plus a realistic output size. The basis is
    // the caller's own budget when they named one and DEFAULT_OUTPUT_MAX_TOKENS when they did
    // not, then shrunk to a realistic reply length (see reservationOutputTokens) - maxTokens is
    // a ceiling, and holding it gates the request on a cost it will not incur. The per-member
    // cap below is gated on the unshrunk ceiling instead, so a shrunk hold cannot wave a member
    // past an administrator-configured cap. Settlement below charges actual usage.
    //
    // `?? DEFAULT_OUTPUT_MAX_TOKENS` must stay: with no explicit budget, maxTokens can be up to
    // 64K on an adaptive reasoner, and reservationOutputTokens alone would still let a 32K hold
    // through - 8x what this keeps - and reject short prompts outright for anyone near their
    // balance. That also makes the reservationOutputTokens term inert on this no-budget path -
    // it only binds once a caller passes an explicit options.maxTokens above the ceiling.
    const estimatedToolTokens = estimateToolTokens(
      completionOptions.tools ?? [],
      completionsSupportsToolSearch(modelInfo)
    );
    const estimatedInputTokens = estimateInputTokens(messages) + estimatedToolTokens;
    if (lanePromptCeiling !== undefined && estimatedInputTokens > lanePromptCeiling) {
      params.cheapLane?.onPromptRefused?.();
      throw new UnprocessableEntityError(
        `This prompt is about ${estimatedInputTokens.toLocaleString('en-US')} tokens; the low-cost models take up to ` +
          `${lanePromptCeiling.toLocaleString('en-US')} on this account. Shorten the prompt or choose another model.`,
        { code: 'cheap_lane_prompt_too_large', maxPromptTokens: lanePromptCeiling }
      );
    }
    const estimatedOutputTokens = Math.min(
      maxTokens,
      options?.maxTokens ?? DEFAULT_OUTPUT_MAX_TOKENS,
      reservationOutputTokens(maxTokens, reasonsWithinOutputBudget(modelInfo))
    );
    const estimatedUsdCost = estimateReservationUsd(
      chargedModelInfo!,
      withFirstRoundCacheBreakpoints(messages, cacheStrategy),
      estimatedInputTokens,
      estimatedOutputTokens,
      estimatedToolTokens,
      cacheTtl
    );
    reservedCredits = usdToCredits(estimatedUsdCost);

    // Rail the money path independently of whatever sized it. A non-finite estimate must
    // never reach the two writes below: incrementCredits would hand Mongoose `NaN` and fail
    // mid-stream as an opaque cast error, and isMemberCreditCapExceeded compares with `>`,
    // which answers false for NaN and waves an over-cap request straight through. Both are
    // silent, so this fails loudly at the seam instead of trusting the arithmetic upstream.
    if (!Number.isFinite(reservedCredits) || reservedCredits < 0) {
      throw new Error(
        `[CLI_CREDITS] Refusing to reserve a non-finite credit estimate (${reservedCredits}) for model "${model}". ` +
          `input=${estimatedInputTokens} output=${estimatedOutputTokens} maxTokens=${maxTokens} usd=${estimatedUsdCost}`
      );
    }

    logger?.debug?.(`[CLI_CREDITS] Reserving ${reservedCredits} credits (estimated) before execution`);

    // Org-billed keys: enforce the per-member cap before touching the shared pool.
    // Priced on the unshrunk ceiling rather than the hold, because unlike the balance
    // reservation this gate has no settlement counterpart to correct an under-estimate.
    // Still not an upper bound on the turn: it prices one round at the uncached input
    // rate, so a multi-round tool loop or a cache-write turn can settle above it.
    if (billToOrg) {
      const capCheckCredits = usdToCredits(getTextModelCost(chargedModelInfo!, estimatedInputTokens, maxTokens));
      if (isMemberCreditCapExceeded(organization!, userId, capCheckCredits)) {
        await recordRefusal('member_cap', capCheckCredits);
        await notifyOrgEvent({ type: 'member_cap_check', organizationId: organization!.id, userId, refused: true });
        throw new InsufficientCreditsError(MEMBER_CREDIT_CAP_MESSAGE, 'insufficient_credits');
      }
    }

    const minimumOutputTokens = Math.min(MIN_AFFORDABLE_OUTPUT_TOKENS, maxTokens);
    const toolSearch = completionsSupportsToolSearch(modelInfo);
    // Priced at what the adapter sends, as completionMeter holds: a Gemini thinking model gets its thinking
    // reserve on top of maxTokens, and a claim sized to maxTokens alone would clamp that reserve away.
    // Resolved on first use, which only a budgeted run reaches.
    let claimOutputTokens: number | undefined;
    const roundClaimCredits = (inputTokens: number) => {
      claimOutputTokens ??= usesGeminiThinkingOutputCap(modelInfo)
        ? geminiThinkingOutputCap(modelInfo, maxTokens).maxOutputTokens
        : maxTokens;
      return toRunClaimCredits(
        roundCreditRange({
          modelInfo: chargedModelInfo!,
          inputUsd: conservativeRoundInputUsd(chargedModelInfo!, inputTokens, cacheTtl),
          inputTokens,
          minimumOutputTokens,
          maximumOutputTokens: claimOutputTokens,
        })
      );
    };
    // A run budget claim is the most the first round can cost, priced like the cap below, so a run's
    // concurrent completions can never together be admitted past its budget. Tool rounds top it up.
    const runClaim: CompletionRunBudgetClaim | undefined = runLineage && {
      runId: runLineage.runId,
      ...roundClaimCredits(estimatedInputTokens),
    };

    if (platformBudget) {
      const reserved = await platformBudget.reserve({
        minimumUsd: estimatedUsdCost,
        preferredUsd: Math.max(estimatedUsdCost, getTextModelCost(chargedModelInfo!, estimatedInputTokens, maxTokens)),
      });
      if (reserved.refused) {
        await recordRefusal('platform_budget', reservedCredits);
        throw new InsufficientCreditsError(reserved.refusal.message, reserved.refusal.code);
      }
      platformHold = reserved;
      // The budget hold stands in for a balance, so the round caps below bound the turn by what was reserved.
      let virtualBalance = Math.max(reservedCredits, usdToCredits(reserved.holdUsd));
      holderMethods = {
        incrementCredits: async (_ownerId, credits) => {
          virtualBalance += credits;
          return { currentCredits: virtualBalance };
        },
        decrementCreditsFloored: async (_ownerId, credits) => {
          const debited = Math.min(credits, Math.max(0, virtualBalance));
          virtualBalance -= debited;
          return debited;
        },
      };
      fetchHolder = async () => ({ currentCredits: virtualBalance });
    }

    let balanceAfterHold = 0;
    const debit = async (): Promise<ICreditHolder> => {
      // Atomically reserve credits using incrementCredits with negative value
      const holderAfterReservation = await holderMethods.incrementCredits(holderId, -reservedCredits);

      if (!holderAfterReservation || holderAfterReservation.currentCredits < 0) {
        // Rollback the reservation immediately
        await holderMethods.incrementCredits(holderId, reservedCredits);
        const actualBalance = (holderAfterReservation?.currentCredits ?? 0) + reservedCredits;
        await recordRefusal('balance', reservedCredits, actualBalance);
        throw outOfCreditsError(actualBalance, reservedCredits);
      }

      logger?.debug?.(
        `[CLI_CREDITS] Credits reserved successfully. Balance after reservation: ${holderAfterReservation.currentCredits}`
      );
      balanceAfterHold = holderAfterReservation.currentCredits;
      return holderAfterReservation;
    };
    if (durableHolds) {
      runCredits = await durableHolds.reserve(
        {
          ownerId: holderId,
          ownerType: holderType,
          userId,
          organizationId: billToOrg ? holderId : null,
          reservedCredits,
          ...(admittedTurn ? { cheapLane: admittedTurn } : {}),
        },
        debit,
        runClaim
      );
    } else {
      await debit();
    }
    const creditHolds = durableHolds;
    if (runCredits !== undefined && creditHolds?.topUpRunClaim) {
      // A tool round re-sends the whole conversation, so the claim left over from earlier rounds rarely covers it.
      topUpRunClaim = async (roundMessages, spentCredits) => {
        const range = roundClaimCredits(estimateInputTokens(roundMessages) + estimatedToolTokens);
        const claimedCredits = runCredits ?? 0;
        const headroom = claimedCredits - spentCredits;
        const wantedCredits = Math.max(0, range.wantedCredits - headroom);
        if (wantedCredits === 0) return;
        const addedCredits = await creditHolds.topUpRunClaim!({
          wantedCredits,
          minimumCredits: Math.max(0, range.minimumCredits - headroom),
        });
        runCredits = claimedCredits + addedCredits;
      };
    }

    // The hold above is a realistic estimate, not a bound: an answer may run to maxTokens (or past
    // it, where an adapter raises the budget for thinking). Cap the round at what this holder can
    // actually pay - its remaining balance plus its own hold - and, in a budgeted run, at its run
    // claim, so settlement does not overdraw and a run overruns its budget only by an estimate miss.
    roundBudgetFor = (roundMessages, availableCredits) => {
      const toolTokens = estimateToolTokens(completionOptions.tools ?? [], toolSearch);
      const inputTokens = estimateInputTokens(roundMessages) + toolTokens;
      return affordableRoundBudget({
        modelInfo: chargedModelInfo!,
        // Not estimateReservationUsd: the hold assumes a warm cache; see the cap note above.
        inputUsd: conservativeRoundInputUsd(chargedModelInfo!, inputTokens, cacheTtl),
        inputTokens,
        availableCredits,
        minimumOutputTokens,
      });
    };
    const firstRound = roundBudgetFor(messages, withinRunClaim(balanceAfterHold + reservedCredits, 0));
    if (!firstRound.affordable) {
      await refundReservation();
      const available = balanceAfterHold + reservedCredits;
      await recordRefusal('balance', firstRound.minimumCredits, available);
      throw new InsufficientCreditsError(
        billToOrg
          ? `Your organization does not have enough credits. It has ${available} credits, but even a short answer requires approximately ${firstRound.minimumCredits}. Please contact your organization administrator to add more credits.`
          : `Insufficient credits. You have ${available} credits, but even a short answer requires approximately ${firstRound.minimumCredits} credits. ` +
              `Try using a smaller model or reducing the prompt size.`,
        'insufficient_credits'
      );
    }
    if (firstRound.outputTokens < maxTokens) {
      logger?.info?.('[CLI_CREDITS] Output budget lowered to what the balance or run claim can pay for', {
        model,
        maxTokens,
        affordableOutputTokens: firstRound.outputTokens,
      });
    }
    Object.assign(completionOptions, capRoundOutput(completionOptions, firstRound.outputTokens));
  }

  // Track tokens across callback invocations for credit calculation.
  //
  // CONTRACT: assign-not-add. Backends emit running totals (cumulative across
  // all recursive tool turns), not per-turn deltas. Each backend threads an
  // accumulator through `_internal` and emits `accum + thisTurn` on the
  // terminal cb of every turn so the final cb carries the full multi-turn
  // sum. If you change `=` to `+=` here, every multi-turn call will silently
  // double-count. See the accumulator pattern in
  // {anthropic,openai,xai,gemini,bedrock}Backend.ts.
  let finalInputTokens = 0;
  let finalOutputTokens = 0;
  // Cache token deltas (Anthropic & Bedrock today, expandable to others).
  // Same assign-not-add contract as input/output tokens.
  let finalCacheReadTokens = 0;
  let finalCacheCreationTokens = 0;
  // Undefined until an adapter reports the 1-hour split; then every write was at the request's TTL.
  let reportedCacheWrite1hTokens: number | undefined;
  const finalCacheWrite1hTokens = (): number =>
    finalTurnUsage?.length
      ? sumOneHourCacheWrites(finalTurnUsage)
      : oneHourWritesOf(finalCacheCreationTokens, reportedCacheWrite1hTokens, cacheTtl);
  // Per-request breakdown of the same totals, from adapters that report it; prices each request on
  // its own long-context tier. Same assign-not-add contract.
  let finalTurnUsage: TurnUsage[] | undefined;
  let estimatedSubqUsage = false;
  // Informational subset of finalOutputTokens, never billed. Undefined until a provider
  // reports a count, and checked against undefined (not truthiness) so a reported 0 survives.
  let finalReasoningTokens: number | undefined;
  // Latched from whichever chunk carries it (backends emit it on their terminal chunk)
  // and re-emitted on the final settlement event below, so a client that only inspects
  // the last event still learns the reply was truncated.
  let finalStopReason: string | undefined;
  // Every char streamed to the caller, for pricing a first call that was cut short (see below).
  let streamedOutputChars = 0;
  // Distinct tool names the model called on this request, for the ledger row.
  const toolNamesUsed = new Set<string>();

  const settledUsdCost = (pricedModel: ModelInfo): number =>
    finalTurnUsage?.length
      ? getTurnsCost(pricedModel, finalTurnUsage)
      : getTextModelCost(
          pricedModel,
          finalInputTokens,
          finalOutputTokens,
          finalCacheReadTokens,
          finalCacheCreationTokens,
          finalInputTokens + finalCacheReadTokens + finalCacheCreationTokens,
          finalCacheWrite1hTokens()
        );

  // Provenance of the rates settledUsdCost applied: the same turns, else the same tier basis.
  const settledPriceStamp = (pricedModel: ModelInfo) =>
    buildUsagePriceStamp(pricedModel, {
      turns: finalTurnUsage,
      tierBasisTokens: finalInputTokens + finalCacheReadTokens + finalCacheCreationTokens,
      cacheWrite1hTokens: finalCacheWrite1hTokens(),
      localEstimate: estimatedSubqUsage,
    });

  const reasoningWithholder = withholdReasoning ? createReasoningWithholder(reasoningChannel) : null;
  let openAiUsageObservations: IOpenAiNativeUsageObservations | undefined;
  const observedUsageFields = () => (openAiUsageObservations ? { openAiUsageObservations } : {});
  const wrappedOnChunk = async (
    text: (string | null | undefined)[],
    info?: CompletionInfo & { openAiUsageObservations?: IOpenAiNativeUsageObservations }
  ) => {
    if (info?.openAiUsageObservations !== undefined) {
      openAiUsageObservations = mergeOpenAiNativeUsageObservations(
        openAiUsageObservations,
        info.openAiUsageObservations
      );
    }
    if (info?.inputTokens) finalInputTokens = info.inputTokens;
    if (info?.outputTokens) finalOutputTokens = info.outputTokens;
    if (info?.cacheReadInputTokens) finalCacheReadTokens = info.cacheReadInputTokens;
    if (info?.cacheCreationInputTokens) {
      finalCacheCreationTokens = info.cacheCreationInputTokens;
      if (info.cacheWrite1hInputTokens !== undefined) reportedCacheWrite1hTokens = info.cacheWrite1hInputTokens;
    }
    if (info?.turnUsage?.length) finalTurnUsage = withRequestTtlWrites(info.turnUsage, cacheTtl);
    // Latched only alongside outputTokens so the pair always comes from the same frame.
    // Compared against undefined (not truthiness) so a reported outputTokens: 0 - an empty or
    // fully-filtered reply - still latches its count instead of dropping it.
    if (info?.outputTokens !== undefined && info.reasoningTokens !== undefined)
      finalReasoningTokens = info.reasoningTokens;
    if (info?.stopReason) finalStopReason = info.stopReason;
    // Strings only: these feed the ledger row written inside settlement, so a malformed entry
    // must never be able to throw there and veto the billing write.
    const startedName: unknown = info?.toolStarted?.name;
    if (typeof startedName === 'string' && startedName) toolNamesUsed.add(startedName);
    for (const tool of info?.toolsUsed ?? []) {
      const toolName: unknown = tool?.name;
      if (typeof toolName === 'string' && toolName) toolNamesUsed.add(toolName);
    }
    // Tool-artifact frames carry a tool's own output for a renderer, not the model's, so they are not
    // output the provider bills on this call.
    if (info?.channel !== 'tool-artifact') {
      for (const t of text) streamedOutputChars += t?.length ?? 0;
    }

    if (info?.inputTokens || info?.outputTokens) {
      logger?.debug?.(
        `[CLI_CREDITS] Stream callback with usage: ${info.inputTokens || 0} input + ${info.outputTokens || 0} output tokens` +
          (info?.cacheReadInputTokens || info?.cacheCreationInputTokens
            ? ` (+${info.cacheReadInputTokens || 0} cache read, +${info.cacheCreationInputTokens || 0} cache write)`
            : '')
      );
    }

    // Streaming frames carry token usage but never credits: the settlement event below is the
    // only frame with `credits`, so a client reading credits sees exactly one number, and it is
    // the one the ledger charged. A provisional round-up here (usdToCredits, minimum 1) used to
    // precede a stochastic settlement of 0 on cheap calls, which read as a double charge.
    if (reasoningWithholder) {
      const withheld = withholdReasoningFromFrame(reasoningWithholder, text, info, runModel);
      await onChunk(withheld.text, withheld.info);
      return;
    }
    await onChunk(text, info);
  };

  // A Stop or client disconnect (res 'close' -> abort) that makes the adapter throw mid-stream still
  // spent what it streamed: it settles below like an abort the adapter resolves on, and is rethrown
  // once settled. Any other failure refunds the reservation here.
  let abortError: unknown;
  // A server-tools completion runs its tool rounds inside the adapter, each re-sending the grown
  // conversation; the first round was capped above, every later one is capped here against what
  // is left once the rounds so far are paid for. A round that cannot afford a short answer ends
  // the turn instead of overdrawing.
  let stoppedForCredits = false;
  let stoppedForPromptLimit = false;
  // Adapters carry earlier rounds' usage forward in `_internal.accum*` and report it only on the
  // terminal round, so the gate adopts it from there: that prices the spend so far, and bills the
  // rounds already run when the gate ends the turn before any terminal report. Never lowers a total
  // a callback already reported.
  const adoptAccumulatedUsage = (internal: ICompletionOptions['_internal']) => {
    const turns = internal?.accumTurnUsage;
    if (turns?.length) {
      if (turns.length <= (finalTurnUsage?.length ?? 0)) return;
      finalTurnUsage = turns;
      // Turns are split cache-exclusive; Gemini's raw accumInputTokens includes cache reads.
      finalInputTokens = turns.reduce((sum, turn) => sum + turn.inputTokens, 0);
      finalOutputTokens = turns.reduce((sum, turn) => sum + turn.outputTokens, 0);
      finalCacheReadTokens = turns.reduce((sum, turn) => sum + (turn.cacheReadInputTokens ?? 0), 0);
      finalCacheCreationTokens = turns.reduce((sum, turn) => sum + (turn.cacheCreationInputTokens ?? 0), 0);
      return;
    }
    finalInputTokens = Math.max(finalInputTokens, internal?.accumInputTokens ?? 0);
    finalOutputTokens = Math.max(finalOutputTokens, internal?.accumOutputTokens ?? 0);
    finalCacheReadTokens = Math.max(finalCacheReadTokens, internal?.accumCacheReadTokens ?? 0);
    finalCacheCreationTokens = Math.max(finalCacheCreationTokens, internal?.accumCacheWriteTokens ?? 0);
  };
  let completedErrorTurns: TurnUsage[] = [];
  const errorPricingModel = modelInfo && useServerTools ? structuredClone(modelInfo) : undefined;
  const captureCompletedErrorTurns = (turns: TurnUsage[] | undefined) => {
    if (!Array.isArray(turns) || !turns.length || turns.length < completedErrorTurns.length) return;
    const optionalCountKeys = [
      'cacheReadInputTokens',
      'cacheCreationInputTokens',
      'cacheWrite1hInputTokens',
      'imageInputTokens',
    ] as const;
    const countKeys = ['inputTokens', 'outputTokens', ...optionalCountKeys] as const;
    const keys = [...countKeys, 'startedAt', 'finishedAt'] as const;
    const next: TurnUsage[] = [];
    for (const turn of turns) {
      if (!turn || typeof turn !== 'object') return;
      if (
        !Number.isSafeInteger(turn.inputTokens) ||
        turn.inputTokens < 0 ||
        !Number.isSafeInteger(turn.outputTokens) ||
        turn.outputTokens < 0
      )
        return;
      for (const key of optionalCountKeys) {
        const value = turn[key];
        if (value !== undefined && (!Number.isSafeInteger(value) || value < 0)) return;
      }
      if ((turn.cacheWrite1hInputTokens ?? 0) > (turn.cacheCreationInputTokens ?? 0)) return;
      if ((turn.imageInputTokens ?? 0) > turn.inputTokens) return;
      if (
        [turn.startedAt, turn.finishedAt].some(
          value => value !== undefined && !Number.isFinite(new Date(value).getTime())
        )
      )
        return;
      if (
        !Number.isSafeInteger(
          turn.inputTokens + turn.outputTokens + (turn.cacheReadInputTokens ?? 0) + (turn.cacheCreationInputTokens ?? 0)
        )
      )
        return;
      next.push(
        Object.fromEntries(keys.filter(key => turn[key] !== undefined).map(key => [key, turn[key]])) as TurnUsage
      );
    }
    const normalized = withRequestTtlWrites(next, cacheTtl);
    if (completedErrorTurns.some((turn, index) => keys.some(key => turn[key] !== normalized[index][key]))) return;
    for (const key of countKeys) {
      if (!Number.isSafeInteger(normalized.reduce((sum, turn) => sum + (turn[key] ?? 0), 0))) return;
    }
    completedErrorTurns = normalized;
  };
  const roundBudget = roundBudgetFor;
  const completionLlm = useServerTools
    ? gateEveryRound(llm, async (roundMessages, roundOptions, round) => {
        if (round === 0) return roundOptions;
        captureCompletedErrorTurns(roundOptions._internal?.accumTurnUsage);
        if (lanePromptCeiling !== undefined) {
          const promptTokens = estimateInputTokens(roundMessages) + estimateToolTokens(roundOptions.tools ?? []);
          if (promptTokens > lanePromptCeiling) {
            adoptAccumulatedUsage(roundOptions._internal);
            stoppedForPromptLimit = true;
            params.cheapLane?.onPromptRefused?.();
            logger?.info?.('[CHEAP_LANE] Tool loop stopped at the prompt limit', {
              model,
              round,
              promptTokens,
              maxPromptTokens: lanePromptCeiling,
            });
            return null;
          }
        }
        if (!roundBudget) return roundOptions;
        adoptAccumulatedUsage(roundOptions._internal);
        const spentCredits = usdToCredits(settledUsdCost(chargedModelInfo!));
        await topUpRunClaim?.(roundMessages, spentCredits);
        const balance = (await fetchHolder())?.currentCredits ?? 0;
        const budget = roundBudget(
          roundMessages,
          withinRunClaim(balance + reservedCredits - spentCredits, spentCredits)
        );
        if (!budget.affordable) {
          stoppedForCredits = true;
          logger?.info?.('[CLI_CREDITS] Tool loop stopped: the balance or run budget cannot pay for another round', {
            model,
            round,
            spentCredits,
            requiredCredits: budget.minimumCredits,
            runCredits,
          });
          return null;
        }
        return capRoundOutput(roundOptions, budget.outputTokens);
      })
    : llm;
  try {
    if (!params.evaluation) await params.onReady?.();
    await completionLlm.complete(
      runModel,
      withoutForeignThoughtSignatures(messages, modelInfo),
      completionOptions,
      wrappedOnChunk
    );
    if (stoppedForCredits || stoppedForPromptLimit) finalStopReason = 'max_tokens';
    const heldText = reasoningWithholder?.flush();
    if (heldText) await onChunk([heldText]);
  } catch (error) {
    await params.evaluation?.unknown();
    if (params.abortSignal?.aborted && streamedOutputChars > 0) {
      abortError = error;
    } else {
      const providerSpent =
        streamedOutputChars > 0 ||
        finalInputTokens + finalOutputTokens > 0 ||
        completedErrorTurns.length > 0 ||
        timedOutUsageOf(error) !== undefined;
      if (platformHold && providerSpent) {
        // The provider was already paid for part of this, so the platform's daily budget keeps the whole hold.
        await platformHold.abandon();
      } else if (reservedCredits > 0) {
        // If completion fails, refund the reserved credits to whichever pool paid
        logger?.info?.(`[CLI_CREDITS] Completion failed, refunding ${reservedCredits} reserved credits`);
        await refundReservation();
      }
      // The success-path settlement/metering below is now unreachable, so an
      // alwaysRecordUsage caller (embed) would otherwise have NO ledger trace of a run
      // the provider already partially billed - most visibly on a client disconnect
      // (res 'close' -> abort -> AbortError here) before anything streamed. Record the partial spend
      // as an errored event so org metering stays complete. creditsCharged is 0: the
      // reservation was refunded above and nothing settled. Status 'error' (no 'aborted'
      // in USAGE_EVENT_STATUSES; a disconnect is an errored completion). A safety-classifier
      // refusal is recorded as 'refusal' under the same gate as the settled success row
      // (enforceCredits or alwaysRecordUsage), so Refusal Rate = refusals / calls stays unskewed;
      // this path has no fallback loop, so the refused call is the whole request.
      const isRefusal = error instanceof Error && isSafetyRefusalError(error);
      const recordsUsage = enforceCredits || params.alwaysRecordUsage;
      const timeoutUsage = timedOutUsageOf(error);
      if (completedErrorTurns.length) captureCompletedErrorTurns(finalTurnUsage);
      if (modelInfo && recordsUsage && timeoutUsage) {
        db.usageEvents
          ?.record({
            requestId,
            ...observedUsageFields(),
            ...laneUsage,
            userId,
            ownerId: holderId,
            ownerType: holderType,
            run: runLineage,
            feature: 'completion_api',
            source,
            apiKeyId: apiKeyInfo?.keyId,
            ...timedOutAttemptUsageFields(modelInfo, timeoutUsage),
            model,
            latencyMs: Date.now() - completionStartTime,
          })
          .catch(err => logger?.warn?.('Failed to record timed-out usage event', err));
      } else if (
        errorPricingModel &&
        recordsUsage &&
        completedErrorTurns.some(
          turn => turn.inputTokens || turn.outputTokens || turn.cacheReadInputTokens || turn.cacheCreationInputTokens
        )
      ) {
        const usage = priceCompletionUsage(errorPricingModel, { turnUsage: completedErrorTurns });
        try {
          if (!db.usageEvents) throw new Error('Usage recording is unavailable');
          await db.usageEvents.record({
            requestId,
            ...observedUsageFields(),
            ...laneUsage,
            userId,
            ownerId: holderId,
            ownerType: holderType,
            run: runLineage,
            feature: 'completion_api',
            source,
            apiKeyId: apiKeyInfo?.keyId,
            provider: requestedModelInfo!.backend,
            model,
            ...executedModelFields(requestedModelInfo!, shadowModelInfo),
            inputTokens: usage.inputTokens,
            outputTokens: usage.outputTokens,
            cachedInputTokens: usage.cachedInputTokens,
            cacheWriteTokens: usage.cacheWriteTokens,
            costUsd: usage.costUsd,
            ...usage.priceStamp,
            creditsCharged: 0,
            status: isRefusal ? 'refusal' : 'error',
            latencyMs: Date.now() - completionStartTime,
          });
        } catch (recordError) {
          throw new CompletionUsageRecordingError(error, recordError);
        }
      } else if (
        modelInfo &&
        ((isRefusal && recordsUsage) || (params.alwaysRecordUsage && (finalInputTokens > 0 || finalOutputTokens > 0)))
      ) {
        db.usageEvents
          ?.record({
            requestId,
            ...observedUsageFields(),
            ...laneUsage,
            userId,
            ownerId: holderId,
            ownerType: holderType,
            run: runLineage,
            feature: 'completion_api',
            source,
            apiKeyId: apiKeyInfo?.keyId,
            provider: requestedModelInfo!.backend,
            model,
            ...executedModelFields(requestedModelInfo!, shadowModelInfo),
            inputTokens: finalInputTokens,
            outputTokens: finalOutputTokens,
            cachedInputTokens: finalCacheReadTokens,
            cacheWriteTokens: finalCacheCreationTokens,
            costUsd: settledUsdCost(modelInfo),
            creditsCharged: 0,
            ...settledPriceStamp(modelInfo),
            status: isRefusal ? 'refusal' : 'error',
            latencyMs: Date.now() - completionStartTime,
          })
          .catch(err => logger?.warn?.('Failed to record aborted usage event', err));
      }
      throw error;
    }
  }

  // The gateway can omit the final usage frame. Settle delivered SubQ output using the
  // same list rates as the chat fallback, without inventing cache or image usage.
  if (
    modelInfo?.backend === ModelBackend.SubQ &&
    finalInputTokens + finalCacheReadTokens + finalCacheCreationTokens + finalOutputTokens === 0 &&
    streamedOutputChars > 0
  ) {
    estimatedSubqUsage = true;
    finalTurnUsage = undefined;
    finalInputTokens = estimateInputTokens(messages);
    finalOutputTokens = estimateStreamedOutputTokens(streamedOutputChars, runModel);
  }

  // An abort that threw before any usage frame reported nothing: price its prompt on the local
  // estimate, so the output estimate below has an input to go with.
  if (abortError !== undefined && finalInputTokens + finalCacheReadTokens + finalCacheCreationTokens === 0) {
    finalInputTokens = estimateInputTokens(messages);
  }

  // Any adapter reporting a prompt but 0 output on a Stop or degenerate abort lands here (today only
  // Claude, which sends output tokens on message_delta alone); call 2+ is estimated in the adapter.
  // The char sum counts think markup. Zero usage on an abort is a different gap, left as it was.
  if (
    finalOutputTokens === 0 &&
    finalInputTokens + finalCacheReadTokens + finalCacheCreationTokens > 0 &&
    streamedOutputChars > 0 &&
    (params.abortSignal?.aborted || finalStopReason === DEGENERATE_FINISH_REASON)
  ) {
    finalOutputTokens = estimateStreamedOutputTokens(streamedOutputChars, runModel);
    if (finalTurnUsage?.length) {
      finalTurnUsage = [...finalTurnUsage.slice(0, -1), { ...finalTurnUsage.at(-1)!, outputTokens: finalOutputTokens }];
    }
  }

  // Send final credit info to client so it shows the accurate final count.
  logger?.info?.(
    `[CLI_CREDITS] Completion finished. modelInfo exists: ${!!modelInfo}, finalInputTokens: ${finalInputTokens}, finalOutputTokens: ${finalOutputTokens}`
  );

  // Final settlement: one stochastic draw, shared by the client-facing final
  // event and the ledger adjustment below so display always equals charge.
  let finalUsdCost = 0;
  let chargedUsdCost = 0;
  let finalCredits = 0;

  if (shadowSettings && db.cache) {
    await recordShadowTokenUsage(
      storedActor!,
      finalInputTokens + finalCacheReadTokens + finalCacheCreationTokens + finalOutputTokens,
      { cache: db.cache }
    );
  }

  if (modelInfo) {
    finalUsdCost = settledUsdCost(modelInfo);
    chargedUsdCost = settledUsdCost(chargedModelInfo!);
    finalCredits = usdToCreditsStochastic(chargedUsdCost);
    logLlmUsageSettled({
      backend: modelInfo.backend,
      model: modelInfo.id,
      inputTokens: finalInputTokens,
      outputTokens: finalOutputTokens,
      cacheReadTokens: finalCacheReadTokens,
      cacheWriteTokens: finalCacheCreationTokens,
      usd: finalUsdCost,
      source,
      userId: storedActor.id,
      accountCreatedAt: storedActor.createdAt,
      spendCapLifted: await resolveLlmSpendCapLifted(storedActor, db.users),
    });

    logger?.info?.(
      `[CLI_CREDITS] Sending final credits to client: ${finalCredits} credits (${finalInputTokens} input + ${finalOutputTokens} output tokens` +
        (finalCacheReadTokens || finalCacheCreationTokens
          ? ` + ${finalCacheReadTokens} cache read + ${finalCacheCreationTokens} cache write`
          : '') +
        `, $${finalUsdCost.toFixed(6)} USD)`
    );

    // Send empty text with final credit info; an aborted caller is no longer listening.
    if (abortError === undefined)
      await onChunk([], {
        inputTokens: finalInputTokens,
        outputTokens: finalOutputTokens,
        ...(finalReasoningTokens !== undefined ? { reasoningTokens: finalReasoningTokens } : {}),
        cacheReadInputTokens: finalCacheReadTokens || undefined,
        cacheCreationInputTokens: finalCacheCreationTokens || undefined,
        cacheWrite1hInputTokens: finalCacheWrite1hTokens() || undefined,
        creditsUsed: platformHold ? 0 : finalCredits,
        usdCost: chargedUsdCost,
        stopReason: finalStopReason,
      });
  } else {
    logger?.warn?.('[CLI_CREDITS] Cannot send credits - modelInfo is undefined');
  }

  // Analytics/metering usage event. Recorded exactly once: on the settlement-success
  // path for enforced runs (preserving legacy behavior - no event when settlement is
  // skipped or fails), and via the unconditional embed fallback below when settlement
  // didn't record it. `usageRecorded` guards against a double write.
  let usageRecorded = false;
  const recordUsageEvent = (creditsCharged: number) => {
    db.usageEvents
      ?.record({
        requestId,
        ...observedUsageFields(),
        ...laneUsage,
        userId,
        ownerId: holderId,
        ownerType: holderType,
        run: runLineage,
        feature: 'completion_api',
        provider: requestedModelInfo!.backend,
        model,
        ...executedModelFields(requestedModelInfo!, shadowModelInfo),
        // Denormalized origin, kept in lockstep with this call's ledger write
        // (subtractCredits above). apiKeyId is present for API-key auth, undefined for JWT.
        source,
        apiKeyId: apiKeyInfo?.keyId,
        inputTokens: finalInputTokens,
        outputTokens: finalOutputTokens,
        cachedInputTokens: finalCacheReadTokens,
        cacheWriteTokens: finalCacheCreationTokens,
        costUsd: finalUsdCost,
        creditsCharged,
        ...settledPriceStamp(modelInfo!),
        ...(estimatedSubqUsage ? { settledBasis: 'local' as const } : {}),
        // Same refund key the web chat path records: a stream aborted as degenerate is
        // priced normally (the provider tokens were spent) but must not read as a clean,
        // fully-valued success. See usageEventStatusForFinish.
        status: abortError !== undefined ? 'error' : usageEventStatusForFinish(finalStopReason),
        latencyMs: Date.now() - completionStartTime,
      })
      .catch(err => logger?.warn?.('Failed to record usage event', err));
    usageRecorded = true;
  };

  let settlementCommitted = false;
  // What settlement takes from the holder: the actual cost, unless that exceeds the hold plus the
  // remaining balance.
  let chargedCredits = finalCredits;

  // Adjust credits after completion: refund over-reservation or charge under-reservation
  if (platformHold) {
    chargedCredits = 0;
    await platformHold.settle({
      costUsd: chargedUsdCost,
      model,
      inputTokens: finalInputTokens,
      outputTokens: finalOutputTokens,
      sessionId: params.sessionId ?? requestId,
      questId: requestId,
    });
    settlementCommitted = true;
    recordUsageEvent(0);
  } else if (enforceCredits && modelInfo) {
    try {
      // Never take the balance below zero. With every round capped at what the holder can pay, a
      // cost past the hold plus the balance is an estimate miss (a tokenizer under-count, a lapsed
      // prompt cache) or a concurrent spend; it goes uncollected and loud rather than overdrawing.
      // This read sizes the hold receipt; the floored debit in settle() is what enforces the floor
      // against a spend landing after it.
      if (finalCredits > reservedCredits) {
        const balance = (await fetchHolder())?.currentCredits ?? 0;
        chargedCredits = Math.min(finalCredits, reservedCredits + Math.max(0, balance));
      }
      // A budgeted run's claim does not cap the charge. Every round was capped at the claim, so a cost
      // past it is an estimate miss; it is charged to the balance like any other, and settlement commits
      // it to the run, which then refuses later claims. A run overruns by at most one miss per completion.

      let ledgerWritten = false;
      // settle() can be retried, so each attempt starts from the cap rather than a previous attempt's charge.
      const cappedCredits = chargedCredits;
      let storedRunClaimCredits: number | undefined;
      const settle = async (released: { runClaimCredits?: number } = {}) => {
        storedRunClaimCredits = released.runClaimCredits;
        // Reuse the settlement values computed above - recomputing would draw a
        // second stochastic rounding and desync the charge from what the client saw.
        const usdCost = finalUsdCost;
        let actualCredits = cappedCredits;
        let creditDifference = reservedCredits - actualCredits;

        logger?.info?.(
          `[CLI_CREDITS] Actual usage: ${actualCredits} credits for ${finalInputTokens} input + ${finalOutputTokens} output tokens. ` +
            `Reserved: ${reservedCredits}, Difference: ${creditDifference}`
        );

        // Track the final holder (user or org) state for the transaction record
        let holderAfterAdjustment: ICreditHolder | null = null;

        if (creditDifference > 0) {
          holderAfterAdjustment = await holderMethods.incrementCredits(holderId, creditDifference);
        } else {
          if (creditDifference < 0) {
            // Floored and atomic: a concurrent completion can spend the balance between the read above
            // and this write, and the floor must hold against it, so only what is left gets taken.
            const debited = await holderMethods.decrementCreditsFloored(holderId, -creditDifference);
            actualCredits = reservedCredits + debited;
            creditDifference = -debited;
          }
          holderAfterAdjustment = await fetchHolder();
        }
        chargedCredits = actualCredits;

        // Create transaction record with ACTUAL usage (not estimated/reserved)
        // Skip balance update since we already adjusted atomically above
        if (!holderAfterAdjustment && params.creditHolds)
          throw new Error('Completion billing owner disappeared during settlement');
        if (holderAfterAdjustment) {
          // Org-billed keys: record the actual charge against the acting member so
          // per-member usage + maxCreditsPerMember stay accurate (matches
          // deductCreditsWithOrgSupport). Balance already moved on the org above.
          // Kept inside this guard so per-member tracking and the ledger row commit
          // together: a null holder fetch skips both, never advancing usedCredits
          // without a matching transaction.
          if (billToOrg) {
            // Self-heal a member with no `userDetails` row (added before grant-point seeding existed):
            // the positional $inc in updateUserDetails cannot create the row it positions on, so without
            // this their org-billed usage is never tracked and `maxCreditsPerMember` never trips. Only
            // pays the extra read/write when the row is actually absent. The org's service account is
            // not a member and gets no row (deductCreditsWithOrgSupport does the same), so the $inc
            // below is a no-op for it.
            const member = organization!.userDetails?.find(u => u.id === userId);
            if (!member) {
              const actingUser = await db.users.findById(userId);
              if (actingUser && !isOrgServiceAccountOf(actingUser, holderId)) {
                await db.organizations!.ensureUserDetails(holderId, {
                  id: userId,
                  email: actingUser.email ?? actingUser.username,
                  name: actingUser.name,
                });
              }
            }

            await db.organizations!.updateUserDetails(holderId, userId, {
              creditsDelta: actualCredits,
              lastCreditUsedAt: new Date(),
            });
            await notifyOrgEvent({ type: 'member_cap_check', organizationId: holderId, userId });
          }

          Logger.globalInstance.debug('Credit usage:', actualCredits);
          // Use completion_api_usage for ALL /api/ai/v1/completions requests
          // Differentiate by endpoint, not by auth method
          const description = apiKeyInfo
            ? `API key (${apiKeyInfo.keyName}) completion usage${billToOrg ? ' (org-billed)' : ''}`
            : 'Completion API usage';

          await subtractCredits(
            {
              type: 'completion_api_usage',
              ownerId: holderId,
              ownerType: holderType,
              credits: actualCredits,
              description,
              model: model as ChatModels,
              apiKeyId: apiKeyInfo?.keyId, // Optional - present for API key auth, undefined for JWT
              sessionId: params.sessionId,
              inputTokens: finalInputTokens,
              outputTokens: finalOutputTokens,
              cacheReadTokens: finalCacheReadTokens,
              cacheWriteTokens: finalCacheCreationTokens,
              source,
              metadata: {
                // Include API key info if present
                ...(apiKeyInfo && {
                  apiKeyName: apiKeyInfo.keyName,
                }),
                authMethod: apiKeyInfo ? 'api_key' : 'jwt',
                ...(cheapLane ? { cheapLane: true } : {}),
                requestId,
                // For org-billed keys, keep the acting user for attribution even
                // though the credits leave the org pool.
                ...(billToOrg && { billedTo: 'organization', actingUserId: userId }),
                usdCost,
                reservedCredits,
                creditDifference,
                ...(toolNamesUsed.size > 0 && { toolNames: boundedToolNames(toolNamesUsed) }),
                ...(runLineage && { run: runLineage }),
              },
            },
            {
              db: { creditTransactions: db.creditTransactions },
              creditHolderMethods: holderMethods,
              skipBalanceUpdate: true,
              currentCreditHolder: holderAfterAdjustment,
            }
          );

          ledgerWritten = true;
        }
        return actualCredits;
      };
      const settled = params.creditHolds
        ? await params.creditHolds.settle(chargedCredits, settle)
        : (await settle(), true);
      settlementCommitted = settled && ledgerWritten;
      // The stored claim, not `runCredits`, which undercounts a top-up whose acknowledgement was lost.
      const claimedCredits = storedRunClaimCredits ?? runCredits;
      if (settlementCommitted && claimedCredits !== undefined && chargedCredits > claimedCredits) {
        logger?.warn?.('[CLI_CREDITS] Completion cost more than its run budget claim - charged past the run budget', {
          userId,
          holderId,
          model,
          runId: runLineage?.runId,
          claimed: claimedCredits,
          charged: chargedCredits,
          overrunCredits: chargedCredits - claimedCredits,
        });
      }
      if (chargedCredits < finalCredits) {
        // Message text is matched by the overdraft metric filter in infra/llmSpend.ts.
        logger?.error?.('[CLI_CREDITS] ALERT: Completion cost more than the balance could pay - charged down to zero', {
          userId,
          holderId,
          holderType,
          model,
          reserved: reservedCredits,
          actual: finalCredits,
          charged: chargedCredits,
          uncollectedCredits: finalCredits - chargedCredits,
        });
      }
      // Emit analytics only after the transaction containing the ledger has committed.
      if (settlementCommitted) recordUsageEvent(chargedCredits);
    } catch (error) {
      // Log with sufficient detail for manual reconciliation
      logger?.error?.('[CLI_CREDITS] CRITICAL: Failed to adjust credits - requires manual reconciliation', {
        userId,
        model,
        inputTokens: finalInputTokens,
        outputTokens: finalOutputTokens,
        reservedCredits,
        error: error instanceof Error ? error.message : String(error),
      });
      // Don't throw - completion already happened, but ensure this is tracked
    }
  }

  // Outside the settlement try, so a throwing callback cannot read as a failed ledger adjustment.
  // Guarded so a throwing callback cannot skip the embed metering and per-key spend below.
  if (enforceCredits && modelInfo) {
    try {
      params.onSettled?.({
        requestId,
        committed: settlementCommitted,
        creditsCharged: settlementCommitted ? chargedCredits : 0,
        usdCost: chargedUsdCost,
      });
    } catch (error) {
      logger?.warn?.('[CLI_CREDITS] onSettled callback threw', {
        requestId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  // Embed metering fallback: the embed path must record org usage even when the
  // settlement block above did not (enforceCredits off - the normal embed case - or
  // the rare enforced run whose settlement threw before recording). Guarded by
  // `usageRecorded` so an enforced run that already recorded on success never
  // double-writes. creditsCharged is 0 when enforcement is off (no charge occurred);
  // A swept or rolled-back durable reservation records zero charged credits. Legacy
  // callers have already moved the balance even when their ledger write fails.
  // Provider cost and per-key spend still reflect the work that actually ran.
  // Only the embed path opts in (alwaysRecordUsage) - legacy callers are untouched.
  if (modelInfo && params.alwaysRecordUsage && !usageRecorded) {
    const charged = params.creditHolds ? settlementCommitted : enforceCredits;
    recordUsageEvent(charged ? chargedCredits : 0);
  }

  // A model missing from the catalog computes no cost, so per-key spend cannot
  // accumulate and a spend cap cannot trip - same blind spot as metering. Warn so
  // a mis-configured embed agent does not silently escape its cap.
  if (!modelInfo && params.alwaysRecordUsage && apiKeyInfo?.keyId) {
    logger?.warn?.('[CLI_CREDITS] Model missing from catalog - per-key spend not metered', {
      keyId: apiKeyInfo.keyId,
      model,
    });
  }

  // Per-key cumulative spend for spend-cap enforcement. Increments by the SAME
  // stochastic settlement value as the ledger adjustment and UsageEvent above, so
  // the per-key total reconciles with what was charged. Deliberately independent
  // of enforceCredits: the cap must trip on real usage cost even when the platform
  // toggle is off (the normal embed case). Fire-and-forget like recordUsageEvent:
  // the completion already streamed, so a lost increment (slight under-count)
  // beats delaying the response close on an extra round trip.
  if (modelInfo && apiKeyInfo?.keyId && db.keySpend) {
    await recordKeySpendSafely(apiKeyInfo.keyId, finalCredits, db.keySpend, logger ?? new Logger());
  } else if (modelInfo && apiKeyInfo?.keyId && db.userApiKeys && finalCredits > 0) {
    const keyId = apiKeyInfo.keyId;
    db.userApiKeys
      .incrementSpend(keyId, finalCredits)
      .catch(err => logger?.warn?.('[CLI_CREDITS] Failed to increment per-key spend', { keyId, err }));
  }

  // Settled and metered above; the caller still sees the abort it caused.
  if (abortError !== undefined) throw abortError;
}

/** Credits are whole numbers on the run's counter; a claim never asks for less than its own minimum. */
function toRunClaimCredits(range: { minimumCredits: number; maximumCredits: number }) {
  const minimumCredits = Math.max(1, range.minimumCredits);
  return { minimumCredits, wantedCredits: Math.max(minimumCredits, range.maximumCredits) };
}
