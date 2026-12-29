import { createModelAdmission } from '@bike4mind/server-utils/billing/meterPlatformCompletion';
import {
  adminSettingsRepository,
  agentRepository,
  apiKeyRepository,
  sessionRepository,
  projectRepository,
  fabFileRepository,
  spendFreezeRepository,
  userRepository,
  questRepository,
} from '@bike4mind/database';
import {
  AiEvents,
  ApiKeyType,
  BadGatewayError,
  ConflictError,
  ISessionDocument,
  redactSessionForClient,
} from '@bike4mind/common';
import { apiKeyService, sessionService } from '@bike4mind/services';
import { assertSpendNotFrozen } from '@bike4mind/services/creditService';
import { assertKeyMonthlySpendWithinCap } from '@bike4mind/services/billing/keyMonthlySpendCap';
import { keySpendMeterDb } from '@bike4mind/server-utils/billing/keySpendMeter';
import {
  billedOrganizationIdForFreeze,
  spendFreezeSubjectForRequest,
} from '@bike4mind/server-utils/billing/spendFreezeSubject';
import {
  buildVoiceInstructions,
  ForbiddenError,
  formatVoiceHistory,
  getSettingsMap,
  getSettingsValue,
  usdToCredits,
} from '@bike4mind/utils';
import { logEvent } from '@bike4mind/server-utils/utils/analyticsLog';
import { baseApi } from '@server/middlewares/baseApi';
import { requestOrigin } from '@bike4mind/server-utils/generationJobs/requestOrigin';
import { reserveVoiceHold, settlePriorVoiceHold } from '@bike4mind/server-utils/voice/settleVoiceHold';
import { rememberVoiceCallOrigin } from '@bike4mind/server-utils/voice/voiceCallOrigin';
import {
  REALTIME_VOICE_RESERVE_USD,
  REALTIME_VOICE_HOLD_SECONDS,
  realtimeClientSecretTtlSeconds,
  shouldReuseVoiceHold,
} from '@bike4mind/server-utils/voice/voiceSessionLimits';
import { VOICE_SESSION_ERROR, VOICE_SESSION_UNAVAILABLE_MESSAGE } from '@client/shared/voiceSessionErrors';
import axios from 'axios';
import { z } from 'zod';
import { resolveSessionOrigin } from '@server/managers/sessionOrigin';
import { assertAiAccessAllowed } from '@bike4mind/server-utils/auth/assertAiAccessAllowed';
import { newAccountSpendCapAdaptersWithAlert } from '@bike4mind/server-utils/billing/newAccountSpendCapWithAlert';
import { recordVoiceRefusal } from '@bike4mind/server-utils/billing/userLimitEvents';

const CreateSessionBodySchema = z.object({
  sessionId: z.string().optional(),
  // Set by the client when re-establishing a dropped connection. Lets the handler
  // reuse the existing credit hold instead of reserving (and charging) a second time.
  isReconnect: z.boolean().optional(),
});

const RealtimeClientSecretSchema = z.object({
  value: z.string().min(1),
  expires_at: z.number().int().positive(),
});

// Marked expected so errorHandler logs it at warn: an error-level log reaches the LiveOps alert filter,
// and a missing or rejected OpenAI key is a handled third-party condition, not a server fault.
function voiceUnavailableError(extra?: Record<string, unknown>) {
  const error = new BadGatewayError(VOICE_SESSION_UNAVAILABLE_MESSAGE, {
    code: VOICE_SESSION_ERROR.unavailable,
    ...extra,
  });
  error.expected = true;
  return error;
}

