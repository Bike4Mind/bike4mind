import { z } from 'zod';
import { MAX_MODEL_ID_LENGTH } from './modelId';
import {
  ACCOUNT_SUSPENDED_ERROR_CODE,
  BILLING_ORGANIZATION_MISMATCH_ERROR_CODE,
  MODEL_REQUIRES_SUBSCRIPTION_ERROR_CODE,
  ORG_MODEL_NOT_ALLOWED_ERROR_CODE,
  ORG_TOOL_NOT_ALLOWED_ERROR_CODE,
  NOTEBOOK_NOT_OWNED_ERROR_CODE,
  PROJECT_NOT_FOUND_ERROR_CODE,
  REQUEST_TIMEOUT_ERROR_CODE,
  UPGRADE_REQUIRED_ERROR_CODE,
  OUTPUT_BUDGET_EXHAUSTED_ERROR_CODE,
  UNKNOWN_MODEL_ERROR_CODE,
  RUN_NOT_FOUND_ERROR_CODE,
  SPEND_FROZEN_ERROR_CODE,
  END_USER_ID_NOT_ALLOWED_ERROR_CODE,
  INVALID_END_USER_ID_ERROR_CODE,
  RUN_BUDGET_NOT_RAISED_ERROR_CODE,
  type ApiErrorCode,
} from '../apiErrorCodes';
import { StorageLimitErrorInfoSchema } from '../errors';
import { SuspensionReasonCategorySchema } from '../accountSuspensionCategories';
// Specific file, not the `../types` barrel: this module is imported by the
// contracts, which the CI openapi job runs against an install-only tree (see the
// note in tools.contract.ts).
import { CHAT_HISTORY_ITEM_TYPES, QUEST_ERROR_CODES, QUEST_OUTCOME_ERROR_CODES } from '../types/entities/SessionTypes';
import { PROMPT_TEXT_MAX } from './briefcasePrompt';
import { FallbackInfoSchema } from './llm';
import { SystemPromptDetailSchema } from './contextTelemetry';
import { ASSISTANT_PREFILL_UNSUPPORTED_ERROR_CODE, COMPLETION_TOOL_ERROR_CODES } from './cliCompletions';
import { ChatToolModeSchema } from './promptMeta';
import { PUBLIC_LAKES_RETRIEVAL_DESCRIPTION, PublicLakeScopeSchema } from './publicLakes';

/**
 * OpenAI's minimum output budget (it rejects `max_output_tokens` below 16 with a 400), the
 * strictest we route to. Enforced for all models at the /api/chat boundary and floored again in
 * the OpenAI adapter for callers that bypass the schema (agents, CLI, pinned session settings).
 */
export const MIN_OUTPUT_TOKENS = 16;

/**
 * Request schema for POST /api/chat - the simplified external chat surface.
 *
 * Shared between the Next.js API handler (apps/client/pages/api/chat.ts, which
 * validates req.body with this exact object) and the OpenAPI registry
 * (b4m-core/common/src/openapi), so the published contract cannot drift from
 * what the handler actually accepts. The model is optional here and resolved
 * server-side from admin settings when omitted.
 *
 * Public-API rule: no `.catch()` / top-level `.transform()`. Both silently mutate
 * caller input (fail-quiet) and are opaque to zod-to-openapi. `historyCount` uses
 * `.default()` (fail loud on a bad value); unknown tool ids are filtered in the
 * handler (see filterKnownTools) instead of by a schema transform. This keeps the
 * schema fully OpenAPI-representable with no doc projection needed.
 */
