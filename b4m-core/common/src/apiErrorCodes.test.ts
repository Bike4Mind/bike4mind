import { describe, it, expect } from 'vitest';
import {
  BILLING_ORGANIZATION_MISMATCH_ERROR_CODE,
  AGENT_LIMIT_REACHED_ERROR_CODE,
  INSTRUCTION_LIMIT_REACHED_ERROR_CODE,
  API_ERROR_CODES,
  API_KEY_USER_CAP_ERROR_CODE,
  UNKNOWN_MODEL_ERROR_CODE,
  MODEL_REQUIRES_SUBSCRIPTION_ERROR_CODE,
  ORG_MODEL_NOT_ALLOWED_ERROR_CODE,
  ORG_TOOL_NOT_ALLOWED_ERROR_CODE,
  NOTEBOOK_NOT_OWNED_ERROR_CODE,
  PROJECT_NOT_FOUND_ERROR_CODE,
  REQUEST_TIMEOUT_ERROR_CODE,
  ACCOUNT_TRUST_REQUIRED_ERROR_CODE,
  API_KEY_TRUST_REQUIRED_ERROR_CODE,
  TOKEN_RATE_LIMIT_EXCEEDED_ERROR_CODE,
  CONCURRENCY_LIMIT_EXCEEDED_ERROR_CODE,
  API_KEY_RATE_LIMIT_EXCEEDED_ERROR_CODE,
  API_KEY_DAILY_LIMIT_EXCEEDED_ERROR_CODE,
  DAILY_FREE_LIMIT_REACHED_ERROR_CODE,
  VOICE_FREE_DAILY_LIMIT_ERROR_CODE,
  UPGRADE_REQUIRED_ERROR_CODE,
  ACCOUNT_SUSPENDED_ERROR_CODE,
  API_KEY_EXPIRED_ERROR_CODE,
  RUN_NOT_FOUND_ERROR_CODE,
  RUN_BUDGET_EXHAUSTED_ERROR_CODE,
  RUN_BUDGET_NOT_RAISED_ERROR_CODE,
  FUNCTION_REVIEW_REQUIRED_ERROR_CODE,
  PUBLIC_SHARING_BLOCKED_ERROR_CODE,
  EXTERNAL_SHARING_BLOCKED_ERROR_CODE,
  BILLING_ORGANIZATION_UNAVAILABLE_ERROR_CODE,
  EXPOSURE_CEILING_EXCEEDED_ERROR_CODE,
} from './apiErrorCodes';
import { QUEST_ERROR_CODES } from './types/entities/SessionTypes';
import { TTS_ERROR_CODES, ttsErrorResponseSchema } from './voiceGeneration';
import {
  ASSISTANT_PREFILL_UNSUPPORTED_ERROR_CODE,
  COMPLETION_SSE_ERROR_CODES,
  COMPLETION_TOOL_ERROR_CODES,
  CompletionSseErrorEventSchema,
} from './schemas/cliCompletions';
import { VIDEO_GENERATION_API_ERROR_CODES, VIDEO_JOB_PUBLIC_ERROR_CODES } from './schemas/videoGenerations';
import { MUSIC_GENERATION_API_ERROR_CODES, MUSIC_JOB_PUBLIC_ERROR_CODES } from './schemas/musicGenerations';
import { IMAGE_JOB_API_ERROR_CODES, IMAGE_JOB_PUBLIC_ERROR_CODES } from './schemas/imageJobs';
import { DECISIONS_ERROR_CODES } from './schemas/decisions';
import { STORAGE_ERROR_CODES } from './errors';
import { SKILL_MARKET_IMPORT_ERROR_CODES, SKILL_MARKET_SUBMIT_ERROR_CODES } from './schemas/skillMarketPublic';
import { PENDING_ACTION_ERROR_CODES } from './schemas/pendingActions';
import { BRIEF_DECISION_ERROR_CODES, BRIEF_REPLY_ERROR_CODES } from './schemas/brief';
import { SLACK_MESSAGE_ERROR_CODES } from './schemas/slackMessagesApi';
import { VOICE_START_FORBIDDEN_ERROR_CODES, VOICE_START_UNAVAILABLE_ERROR_CODES } from './schemas/voiceApi';

