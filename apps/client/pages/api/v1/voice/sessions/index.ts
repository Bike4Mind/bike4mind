/**
 * POST /api/v1/voice/sessions - provision a real-time ElevenLabs voice call on the default voice
 * agent and reserve its credits up front (reconciled by ./[id]/end.ts). Also served at the legacy
 * `/api/voice/v2/sessions` (re-exported there), which the SPA calls. Auth mode, the `ai:generate`
 * scope and body validation come from `createVoiceSessionContract`.
 */
import {
  adminSettingsRepository,
  agentRepository,
  cacheRepository,
  fabFileRepository,
  projectRepository,
  sessionRepository,
  spendFreezeRepository,
} from '@bike4mind/database';
import {
  ChatModels,
  DAILY_FREE_LIMIT_REACHED_ERROR_CODE,
  CONVERSATIONAL_VOICE_MODEL_ID,
  createVoiceSessionContract,
  insufficientCreditsError,
  requestPublicLakeScope,
  type ChatModelName,
  type IAgent,
  type ISessionDocument,
  type ModelInfo,
  type VoiceClientBootstrap,
} from '@bike4mind/common';
import { getEffectiveLLMApiKeys } from '@bike4mind/auth/apiKeyService';
import { apiKeyRepository } from '@bike4mind/database/models/auth/ApiKeyModel';
import { buildApiKeyTable, getAvailableModels } from '@bike4mind/llm-adapters';
import { resolveSuccessorChain } from '@bike4mind/llm-adapters/resolveDeprecatedModel';
import { sessionService } from '@bike4mind/services';
import { fileInputsAllowedFor } from '@bike4mind/server-utils/files/fileScopes';
import { assertSpendNotFrozen } from '@bike4mind/services/creditService';
import { assertKeyMonthlySpendWithinCap } from '@bike4mind/services/billing/keyMonthlySpendCap';
import { keySpendMeterDb } from '@bike4mind/server-utils/billing/keySpendMeter';
import { resolveSelectedBillingOrgId } from '@bike4mind/server-utils/billing/resolveRequestPayer';
import {
  billedOrganizationIdForFreeze,
  spendFreezeSubjectForRequest,
} from '@bike4mind/server-utils/billing/spendFreezeSubject';
import { getSettingsMap, getSettingsValue } from '@bike4mind/utils';
import { getSettingsByNames } from '@bike4mind/utils/settings';
import { createElevenLabsConversationalTransport, type ElevenLabsClientBootstrap } from '@bike4mind/voice';
import { nextRouteForContract } from '@server/middlewares/defineNextRoute';
import { createModelAdmission } from '@bike4mind/server-utils/billing/meterPlatformCompletion';
import {
  BadRequestError,
  ConflictError,
  ForbiddenError,
  HTTPError,
  NotFoundError,
  TooManyRequestsError,
} from '@bike4mind/server-utils/utils/errors';
import { isValidObjectId } from '@bike4mind/server-utils/utils/objectId';
import { reserveVoiceHold, settlePriorVoiceHold } from '@bike4mind/server-utils/voice/settleVoiceHold';
import { admitFreeVoiceCall } from '@bike4mind/server-utils/voice/voiceDailyLimit';
import { VOICE_LIMIT_SETTINGS, resolveVoiceFreeLimits } from '@bike4mind/server-utils/voice/voiceFreeLimits';
import {
  checkFreeTierFeatureDailyLimit,
  dailyCapRefusal,
} from '@bike4mind/server-utils/billing/freeTierFeatureDailyLimit';
import { refuseFreeVoiceWhenPlanLow } from '@bike4mind/server-utils/voice/voicePlanUsage';
import { requestOrigin } from '@bike4mind/server-utils/generationJobs/requestOrigin';
import { signVoiceSessionToken } from '@server/voice/voiceSessionToken';
import { assertVoiceAgentCallLengthCapped } from '@server/voice/realtimeVoiceAgent';
import {
  MAX_CONCURRENT_VOICE_CALLS_PER_USER,
  admitVoiceCall,
  logVoiceProviderFailure,
  voiceProviderUnavailableError,
  voiceUserLimitError,
} from '@bike4mind/server-utils/voice/voiceCallCapacity';
import {
  MAX_SESSION_SECONDS,
  voiceSessionTokenExpiresAtMs,
  shouldReuseVoiceHold,
} from '@bike4mind/server-utils/voice/voiceSessionLimits';
import { resolveSessionOrigin } from '@server/managers/sessionOrigin';
import { requestTurnAuth } from '@bike4mind/server-utils/auth/turnAuth';
import { adminRoleWithheldFor } from '@bike4mind/server-utils/auth/apiKeyAdminScope';
import { assertAiAccessAllowed } from '@bike4mind/server-utils/auth/assertAiAccessAllowed';
import { admitRequestCompletion } from '@bike4mind/server-utils/utils/untrustedCompletionQuota';
import { newAccountSpendCapAdaptersWithAlert } from '@bike4mind/server-utils/billing/newAccountSpendCapWithAlert';
import { recordVoiceRefusal } from '@bike4mind/server-utils/billing/userLimitEvents';
import { Logger } from '@bike4mind/observability';