export const SimplifiedChatRequestSchema = z.object({
  sessionId: z.string().nullish(), // Accepts string, null, or undefined - null treated as "not provided"
  // Force a brand-new notebook for this turn, regardless of auth mode. Mutually exclusive with
  // `sessionId` - sending both is a 422. It never reads or writes `lastNotebookId`, so it cannot
  // reopen (or repoint) the notebook the human last had open. The new notebook's id is returned
  // as `sessionId`, so a caller continues the conversation by passing that back.
  newConversation: z.boolean().optional(),
  message: z.string(),
  // Billing target. When set, the turn is billed to this organization's credit pool - but only
  // after the handler validates the caller actually belongs to it (never trusted as-is; see
  // resolveActiveOrg). Omitted (the default) bills the caller personally, matching the app UI's
  // selected-account model. An org member is no longer forced onto the org pool.
  organizationId: z.string().optional(),
  model: z.string().max(MAX_MODEL_ID_LENGTH).optional(), // Made optional - will use admin setting if not provided
  temperature: z.number().min(0).max(2).optional(),
  // Output-budget override. `max_tokens` is the canonical field; `maxTokens` and
  // `maxOutputTokens` are accepted aliases so callers using either casing aren't
  // silently ignored (Zod strips unknown keys). All three coalesce in transformToInternalFormat.
  max_tokens: z.number().int().min(MIN_OUTPUT_TOKENS).optional(),
  maxTokens: z.number().int().min(MIN_OUTPUT_TOKENS).optional(),
  maxOutputTokens: z.number().int().min(MIN_OUTPUT_TOKENS).optional(),
  stream: z.boolean().prefault(false),
  historyCount: z.number().positive().default(10),
  fileIds: z.array(z.string()).prefault([]),
  // New synchronous option - wait for completion before returning
  wait: z.boolean().prefault(false),
  // Enable full tool access for agent requests (e.g., voice agent_request portal). A `tools`
  // array sent alongside is added to the offered set (it used to be dropped), and the
  // full-capability defaults below still apply.
  enableTools: z.boolean().prefault(false),
  // Tool selection mode: 'fast' = no tools from the request, 'smart' = auto-select tools based on
  // prompt. When set, overrides enableTools. When not set, a non-empty `tools` array both enables
  // tools and supplies the set; absent that too, it falls back to enableTools behavior.
  toolMode: ChatToolModeSchema.optional(),
  // Explicit tool ids (combined with auto-selected in smart mode). Non-empty is itself
  // intent to enable tools, so no companion toolMode/enableTools is required - the array
  // used to be dropped in silence without one. Unknown ids are filtered by the handler
  // (filterKnownTools), not here - see the rule above.
  tools: z
    .array(z.string())
    .optional()
    .describe(
      'Explicit tool ids to offer the model. A non-empty array enables tools on its own; no ' +
        'companion `toolMode` or `enableTools` is required. Merged with the auto-selected set ' +
        'under `toolMode: "smart"`, and ignored under `toolMode: "fast"`. This list ADDS to what ' +
        'is offered rather than restricting it - the server still offers tools of its own (for ' +
        'example knowledge retrieval when the session has reachable documents). Unrecognized ids ' +
        'are dropped rather than rejecting the request; the response reports the surviving set as ' +
        '`tools.effectiveTools` and the ids that are not tools in this deployment as ' +
        '`tools.unrecognizedTools`, since no endpoint enumerates the valid ids. ' +
        '`unrecognizedTools` is reported under every `toolMode` - it describes the ids, not what ' +
        'the mode did with them - so under `toolMode: "fast"` an id can be absent from ' +
        '`effectiveTools` (the mode discarded it) without being unrecognized. Both reported lists ' +
        'are deduplicated, and `unrecognizedTools` names at most the first 10 distinct ids.'
    ),
  // Deprecated and ignored: the in-chat QuestMaster plan is retired. Kept so published SDK and
  // mobile clients that still set it keep compiling against the contract; the turn runs as usual.
  enableQuestMaster: z
    .boolean()
    .optional()
    .describe('Deprecated and ignored. The in-chat QuestMaster plan this used to start has been retired.'),
  // Explicit overrides - when enableTools is true, these default to true but can be
  // individually disabled.
  enableMementos: z.boolean().optional(),
  enableAgents: z.boolean().optional(),
  // How much of the system stack to place in front of the model. Unset keeps today's behaviour.
  // 'raw' is the passthrough an evaluation harness needs to compare us against the bare model;
  // 'grounded' adds data-lake retrieval only; 'surface' adds the org/session prompts on top.
  // Retrieval itself comes from the session (forceKnowledgeRetrieval), not from this flag.
  promptMode: z.enum(['raw', 'grounded', 'surface']).optional(),
  // Wire spelling is snake_case per api-contract/CONVENTIONS.md; transformToInternalFormat maps it
  // to the camelCase `skipAutoOffers` of the flag it feeds. Exists so the offer can be suppressed
  // WITHOUT a promptMode, which also strips every authored prompt including the abstention licence.
  skip_auto_offers: z
    .boolean()
    .optional()
    .describe(
      'Suppress tools the server would otherwise attach on its own for this session (the ' +
        'knowledge-base search offer, in-app view navigation, blog drafting/editing/publishing, ' +
        'skill invocation, and every tool from a connected MCP server). Native tools you request ' +
        'explicitly in `tools` are unaffected, but an MCP server tool cannot be named through this ' +
        'field, so with this flag set a caller with an MCP server connected sees none of its ' +
        'tools regardless of `tools`. One system-prompt block goes with them: withholding in-app ' +
        'view navigation also drops the view-registry block that exists only to describe it. No ' +
        'other prompt content changes. This does not switch off retrieval: a session with forced ' +
        'knowledge retrieval still retrieves, and documents already attached to the session are ' +
        'still placed in the prompt directly. Any promptMode suppresses these too, so false has ' +
        'no effect alongside one.'
    ),
  // With wait, also return the per-source system prompt breakdown the completion was
  // assembled from (promptDetails), so callers can verify what fed the model instead of
  // inferring it from behavior.
  includePromptDetails: z.boolean().optional(),
  // With wait, also return the system prompt TEXT itself (promptText), not just the breakdown.
  // Returned inline on this response only and never persisted, since a stored prompt would
  // reach every reader of the quest. Server-authored blocks stay redacted even here.
  includeSystemPrompt: z.boolean().optional(),
  // Caller-supplied system-prompt text. No SPA control authors this, but it is not exclusive to
  // this route: the turns route carries it into the same invoke params, so the browser-facing
  // path reaches the field too.
  //
  // Rendered as a defended, deference-postured block appended after every other system-prompt
  // source. The block's prose instructs the model to defer to org/session/lake guidance; that is
  // instruction authority, NOT budget retention - under system-budget pressure this block is
  // retained ahead of retrieval (SYSTEM_PROMPT_PRIORITY in systemPromptSources.ts), so it can
  // outlive the lake grounding rather than yield to it.
  systemPrompt: z
    .string()
    .max(PROMPT_TEXT_MAX)
    .optional()
    .describe(
      'System-prompt text for this request only, never persisted. Rendered as a defended block ' +
        'appended after every other system-prompt source, with prose instructing the model to ' +
        'defer to organization, session and data-lake guidance. Over the cap is a 422, never ' +
        'truncated.'
    ),
  public_lakes: PublicLakeScopeSchema.optional().describe(PUBLIC_LAKES_RETRIEVAL_DESCRIPTION),
});

