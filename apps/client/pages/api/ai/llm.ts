import { recordRequestFeatureAttempt } from '@server/analytics/featureOperationAttempt';
import { spendFreezeRepository } from '@bike4mind/database/models/billing/SpendFreezeModel';
import { usageEventRepository } from '@bike4mind/database/models/billing/UsageEventModel';
import { userRepository } from '@bike4mind/database/models/auth/UserModel';
import {
  ApiKeyScope,
  LLMApiRequestBody,
  LLMApiRequestBodySchema,
  PROMPT_TEXT_MAX,
  NotFoundError,
  UnprocessableEntityError,
  redactSessionForClient,
  chatMessageResponseSchema,
  setFreeTierDailyCreditHeaders,
  requestPublicLakeScope,
  spaceReachOf,
} from '@bike4mind/common';
import { ChatCompletionInvoke } from '@bike4mind/services/llm/ChatCompletionInvoke';
import { SQSService } from '@bike4mind/utils/queue';
import { getOrCreateSession } from '@bike4mind/server-utils/managers/sessionManager';
import { withSpaceReach } from '@bike4mind/server-utils/auth/spaceReach';
import { fileInputsAllowedFor } from '@bike4mind/server-utils/files/fileScopes';
import { adminRoleWithheldFor } from '@bike4mind/server-utils/auth/apiKeyAdminScope';
import { resolveSessionOrigin } from '@server/managers/sessionOrigin';
import { resolveRequestBillingOrgId } from '@server/billing/apiKeyBillingOrg';
import { checkFreeTierDailySpendCap } from '@bike4mind/server-utils/billing/freeTierDailyCapGate';
import { admitCheapLaneTurn } from '@bike4mind/server-utils/billing/cheapLane';
import { checkFreeTierFeatureDailyLimit } from '@bike4mind/server-utils/billing/freeTierFeatureDailyLimit';
import { assertAiAccessAllowed } from '@bike4mind/server-utils/auth/assertAiAccessAllowed';
import { spendFreezeSubjectForRequest } from '@bike4mind/server-utils/billing/spendFreezeSubject';
import { assertSpendNotFrozen } from '@bike4mind/services/creditService';
import { apiKeyToolsDeniedFor } from '@bike4mind/server-utils/dataLakes/dataLakeScopes';
import { baseApi } from '@server/middlewares/baseApi';
import { rateLimit } from '@bike4mind/server-utils/middlewares/rateLimit';
import { resolveUserRateLimitPerMin } from '@bike4mind/server-utils/utils/userRateTier';
import {
  getDefaultChatCompletionOptions,
  getSharedTokenizer,
} from '@bike4mind/server-utils/utils/chatCompletionDefaults';
import { sessionWillInjectAuthoredPrompt } from '@bike4mind/server-utils/utils/sessionSystemPromptResolver';
import { dispatchQuest } from '@server/utils/dispatchQuest';
import { loadBaseIdentitySystemPromptMessages } from '@bike4mind/server-utils/utils/systemPrompts/loader';
import { requestTurnAuth } from '@bike4mind/server-utils/auth/turnAuth';
import { requestOrigin } from '@bike4mind/server-utils/generationJobs/requestOrigin';
import { readVisitId } from '@server/analytics/visitSession';
import { admitRequestCompletion } from '@bike4mind/server-utils/utils/untrustedCompletionQuota';
import { Request } from 'express';
import { premiumLlmToolNames } from '@bike4mind/server-utils/premiumLlmToolNames';

// Gate API-key callers on `ai:chat`: this route commissions a billed chat completion
// (ChatCompletionInvoke -> dispatchQuest), so a key minted without chat access must not be able
// to spend here. `apiKeyScopes.ts` already advertises exactly this mapping in the New-Key modal,
// so the gate was promised to users before it existed. Polling the reply works with
// `ai:chat` alone (GET /api/v1/quests/{id} accepts AI_CHAT too), but a fresh account also needs
// `notebooks:write` to create the session via POST /api/v1/sessions. Narrower than the [AI_CHAT, AI_GENERATE]
// pair on the contract surfaces (chat.contract.ts, cli/auth.ts DEFAULT_COMPLETION_SCOPES), which
// accept AI_GENERATE only to preserve legacy completions behavior; that rationale does not
// extend here, since this route is in no contract. Scope checks apply only to API-key requests;
// browser/JWT sessions fall through untouched (see apiKeyAuth).
const isStringArray = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every(item => typeof item === 'string');

// RFC 9745 deprecation marker with no Sunset: the removal date is not set yet. The web composer no longer calls this route.
const DEPRECATION_HEADERS = {
  Deprecation: '@1797984000',
  Link: '</api/v1/turns>; rel="successor-version"',
};

