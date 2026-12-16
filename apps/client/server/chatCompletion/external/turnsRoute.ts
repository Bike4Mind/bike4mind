import '@bike4mind/server-utils/lib/settings/registerContributedSettings';
import {
  DEFAULT_SESSION_TURN_HISTORY_COUNT,
  REQUEST_ID_HEADER,
  SSE_DONE_SIGNAL,
  SSE_KEEPALIVE,
  SessionTurnComposerOptionsSchema,
  SessionTurnRequestSchema,
  ForbiddenError,
  HTTPError,
  UnauthorizedError,
  UnprocessableEntityError,
  buildMetaEvent,
  createSessionTurnContract,
  formatSSEError,
  formatZodError,
  resolveApiCompletionSource,
  resolveRequestClient,
  serializeSessionTurnEvent,
  type IUserDocument,
  type SessionTurnComposerOptions,
  type SessionTurnRequest,
  type SessionTurnStreamEvent,
} from '@bike4mind/common';
import { User, connectDB, mongoose, questRepository } from '@bike4mind/database';
import { Logger } from '@bike4mind/observability';
import { ClientMessageSender } from '@bike4mind/utils';
import { resolveRoleAdminPermissions } from '@bike4mind/server-utils/auth/adminRoles';
import { apiKeyGrantsAdmin, withholdAdminRole } from '@bike4mind/server-utils/auth/apiKeyAdminScope';
import { checkApiKeyRateLimitOrThrow, checkRateLimit, type ApiKeyInfo } from '@bike4mind/server-utils/cli/auth';
import { resolveContractAuth } from '@bike4mind/server-utils/cli/resolveContractAuth';
import { checkClientVersion } from '@bike4mind/server-utils/middlewares/clientVersionGate';
import { rateLimit } from '@bike4mind/server-utils/middlewares/rateLimit';
import { createMethodGuard } from '@bike4mind/server-utils/utils/allowedMethods';
import { Config } from '@bike4mind/server-utils/utils/config';
import { flattenHeaders } from '@bike4mind/server-utils/utils/flattenHeaders';
import { serializeError } from '@bike4mind/server-utils/utils/serializeError';
import { resolveUserRateLimitPerMin } from '@bike4mind/server-utils/utils/userRateTier';
import { NO_COMPLETION_QUOTA, type CompletionQuotaGrant } from '@bike4mind/server-utils/utils/untrustedCompletionQuota';
import { resolveRequestBillingOrgId } from '@server/billing/apiKeyBillingOrg';
import { recordRequestFeatureAttempt } from '@server/analytics/featureOperationAttempt';
import { resolveSessionOrigin } from '@server/managers/sessionOrigin';
import { getStaticOptions, processQuest } from '@server/queueHandlers/questProcessor';
import express, { type Express, type NextFunction, type Request, type Response } from 'express';
import { handleQuestProcessingFailure } from '../internal/route';
import { createSessionTurn, runSessionTurnGates, type SessionTurnCaller } from '../turns/sessionTurnCore';
import { logApiKeyUsageOnResponse } from './apiKeyUsageLog';
import { desktopDirectoryTool, desktopShellTool, registerDesktopShellResultRoute } from './desktopShellTool';
import { bodyParserErrorHandler, requestIdFrom, toJsonError } from './preStreamErrors';
import { TurnReplyDiffer, createTurnFrameTee, type QuestSnapshot } from './turnFrameStream';

/**
 * Public `POST /api/v1/turns` (sessionTurns.contract.ts): adds a turn to an existing session through
 * the web composer's pipeline (the same gates as /api/ai/llm, then ChatCompletionInvoke) and runs the
 * quest in this process, teeing its websocket frames into an SSE stream for the caller. The web app
 * and other devices still get every frame over the websocket.
 *
 * Every gate runs before the first SSE byte so a rejection is a JSON error with its real status. A
 * client disconnect detaches: the quest is not aborted and runs to the end under track(), exactly
 * as a web send does when its tab closes.
 */

export const TURNS_ENDPOINT = createSessionTurnContract.path;
const checkTurnsMethod = createMethodGuard([createSessionTurnContract.method]);
const HEARTBEAT_INTERVAL_MS = 10_000;
const USER_TIER_RATE_LIMIT_WINDOW_MS = 60 * 1000;