export type SimplifiedChatRequest = z.infer<typeof SimplifiedChatRequestSchema>;

/**
 * Async ACK returned on the default (wait:false) path of POST /api/chat. The
 * `type`/`errorCode` pair below is the same classifier the `wait: true` body and
 * the polled quest (`GET /api/v1/quests/{id}`) carry, so it is modelled once here.
 * The rest of the `wait: true` body is ChatWaitResponseSchema below. The
 * handler assembles the ack body inline (apps/client/server/chatCompletion/turns/chatTurnRoute.ts),
 * so this schema MUST stay in sync with that `res.json({...})` shape.
 */
export const ChatAckSchema = z.object({
  id: z.string(),
  status: z.string(),
  message_received: z.boolean(),
  timestamp: z.string(),
  model: z.string(),
  // The notebook/session this turn was recorded in. Present on both the async ACK and the
  // `wait: true` body. When the request carried no `sessionId` (an API-key caller, or
  // `newConversation: true`), this is a freshly created notebook's id - pass it back as the
  // request's `sessionId` to continue that conversation. A JWT caller with no `sessionId`
  // gets back the notebook they last had open, unchanged.
  sessionId: z.string().optional(),
  message: z.string().optional(),
  // Present unconditionally on the `wait: true` body, carrying the quest's own value -
  // same as the polled quest (`GET /api/v1/quests/{id}`). Absent only on the immediate async
  // ack, where nothing has run yet. `type` (not `errorCode`) is what separates a
  // failure from an answer: it is `'error'` for every failure class that sets it, coded
  // or not.
  type: z.enum(CHAT_HISTORY_ITEM_TYPES).optional(),
  // Reason for a `type: 'error'` turn, when there is a machine-readable one. Only the
  // billing failures and a prompt moderation refusal (`content_blocked`) set it, so a
  // `type: 'error'` turn with no `errorCode` is still a failure - never read its absence as
  // success. Same vocabulary as the tts/music/soundEffects `errorCode` (CONVENTIONS.md "One
  // error-code vocabulary"), narrowed via QUEST_OUTCOME_ERROR_CODES; `spend_cap_exceeded`
  // belongs to that shared union but is not raised as a quest errorCode by any current throw
  // site on this endpoint (its only throw site, the embed chat route's pre-flight 422, fires
  // outside the process try/catch that would classify it onto the quest).
  errorCode: z.enum(QUEST_OUTCOME_ERROR_CODES).optional(),
  // The tool decision the API layer made for this turn, echoed back so a caller can see what was
  // offered and what was thrown away. Absent when the layer made no decision and had nothing to
  // report (the `enableTools`-only path, where the service layer resolves the set). Present on
  // both the async ACK and the `wait: true` body, and modelled here so the spec and the typed
  // client carry it - the request field's description points callers at `unrecognizedTools` as the
  // only way to discover a mistyped tool id, and a documented discovery mechanism has to be in the
  // contract rather than in prose. Built by `buildToolMeta` in
  // apps/client/server/chatCompletion/turns/chatTurnRoute.ts.
  tools: z
    .object({
      // Absent when the caller named tools without sending a mode.
      toolMode: ChatToolModeSchema.optional(),
      // Smart mode only: what the prompt-based recommender picked.
      autoSelectedTools: z.array(z.string()).optional(),
      effectiveTools: z.array(z.string()),
      // Ids the caller sent that are not tools in this deployment. A registry fact, so it is
      // reported under every toolMode - an id dropped by `fast` is NOT listed here unless it is
      // also unrecognized. Deduplicated and capped; see the `tools` request field's description.
      unrecognizedTools: z.array(z.string()).optional(),
    })
    .optional(),
  tracking_info: z.object({
    quest_id: z.string(),
    check_status_url: z.string(),
    poll_url: z.string().optional(),
  }),
});