const handler = baseApi({ requiredScopes: [ApiKeyScope.AI_CHAT] })
  .use((_req, res, next) => {
    for (const [name, value] of Object.entries(DEPRECATION_HEADERS)) res.setHeader(name, value);
    next();
  })
  .use(
    rateLimit({
      // Per-user tier limit (admins/developers and the dev server bypass); 0 blocks.
      limit: req => resolveUserRateLimitPerMin(req.user, req),
      windowMs: 60 * 1000,
    })
  )
  .post(async (req: Request<unknown, unknown, LLMApiRequestBody>, res) => {
    // Checked ahead of the full parse below only so these failures keep their specific codes.
    // Thrown rather than returned so errorHandler logs the rejection - a returned status leaves no
    // line carrying one.
    const { systemPrompt } = req.body;
    if (systemPrompt !== undefined && typeof systemPrompt !== 'string') {
      throw new UnprocessableEntityError('systemPrompt must be a string.', { code: 'SYSTEM_PROMPT_INVALID' });
    }
    if (typeof systemPrompt === 'string' && systemPrompt.length > PROMPT_TEXT_MAX) {
      throw new UnprocessableEntityError(`systemPrompt exceeds the ${PROMPT_TEXT_MAX}-character limit.`, {
        code: 'SYSTEM_PROMPT_TOO_LONG',
      });
    }

    const requestedDenials: unknown = req.body.deniedTools;
    if (requestedDenials !== undefined && !isStringArray(requestedDenials)) {
      throw new UnprocessableEntityError('deniedTools must be an array of strings.', {
        code: 'DENIED_TOOLS_INVALID',
      });
    }

    // Agent ids are session-creation input, checked ahead of the full parse so a malformed value
    // keeps its specific code.
    const requestedAgentIds: unknown = req.body.agentIds;
    if (requestedAgentIds !== undefined && !isStringArray(requestedAgentIds)) {
      throw new UnprocessableEntityError('agentIds must be an array of strings.', {
        code: 'AGENT_IDS_INVALID',
      });
    }

    // Everything that can reject the request runs before getOrCreateSession, so a rejected request
    // leaves no session behind. invoke() parses the body again, but only after that write.
    const body = LLMApiRequestBodySchema.parse(req.body);
    const fileInputsAllowed = fileInputsAllowedFor(req);
    // agentIds, retentionMode and messageOnlyFileIds are destructured out so session-write input never rides into the
    // completion body.
    const { sessionId: reqSessionId, sessionName, agentIds, retentionMode, messageOnlyFileIds, ...invokeParams } = body;

    // Resolve the billing org from the client-supplied value, rejecting any org the caller is
    // not a member of (a bare body value would otherwise let A bill B's credit pool).
    // null = personal account, undefined = fall back to the caller's own org. An org-billed
    // API key always bills its own org, as on the v1 media routes; naming another is a 403.
    const effectiveOrgId = await resolveRequestBillingOrgId(req, invokeParams.organizationId);

    assertAiAccessAllowed(req.user);
    // Refuse a frozen or capped turn here, rather than letting the quest worker settle it. The freeze
    // goes first so a frozen caller is not told to wait for the daily reset.
    await assertSpendNotFrozen(spendFreezeSubjectForRequest(req, effectiveOrgId ?? null), {
      db: { spendFreezes: spendFreezeRepository },
    });
    // The quest worker re-resolves the lane and applies the prompt ceiling; the rate limit is counted here, once.
    const requestedModel = invokeParams.researchMode?.enabled ? undefined : invokeParams.params.model;
    const cheapLane = await admitCheapLaneTurn({
      user: req.user,
      request: requestedModel ? { model: requestedModel, webSession: !req.apiKeyInfo } : undefined,
      billingOrganizationId: effectiveOrgId,
      req,
      logger: req.logger,
    });
    const dailyAllowance = await checkFreeTierDailySpendCap({
      user: req.user,
      req,
      billingOrganizationId: effectiveOrgId,
      usageEventRepository,
      logger: req.logger,
      ...(cheapLane.turn ? { cheapLane: cheapLane.turn } : {}),
    });
    setFreeTierDailyCreditHeaders(res, dailyAllowance);
    await checkFreeTierFeatureDailyLimit({
      user: req.user,
      feature: 'chat',
      billingOrganizationId: effectiveOrgId,
      req,
      logger: req.logger,
      ...(cheapLane.turn ? { cheapLane: cheapLane.turn } : {}),
    });
    // The turn is queued and finishes elsewhere, so only the token quota applies here.
    await admitRequestCompletion(req, { holdSlot: false });

    const { session, sessionId, asyncPromises } = await getOrCreateSession({
      sessionId: reqSessionId,
      sessionName,
      projectId: body.projectId,
      fabFileIds: fileInputsAllowed ? body.fabFileIds : [],
      // In-app sends only: an API-key turn keeps its files per-run, as the v1 agent route does.
      ...(req.apiKeyInfo ? {} : { messageFileIds: body.messageFileIds, messageOnlyFileIds }),
      agentIds,
      ...(agentIds?.length ? { spaceReach: spaceReachOf(await withSpaceReach({ id: req.user.id })) } : {}),
      retentionMode,
      origin: resolveSessionOrigin(req),
      user: req.user,
      ability: req.ability,
      logger: req.logger,
    });

    // General chat gets the brand identity so it can pitch the product when asked. A session that
    // carries its OWN authored prompt skips it - either raw `systemPromptText` (e.g. the /opti
    // surface) or a curated registry prompt via `systemPromptId` (e.g. the triage router, which the
    // completion path resolves + injects on every entry point) - so its persona isn't diluted.
    // RESOLVES the id rather than testing membership: an allowlisted id an admin has disabled (or a
    // lake bound to a since-delisted id) would otherwise suppress the identity here while the
    // completion path injects nothing, leaving the session with no system prompt at all.
    // Prepended ahead of any client-sent context. The quest runs in another process that reloads and
    // re-resolves the session, so this resolve is not threaded through; a mismatch only moves the identity.
    if (!(await sessionWillInjectAuthoredPrompt(session, { user: req.user, logger: req.logger }))) {
      const identityPrompts = await loadBaseIdentitySystemPromptMessages(req.logger);
      if (identityPrompts.length > 0) {
        invokeParams.extraContextMessages = [...identityPrompts, ...(invokeParams.extraContextMessages ?? [])];
      }
    }

    const chatCompletion = new ChatCompletionInvoke({
      ...getDefaultChatCompletionOptions(),
      queue: new SQSService(), // Create per-request to ensure fresh credentials
      tokenizer: getSharedTokenizer(req.logger),
      user: req.user,
      sessionId,
      logger: req.logger,
      invokeLambda: async params => {
        // Hand the quest to the always-on ChatCompletion (HTTP, 202 ACK).
        // Replaces the EventBridge -> Lambda path to eliminate cold starts.
        await dispatchQuest({ ...params, cheapLaneAdmission: cheapLane.queuedAdmission }, req.logger);
      },
    });

    // Unioned and placed after the spread, so a client value can only ADD denials; the key's own
    // scope gaps always win.
    const deniedTools = [...(isStringArray(requestedDenials) ? requestedDenials : []), ...apiKeyToolsDeniedFor(req)];

    const turnAuth = requestTurnAuth(req);
    const publicLakeScope = requestPublicLakeScope(Boolean(req.apiKeyInfo), undefined);
    const quest = await chatCompletion.invoke({
      contributedToolNames: premiumLlmToolNames,
      body: {
        ...invokeParams,
        sessionId,
        organizationId: effectiveOrgId,
        ...(deniedTools.length > 0 ? { deniedTools } : {}),
        // Platform connectors are switched on in the composer only; an API-key turn gets none.
        ...(req.apiKeyInfo ? { enabledPlatformMcpConnections: undefined } : {}),
      },
      userId: req.user.id,
      // The key (when one authenticated the turn) also attributes a lake write a tool drives.
      ...turnAuth,
      ...(publicLakeScope ? { publicLakeScope } : {}),
      apiKeyBillingOwnerType: req.apiKeyInfo?.billingOwnerType,
      oauthClientId: req.apiKeyInfo?.oauthExchangeClientId,
      adminRoleWithheld: adminRoleWithheldFor(req.apiKeyInfo),
      fileInputsAllowed,
      // The visit the question was asked in, so the turn's first_value names it. A key turn names none.
      visitId: turnAuth.authOrigin === 'session' ? readVisitId(req.headers.cookie) : undefined,
      ...requestOrigin(req),
    });

    if (!quest) throw new NotFoundError('Failed to create quest');
    await recordRequestFeatureAttempt(req, { feature: 'chat', operationId: quest.id, outcomeSource: 'quest' });

    // Pushed only once the quest exists, so a failed invoke() does not move the pointer.
    asyncPromises.push(userRepository.update({ id: req.user.id, lastNotebookId: sessionId }));
    await Promise.all(asyncPromises);

    // Redact server-owned systemPromptText AFTER it has been read above (the base-identity
    // gate) and after the engine has been invoked. Shallow copy - never mutate
    // the in-memory session, which is shared with engine reads.
    return res.json({ quest: chatMessageResponseSchema.parse(quest), session: redactSessionForClient(session) });
  });

export default handler;