const handler = baseApi().post(async (req, res) => {
  assertAiAccessAllowed(req.user);
  // Voice bills the user personally, so only an org-billed key's own org can be the frozen org.
  const organizationId = billedOrganizationIdForFreeze(req.apiKeyInfo);
  // Before any gate that reads settings or the provider, and whether or not credits are enforced.
  await assertSpendNotFrozen(spendFreezeSubjectForRequest(req, organizationId), {
    db: { spendFreezes: spendFreezeRepository },
  });
  await assertKeyMonthlySpendWithinCap(req.apiKeyInfo?.keyId, keySpendMeterDb);
  const { sessionId, isReconnect } = CreateSessionBodySchema.parse(req.body);

  const settings = await getSettingsMap(
    {
      adminSettings: adminSettingsRepository,
    },
    {
      names: [
        'enableVoiceSession',
        'voiceSessionAiVoice',
        'voiceSessionVadType',
        'voiceSessionVadEagerness',
        'voiceSessionTranscriptionModel',
        'enforceCredits',
      ],
      // Every key this handler reads must be named above: under skipCache an unlisted key comes
      // back absent and silently reverts to its coded default (e.g. whisper-1 for the model).
      skipCache: true,
    }
  );
  const enableVoiceSession = getSettingsValue('enableVoiceSession', settings);
  const adminVoiceSessionAiVoice = getSettingsValue('voiceSessionAiVoice', settings);

  // Use user's preferred voice if set, otherwise fall back to admin setting
  const voiceSessionAiVoice = req.user?.preferredVoice || adminVoiceSessionAiVoice;

  const voiceSessionTranscriptionModel = getSettingsValue('voiceSessionTranscriptionModel', settings, 'whisper-1');
  const vadType = getSettingsValue('voiceSessionVadType', settings, 'semantic_vad');
  const vadEagerness = getSettingsValue('voiceSessionVadEagerness', settings, 'medium');
  if (!enableVoiceSession) {
    throw new ForbiddenError('Voice session is not enabled');
  }

  // Block voice sessions when user has no credits and credit enforcement is enabled
  const enforceCredits = getSettingsValue('enforceCredits', settings);
  if (enforceCredits && (req.user?.currentCredits ?? 0) <= 0) {
    await recordVoiceRefusal(req.user.id, 1, req.user?.currentCredits ?? 0);
    throw new ForbiddenError('Out of Credits!');
  }

  // Enforce concurrent voice session limit
  const MAX_CONCURRENT_VOICE_SESSIONS = 2;
  const activeVoiceCount = await sessionRepository.countActiveVoiceSessionsByUserId(req.user.id);
  if (activeVoiceCount >= MAX_CONCURRENT_VOICE_SESSIONS) {
    throw new ForbiddenError(`Maximum ${MAX_CONCURRENT_VOICE_SESSIONS} concurrent voice sessions allowed`);
  }

  // Pre-reserve credits for max session duration (60 min x ~$0.77/hr audio)
  // Reservation prevents unbounded post-facto billing for long sessions.
  const reservedCredits = usdToCredits(REALTIME_VOICE_RESERVE_USD);

  const realtimeModel = 'gpt-realtime-1.5';
  await (
    await createModelAdmission(req.user!, undefined, false, {
      feature: 'voiceConversation',
      viaApiKey: Boolean(req.apiKeyInfo),
    })
  ).assert(realtimeModel);

  const openaiApiKey = await apiKeyService.getEffectiveApiKey(
    req.user?.id,
    { type: ApiKeyType.openai, nullIfMissing: true },
    { db: { apiKeys: apiKeyRepository, adminSettings: adminSettingsRepository } }
  );
  if (!openaiApiKey) {
    req.logger.warn('[Voice Session] No OpenAI API key configured');
    throw voiceUnavailableError();
  }

  let session: ISessionDocument | null = null;

  if (sessionId) {
    session = await sessionService.getSession(
      req.user.id,
      { id: sessionId },
      {
        db: {
          sessions: sessionRepository,
          users: userRepository,
        },
      }
    );
    // The credit hold lives on the session and is settled for, and refunded to, its owner
    // (server/websocket/voiceSessionEnded.ts, packages/server-utils/src/voice/settleVoiceHold.ts), so only the owner
    // may open one. Matches POST /api/v1/voice/sessions, which looks the session up by owner.
    if (session.userId !== req.user.id) {
      throw new ForbiddenError('Voice calls can only be started in your own notebooks');
    }
  } else {
    session = await sessionService.createSession(
      req.user,
      {
        name: 'New Voice Session',
      },
      {
        db: {
          sessions: sessionRepository,
          projects: projectRepository,
          fabFiles: fabFileRepository,
          agents: agentRepository,
        },
        // Imported at CALL time: the resolver's graph reaches the entitlement and Mongoose layers,
        // and it is only needed when files are actually attached.
        // Lets the lake-tag derivation see lake-membership files - an ownership/share reader cannot
        // follow the creator-identity widening an organization lake uses. Request-free variant: this
        // call site has a user but no request. See resolveRetrievalLakeScopeForUser.
        resolveLakeAccess: async () =>
          (
            await import('@bike4mind/server-utils/dataLakes/resolveRetrievalLakeScope')
          ).resolveRetrievalLakeScopeForUser(req.user!),
      },
      { origin: resolveSessionOrigin(req) }
    );
  }

  // A reconnect re-attaches to a session that still holds a live reservation from
  // the original connect. Reuse that hold: skip the second deduction and keep the
  // original voiceSessionStartedAt, so the single end-reconciliation covers the
  // whole call (including reconnect gaps, against MAX_SESSION_SECONDS). Without
  // this, every mobile reconnect would burn another full reserve that's never
  // refunded. Guarded by an explicit live hold so a stray flag can't skip a real charge.
  // Realtime: only a hold carrying the realtime marker.
  const reuseHold = shouldReuseVoiceHold(isReconnect, session, true);

  // The hold read before any credit moves; the new hold is written only over it (or over none).
  const priorHoldStartedAt = session?.voiceSessionStartedAt ? new Date(session.voiceSessionStartedAt) : null;
  // A fresh call writes its hold over this session's, so an earlier call left open is settled first.
  if (!reuseHold && session) {
    await settlePriorVoiceHold(session);
  }

  // Settlement may refund the prior reserve. Read the committed balance before minting a new key;
  // reserveVoiceHold checks it again atomically after the provider call.
  if (enforceCredits && !reuseHold) {
    const currentUser = await userRepository.findById(req.user.id);
    if ((currentUser?.currentCredits ?? 0) < reservedCredits) {
      await recordVoiceRefusal(req.user.id, reservedCredits, currentUser?.currentCredits ?? 0);
      throw new ForbiddenError(`Insufficient credits for voice session (requires ~${reservedCredits} credits)`);
    }
  }

  // Build voice instructions with conversation history context
  const brand = process.env.APP_NAME || '';
  const baseInstructions = `You are a helpful AI assistant engaged in a voice conversation.
Be conversational, friendly, and concise in your responses.
When the user asks about previous discussions, refer back to the conversation context naturally.
Keep responses brief and suitable for voice - avoid long lists or complex formatting.

You have access to an agent_request tool that connects to the full ${brand ? `${brand} AI system` : 'AI system'}.
Use it when the user asks you to:
- Search their files, documents, or knowledge base
- Generate or edit images
- Do deep research on a topic
- Create charts or diagrams
- Access connected services (GitHub, Jira, Confluence, etc.)
- Read, create, or edit files
- Publish or edit blog posts
- Use math or calculation tools
- Anything that requires data or tools beyond what you have directly

For casual conversation, questions, opinions, brainstorming, and general chat — respond directly.

IMPORTANT — Tool call behavior:
Before calling ANY tool (web_search, weather_info, current_datetime, agent_request), you MUST first speak a brief verbal acknowledgment to the user. Examples:
- "Sure, let me look that up for you."
- "Let me roll those dice!"
- "One moment, I'll check the weather."
- "Great question, let me search your files for that."
This verbal acknowledgment must be audio output BEFORE you invoke the function call.
Never silently call a tool — always speak first so the user knows you heard them.
When you get the tool result back, summarize it conversationally for voice.`;

  let instructions = baseInstructions;

  // If this is an existing session, fetch conversation history for context
  if (sessionId && session) {
    try {
      // Fetch exactly the number of items we'll use (10 recent messages)
      const historyItems = await questRepository.getMostRecentChatHistory(session.id, 10);

      if (historyItems && historyItems.length > 0) {
        // Reverse to get chronological order (getMostRecentChatHistory returns newest first)
        const chronologicalHistory = [...historyItems].reverse();

        const historyContext = formatVoiceHistory(chronologicalHistory, {
          maxChars: 3000,
          recentMessageCount: 10,
          maxCharsPerMessage: 300,
        });

        instructions = buildVoiceInstructions(baseInstructions, historyContext);
      }
    } catch (error) {
      req.logger.error('Failed to fetch history for context', { error });
      // Continue without history context - don't fail the session
    }
  }

  // The call's hold window: the reused hold's, or the one this request opens below.
  const holdStartedAt =
    reuseHold && session?.voiceSessionStartedAt ? new Date(session.voiceSessionStartedAt) : new Date();
  const requestBody = {
    expires_after: { anchor: 'created_at', seconds: realtimeClientSecretTtlSeconds(holdStartedAt) },
    session: {
      type: 'realtime',
      model: realtimeModel,
      output_modalities: ['audio'],
      instructions,
      audio: {
        input: {
          transcription: {
            model: voiceSessionTranscriptionModel,
          },
          turn_detection:
            vadType === 'semantic_vad'
              ? {
                  type: 'semantic_vad',
                  eagerness: vadEagerness,
                  create_response: true,
                  interrupt_response: true,
                }
              : {
                  type: 'server_vad',
                  threshold: 0.5,
                  prefix_padding_ms: 400,
                  silence_duration_ms: 1500,
                  create_response: true,
                },
        },
        output: {
          voice: voiceSessionAiVoice || undefined,
        },
      },
      tools: [
        {
          type: 'function',
          name: 'web_search',
          description:
            'Search the web for current information. Use this when you need up-to-date information or facts.',
          parameters: {
            type: 'object',
            properties: {
              query: {
                type: 'string',
                description: 'The search query',
              },
              num_results: {
                type: 'number',
                description: 'Number of results to return (default: 3)',
              },
            },
            required: ['query'],
          },
        },
        {
          type: 'function',
          name: 'web_fetch',
          description:
            'Fetch and read the full content of a specific URL. Use this when the user provides a direct URL link and wants you to read or summarize its content.',
          parameters: {
            type: 'object',
            properties: {
              url: {
                type: 'string',
                format: 'uri',
                description: 'The URL to fetch content from (must be http or https)',
              },
            },
            required: ['url'],
          },
        },
        {
          type: 'function',
          name: 'weather_info',
          description:
            'Get current weather information for a location using latitude and longitude coordinates. Use this when users ask about weather.',
          parameters: {
            type: 'object',
            properties: {
              lat: {
                type: 'number',
                description: 'Latitude of the location',
              },
              lon: {
                type: 'number',
                description: 'Longitude of the location',
              },
              units: {
                type: 'string',
                description: 'Temperature units: "imperial" (Fahrenheit) or "metric" (Celsius)',
                enum: ['imperial', 'metric'],
              },
            },
            required: ['lat', 'lon'],
          },
        },
        {
          type: 'function',
          name: 'current_datetime',
          description:
            'Get the current date and time. Use this when users ask about the current time, date, day of week, etc.',
          parameters: {
            type: 'object',
            properties: {},
          },
        },
        {
          type: 'function',
          name: 'agent_request',
          description:
            `Send a request to the full ${brand ? `${brand} AI system` : 'AI system'} for capabilities beyond basic conversation. ` +
            'Use this when the user asks you to: search their files or knowledge base, generate images, ' +
            'do deep research, create charts, access connected services (GitHub, Jira, etc.), ' +
            'read or edit files, publish blog posts, use math tools, or anything that requires ' +
            "tools and data you don't have direct access to. The system has 30+ tools, RAG " +
            "(retrieval augmented generation) over the user's uploaded documents, and integrations " +
            "with external services. Pass the user's request as-is in the message parameter.",
          parameters: {
            type: 'object',
            properties: {
              message: {
                type: 'string',
                description: "The user's request to process through the full AI system, in natural language",
              },
            },
            required: ['message'],
          },
        },
      ],
      tool_choice: 'auto',
      max_output_tokens: 4096,
    },
  };

  let result;
  try {
    result = await axios.post<unknown>('https://api.openai.com/v1/realtime/client_secrets', requestBody, {
      headers: {
        Authorization: `Bearer ${openaiApiKey}`,
        'Content-Type': 'application/json',
      },
    });
  } catch (error: unknown) {
    if (axios.isAxiosError(error)) {
      const responseData = error.response?.data;
      const status = error.response?.status;
      req.logger.warn('[Voice Session] OpenAI Realtime API error', { upstreamStatus: status, body: responseData });
      // Never relay OpenAI's status: a 401 from this route makes ApiContext tear down the login
      // session. A 502 never enters that path, so the user stays signed in.
      throw voiceUnavailableError({ upstreamStatus: status });
    }
    throw error;
  }

  const clientSecret = RealtimeClientSecretSchema.safeParse(result.data);
  if (!clientSecret.success) {
    req.logger.warn('[Voice Session] OpenAI returned an invalid client secret');
    throw voiceUnavailableError();
  }
  const expiresAtMs = clientSecret.data.expires_at * 1000;
  const holdExpiresAtMs = holdStartedAt.getTime() + REALTIME_VOICE_HOLD_SECONDS * 1000;
  // The provider starts the TTL after our request leaves; its returned deadline is authoritative.
  if (expiresAtMs <= Date.now() || (reuseHold && expiresAtMs > holdExpiresAtMs)) {
    req.logger.warn('[Voice Session] OpenAI client secret falls outside its voice hold window');
    throw voiceUnavailableError();
  }

  if (!session) {
    return res.status(500).json({ error: 'Failed to create or retrieve session' });
  }

  // The reserve and the hold that records it commit together, after the provider call, so a
  // failure anywhere before this point has nothing to refund. A reconnect keeps the original hold
  // so end-reconciliation measures the full call duration, not just the post-reconnect segment.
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
      startedAt: new Date(),
      // Billed per response against this hold (server/websocket/voiceSessionEnded.ts).
      realtime: true,
      unaffordable: () => {
        void recordVoiceRefusal(req.user.id, reservedCredits);
        return new ForbiddenError(`Insufficient credits for voice session (requires ~${reservedCredits} credits)`);
      },
      newAccountSpendCap: newAccountSpendCapAdaptersWithAlert,
    });
    if (!opened) {
      throw new ConflictError('Another voice call on this session started at the same time; retry');
    }
  }
  await rememberVoiceCallOrigin(session.id, requestOrigin(req), req.logger);

  await logEvent(
    {
      userId: req.user?.id,
      type: AiEvents.AI_VOICE_SESSION_STARTED,
      metadata: { sessionId: session.id, model: realtimeModel },
    },
    { ability: req.ability }
  );

  return res.json({
    session: redactSessionForClient(session),
    model: realtimeModel,
    voice: voiceSessionAiVoice || 'alloy',
    ephemeralKey: clientSecret.data.value,
  });
});

export default handler;
