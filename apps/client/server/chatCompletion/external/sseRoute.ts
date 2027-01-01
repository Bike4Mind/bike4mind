import {
  DAILY_FREE_LIMIT_REACHED_ERROR_CODE,
  formatZodError,
  setFreeTierDailyCreditHeaders,
  type ApiCompletionOutcome,
} from '@bike4mind/common';
import { resolveCompletionBillingOrgId } from '@server/billing/resolveCompletionBillingOrgId';
import { createCompletionCreditHolds } from '@server/billing/completionCreditHolds';
import { assertEvaluationAuthorized, evaluationTransport } from '@server/completionRuns/evaluation';
import { assertSpendNotFrozen } from '@bike4mind/services/creditService';
import { spendFreezeSubjectForRequest } from '@bike4mind/server-utils/billing/spendFreezeSubject';
import { keySpendMeterDb } from '@bike4mind/server-utils/billing/keySpendMeter';
import { recordCompletionUsed } from '@bike4mind/server-utils/analytics/featureOperations';
import { checkFreeTierDailySpendCap } from '@bike4mind/server-utils/billing/freeTierDailyCapGate';
import {
  admitCheapLaneTurn,
  cheapLaneProcessOption,
  offerCheapLaneSwitch,
} from '@bike4mind/server-utils/billing/cheapLane';
import { checkFreeTierFeatureDailyLimit } from '@bike4mind/server-utils/billing/freeTierFeatureDailyLimit';
import { actorScopeForKey } from '@bike4mind/server-utils/auth/apiKeyAdminScope';
import express, { type Request, type Response, type Express, type NextFunction } from 'express';
import {
  CompletionRequestSchema,
  BadRequestError,
  HTTPError,
  REQUEST_ID_HEADER,
  UnauthorizedError,
  UnprocessableEntityError,
  buildMetaEvent,
  buildSettledEvent,
  buildCompletionStreamEvent,
  createCompletionContract,
  DESKTOP_DEVICE_CLIENT_ID,
  formatSSEError,
  isCompletionUsageRecordingError,
  COMPLETION_USAGE_RECORDING_ERROR_MESSAGE,
  USAGE_RECORDING_UNCONFIRMED_ERROR_CODE,
  normalizeCompletionRequest,
  resolveApiCompletionSource,
  resolveRequestClient,
  serializeSSEEvent,
  SSE_DONE_SIGNAL,
  SSE_KEEPALIVE,
  type CompletionRunAttribution,
  type CompletionSseErrorCode,
  type IMessage,
  type SSEErrorEvent,
  type TurnUsage,
} from '@bike4mind/common';
import { Logger } from '@bike4mind/observability';
import { executeCompletion } from '@bike4mind/services/cliCompletions';
import { resolveQuestErrorCode } from '@bike4mind/services/llm';
import { getHttpStatus, isSafetyRefusalError } from '@bike4mind/utils';
import { isOutputBudgetExhaustedError } from '@bike4mind/llm-adapters';
import {
  connectDB,
  mongoose,
  adminSettingsRepository,
  apiKeyRepository,
  creditTransactionRepository,
  userRepository,
  userApiKeyRepository,
  usageEventRepository,
  organizationRepository,
  cacheRepository,
  spendFreezeRepository,
} from '@bike4mind/database';
import type { CompletionSettlement } from '@bike4mind/services/cliCompletions';
import { checkRateLimit, checkApiKeyRateLimitOrThrow, type ApiKeyInfo } from '@bike4mind/server-utils/cli/auth';
import { resolveContractAuth } from '@bike4mind/server-utils/cli/resolveContractAuth';
import { completionFailureCode } from '@server/utils/completionFailureCode';
import { logCompletionAnalytics } from '@server/utils/logCompletionAnalytics';
import { findCallerCompletionRun, type CompletionRunCaller } from '@server/completionRuns/callerCompletionRun';
import { Config } from '@bike4mind/server-utils/utils/config';
import { checkClientVersion } from '@bike4mind/server-utils/middlewares/clientVersionGate';
import { flattenHeaders } from '@bike4mind/server-utils/utils/flattenHeaders';
import { serializeError } from '@bike4mind/server-utils/utils/serializeError';
import { createMethodGuard } from '@bike4mind/server-utils/utils/allowedMethods';
import { bodyParserErrorHandler, isUpstreamCallerError, requestIdFrom, toJsonError } from './preStreamErrors';
import { emitProcessingFailed } from '../processingFailedMetric';
import { z } from 'zod';
import { COMPLETION_TIMING_ENABLED, classifyChunk, createCompletionTiming } from './completionTiming';
import { getUserEntitlements } from '@bike4mind/server-utils/entitlements/index';
import {
  admitApiKeyCompletion,
  NO_COMPLETION_QUOTA,
  type CompletionQuotaGrant,
} from '@bike4mind/server-utils/utils/untrustedCompletionQuota';
import { resolveThinkingVisibility } from '@bike4mind/server-utils/utils/thinkingVisibility';
import { recordUserLimitEvent } from '@bike4mind/server-utils/billing/userLimitEvents';
import { logApiKeyUsageOnResponse } from './apiKeyUsageLog';
import { recordPlatformEndUserSeen, resolvePlatformEndUser } from '@bike4mind/server-utils/auth/platformEndUser';