/**
 * The `satisfies readonly ApiErrorCode[]` on each narrowing tuple is what actually
 * enforces "one vocabulary" (CONVENTIONS.md section 1) - a code missing from
 * `API_ERROR_CODES` fails to compile, so there is nothing left for a test to catch.
 *
 * These cover the two things the compiler cannot: that the shared union is not
 * carrying entries no endpoint emits (dead published vocabulary), and that the
 * runtime Zod enum a caller is validated against really accepts the codes the
 * handler sends.
 */
describe('API_ERROR_CODES', () => {
  it('has no duplicate entries', () => {
    expect(new Set(API_ERROR_CODES).size).toBe(API_ERROR_CODES.length);
  });

  // Every shared code must be reachable from some published surface, or it is a
  // classifier we document and never send. `response_too_large` was exactly that
  // before it was dropped: named in the status table, emitted by nothing.
  //
  // NOTE: the narrowing tuples cannot be enumerated (there is no registry of them),
  // so this list is hand-maintained. Adding a new narrowing tuple elsewhere means
  // adding it HERE too - which is the point: a code with no surface should have to
  // justify itself rather than sit in the published vocabulary unemitted.
  it('carries no code that no surface emits', () => {
    const NARROWING_TUPLES = [
      QUEST_ERROR_CODES,
      TTS_ERROR_CODES,
      VIDEO_GENERATION_API_ERROR_CODES,
      VIDEO_JOB_PUBLIC_ERROR_CODES,
      MUSIC_GENERATION_API_ERROR_CODES,
      MUSIC_JOB_PUBLIC_ERROR_CODES,
      IMAGE_JOB_API_ERROR_CODES,
      IMAGE_JOB_PUBLIC_ERROR_CODES,
      DECISIONS_ERROR_CODES,
      STORAGE_ERROR_CODES,
      COMPLETION_TOOL_ERROR_CODES,
      SKILL_MARKET_IMPORT_ERROR_CODES,
      SKILL_MARKET_SUBMIT_ERROR_CODES,
      SLACK_MESSAGE_ERROR_CODES,
      COMPLETION_SSE_ERROR_CODES,
      PENDING_ACTION_ERROR_CODES,
      BRIEF_REPLY_ERROR_CODES,
      BRIEF_DECISION_ERROR_CODES,
      VOICE_START_FORBIDDEN_ERROR_CODES,
      VOICE_START_UNAVAILABLE_ERROR_CODES,
    ];
    // API_KEY_USER_CAP_ERROR_CODE has no narrowing tuple; its emission is proven by userApiKeyService/__tests__/create.test.ts (the additionalInfo assertion).
    // AGENT_LIMIT_REACHED_ERROR_CODE likewise; proven by apps/client/server/agents/createAgent.test.ts.
    // INSTRUCTION_LIMIT_REACHED_ERROR_CODE likewise; proven by apps/client/pages/api/v1/assistant/instructions/__tests__/instructions.route.test.ts.
    // UNKNOWN_MODEL_ERROR_CODE likewise; proven by b4m-core/services/src/cliCompletions.modelAlias.test.ts.
    // BILLING_ORGANIZATION_MISMATCH_ERROR_CODE likewise; proven by apps/client/server/billing/resolveMediaBillingOrgId.test.ts.
    // REQUEST_TIMEOUT_ERROR_CODE likewise; proven by apps/client/pages/api/__tests__/chat.integration.test.ts (over the wait=true deadline).
    // API_KEY_TRUST_REQUIRED_ERROR_CODE likewise; proven by userApiKeyService/__tests__/trust.test.ts.
    // ACCOUNT_TRUST_REQUIRED_ERROR_CODE likewise; proven by apps/client/server/auth/assertOutboundActionAllowed.test.ts.
    // TOKEN_RATE_LIMIT_EXCEEDED_ERROR_CODE and CONCURRENCY_LIMIT_EXCEEDED_ERROR_CODE likewise; proven by
    // packages/server-utils/src/utils/untrustedCompletionQuota.test.ts.
    // API_KEY_RATE_LIMIT_EXCEEDED_ERROR_CODE and API_KEY_DAILY_LIMIT_EXCEEDED_ERROR_CODE likewise; proven by
    // packages/server-utils/src/utils/apiKeyRateLimitCheck.test.ts.
    // MODEL_REQUIRES_SUBSCRIPTION_ERROR_CODE likewise; proven by services/src/llm/modelAdmission.test.ts.
    // DAILY_FREE_LIMIT_REACHED_ERROR_CODE likewise; proven by packages/server-utils/src/billing/freeTierDailyCapGate.test.ts.
    // VOICE_FREE_DAILY_LIMIT_ERROR_CODE likewise; proven by packages/server-utils/src/voice/voiceDailyLimit.test.ts.
    // UPGRADE_REQUIRED_ERROR_CODE likewise; proven by packages/server-utils/src/middlewares/clientVersionGate.test.ts.
    // ACCOUNT_SUSPENDED_ERROR_CODE likewise; proven by packages/server-utils/src/auth/assertAccountStateUsable.test.ts.
    // API_KEY_EXPIRED_ERROR_CODE likewise; proven by apps/client/server/middlewares/apiKeyAuth.test.ts.
    // RUN_NOT_FOUND_ERROR_CODE likewise; proven by apps/client/server/chatCompletion/external/sseRoute.test.ts.
    // ORG_MODEL_NOT_ALLOWED_ERROR_CODE likewise; proven by services/src/llm/modelAdmission.test.ts.
    // ORG_TOOL_NOT_ALLOWED_ERROR_CODE likewise; proven by the ChatCompletionInvoke org tool policy test.
    // NOTEBOOK_NOT_OWNED_ERROR_CODE likewise; proven by apps/client/pages/api/__tests__/chat.integration.test.ts.
    // PROJECT_NOT_FOUND_ERROR_CODE likewise; proven by apps/client/server/chatCompletion/external/turnsRoute.test.ts.
    // RUN_BUDGET_EXHAUSTED_ERROR_CODE likewise; proven by apps/client/server/billing/completionCreditHolds.test.ts.
    // RUN_BUDGET_NOT_RAISED_ERROR_CODE likewise; proven by apps/client/pages/api/v1/completion-runs/[runId]/__tests__/budget.test.ts.
    // 'input_file_not_found' likewise; proven by services/src/sceneJobs/sceneJobHandler.test.ts.
    // The evaluation_* codes likewise; proven by apps/client/server/completionRuns/evaluation.test.ts
    // ('evaluation_identity_conflict' by packages/database/src/models/billing/CompletionRunModel.test.ts).
    // FUNCTION_REVIEW_REQUIRED_ERROR_CODE likewise; proven by apps/client/pages/api/v1/functions/__tests__/functions.routes.test.ts.
    // The publish policy codes (public/external sharing blocked, billing organization unavailable) likewise; proven by
    // apps/client/server/services/publish/organizationPolicy.test.ts.
    // EXPOSURE_CEILING_EXCEEDED_ERROR_CODE likewise; proven by apps/client/server/skills/exposureCeiling.test.ts.
    // 'platform_budget_exhausted' likewise; proven by services/src/dataLakeResearchService/researchBudget.test.ts.
    const emitted = new Set<string>([
      ...NARROWING_TUPLES.flat(),
      UNKNOWN_MODEL_ERROR_CODE,
      MODEL_REQUIRES_SUBSCRIPTION_ERROR_CODE,
      API_KEY_USER_CAP_ERROR_CODE,
      AGENT_LIMIT_REACHED_ERROR_CODE,
      INSTRUCTION_LIMIT_REACHED_ERROR_CODE,
      BILLING_ORGANIZATION_MISMATCH_ERROR_CODE,
      REQUEST_TIMEOUT_ERROR_CODE,
      ASSISTANT_PREFILL_UNSUPPORTED_ERROR_CODE,
      API_KEY_TRUST_REQUIRED_ERROR_CODE,
      ACCOUNT_TRUST_REQUIRED_ERROR_CODE,
      TOKEN_RATE_LIMIT_EXCEEDED_ERROR_CODE,
      CONCURRENCY_LIMIT_EXCEEDED_ERROR_CODE,
      API_KEY_RATE_LIMIT_EXCEEDED_ERROR_CODE,
      API_KEY_DAILY_LIMIT_EXCEEDED_ERROR_CODE,
      DAILY_FREE_LIMIT_REACHED_ERROR_CODE,
      VOICE_FREE_DAILY_LIMIT_ERROR_CODE,
      UPGRADE_REQUIRED_ERROR_CODE,
      ACCOUNT_SUSPENDED_ERROR_CODE,
      API_KEY_EXPIRED_ERROR_CODE,
      RUN_NOT_FOUND_ERROR_CODE,
      ORG_MODEL_NOT_ALLOWED_ERROR_CODE,
      ORG_TOOL_NOT_ALLOWED_ERROR_CODE,
      NOTEBOOK_NOT_OWNED_ERROR_CODE,
      PROJECT_NOT_FOUND_ERROR_CODE,
      RUN_BUDGET_EXHAUSTED_ERROR_CODE,
      RUN_BUDGET_NOT_RAISED_ERROR_CODE,
      'input_file_not_found',
      'evaluation_not_enabled',
      'evaluation_identity_conflict',
      'evaluation_request_exists',
      'evaluation_receipt_outstanding',
      'evaluation_budget_exhausted',
      FUNCTION_REVIEW_REQUIRED_ERROR_CODE,
      PUBLIC_SHARING_BLOCKED_ERROR_CODE,
      EXTERNAL_SHARING_BLOCKED_ERROR_CODE,
      BILLING_ORGANIZATION_UNAVAILABLE_ERROR_CODE,
      EXPOSURE_CEILING_EXCEEDED_ERROR_CODE,
      'platform_budget_exhausted',
    ]);
    expect(API_ERROR_CODES.filter(code => !emitted.has(code))).toEqual([]);
  });

  // The completions SSE frame is the only error surface that endpoint has (headers are
  // flushed before it prices anything, so there is no 422 to fall back to), and it
  // narrows through QUEST_ERROR_CODES - already a NARROWING_TUPLES entry, so no second
  // tuple is introduced for the same vocabulary. These pin the runtime enum, which is
  // what a caller detecting mid-stream exhaustion actually validates against.
  it('accepts every quest code through the completions SSE error frame', () => {
    for (const code of QUEST_ERROR_CODES) {
      expect(CompletionSseErrorEventSchema.safeParse({ type: 'error', message: 'nope', code }).success).toBe(true);
    }
  });

  // Absent, not empty: an unclassified crash mid-stream has no billing code to report.
  it('accepts a completions SSE error frame with no classifier', () => {
    expect(CompletionSseErrorEventSchema.safeParse({ type: 'error', message: 'boom' }).success).toBe(true);
  });

  it('rejects a completions SSE classifier outside the shared vocabulary', () => {
    expect(CompletionSseErrorEventSchema.safeParse({ type: 'error', message: 'nope', code: 'made_up' }).success).toBe(
      false
    );
  });

  // The two billing conditions have different remediations (buy credits vs raise the
  // key's cap), so the frame must be able to tell them apart rather than collapse both
  // onto one code.
  it('keeps spend_cap_exceeded distinct from insufficient_credits on the SSE frame', () => {
    const parsed = CompletionSseErrorEventSchema.parse({
      type: 'error',
      message: 'key hit its cap',
      code: 'spend_cap_exceeded',
    });
    expect(parsed.code).toBe('spend_cap_exceeded');
  });

  it('accepts every TTS code through the published TTS error schema', () => {
    for (const code of TTS_ERROR_CODES) {
      expect(ttsErrorResponseSchema.safeParse({ error: 'nope', errorCode: code }).success).toBe(true);
    }
  });

  // The classifier is optional: a validation 422 shares the status with the
  // credits 422 and is distinguished by having no errorCode at all.
  it('accepts a TTS error body with no classifier', () => {
    expect(ttsErrorResponseSchema.safeParse({ error: 'bad body' }).success).toBe(true);
  });

  it('rejects a classifier outside the shared vocabulary', () => {
    expect(ttsErrorResponseSchema.safeParse({ error: 'nope', errorCode: 'made_up' }).success).toBe(false);
  });
});
