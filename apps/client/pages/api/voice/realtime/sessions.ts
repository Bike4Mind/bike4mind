/**
 * POST /api/voice/realtime/sessions - start a realtime voice call: the browser talks straight to
 * the ElevenLabs agent named in the voiceRealtimeAgentId setting, speech to speech, with nothing
 * of ours in the audio path. This route only gates the call, reserves its credits and mints the
 * token the browser connects with. Not a published endpoint.
 *
 * The call bills like a Voice v2 call, from ElevenLabs' record of the conversation whose id the
 * token response carries (settleVoiceHold.ts). The hold opened here is marked live by
 * ../v2/sessions/[id]/activity.ts and settled by ../../v1/voice/sessions/[id]/end.ts or the
 * stale hold sweep. The gates below mirror ../../v1/voice/sessions/index.ts and must stay in
 * step with it.
 */
import { adminSettingsRepository } from '@bike4mind/database/models/infra/ops/AdminSettingsModel';
import { agentRepository } from '@bike4mind/database/models/ai/AgentModel';
import { fabFileRepository } from '@bike4mind/database/models/content/FabFileModel';
import { projectRepository } from '@bike4mind/database/models/content/ProjectModel';
import { sessionRepository } from '@bike4mind/database/models/auth/SessionModel';
import { spendFreezeRepository } from '@bike4mind/database/models/billing/SpendFreezeModel';
import { cacheRepository } from '@bike4mind/database/models/infra/ops/CacheModel';
import { CONVERSATIONAL_VOICE_MODEL_ID, insufficientCreditsError } from '@bike4mind/common';
import { assertSpendNotFrozen } from '@bike4mind/services/creditService';
import {
  billedOrganizationIdForFreeze,
  spendFreezeSubjectForRequest,
} from '@bike4mind/server-utils/billing/spendFreezeSubject';
import { getSettingsMap, getSettingsValue } from '@bike4mind/utils/settings';
import { estimateElevenLabsConversationalCost } from '@bike4mind/voice';
import { baseApi } from '@server/middlewares/baseApi';
import { createModelAdmission } from '@bike4mind/server-utils/billing/modelAdmission';
import {
  BadRequestError,
  ConflictError,
  ForbiddenError,
  HTTPError,
  NotFoundError,
} from '@bike4mind/server-utils/utils/errors';
import { isValidObjectId } from '@bike4mind/server-utils/utils/objectId';
import { reserveVoiceHold, settlePriorVoiceHold } from '@bike4mind/server-utils/voice/settleVoiceHold';
import { admitFreeVoiceCall } from '@bike4mind/server-utils/voice/voiceDailyLimit';
import { refuseFreeVoiceWhenPlanLow } from '@bike4mind/server-utils/voice/voicePlanUsage';
import {
  MAX_CONCURRENT_VOICE_CALLS_PER_USER,
  admitVoiceCall,
  logVoiceProviderFailure,
  voiceProviderUnavailableError,
  voiceUserLimitError,
} from '@bike4mind/server-utils/voice/voiceCallCapacity';
import {
  AGENT_CALL_MINIMUM_SECONDS,
  MAX_SESSION_SECONDS,
  VOICE_CONNECT_GRACE_SECONDS,
  creditsForElapsed,
} from '@bike4mind/server-utils/voice/voiceSessionLimits';
import { resolveSessionOrigin } from '@server/managers/sessionOrigin';
import { assertAiAccessAllowed } from '@bike4mind/server-utils/auth/assertAiAccessAllowed';
import { admitRequestCompletion } from '@bike4mind/server-utils/utils/untrustedCompletionQuota';
import { newAccountSpendCapAdaptersWithAlert } from '@bike4mind/server-utils/billing/newAccountSpendCapWithAlert';
import { recordVoiceRefusal } from '@bike4mind/server-utils/billing/userLimitEvents';
import {
  assertRealtimeAgentReady,
  mintRealtimeConversationToken,
  RealtimeAgentNotReadyError,
} from '@server/voice/realtimeVoiceAgent';
import type { RealtimeAgentInfo, RealtimeConversationToken } from '@server/voice/realtimeVoiceAgent';
import { Request } from 'express';
import { z } from 'zod';