/**
 * Public CLI/3rd-party completions endpoint (`/api/ai/v1/completions`), served by the always-on
 * ChatCompletion service (Fargate). This is the sole implementation - it replaced the former
 * `cliLlmHandler` Lambda, which has been removed; the public path/version (`v1`) is unchanged, so
 * existing clients need no change. User auth (API key or JWT - NOT the shared-secret `/process`
 * gate), OpenAI-ish SSE wire contract, request schema, and analytics all match what the Lambda did.
 *
 * Why the always-on service: no cold start, and no 15-minute Lambda ceiling on the steady-state
 * path (a long stream is bounded only by client/idle limits, not a hard function timeout).
 * Trade-off: a deploy/scale-in SIGTERM drains for up to DRAIN_TIMEOUT_MS (server.ts) before
 * SIGKILL, so a completion still streaming across a deploy is cut off - the old Lambda
 * allowed up to 15 minutes regardless.
 *
 * Every failure found before the provider call is a JSON error with its own status; the 200 and
 * the SSE stream are committed only in executeCompletion's onReady.
 */

const COMPLETIONS_ENDPOINT = '/api/ai/v1/completions';
const checkCompletionsMethod = createMethodGuard([createCompletionContract.method]);

// Periodic SSE comment so an intermediary (CloudFront / socket layer) doesn't close the
// connection during a token-less gap (e.g. extended thinking). Matches the v1 cadence.
const HEARTBEAT_INTERVAL_MS = 10_000;
/** The attribution, with the stored run id, once findCallerCompletionRun confirms this caller minted it. */
async function verifyRunOwnership(
  run: CompletionRunAttribution,
  caller: CompletionRunCaller,
  evaluation = false
): Promise<CompletionRunAttribution> {
  const stored = await findCallerCompletionRun(run.runId, caller);
  if (Boolean(stored.evaluation) !== evaluation)
    throw new BadRequestError('Evaluation run requires evaluation attribution on every request.');
  return { ...run, runId: stored.runId };
}