const logger = new Logger({ metadata: { service: 'voiceSessions' } });

const DEFAULT_MODEL = ChatModels.CLAUDE_4_6_SONNET as ChatModelName;
// Temporary remap: Claude Opus 4.7 isn't yet usable because the AWS Marketplace
// subscription for the Bedrock model isn't active. Falls back to 4.6 per-backend
// (Anthropic to Anthropic, Bedrock to Bedrock) so we don't silently switch
// providers under the user. Remove this map once the subscription lands; the
// canonical mapping point is b4m-core/llm-adapters/src/resolveDeprecatedModel.ts.
const VOICE_MODEL_REMAP: Partial<Record<ChatModelName, ChatModelName>> = {
  [ChatModels.CLAUDE_4_7_OPUS]: ChatModels.CLAUDE_4_6_OPUS,
  [ChatModels.CLAUDE_4_7_OPUS_BEDROCK]: ChatModels.CLAUDE_4_6_OPUS_BEDROCK,
  [ChatModels.CLAUDE_4_8_OPUS]: ChatModels.CLAUDE_4_6_OPUS,
  [ChatModels.CLAUDE_4_8_OPUS_BEDROCK]: ChatModels.CLAUDE_4_6_OPUS_BEDROCK,
};

function remapVoiceModel(modelId: ChatModelName): ChatModelName {
  const remapped = VOICE_MODEL_REMAP[modelId];
  if (remapped) {
    // CloudWatch-searchable signal so ops can quantify impact and confirm when
    // the workaround is safe to remove. Mirrors the [model-sunset] convention
    // used by resolveDeprecatedModelId.
    logger.warn('[voice-model-remap] marketplace subscription pending', { modelId, remapped });
    return remapped;
  }
  return modelId;
}

/** The models the call's turns pick from: the caller's keys, as ChatCompletionInvoke reads them for the LLM proxy. */
async function loadReasoningCatalog(userId: string): Promise<ModelInfo[]> {
  const keys = await getEffectiveLLMApiKeys(userId, {
    db: { apiKeys: apiKeyRepository, adminSettings: adminSettingsRepository },
    getSettingsByNames,
  });
  return getAvailableModels(buildApiKeyTable(keys));
}