const bodySchema = z.object({ sessionId: z.string().optional() });

const notConfiguredError = () =>
  new HTTPError(503, 'Realtime voice is not configured. Ask an admin to check Voice settings.', {
    errorCode: 'provider_not_configured',
  });

const holdUnaffordableError = (reservedCredits: number) =>
  insufficientCreditsError(`Insufficient credits for voice session (requires ~${reservedCredits} credits)`);

const handler = baseApi({ auth: 'jwtOnly' }).post<Request>(async (req, res) => {
  const user = req.user!;
  assertAiAccessAllowed(user);
  const organizationId = billedOrganizationIdForFreeze(req.apiKeyInfo);
  const freezeOrganizationId = organizationId ?? (user.organizationId ? String(user.organizationId) : null);
  await assertSpendNotFrozen(spendFreezeSubjectForRequest(req, freezeOrganizationId), {
    db: { spendFreezes: spendFreezeRepository },
  });

  const parsed = bodySchema.safeParse(req.body ?? {});
  if (!parsed.success) throw new BadRequestError('Invalid request body');
  const { sessionId } = parsed.data;

  const settings = await getSettingsMap(
    { adminSettings: adminSettingsRepository },
    {
      names: [
        'voiceRealtimeEnabled',
        'voiceRealtimeAgentId',
        'enforceCredits',
        'elevenLabsServerApiKey',
        'voicePlatformMaxConcurrentCalls',
        'voicePaidReservedCalls',
        'freeTierDailyVoiceMinutes',
      ],
      skipCache: true,
    }
  );
  if (!getSettingsValue('voiceRealtimeEnabled', settings)) {
    throw new ForbiddenError('Realtime voice is not enabled');
  }

  const enforceCredits = getSettingsValue('enforceCredits', settings);
  if (enforceCredits && (user.currentCredits ?? 0) <= 0) {
    await recordVoiceRefusal(user.id, 1, user.currentCredits ?? 0);
    throw insufficientCreditsError('Out of Credits!');
  }

  const activeVoiceCount = await sessionRepository.countActiveVoiceSessionsByUserId(user.id);
  if (activeVoiceCount >= MAX_CONCURRENT_VOICE_CALLS_PER_USER) throw voiceUserLimitError();
  await refuseFreeVoiceWhenPlanLow({ user, logger: req.logger, route: 'realtime' });

  // No slot: the call runs on the provider long after this request returns.
  await admitRequestCompletion(req, { holdSlot: false });

  const apiKey = getSettingsValue('elevenLabsServerApiKey', settings);
  const agentId = getSettingsValue('voiceRealtimeAgentId', settings);
  if (!apiKey || !agentId) throw notConfiguredError();

  const admission = await createModelAdmission(user, undefined, false, {
    feature: 'voiceConversation',
    viaApiKey: Boolean(req.apiKeyInfo),
  });
  await admission.assert(CONVERSATIONAL_VOICE_MODEL_ID);

  let session = null;
  if (sessionId) {
    if (!isValidObjectId(sessionId)) throw new NotFoundError('Session not found');
    session = await sessionRepository.findByIdAndUserId(sessionId, user.id);
    if (!session) throw new NotFoundError('Session not found');
  }

  const reservedCredits = estimateElevenLabsConversationalCost(MAX_SESSION_SECONDS).creditsToReserve;
  // Read before any credit moves; the new hold is written only over this one (or over none).
  const priorHoldStartedAt = session?.voiceSessionStartedAt ? new Date(session.voiceSessionStartedAt) : null;

  if (enforceCredits && (user.currentCredits ?? 0) < reservedCredits) {
    await recordVoiceRefusal(user.id, reservedCredits, user.currentCredits ?? 0);
    throw holdUnaffordableError(reservedCredits);
  }

  // Before the provider: a refused call has made no provider call and holds no credits.
  const { slotId, release: releaseSlot } = await admitVoiceCall({
    user,
    limits: {
      // The schema prefaults both to their defaults; `?? 0` only narrows the type.
      maxConcurrentCalls: getSettingsValue('voicePlatformMaxConcurrentCalls', settings) ?? 0,
      paidReservedCalls: getSettingsValue('voicePaidReservedCalls', settings) ?? 0,
    },
    store: cacheRepository,
    logger: req.logger,
    route: 'realtime',
  });
  // Lets the account's next start in; see admitFreeVoiceCall.
  let releaseStart = async () => {};
  // From here until the hold opens, any failure gives the slot back.
  try {
    ({ release: releaseStart } = await admitFreeVoiceCall({
      user,
      req,
      limitMinutes: getSettingsValue('freeTierDailyVoiceMinutes', settings) ?? 0,
      enforceCredits: enforceCredits === true,
      store: cacheRepository,
      logger: req.logger,
      route: 'realtime',
    }));
    // A refused start leaves the prior call alone. An admitted replacement settles it first.
    if (session) await settlePriorVoiceHold(session);

    let minted: RealtimeConversationToken;
    let agentInfo: RealtimeAgentInfo;
    try {
      [minted, agentInfo] = await Promise.all([
        mintRealtimeConversationToken(apiKey, agentId),
        assertRealtimeAgentReady(apiKey, agentId),
      ]);
    } catch (error) {
      logVoiceProviderFailure(req.logger, '[voice-realtime/sessions] provider call failed', error);
      if (error instanceof RealtimeAgentNotReadyError) throw notConfiguredError();
      throw voiceProviderUnavailableError();
    }

    // The credit hold lives on a notebook, so a call started outside one gets its own. Made only
    // now, so a refused call leaves no empty notebook behind.
    if (!session) {
      // Loaded only on this branch: most calls start in a notebook.
      const { createSession } = await import('@bike4mind/services/sessionService/create');
      session = await createSession(
        user,
        { name: 'Voice call' },
        {
          db: {
            sessions: sessionRepository,
            projects: projectRepository,
            fabFiles: fabFileRepository,
            agents: agentRepository,
          },
          resolveLakeAccess: async () =>
            (
              await import('@bike4mind/server-utils/dataLakes/resolveRetrievalLakeScope')
            ).resolveRetrievalLakeScopeForUser(user),
        },
        { origin: resolveSessionOrigin(req) }
      );
    }
    if (!session) throw new HTTPError(500, 'Failed to create or retrieve session');

    // After the provider calls, so a failure before this point has nothing to refund.
    const opened = await reserveVoiceHold({
      userId: user.id,
      sessionId: session.id,
      priorStartedAt: priorHoldStartedAt,
      apiKeyId: req.apiKeyInfo?.keyId,
      apiKeyBillingOwnerType: req.apiKeyInfo?.billingOwnerType,
      organizationId,
      spendFreezes: spendFreezeRepository,
      reservedCredits: enforceCredits ? reservedCredits : null,
      startedAt: new Date(),
      callSlotId: slotId,
      // `realtime` there means the per-response billing of the OpenAI transport; this call bills connected time.
      realtime: false,
      // Not connected yet: the browser still has to get the microphone and finish the provider
      // handshake. Billing starts at its connect beat (RealtimeVoice/callHold.ts), or at the end of
      // the grace if that comes first.
      connectGraceSeconds: VOICE_CONNECT_GRACE_SECONDS,
      // From the token response, never from the browser: settlement bills ElevenLabs' record of it.
      ...(minted.conversationId ? { providerConversationId: minted.conversationId } : {}),
      minimumCredits: enforceCredits ? creditsForElapsed(reservedCredits, AGENT_CALL_MINIMUM_SECONDS) : null,
      unaffordable: () => {
        void recordVoiceRefusal(user.id, reservedCredits);
        return holdUnaffordableError(reservedCredits);
      },
      newAccountSpendCap: newAccountSpendCapAdaptersWithAlert,
    });
    if (!opened) {
      throw new ConflictError('Another voice call on this session started at the same time; retry');
    }

    await releaseStart();
    req.logger.info('[voice-realtime/sessions] provisioned', { sessionId: session.id, isNewSession: !sessionId });

    return res.status(200).json({
      sessionId: session.id,
      isNewSession: !sessionId,
      conversationToken: minted.token,
      voiceOverride: agentInfo.voiceOverride,
      liveVoiceLabels: agentInfo.liveVoiceLabels,
    });
  } catch (error) {
    await Promise.all([releaseSlot(), releaseStart()]);
    throw error;
  }
});

export default handler;