/** A failure after onReady: a typed in-band frame that never carries the raw upstream body. */
function toStreamErrorFrame(error: unknown, requestId: string, callerSetMaxTokens: boolean): SSEErrorEvent {
  if (isCompletionUsageRecordingError(error)) {
    return formatSSEError(
      new Error(COMPLETION_USAGE_RECORDING_ERROR_MESSAGE),
      requestId,
      USAGE_RECORDING_UNCONFIRMED_ERROR_CODE
    );
  }
  const questCode = resolveQuestErrorCode(error);
  let frameError: unknown = error;
  let code: CompletionSseErrorCode | undefined = questCode;
  if (!questCode) {
    const status = error instanceof Error ? getHttpStatus(error) : undefined;
    // Retrying the same budget fails the same way, unlike provider_error. Only a budget the caller
    // chose gets its own code; a server-chosen one is not theirs to raise.
    if (callerSetMaxTokens && isOutputBudgetExhaustedError(error)) {
      frameError = new Error(
        'The model used your whole max_tokens budget reasoning before it could answer. Raise max_tokens, or omit it to use the model default.'
      );
      code = 'output_budget_exhausted';
    } else if (error instanceof Error && isSafetyRefusalError(error)) {
      // A refusal is deterministic: retrying the same prompt gets the same answer, unlike provider_error.
      frameError = new Error('The model declined this request');
      code = 'content_blocked';
    } else if (isUpstreamCallerError(error)) {
      frameError = new Error('The model provider rejected the request');
      code = 'invalid_request';
    } else if (status === 401 || status === 403) {
      frameError = new Error(
        status === 401 ? 'Model provider rejected our credentials' : 'Model provider denied access to this model'
      );
      code = 'provider_rejected';
    } else {
      const upstream = status === undefined ? '' : ` (upstream ${status})`;
      frameError = new Error(`Model provider returned an error${upstream}`);
      code = 'provider_error';
    }
  }
  return formatSSEError(frameError, requestId, code);
}

/**
 * Register `POST /api/ai/v1/completions` on the ChatCompletion Express app.
 *
 * @param track - registers the request's completion promise with the service's SIGTERM
 *   drain set, so an in-flight stream finishes (bounded by DRAIN_TIMEOUT_MS) before exit.
 */