/**
 * The caller's user document, prepared as apiKeyAuth prepares `req.user`: an API key without the
 * admin scope does not carry its owner's admin role into the session lookup or the turn.
 */
async function loadKeyOwner(apiKeyInfo: ApiKeyInfo): Promise<IUserDocument> {
  const user = await User.findById(apiKeyInfo.userId);
  if (!user) throw new UnauthorizedError('User not found or banned');
  await resolveRoleAdminPermissions(user);
  return apiKeyGrantsAdmin(apiKeyInfo.scopes) ? user : withholdAdminRole(user);
}

/**
 * The per-user tier limit /api/ai/llm applies through its rateLimit middleware: same resolver, same
 * one-minute window and `rate-limit:<userId>:<path>` bucket. Throws its TooManyRequestsError, with
 * `Retry-After` already set on the response.
 */
function applyUserTierRateLimit(req: Request, res: Response, user: IUserDocument): Promise<void> {
  const limiter = rateLimit({
    limit: () => resolveUserRateLimitPerMin(user),
    windowMs: USER_TIER_RATE_LIMIT_WINDOW_MS,
    bucket: TURNS_ENDPOINT,
    subject: () => user.id,
  });
  return new Promise((resolve, reject) => {
    Promise.resolve(limiter(req, res, error => (error ? reject(error) : resolve()))).catch(reject);
  });
}

/** The invoke body for a validated request: snake_case wire fields onto the composer's camelCase params. */
function toInvokeBody(body: SessionTurnRequest, composer?: SessionTurnComposerOptions) {
  const {
    params: composerParams,
    historyCount,
    fabFileIds,
    messageFileIds,
    messageOnlyFileIds: _pinned,
    ...composerInvokeParams
  } = composer ?? {};
  return {
    ...composerInvokeParams,
    message: body.message,
    historyCount: historyCount ?? body.history_count ?? DEFAULT_SESSION_TURN_HISTORY_COUNT,
    fabFileIds: fabFileIds ?? body.fab_file_ids ?? [],
    messageFileIds: messageFileIds ?? body.message_file_ids ?? [],
    params: {
      ...composerParams,
      model: body.model,
      ...(body.temperature !== undefined ? { temperature: body.temperature } : {}),
      ...(body.top_p !== undefined ? { top_p: body.top_p } : {}),
      ...(body.max_tokens !== undefined ? { max_tokens: body.max_tokens } : {}),
      ...(body.thinking ? { thinking: body.thinking } : {}),
    },
    ...(body.prompt_mode ? { promptMode: body.prompt_mode } : {}),
    ...(body.client_submitted_at !== undefined ? { clientSubmittedAt: body.client_submitted_at } : {}),
  };
}

async function storedSnapshot(questId: string): Promise<QuestSnapshot | null> {
  const quest = await questRepository.findById(questId);
  if (!quest) return null;
  return {
    id: questId,
    status: quest.status,
    type: quest.type,
    reply: quest.reply,
    replies: quest.replies,
    creditsUsed: quest.creditsUsed,
    errorCode: quest.errorCode,
  };
}

/**
 * Register `POST /api/v1/turns` on the ChatCompletion Express app.
 *
 * @param track - registers the response and the quest's processing with the service's SIGTERM
 *   drain set, so a turn still running when a deploy starts finishes (bounded by DRAIN_TIMEOUT_MS).
 */