export type ChatAck = z.infer<typeof ChatAckSchema>;

// Must stay in sync with `ToolPayload` in utils/toolPayloads.ts.
const ToolPayloadSchema = z.object({ type: z.string(), payload: z.unknown() });

// Mirrors SystemPromptTextDisclosure (services/src/llm/systemPromptDisclosure.ts); keep in sync.
const SystemPromptTextDisclosureSchema = z.object({
  blocks: z.array(
    z.object({
      source: SystemPromptDetailSchema.shape.source,
      name: z.string(),
      text: z.string().optional(),
      redacted: z.boolean(),
      placement: z.enum(['system', 'user_turn', 'mixed']),
    })
  ),
  sizeCapped: z.boolean(),
});

/**
 * The completed-turn body POST /api/chat returns with `wait: true`. Like the ACK it is
 * assembled inline in apps/client/server/chatCompletion/turns/chatTurnRoute.ts and MUST
 * stay in sync with that `res.json({...})` shape.
 */
export const ChatWaitResponseSchema = ChatAckSchema.extend({
  type: z.enum(CHAT_HISTORY_ITEM_TYPES),
  // questReplyText() is null when the turn produced no visible reply.
  response: z.string().nullable(),
  responses: z.array(z.string()),
  toolPayloads: z.array(ToolPayloadSchema),
  // ISO string on the wire; Date too because defineNextRoute's response check runs
  // before JSON serialization. Not z.coerce.date(): that documents the field as nullable.
  createdAt: z.union([z.string().datetime(), z.date()]),
  promptDetails: z.array(SystemPromptDetailSchema).optional(),
  promptText: SystemPromptTextDisclosureSchema.optional(),
  performance: z.object({
    total_ms: z.number(),
    phases: z.record(z.string(), z.number()),
    pipeline_phases: z.record(z.string(), z.number()).optional(),
  }),
});

export type ChatWaitResponse = z.infer<typeof ChatWaitResponseSchema>;

/**
 * The quest a `wait: false` caller polls at `GET /api/v1/quests/{id}` - the outcome
 * of the turn the ACK above only acknowledged.
 *
 * Deliberately the OUTCOME SUBSET, not the whole quest: it models only what decides
 * whether the turn succeeded. The full response of that endpoint is
 * QuestPollResponseSchema (schemas/quest.ts), which extends this schema and is
 * the 200 body of the `getQuest` contract.
 *
 * A failed turn is still `status: 'done'` with the failure text in `reply`, so
 * `reply` alone cannot tell an answer from a failure - `type` and `errorCode` are
 * what separate a CLASSIFIED failure. A run that died with partial content is not
 * one of those: `terminalRecoveryFor` (questTimeoutRecovery.ts) keeps the surviving
 * content, so it polls back as `type: 'message'`. What marks it unfinished is
 * `promptMeta.finishReason` - RUN_TIMED_OUT_FINISH_REASON or
 * RUN_ABANDONED_FINISH_REASON (utils/stopReasons.ts) - plus a notice appended to
 * the reply.
 */