export function registerExternalRoutes(app: Express, track: (p: Promise<void>) => void): void {
  app.post(COMPLETIONS_ENDPOINT, express.json({ limit: '25mb' }), async (req: Request, res: Response) => {
    // Resolve when the response finishes or the client disconnects - tracked for drain.
    const done = new Promise<void>(resolve => {
      res.on('finish', resolve);
      res.on('close', resolve);
    });
    track(done);

    const startTime = Date.now();
    const timing = COMPLETION_TIMING_ENABLED ? createCompletionTiming() : undefined;
    const headers = flattenHeaders(req.headers);
    const logger = new Logger({ metadata: { service: 'chatCompletion', endpoint: COMPLETIONS_ENDPOINT } });

    // Correlation ID - accept the caller's value (sanitized) or generate one.
    const requestId = requestIdFrom(headers);
    logger.updateMetadata({ requestId });
    res.setHeader(REQUEST_ID_HEADER, requestId);

    // Distinguish CLI and Desktop from 3rd-party API by the `b4m-cli/` / `b4m-desktop/` client signal.
    // Used for both the credit transaction and analytics so usage breaks down by surface.
    const source = resolveApiCompletionSource(headers);

    // Write helpers guard against a closed socket (client disconnect / already-ended stream).
    const write = (chunk: string) => {
      if (!res.writableEnded) res.write(chunk);
    };
    let ended = false;
    const end = () => {
      if (!ended) {
        ended = true;
        res.end();
      }
    };

    // Headers stay unsent until the provider call, so earlier failures can still answer with a JSON status.
    let heartbeat: NodeJS.Timeout | undefined;
    const onReady = () => {
      res.setHeader('Content-Type', 'text/event-stream');
      res.setHeader('Cache-Control', 'no-cache, no-transform');
      res.setHeader('Connection', 'keep-alive');
      res.flushHeaders();
      write(SSE_KEEPALIVE);
      write(serializeSSEEvent(buildMetaEvent(requestId)));
      heartbeat = setInterval(() => write(SSE_KEEPALIVE), HEARTBEAT_INTERVAL_MS);
    };

    let completionOutcome: ApiCompletionOutcome = 'unknown';
    let failureCode: string | undefined;
    let body: z.infer<typeof CompletionRequestSchema> | undefined;
    let userId: string | undefined;
    let apiKeyInfo: ApiKeyInfo | undefined;
    let apiKeyInfoForCompletion: { keyId: string; keyName: string } | undefined;
    let quota: CompletionQuotaGrant = NO_COMPLETION_QUOTA;
    let evaluation: ReturnType<typeof evaluationTransport> | undefined;
    // Set for a Desktop session once its lane admission is known.
    let offerSwitch: ((errorCode: unknown) => ReturnType<typeof offerCheapLaneSwitch>) | undefined;

    try {
      // The service connects at boot in the background; a request can land first.
      if (mongoose.connection.readyState !== 1) {
        try {
          await connectDB(Config.MONGODB_URI.replace('%STAGE%', Config.STAGE), logger);
        } catch (dbError) {
          logger.error('[CLI_LLM] Database connect failed', { requestId, error: serializeError(dbError) });
          throw new HTTPError(503, 'Service temporarily unavailable. Retry shortly.');
        }
      }

      // Client-version gate (CONVENTIONS.md section 9), ahead of validation as on every transport.
      const upgradeRequired = await checkClientVersion(req.headers, logger);
      if (upgradeRequired) throw upgradeRequired;

      const parsed = CompletionRequestSchema.safeParse(req.body);
      if (!parsed.success) {
        const errorMessage = formatZodError(parsed.error);
        const emptyMessages = parsed.error.issues.some(
          issue => issue.code === 'too_small' && issue.path.length === 1 && issue.path[0] === 'messages'
        );
        throw emptyMessages ? new BadRequestError(errorMessage) : new UnprocessableEntityError(errorMessage);
      }
      body = normalizeCompletionRequest(parsed.data);

      let authResult;
      try {
        authResult = await resolveContractAuth(headers, createCompletionContract, { allowExchangeKeys: true });
      } catch (authError) {
        logger.warn('[CLI_LLM] Authentication failed', { requestId, error: serializeError(authError) });
        // verifyApiKey and verifyJwtToken throw plain Errors for a missing or invalid credential.
        throw authError instanceof HTTPError
          ? authError
          : new UnauthorizedError('Authentication failed. Provide a valid API key or JWT token.');
      }
      userId = authResult.userId;
      timing?.phase('authed');

      if (authResult.method === 'apiKey') {
        apiKeyInfo = authResult.apiKeyInfo;
        // Register before admission so authenticated rejections count as requests too.
        await logApiKeyUsageOnResponse({
          req,
          res,
          apiKey: apiKeyInfo,
          endpoint: COMPLETIONS_ENDPOINT,
          source,
          startTime,
          completion: {
            requestId,
            requestedModel: body.model,
            outcome: () => completionOutcome,
            failureCode: () => failureCode,
          },
          logger,
          track,
        });
        logger.info('[CLI_LLM] Authenticated via API key', { keyId: apiKeyInfo.keyId });
        await checkApiKeyRateLimitOrThrow(apiKeyInfo, {
          userId: apiKeyInfo.userId,
          endpoint: COMPLETIONS_ENDPOINT,
          method: req.method,
        });
        // The slot is freed in `finally`, once executeCompletion settles, not on disconnect: the
        // provider call keeps running after the client goes.
        quota = await admitApiKeyCompletion({
          owner: apiKeyInfo.userId,
          ownerUntrusted: apiKeyInfo.ownerUntrusted,
          billingOwnerType: apiKeyInfo.billingOwnerType,
          unpaidAccountLimits: apiKeyInfo.unpaidAccountLimits,
          holdSlot: true,
        });
      } else {
        logger.info('[CLI_LLM] Authenticated via JWT', { userId });
        await checkRateLimit(userId, source, { client: resolveRequestClient(headers) });
      }
      const platformEndUser = resolvePlatformEndUser(body.end_user_id, { userId, apiKeyInfo });

      timing?.phase('rateLimited');
      logger.updateMetadata({ userId, model: body.model, apiKeyId: apiKeyInfo?.keyId });
      logger.info(`[CLI_LLM] Starting completion for user ${userId}, model: ${body.model}`, {
        authMethod: apiKeyInfo ? 'api_key' : 'jwt',
      });

      // Resolve API key name for credit attribution.
      if (apiKeyInfo) {
        const userApiKey = await userApiKeyRepository.findById(apiKeyInfo.keyId);
        if (userApiKey) {
          apiKeyInfoForCompletion = { keyId: userApiKey.id, keyName: userApiKey.name };
        }
      }

      const billingOrganizationId = await resolveCompletionBillingOrgId({
        apiKeyInfo,
        requestedOrgId: body.organization_id,
        userId,
        audit: req,
      });

      const run = body.run
        ? await verifyRunOwnership(body.run, { userId, billingOrganizationId }, Boolean(body.evaluation))
        : undefined;
      if (body.evaluation && !run) throw new BadRequestError('Evaluation requires a verified completion run.');
      if (body.evaluation) await assertEvaluationAuthorized(userId);
      if (body.evaluation && run) evaluation = evaluationTransport(run.runId, body.evaluation.requestId, onReady);

      // Stream the completion, tracking usage for analytics.
      let finalInputTokens = 0;
      let finalOutputTokens = 0;
      let finalCacheReadTokens = 0;
      let finalCacheWriteTokens = 0;
      let finalTurnUsage: TurnUsage[] | undefined;
      let finalCreditsUsed: number | undefined;
      let hasToolCalls = false;
      // A holder, not a `let`: control-flow analysis does not see the assignment inside the callback.
      const settled: { outcome?: CompletionSettlement } = {};

      // Before the free-tier cap and every hold; executeCompletion skips its own lookup once this has run.
      await assertSpendNotFrozen(
        spendFreezeSubjectForRequest({ user: { id: userId }, apiKeyInfo }, billingOrganizationId ?? null),
        { db: { spendFreezes: spendFreezeRepository } }
      );

      // Desktop takes the lane like the web app, told by its stored session rather than a header anyone can send.
      // The CLI and API keys do not: while Cheap Lane - Web Only is on (the default) every cap counts them as before.
      const desktopUser =
        authResult.method === 'jwt' && authResult.user.sessionClientId === DESKTOP_DEVICE_CLIENT_ID
          ? authResult.user.user
          : undefined;
      const laneUserId = userId;
      const cheapLane = await admitCheapLaneTurn({
        user: () => userRepository.findById(laneUserId),
        request: { model: body.model, webSession: Boolean(desktopUser) },
        billingOrganizationId,
        logger,
        skipRateLimit: Boolean(desktopUser),
      });
      // An evaluation measures the model it names.
      if (desktopUser && !billingOrganizationId && !body.evaluation) {
        const from = body.model;
        offerSwitch = errorCode =>
          offerCheapLaneSwitch({ user: desktopUser, admission: cheapLane, from, errorCode, logger });
      }
      // Daily spend cap before the credit hold; applies to all free-tier users regardless of auth method.
      const dailyAllowance = await checkFreeTierDailySpendCap({
        userId,
        userRepository,
        billingOrganizationId,
        usageEventRepository,
        logger,
        ...(cheapLane.turn ? { cheapLane: cheapLane.turn } : {}),
      });
      // Headers are still unsent here; onReady flushes them with the stream.
      setFreeTierDailyCreditHeaders(res, dailyAllowance);
      // A refusal here offers Desktop the same switch as the cap above.
      await checkFreeTierFeatureDailyLimit({
        user: userId,
        feature: 'chat',
        billingOrganizationId,
        logger,
        ...(cheapLane.turn ? { cheapLane: cheapLane.turn } : {}),
      });

      // Tracked, not awaited: the drain waits for it, the stream does not.
      if (platformEndUser) track(recordPlatformEndUserSeen(platformEndUser, logger));

      timing?.phase('completionStarted');
      await executeCompletion({
        ...(evaluation ? { evaluation } : {}),
        getEntitlements: getUserEntitlements,
        getThinkingVisibility: resolveThinkingVisibility,
        creditHolds: createCompletionCreditHolds(logger, apiKeyInfo?.keyId),
        ...(cheapLane.turn ? { cheapLane: cheapLaneProcessOption(cheapLane) } : {}),
        userId,
        model: body.model,
        messages: body.messages as IMessage[],
        options: body.options,
        db: {
          adminSettings: adminSettingsRepository,
          apiKeys: apiKeyRepository,
          creditTransactions: creditTransactionRepository,
          users: userRepository,
          // Required for the UsageEvent dual-write (executeCompletion does
          // `db.usageEvents?.record(...)` - optional-chained, so omitting this silently drops
          // billing/usage analytics for the public completions path, as the old Lambda did NOT).
          usageEvents: usageEventRepository,
          // Required to reserve/settle against an org pool for org-billed API keys.
          organizations: organizationRepository,
          cache: cacheRepository,
          recordLimitEvent: recordUserLimitEvent,
          keySpend: keySpendMeterDb,
          spendFreezes: spendFreezeRepository,
        },
        apiKeyInfo: apiKeyInfoForCompletion,
        // apiKeyInfoForCompletion is unset when the key's record is gone by now.
        viaApiKey: Boolean(apiKeyInfo),
        directApi: true,
        scopeActor: actorScopeForKey(apiKeyInfo),
        // Org-billed API keys route spend to the org's shared pool (invariant:
        // organizationId is set iff the key's billingOwnerType is Organization).
        billingOrganizationId,
        apiKeyBillingOwnerType: apiKeyInfo?.billingOwnerType,
        spendFreezeChecked: true,
        // Correlation id for the usage-event dual write (synthesized downstream if absent).
        requestId,
        source,
        sessionId: body.sessionId,
        run,
        providerEndUserId: platformEndUser?.providerEndUserId,
        logger,
        onReady,
        onSettled: outcome => {
          settled.outcome = outcome;
        },
        onChunk: async (text, info) => {
          if (info?.inputTokens) finalInputTokens = info.inputTokens;
          if (info?.outputTokens) finalOutputTokens = info.outputTokens;
          if (info?.cacheReadInputTokens) finalCacheReadTokens = info.cacheReadInputTokens;
          if (info?.cacheCreationInputTokens) finalCacheWriteTokens = info.cacheCreationInputTokens;
          if (info?.turnUsage?.length) finalTurnUsage = info.turnUsage;
          if (typeof info?.creditsUsed === 'number') finalCreditsUsed = info.creditsUsed;
          if (info?.toolsUsed && info.toolsUsed.length > 0) hasToolCalls = true;
          timing?.chunk(classifyChunk(text, info));
          write(serializeSSEEvent(buildCompletionStreamEvent(text, info)));
        },
      });

      completionOutcome = 'completed';
      if (evaluation && settled.outcome?.committed) await evaluation.platform(settled.outcome);

      // After the last content event and before [DONE]. Embed streams never send it: it carries usdCost.
      if (settled.outcome?.committed) {
        write(serializeSSEEvent(buildSettledEvent({ ...settled.outcome, runId: run?.runId })));
      }

      // Close the stream and log success analytics.
      // CLI and Desktop stop an answer by disconnecting; the provider call still runs to its end here.
      const stopped = res.destroyed;
      write(SSE_DONE_SIGNAL);
      end();
      if (heartbeat) clearInterval(heartbeat);
      logger.info('[CLI_LLM] Completion stream finished successfully');
      // A run's titles, workers and other supporting calls are API requests, but not answers to a person.
      const supporting = run !== undefined && (run.role === 'worker' || (run.purpose ?? 'turn') !== 'turn');
      if (!stopped && (!supporting || source === 'api' || source === 'mcp')) {
        track(recordCompletionUsed({ userId, client: source }, logger));
      }

      await logCompletionAnalytics({
        type: 'success',
        requestId,
        userId,
        body,
        apiKeyInfo: apiKeyInfoForCompletion,
        source,
        startTime,
        endpoint: COMPLETIONS_ENDPOINT,
        method: req.method,
        finalInputTokens,
        finalOutputTokens,
        finalCacheReadTokens,
        finalCacheWriteTokens,
        finalTurnUsage,
        finalCreditsUsed,
        hasToolCalls,
        db: { apiKeys: apiKeyRepository, adminSettings: adminSettingsRepository },
        logger,
      });
    } catch (error) {
      await evaluation
        ?.rejected(body?.model ?? '')
        .catch(receiptError =>
          logger.error('Evaluation receipt persistence failed', { error: serializeError(receiptError) })
        );
      const jsonError = toJsonError(error, requestId);
      completionOutcome =
        jsonError.body.errorCode === DAILY_FREE_LIMIT_REACHED_ERROR_CODE
          ? 'daily_cap_rejected'
          : jsonError.status < 500
            ? 'rejected'
            : 'failed';
      if (completionOutcome === 'failed') failureCode = completionFailureCode(error).errorCode;
      // Budget exhaustion is expected, not an operator fault, whoever chose the budget (same policy as
      // /api/chat); emitProcessingFailed already skips it via isOperatorFault. Only a positive
      // max_tokens counts as the caller's: resolveOutputMaxTokens discards the rest.
      const budgetExhausted = isOutputBudgetExhaustedError(error);
      const callerSetMaxTokens = budgetExhausted && (body?.options?.maxTokens ?? 0) > 0;
      const level = jsonError.status < 500 || budgetExhausted ? 'warn' : 'error';
      const upstreamStatus = error instanceof Error ? getHttpStatus(error) : undefined;
      logger[level]('[CLI_LLM] Handler error', { requestId, upstreamStatus, error: serializeError(error) });
      // Provider caller errors are not operator failures, including SDK errors that are not HTTPErrors.
      if (!isUpstreamCallerError(error)) track(emitProcessingFailed('cli-sse', error));

      const modelSwitch = res.headersSent
        ? undefined
        : await offerSwitch?.(jsonError.body.errorCode).catch((switchError: unknown) => {
            logger.warn('[CLI_LLM] Could not offer a model switch', { error: serializeError(switchError) });
            return undefined;
          });
      try {
        if (res.headersSent) {
          write(serializeSSEEvent(toStreamErrorFrame(error, requestId, callerSetMaxTokens)));
          end();
          if (heartbeat) clearInterval(heartbeat);
        } else {
          res
            .status(jsonError.status)
            .set(jsonError.headers)
            .json(modelSwitch ? { ...jsonError.body, model_switch: modelSwitch } : jsonError.body);
        }
      } catch (responseError) {
        logger.error('[CLI_LLM] Failed to write error response', { requestId, error: serializeError(responseError) });
      }

      // After the response so a slow analytics write cannot delay it.
      if (userId && body && !(error instanceof HTTPError && error.statusCode === 429)) {
        await logCompletionAnalytics({
          type: 'failure',
          requestId,
          userId,
          body,
          apiKeyInfo: apiKeyInfoForCompletion,
          source,
          startTime,
          endpoint: COMPLETIONS_ENDPOINT,
          method: req.method,
          error,
          db: { apiKeys: apiKeyRepository, adminSettings: adminSettingsRepository },
          logger,
        }).catch(analyticsError =>
          logger.warn('[CLI_LLM] Failure analytics write failed', { requestId, error: serializeError(analyticsError) })
        );
      }
    } finally {
      if (heartbeat) clearInterval(heartbeat);
      await quota.release();
      if (timing) logger.info('[CLI_TIMING] completion phases', timing.summary());
    }
  });
  app.use(COMPLETIONS_ENDPOINT, bodyParserErrorHandler({ endpoint: COMPLETIONS_ENDPOINT, logTag: '[CLI_LLM]' }));

  // Express answers an unregistered verb with a bare 404, but the contract documents a 405 with
  // `Allow` (openapi/registerContract.ts) - the same one baseApi and defineLambdaRoute serve.
  app.all(COMPLETIONS_ENDPOINT, (req: Request, res: Response, next: NextFunction) => {
    const result = checkCompletionsMethod(req.method);
    if (result.allowed) return next();
    const requestId = requestIdFrom(flattenHeaders(req.headers));
    res
      .status(405)
      .set({ Allow: result.allowHeader, [REQUEST_ID_HEADER]: requestId })
      .json({ error: result.message, request_id: requestId });
  });
}