export function registerTurnsRoutes(app: Express, track: (p: Promise<void>) => void): void {
  registerDesktopShellResultRoute(app);

  app.post(TURNS_ENDPOINT, express.json({ limit: '25mb' }), async (req: Request, res: Response) => {
    track(
      new Promise<void>(resolve => {
        res.on('finish', resolve);
        res.on('close', resolve);
      })
    );

    const startTime = Date.now();
    const headers = flattenHeaders(req.headers);
    const requestId = requestIdFrom(headers);
    const logger = new Logger({ metadata: { service: 'chatCompletion', endpoint: TURNS_ENDPOINT, requestId } });
    res.setHeader(REQUEST_ID_HEADER, requestId);
    const source = resolveApiCompletionSource(headers);

    const write = (event: SessionTurnStreamEvent | string) => {
      if (res.writableEnded || res.destroyed) return;
      res.write(typeof event === 'string' ? event : serializeSessionTurnEvent(event));
    };
    let heartbeat: NodeJS.Timeout | undefined;
    let quota: CompletionQuotaGrant = NO_COMPLETION_QUOTA;
    let quotaHandedOff = false;

    try {
      if (mongoose.connection.readyState !== 1) {
        try {
          await connectDB(Config.MONGODB_URI.replace('%STAGE%', Config.STAGE), logger);
        } catch (dbError) {
          logger.error('[TURNS] Database connect failed', { error: serializeError(dbError) });
          throw new HTTPError(503, 'Service temporarily unavailable. Retry shortly.');
        }
      }

      const upgradeRequired = await checkClientVersion(req.headers, logger);
      if (upgradeRequired) throw upgradeRequired;

      const parsed = SessionTurnRequestSchema.safeParse(req.body);
      if (!parsed.success) throw new UnprocessableEntityError(formatZodError(parsed.error));
      const body = parsed.data;
      const rawComposer: unknown = req.body?.composer;
      const parsedComposer =
        rawComposer === undefined ? undefined : SessionTurnComposerOptionsSchema.safeParse(rawComposer);

      let authResult;
      try {
        authResult = await resolveContractAuth(
          headers,
          createSessionTurnContract,
          parsedComposer?.success ? { allowBrowserSession: true } : undefined
        );
      } catch (authError) {
        logger.warn('[TURNS] Authentication failed', { error: serializeError(authError) });
        throw authError instanceof HTTPError
          ? authError
          : new UnauthorizedError('Authentication failed. Provide a valid API key or JWT token.');
      }

      let caller: SessionTurnCaller & { apiKeyInfo?: ApiKeyInfo };
      if (authResult.method === 'apiKey') {
        const { apiKeyInfo } = authResult;
        await logApiKeyUsageOnResponse({
          req,
          res,
          apiKey: apiKeyInfo,
          endpoint: TURNS_ENDPOINT,
          source,
          startTime,
          logger,
          track,
        });
        await checkApiKeyRateLimitOrThrow(apiKeyInfo, {
          userId: apiKeyInfo.userId,
          endpoint: TURNS_ENDPOINT,
          method: req.method,
        });
        caller = { user: await loadKeyOwner(apiKeyInfo), apiKeyInfo, logger };
      } else {
        // A verified browser composer send uses the existing tier limit and spend gates.
        // Public JWT turns keep their hourly API window.
        if (!(authResult.user.browserSession && parsedComposer?.success)) {
          await checkRateLimit(authResult.userId, source, { client: resolveRequestClient(headers) });
        }
        caller = { user: authResult.user.user, logger };
      }
      const { user, apiKeyInfo } = caller;
      if (rawComposer !== undefined && apiKeyInfo)
        throw new ForbiddenError('composer options are only available to signed-in sessions.');
      if (parsedComposer && !parsedComposer.success)
        throw new UnprocessableEntityError(formatZodError(parsedComposer.error));
      const composer = parsedComposer?.data;
      logger.updateMetadata({ userId: user.id, model: body.model, apiKeyId: apiKeyInfo?.keyId });
      await applyUserTierRateLimit(req, res, user);

      // The same gates, in the same order, as the web composer's /api/ai/llm.
      // An admin naming an organization is audited from this request, which `caller` alone cannot supply.
      const billingOrganizationId = await resolveRequestBillingOrgId(
        Object.assign(Object.create(req), caller),
        body.organization_id
      );
      // Held until the quest settles: this request runs the work, unlike the queued web send.
      quota = await runSessionTurnGates({
        caller,
        billingOrganizationId,
        responseHeaders: res,
        admit: { holdSlot: true },
      });

      const { quest, questStartParams, sessionId, asyncPromises } = await createSessionTurn({
        caller,
        billingOrganizationId,
        body: toInvokeBody(body, composer),
        sessionId: body.session_id,
        lookupSession: {
          fabFileIds: composer?.fabFileIds ?? body.fab_file_ids,
          messageFileIds: composer?.messageFileIds ?? body.message_file_ids,
          messageOnlyFileIds: composer?.messageOnlyFileIds,
          origin: resolveSessionOrigin({ apiKeyInfo, headers: req.headers }),
        },
        injectBaseIdentity: true,
        updateLastNotebook: true,
        publicLakes: body.public_lakes,
      });
      const questId = quest.id;
      logger.updateMetadata({ questId, sessionId });
      if (composer) {
        await recordRequestFeatureAttempt(
          { user, headers: req.headers, logger, apiKeyInfo },
          { feature: 'chat', operationId: questId, outcomeSource: 'quest' }
        );
      }

      track(
        Promise.all(asyncPromises).then(
          () => undefined,
          error => logger.warn('[TURNS] Session side effects failed', { error: serializeError(error) })
        )
      );

      res.setHeader('Content-Type', 'text/event-stream');
      res.setHeader('Cache-Control', 'no-cache, no-transform');
      res.setHeader('Connection', 'keep-alive');
      res.flushHeaders();
      write(SSE_KEEPALIVE);
      write(buildMetaEvent(requestId));
      heartbeat = setInterval(() => write(SSE_KEEPALIVE), HEARTBEAT_INTERVAL_MS);
      write({ type: 'turn', quest_id: questId, session_id: sessionId });

      const differ = new TurnReplyDiffer(questId);
      // Frames carry no errorCode, so the closing events come from the stored quest, read once the
      // processing has returned. A terminal frame is not used: the cancellation watcher sends its
      // 'stopped' frame from a reload whose replies can predate the final saved text. A failed read
      // leaves the turn unsettled, which the end of the handler reports.
      const settleFromStore = async () => {
        try {
          const stored = await storedSnapshot(questId);
          if (stored) differ.settle(stored).forEach(event => write(event));
        } catch (error) {
          logger.warn('[TURNS] Settle read failed', { error: serializeError(error) });
        }
      };

      if (questStartParams) {
        const params = questStartParams;
        const tee = createTurnFrameTee({
          questId,
          forward: new ClientMessageSender(getStaticOptions().db, logger),
          onFrame: snapshot => differ.observe(snapshot).forEach(event => write(event)),
        });
        quotaHandedOff = true;
        const releaseQuota = quota;
        const disconnected = new AbortController();
        if (res.destroyed) disconnected.abort();
        else res.once('close', () => disconnected.abort());
        const task = processQuest(params, logger, {
          clientMessageSender: tee,
          ...(body.desktop_shell &&
            !apiKeyInfo && {
              desktopTools: [
                desktopShellTool(questId, user.id, disconnected.signal, write),
                ...(body.desktop_directory ? [desktopDirectoryTool(questId, user.id, disconnected.signal, write)] : []),
              ],
            }),
        })
          .catch(error => handleQuestProcessingFailure(error, { questId, logger, track, surface: 'session-turns' }))
          .finally(() => releaseQuota.release());
        track(task);
        await task;
      }
      // When invoke settled the quest itself (an access or credit refusal), nothing was dispatched
      // and the stored quest already holds the outcome.
      await settleFromStore();

      if (!differ.isSettled) {
        logger.error('[TURNS] Quest still unfinished after processing returned');
        write(formatSSEError(new Error('The turn did not report a final status.'), requestId, 'provider_error'));
      }
      write(SSE_DONE_SIGNAL);
      res.end();
    } catch (error) {
      const jsonError = toJsonError(error, requestId);
      logger[jsonError.status < 500 ? 'warn' : 'error']('[TURNS] Handler error', { error: serializeError(error) });
      try {
        if (res.headersSent) {
          write(formatSSEError(error instanceof HTTPError ? error : new Error('Internal error'), requestId));
          write(SSE_DONE_SIGNAL);
          res.end();
        } else {
          res.status(jsonError.status).set(jsonError.headers).json(jsonError.body);
        }
      } catch (responseError) {
        logger.error('[TURNS] Failed to write error response', { error: serializeError(responseError) });
      }
    } finally {
      if (heartbeat) clearInterval(heartbeat);
      if (!quotaHandedOff) await quota.release();
    }
  });
  app.use(TURNS_ENDPOINT, bodyParserErrorHandler({ endpoint: TURNS_ENDPOINT, logTag: '[TURNS]' }));

  app.all(TURNS_ENDPOINT, (req: Request, res: Response, next: NextFunction) => {
    const result = checkTurnsMethod(req.method);
    if (result.allowed) return next();
    const requestId = requestIdFrom(flattenHeaders(req.headers));
    res
      .status(405)
      .set({ Allow: result.allowHeader, [REQUEST_ID_HEADER]: requestId })
      .json({ error: result.message, request_id: requestId });
  });
}