// Exported so the /api/quests/[id] handler can build its response from this schema
// instead of hand-listing the same fields, which would let the two drift apart silently.
export const PolledFallbackInfoSchema = FallbackInfoSchema.pick({
  primaryModel: true,
  primaryModelName: true,
  fallbackModel: true,
  fallbackModelName: true,
  reason: true,
});

export const ChatQuestPollResultSchema = z.object({
  id: z.string(),
  status: z.enum(['pending', 'stopped', 'running', 'done']).optional(),
  // A finished turn that FAILED is `type: 'error'` carrying the failure text in
  // `reply`; anything else is a real reply.
  // Derived from CHAT_HISTORY_ITEM_TYPES, like ChatAckSchema's twin above:
  // a hand-written `satisfies` list only proves the members listed are valid, not that
  // none is missing, so a new quest type would be accepted on the wait:true body and rejected
  // here - the two surfaces must publish one vocabulary.
  type: z.enum(CHAT_HISTORY_ITEM_TYPES).optional(),
  // Machine-readable classifier on a `type: 'error'` quest. Values derive from
  // QUEST_OUTCOME_ERROR_CODES so this enum can't drift from the TS union - the same
  // vocabulary the WebSocket quest payload publishes (see schemas/actions.ts).
  errorCode: z.enum(QUEST_OUTCOME_ERROR_CODES).optional(),
  // The visible answer text, derived from `replies` when the poll body is built: thinking blocks
  // and a choices block in the final answer slot stripped, slots joined. `replies` is the raw
  // stored slots.
  reply: z.string().nullable().optional(),
  replies: z.array(z.string()).optional(),
  // Present only when the requested model failed and another one answered. The answer in
  // `reply` came from `fallbackModel`; `primaryModel` is what the caller asked for.
  fallbackInfo: PolledFallbackInfoSchema.optional(),
});

export type ChatQuestPollResult = z.infer<typeof ChatQuestPollResultSchema>;

/**
 * Reusable JSON error envelope (plain; the OpenAPI layer annotates it).
 *
 * Must stay in sync with the published `ErrorResponse` component
 * (../openapi/schemas.ts) - `openapi/errorEnvelopeParity.test.ts` pins the two
 * together, and apps/client's errorHandler test uses this shape as the stand-in for
 * the component, which is generate-time only and cannot be imported at runtime.
 */
export const ApiErrorSchema = z.object({
  error: z.string(),
  request_id: z.string().optional(),
});

/**
 * Error envelope for the 422 a credit-metered endpoint returns for two unrelated
 * reasons: "your body is invalid" and "you cannot afford this". `errorCode` is
 * what separates them - `insufficientCreditsError` (see insufficientCredits.ts)
 * tags the credit case, so its absence means an ordinary validation failure.
 *
 * Derived from `ApiErrorSchema` rather than re-declaring `error`/`request_id`:
 * both of those 422s are *thrown*, so errorHandler serves the body and adds
 * `request_id`. Extending is what keeps that documented here instead of leaving a
 * bespoke copy behind to drift.
 *
 * Also covers `spend_cap_exceeded`; the name is a published OpenAPI component, so it stays.
 */
export const InsufficientCreditsErrorSchema = ApiErrorSchema.extend({
  // QUEST_ERROR_CODES is itself typed against apiErrorCodes.ts, so a rename there breaks this
  // rather than silently publishing a dead code.
  errorCode: z.enum(QUEST_ERROR_CODES).optional(),
});

/**
 * 426 for a request whose declared client build is below the configured minimum
 * (CONVENTIONS.md section 9). Thrown as `UpgradeRequiredError`, so errorHandler serves it
 * and it derives from `ApiErrorSchema`.
 */
export const UpgradeRequiredErrorSchema = ApiErrorSchema.extend({
  errorCode: z.literal(UPGRADE_REQUIRED_ERROR_CODE),
  client_name: z.string(),
  minimum_version: z.string(),
});