const handler = nextRouteForContract(createVoiceSessionContract).post(async (req, res) => {
  assertAiAccessAllowed(req.user);
  const organizationId = billedOrganizationIdForFreeze(req.apiKeyInfo);
  // The provider calls the proxy without the browser's headers, so the selected account is settled here and signed
  // into the token. The call's own time bills personal credits whatever is selected.
  const selectedOrganizationId = await resolveSelectedBillingOrgId(req);
  const homeOrganizationId = req.user.organizationId ? String(req.user.organizationId) : null;
  const replyOrganizationId = selectedOrganizationId === undefined ? homeOrganizationId : selectedOrganizationId;
  // The proxy checks and bills the replies' org on every turn, so a frozen org must refuse here too.
  const freezeOrganizationId = organizationId ?? replyOrganizationId;
  // Before any gate that reads settings or the provider, and whether or not credits are enforced.
  await assertSpendNotFrozen(spendFreezeSubjectForRequest(req, freezeOrganizationId), {
    db: { spendFreezes: spendFreezeRepository },
  });
  await assertKeyMonthlySpendWithinCap(req.apiKeyInfo?.keyId, keySpendMeterDb);
  const { sessionId, reasoningModelId: bodyModelId, isReconnect } = req.validated;

  const settings = await getSettingsMap(
    { adminSettings: adminSettingsRepository },
    {
      names: ['voiceV2Enabled', 'enforceCredits', 'elevenLabsServerApiKey', ...VOICE_LIMIT_SETTINGS],
      skipCache: true,
    }
  );

  if (!getSettingsValue('voiceV2Enabled', settings)) {
    throw new ForbiddenError('Voice v2 is not enabled');
  }

  const enforceCredits = getSettingsValue('enforceCredits', settings);
  const freeLimits = resolveVoiceFreeLimits(settings);

  // Resolve the owned notebook before applying new-call limits. A reconnect reuses its reservation
  // and capacity slot, and the token must keep the original hold's deadline.
  let session: ISessionDocument | null = null;
  if (sessionId) {
    if (!isValidObjectId(sessionId)) throw new NotFoundError('Session not found');
    session = await sessionRepository.findByIdAndUserId(sessionId, req.user.id);
    if (!session) throw new NotFoundError('Session not found');
  }
  const reuseHold = shouldReuseVoiceHold(isReconnect, session, false);

  if (!reuseHold && enforceCredits && (req.user?.currentCredits ?? 0) <= 0) {
    await recordVoiceRefusal(req.user.id, 1, req.user?.currentCredits ?? 0);
    throw insufficientCreditsError('Out of Credits!');
  }

  if (!reuseHold) {
    const activeVoiceCount = await sessionRepository.countActiveVoiceSessionsByUserId(req.user.id);
    if (activeVoiceCount >= MAX_CONCURRENT_VOICE_CALLS_PER_USER) throw voiceUserLimitError();
  }

  // No slot: the call runs on the provider long after this request returns.
  await admitRequestCompletion(req, { holdSlot: false });

  const elevenLabsApiKey = getSettingsValue('elevenLabsServerApiKey', settings);
  if (!elevenLabsApiKey) {
    throw new HTTPError(503, 'ElevenLabs server API key must be configured in admin settings', {
      errorCode: 'provider_not_configured',
    });
  }

  // Always use the org-wide default voice agent. Users no longer pick a voice
  // agent individually - the admin designates one default (isDefaultVoiceAgent)
  // and every voice conversation routes through it. Per-user voice/prompt
  // overrides are layered on below via voiceOverrideId / voiceSystemPromptOverride.
  const voiceAgent: IAgent | null = await agentRepository.findDefaultVoiceAgent();
  if (!voiceAgent || voiceAgent.type !== 'voice' || !voiceAgent.elevenLabsAgentId) {
    throw new BadRequestError('No default voice agent configured. Ask an admin to set one in Voice Settings.');
  }
  const elevenLabsAgentId = voiceAgent.elevenLabsAgentId;

  const reasoningModelId = remapVoiceModel((bodyModelId ?? DEFAULT_MODEL) as ChatModelName);
  const catalog = await loadReasoningCatalog(req.user.id);
  const transportAdmission = await createModelAdmission(req.user!, catalog, false, {
    feature: 'voiceConversation',
    viaApiKey: Boolean(req.apiKeyInfo),
  });
  await transportAdmission.assert(CONVERSATIONAL_VOICE_MODEL_ID);
  // The reasoning model answers as a chat turn, which the proxy admits under the chat rule. A retired id is
  // checked as its successor, the model that answers; the catalog read above loads the current successors.
  const answeringModelId = resolveSuccessorChain(reasoningModelId);
  if (!catalog.some(model => model.id === answeringModelId)) {
    throw new BadRequestError(`Invalid model: "${reasoningModelId}" is not available`);
  }
  // Under the policy of the organization the replies bill, as on each turn. The transport is the
  // platform's choice, so it is not held to that policy.
  const reasoningAdmission = await createModelAdmission(req.user!, catalog, false, {
    feature: 'chat',
    viaApiKey: Boolean(req.apiKeyInfo),
    organizationId: replyOrganizationId,
  });
  await reasoningAdmission.assert(answeringModelId);

  // Before the notebook, the provider and the hold, so a refused call leaves nothing behind. A
  // reconnect keeps the slot its call already holds, and is never paused mid-call.
  if (!reuseHold) {
    await refuseFreeVoiceWhenPlanLow({ user: req.user, logger: req.logger, route: 'v2' });
    // Each turn is a chat completion billed to the replies' organization, whatever the key bills.
    const chatRefusal = await dailyCapRefusal(() =>
      checkFreeTierFeatureDailyLimit({
        user: req.user,
        feature: 'chat',
        billingOrganizationId: replyOrganizationId,
        req,
        logger: req.logger,
      })
    );
    if (chatRefusal) {
      throw new TooManyRequestsError(
        'Voice calls use your daily free-tier chat allowance, and it is used up. It resets at 00:00 UTC.',
        { errorCode: DAILY_FREE_LIMIT_REACHED_ERROR_CODE, retryAfter: chatRefusal.retryAfterSeconds }
      );
    }
  }
  const { slotId, release: releaseSlot } = reuseHold
    ? { slotId: null, release: async () => {} }
    : await admitVoiceCall({
        user: req.user,
        limits: freeLimits.calls,
        store: cacheRepository,
        logger: req.logger,
        route: 'v2',
      });
  // Lets the account's next start in; see admitFreeVoiceCall.
  let releaseStart = async () => {};
  // From here until the hold opens, any failure gives the slot back.
  try {
    // Only a reconnect that keeps its open hold skips this; any other start is a new call.
    if (!reuseHold) {
      ({ release: releaseStart } = await admitFreeVoiceCall({
        user: req.user,
        req,
        limitMinutes: freeLimits.dailyMinutes,
        enforceCredits: enforceCredits === true,
        store: cacheRepository,
        logger: req.logger,
        route: 'v2',
      }));
    }
    try {
      await assertVoiceAgentCallLengthCapped(elevenLabsApiKey, elevenLabsAgentId);
    } catch (error) {
      // An agent that lets a call outlast its hold would be billed by ElevenLabs past what we charge.
      logVoiceProviderFailure(req.logger, '[voice-v2/sessions] default voice agent cannot take calls', error);
      throw voiceProviderUnavailableError();
    }

    if (!session) {
      session = await sessionService.createSession(
        req.user,
        { name: `Voice \u2022 ${reasoningModelId}` },
        {
          db: {
            sessions: sessionRepository,
            projects: projectRepository,
            fabFiles: fabFileRepository,
            agents: agentRepository,
          },
          // Imported at CALL time - see the other call sites.
          // See resolveRetrievalLakeScopeForUser - request-free so the lake arm of the lake-tag
          // derivation runs here too, not only on the two session routes that have a `req`.
          resolveLakeAccess: async () =>
            (
              await import('@bike4mind/server-utils/dataLakes/resolveRetrievalLakeScope')
            ).resolveRetrievalLakeScopeForUser(req.user!),
        },
        { origin: resolveSessionOrigin(req) }
      );
    }

    if (!session) {
      await Promise.all([releaseSlot(), releaseStart()]);
      return res.status(500).json({ error: 'Failed to create or retrieve session' });
    }
    const resolvedSessionId = session.id;
    const priorHoldStartedAt = session.voiceSessionStartedAt ? new Date(session.voiceSessionStartedAt) : null;
    const holdStartedAt = reuseHold && priorHoldStartedAt ? priorHoldStartedAt : new Date();

    // Sign a session-bound token the proxy verifies on every turn. The browser
    // forwards it to ElevenLabs; the proxy trusts only these claims, never raw
    // request-body fields, so the proxy URL can't be used to impersonate a user.
    const publicLakeScope = requestPublicLakeScope(Boolean(req.apiKeyInfo), undefined);
    const sessionToken = signVoiceSessionToken(
      {
        userId: String(req.user.id),
        organizationId: homeOrganizationId ?? '',
        ...(selectedOrganizationId === undefined ? {} : { billingOrganizationId: selectedOrganizationId }),
        sessionId: String(resolvedSessionId),
        reasoningModelId,
        ...requestTurnAuth(req),
        ...(publicLakeScope ? { publicLakeScope } : {}),
        fileInputsAllowed: fileInputsAllowedFor(req),
        ...(req.apiKeyInfo?.billingOwnerType ? { apiKeyBillingOwnerType: req.apiKeyInfo.billingOwnerType } : {}),
        ...(adminRoleWithheldFor(req.apiKeyInfo) ? { adminRoleWithheld: true } : {}),
        voiceHoldStartedAt: holdStartedAt.toISOString(),
        ...requestOrigin(req),
      },
      // Expires with the hold's window, not a fresh window per token: ElevenLabs replays it on every
      // turn, and a reconnect onto the same hold must not extend the call the reserve covers.
      Math.ceil((voiceSessionTokenExpiresAtMs(holdStartedAt) - Date.now()) / 1000)
    );

    const transport = createElevenLabsConversationalTransport({
      apiKey: elevenLabsApiKey,
      agentId: elevenLabsAgentId,
    });

    const estimate = transport.estimateCost(MAX_SESSION_SECONDS);
    const reservedCredits = estimate.creditsToReserve;

    // A fresh call writes its hold over this session's, so an earlier call left open is settled first.
    if (!reuseHold) {
      await settlePriorVoiceHold(session);
    }

    if (enforceCredits && !reuseHold && (req.user?.currentCredits ?? 0) < reservedCredits) {
      await recordVoiceRefusal(req.user.id, reservedCredits, req.user?.currentCredits ?? 0);
      throw insufficientCreditsError(`Insufficient credits for voice session (requires ~${reservedCredits} credits)`);
    }

    let createResult;
    try {
      createResult = await transport.createSession({
        userId: req.user.id,
        organizationId: req.user.organizationId ?? '',
        sessionId: resolvedSessionId,
        reasoningModelId,
        tools: [],
        systemPrompt: '',
        sessionToken,
        ...(req.user.voiceOverrideId ? { voiceOverrideId: req.user.voiceOverrideId } : {}),
        ...(req.user.voiceSystemPromptOverride ? { systemPromptOverride: req.user.voiceSystemPromptOverride } : {}),
      });
    } catch (error) {
      logVoiceProviderFailure(req.logger, '[voice-v2/sessions] transport.createSession failed', error);
      throw voiceProviderUnavailableError();
    }

    // The transport interface types the bootstrap as `unknown`; this assignment pins the ElevenLabs
    // shape to the published response schema at compile time.
    const clientBootstrap: VoiceClientBootstrap = createResult.clientBootstrap as ElevenLabsClientBootstrap;

    // The reserve and the hold that records it commit together, after the provider call, so a
    // failure anywhere before this point has nothing to refund. A reconnect keeps the original hold
    // so end-reconciliation measures the full call duration, not just the post-reconnect segment.
    // Drops any realtime marker explicitly: a prior realtime hold with no reserve is never claimed, so
    // its marker would otherwise survive and this ElevenLabs hold would settle as realtime.
    if (!reuseHold) {
      const opened = await reserveVoiceHold({
        userId: req.user.id,
        sessionId: session.id,
        priorStartedAt: priorHoldStartedAt,
        apiKeyId: req.apiKeyInfo?.keyId,
        apiKeyBillingOwnerType: req.apiKeyInfo?.billingOwnerType,
        organizationId,
        spendFreezes: spendFreezeRepository,
        reservedCredits: enforceCredits ? reservedCredits : null,
        startedAt: holdStartedAt,
        realtime: false,
        callSlotId: slotId,
        unaffordable: () => {
          void recordVoiceRefusal(req.user.id, reservedCredits);
          return insufficientCreditsError(
            `Insufficient credits for voice session (requires ~${reservedCredits} credits)`
          );
        },
        newAccountSpendCap: newAccountSpendCapAdaptersWithAlert,
      });
      if (!opened) {
        throw new ConflictError('Another voice call on this session started at the same time; retry');
      }
    } else {
      // Settlement or another start may have replaced the hold while ElevenLabs prepared the URL.
      const currentSession = await sessionRepository.findByIdAndUserId(resolvedSessionId, req.user.id);
      if (
        !shouldReuseVoiceHold(true, currentSession, false) ||
        currentSession?.voiceSessionStartedAt?.getTime() !== holdStartedAt.getTime()
      ) {
        throw new ConflictError('This voice call is no longer open; retry');
      }
    }

    await releaseStart();
    return res.status(200).json({
      session: { id: session.id, name: session.name },
      reasoningModelId,
      clientBootstrap,
    });
  } catch (error) {
    await Promise.all([releaseSlot(), releaseStart()]);
    throw error;
  }
});

export default handler;