/**
 * 504 for a `wait: true` turn that ran past the request deadline. The turn is already settled
 * (timed out, unused credits refunded) when this is sent; `quest_id` is the quest to poll and
 * `sessionId` is the notebook the turn was recorded in, so a caller that sent no `sessionId` can
 * continue the conversation it just started (same field name as the ACK and the `wait: true` body).
 */
export const ChatWaitTimeoutErrorSchema = ApiErrorSchema.extend({
  errorCode: z.literal(REQUEST_TIMEOUT_ERROR_CODE),
  quest_id: z.string(),
  sessionId: z.string().optional(),
});

/**
 * 422 on `wait: true`. `errorCode` is `output_budget_exhausted` when a reasoning model spent the caller's
 * whole `max_tokens` thinking; it is optional because schema-validation 422s carry none. `quest_id` and
 * `sessionId` are present only on that settled-turn case.
 */
export const ChatWaitUnprocessableErrorSchema = ApiErrorSchema.extend({
  errorCode: z.literal(OUTPUT_BUDGET_EXHAUSTED_ERROR_CODE).optional(),
  quest_id: z.string().optional(),
  sessionId: z.string().optional(),
});

/** 502 on `wait: true`: the turn settled as an error upstream; `quest_id` is the settled quest. */
export const ChatWaitUpstreamErrorSchema = ApiErrorSchema.extend({
  quest_id: z.string(),
  sessionId: z.string().optional(),
});

/**
 * 400 for an upload refused on size or quota. The typed members are optional because the same 400 also
 * covers errors that carry none (an unsupported file type); when `errorCode` is present all five arrive
 * together, which the endpoint's 400 description states for integrators.
 */
export const StorageLimitErrorSchema = ApiErrorSchema.extend(StorageLimitErrorInfoSchema.partial().shape);

/** 503 when this deployment has no usable key for a provider the request needs (data-lake search, voice). */
export const ProviderNotConfiguredErrorSchema = ApiErrorSchema.extend({
  errorCode: z.literal('provider_not_configured' satisfies ApiErrorCode).optional(),
});

/**
 * 400 for provider-rejected caller input, a `model` the caller cannot use, a refused tool search
 * request, or an `end_user_id` the credential may not send; `errorCode` is absent on the other 400s (e.g. malformed JSON).
 */
export const CompletionsBadRequestErrorSchema = ApiErrorSchema.extend({
  errorCode: z
    .enum([
      'invalid_request',
      UNKNOWN_MODEL_ERROR_CODE,
      ASSISTANT_PREFILL_UNSUPPORTED_ERROR_CODE,
      ...COMPLETION_TOOL_ERROR_CODES,
      END_USER_ID_NOT_ALLOWED_ERROR_CODE,
      INVALID_END_USER_ID_ERROR_CODE,
    ])
    .optional(),
});

/** 404 when a completion names a `run` that does not exist or that another user or billing owner minted. */
export const RunNotFoundErrorSchema = ApiErrorSchema.extend({
  errorCode: z.literal(RUN_NOT_FOUND_ERROR_CODE),
});

/**
 * 404 on POST /api/v1/turns: a session the caller cannot write to (no `errorCode`), or a `project_id` that does not
 * exist, was deleted or that the caller cannot read (`project_not_found`), so a client can tell the two apart.
 */
export const SessionTurnNotFoundErrorSchema = ApiErrorSchema.extend({
  errorCode: z.literal(PROJECT_NOT_FOUND_ERROR_CODE).optional(),
});

/**
 * The completions route's 422: a body that failed validation (no `errorCode`), a balance or member cap
 * the caller cannot afford, or a `run` whose budget is used up (both QUEST_ERROR_CODES).
 */
export const CompletionsUnprocessableErrorSchema = ApiErrorSchema.extend({
  errorCode: z.enum(QUEST_ERROR_CODES).optional(),
});

/**
 * 403 on the completion-run routes' `organization_id`: an organization-billed API key naming another
 * payer, or an organization the caller cannot use (apps/client/server/billing/resolveCompletionBillingOrgId.ts).
 */
export const CompletionRunForbiddenErrorSchema = ApiErrorSchema.extend({
  errorCode: z.literal(BILLING_ORGANIZATION_MISMATCH_ERROR_CODE).optional(),
});

/** 409 when a run budget change would not raise it. */
export const RunBudgetNotRaisedErrorSchema = ApiErrorSchema.extend({
  errorCode: z.literal(RUN_BUDGET_NOT_RAISED_ERROR_CODE),
});

/** @deprecated Use CompletionsBadRequestErrorSchema; kept so the published export does not break. */
export const UnknownModelErrorSchema = CompletionsBadRequestErrorSchema;

/**
 * The `suspension` member of an `account_suspended` 403 (common/src/accountSuspension.ts builds it).
 * Names the rule and where to appeal; never the signals behind the decision.
 */
export const AccountSuspensionDetailSchema = z.object({
  reason_category: SuspensionReasonCategorySchema.describe(
    'Which Terms of Service rule the account was suspended under. New categories may be added.'
  ),
  terms_url: z.string().optional().describe('The policy page for this category. Absent on self-hosted deployments.'),
  appeal_url: z.string().optional().describe('Where to appeal the suspension. Absent on self-hosted deployments.'),
});

/**
 * Error envelope for the 403s apiKeyAuth (apps/client/server/middlewares/apiKeyAuth.ts) throws ahead
 * of every route: an API key that lacks the route's scopes, or a key whose owner is suspended.
 *
 * The scope refusal names what the ROUTE requires, never what the key holds, so a caller knows which
 * scope to mint a key with. Values are `ApiKeyScope` strings; plain `z.string()` because the enum's
 * module is not import-safe for the install-only openapi job (see the import note above).
 *
 * The suspension refusal carries `errorCode: account_suspended` and `suspension`; it is not retryable.
 */
export const ScopeForbiddenErrorSchema = ApiErrorSchema.extend({
  errorCode: z.literal(ACCOUNT_SUSPENDED_ERROR_CODE).optional(),
  suspension: AccountSuspensionDetailSchema.optional(),
  required_scopes: z
    .array(z.string())
    .optional()
    .describe('API key scopes this route accepts. Holding any one of them satisfies it.'),
  also_required_scopes: z
    .array(z.string())
    .optional()
    .describe('API key scopes this route also requires. Every one must be held, on top of `required_scopes`.'),
});

/** The `spend_frozen` 403 body fields; values match spendFrozenError in ../insufficientCredits.ts. */
const SpendFrozenDetailShape = {
  frozenScope: z
    .enum(['user', 'organization', 'api_key'])
    .optional()
    .describe('With `errorCode: spend_frozen`: whether the account, its organization or the API key is paused.'),
  frozenAt: z.string().optional().describe('With `errorCode: spend_frozen`: when spending was paused (ISO 8601).'),
};

/** Sentence appended to a metered route's 403 description; see CONVENTIONS.md for the status table. */
export const SPEND_FROZEN_FORBIDDEN_NOTE =
  `Also \`403\` (\`errorCode: ${SPEND_FROZEN_ERROR_CODE}\`, with \`frozenScope\` and \`frozenAt\`) when spending is ` +
  'paused for the account, its organization or the API key; not retryable until the pause is lifted.';

/** 403 on a metered route: the scope or suspension refusal above, or a spend freeze. */
export const MeteredForbiddenErrorSchema = ScopeForbiddenErrorSchema.extend({
  errorCode: z.enum([ACCOUNT_SUSPENDED_ERROR_CODE, SPEND_FROZEN_ERROR_CODE]).optional(),
  ...SpendFrozenDetailShape,
});

/** Extra 403 body field of a free-tier refusal; the value is set in services/src/llm/modelAdmission.ts. */
const FreeTierRefusalDetailShape = {
  reason: z
    .string()
    .optional()
    .describe(
      'With `errorCode: model_requires_subscription`: `api_key_requires_subscription` when API key calls need a ' +
        'paid plan whatever the model, `api_key_model_requires_subscription` when free accounts cannot call this model ' +
        'with an API key, or through the completions endpoint at all, and another model may be accepted. ' +
        'Absent when a free-tier model would be accepted.'
    ),
};

const FREE_TIER_ERROR_CODE_DESCRIPTION =
  `\`${MODEL_REQUIRES_SUBSCRIPTION_ERROR_CODE}\`: a free-tier account used a model that is not free, or not free to API ` +
  'key calls.';

/** 429 description of the operations that start a credit-charging generation and check the free-tier daily cap. */
export const GENERATION_CREATE_RATE_LIMITED_DESCRIPTION =
  'Per-user rate limit exceeded, or the free-tier daily allowance is used up (`errorCode: ' +
  '"daily_free_limit_reached"`, with a `Retry-After` header until the next UTC midnight). The allowance is checked ' +
  'once per request: one that starts within it runs in full.';

/** Sentence appended to the 403 description of a route that admits a model under the free-tier gate. */
export const FREE_TIER_FORBIDDEN_NOTE =
  `Also \`403\` (\`errorCode: ${MODEL_REQUIRES_SUBSCRIPTION_ERROR_CODE}\`) when a free-tier account uses a model that ` +
  'is not free, or not free to API key calls; with `reason: "api_key_requires_subscription"` only a paid plan helps.';

/** 403 on a metered route that also refuses a model that is not free to the caller. */
export const FreeTierMeteredForbiddenErrorSchema = MeteredForbiddenErrorSchema.extend({
  errorCode: z
    .enum([ACCOUNT_SUSPENDED_ERROR_CODE, MODEL_REQUIRES_SUBSCRIPTION_ERROR_CODE, SPEND_FROZEN_ERROR_CODE])
    .optional(),
  ...FreeTierRefusalDetailShape,
});

/**
 * 403 on the v1 media create routes and POST /api/v1/agent-executions: the scope refusal above, an
 * organization-billed API key sent with another billing organization
 * (apps/client/server/billing/resolveMediaBillingOrgId.ts), a model or built-in tool the
 * organization policy does not allow, or (media routes only) a model that is not free to the caller.
 */
export const BillingOrganizationForbiddenErrorSchema = ScopeForbiddenErrorSchema.extend({
  errorCode: z
    .enum([
      ACCOUNT_SUSPENDED_ERROR_CODE,
      BILLING_ORGANIZATION_MISMATCH_ERROR_CODE,
      MODEL_REQUIRES_SUBSCRIPTION_ERROR_CODE,
      ORG_MODEL_NOT_ALLOWED_ERROR_CODE,
      ORG_TOOL_NOT_ALLOWED_ERROR_CODE,
    ])
    .optional()
    .describe(FREE_TIER_ERROR_CODE_DESCRIPTION),
  ...FreeTierRefusalDetailShape,
});

/**
 * 403 on the completions route: the scope refusal above, a model that is not free to the caller, a
 * model the organization policy does not allow, or a spend freeze.
 */
export const ModelPolicyForbiddenErrorSchema = MeteredForbiddenErrorSchema.extend({
  errorCode: z
    .enum([
      ACCOUNT_SUSPENDED_ERROR_CODE,
      BILLING_ORGANIZATION_MISMATCH_ERROR_CODE,
      MODEL_REQUIRES_SUBSCRIPTION_ERROR_CODE,
      ORG_MODEL_NOT_ALLOWED_ERROR_CODE,
      SPEND_FROZEN_ERROR_CODE,
    ])
    .optional(),
  ...FreeTierRefusalDetailShape,
});

/**
 * 403 on POST /api/chat: the completions refusals, a built-in tool the organization policy does not allow, or a
 * call made with an MCP key naming a notebook the caller does not own.
 */
export const ChatForbiddenErrorSchema = MeteredForbiddenErrorSchema.extend({
  errorCode: z
    .enum([
      ACCOUNT_SUSPENDED_ERROR_CODE,
      MODEL_REQUIRES_SUBSCRIPTION_ERROR_CODE,
      NOTEBOOK_NOT_OWNED_ERROR_CODE,
      ORG_MODEL_NOT_ALLOWED_ERROR_CODE,
      ORG_TOOL_NOT_ALLOWED_ERROR_CODE,
      SPEND_FROZEN_ERROR_CODE,
    ])
    .optional(),
  ...FreeTierRefusalDetailShape,
});

/** BillingOrganizationForbiddenErrorSchema on a route that also refuses a spend freeze before answering. */
export const MeteredBillingOrganizationForbiddenErrorSchema = BillingOrganizationForbiddenErrorSchema.extend({
  errorCode: z
    .enum([
      ACCOUNT_SUSPENDED_ERROR_CODE,
      BILLING_ORGANIZATION_MISMATCH_ERROR_CODE,
      MODEL_REQUIRES_SUBSCRIPTION_ERROR_CODE,
      ORG_MODEL_NOT_ALLOWED_ERROR_CODE,
      ORG_TOOL_NOT_ALLOWED_ERROR_CODE,
      SPEND_FROZEN_ERROR_CODE,
    ])
    .optional()
    .describe(FREE_TIER_ERROR_CODE_DESCRIPTION),
  ...SpendFrozenDetailShape,
});
