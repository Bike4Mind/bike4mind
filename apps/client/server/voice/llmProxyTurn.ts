// Voice v2 LLM proxy turn - an OpenAI Chat Completions-compatible streaming handler.
import '@bike4mind/server-utils/lib/settings/registerContributedSettings';
import type { ServerResponse } from 'node:http';
import { DATA_LAKE_TOOL_NAMES, isTerminalCreditRefusal, NotFoundError, questGenerationJobs } from '@bike4mind/common';
import { adminSettingsRepository, questRepository, sessionRepository, userRepository } from '@bike4mind/database';
import {
  ChatCompletionFeature,
  ChatCompletionInvoke,
  ChatCompletionProcess,
  featureNames,
  type ToolDefinition,
} from '@bike4mind/services/llm';
import { getSettingsMap, getSettingsValue, type IQueueService } from '@bike4mind/utils';
import { stripToolOutputMarker } from '@bike4mind/utils/artifactParser';
import { sessionService } from '@bike4mind/services';
import { type Logger, describeErrorCause } from '@bike4mind/observability';
import {
  buildClientToolPassthrough,
  currentTurnUserMessage,
  diffAccumulated,
  extractSystemPrompt,
  openAiSseChunk,
  openAiSseDone,
  stripSpokenThinking,
  writeStaticCompletion,
  type CapturedToolCall,
  type OpenAIChatRequest,
} from '@bike4mind/voice';
import {
  getDefaultChatCompletionOptions,
  getSharedTokenizer,
} from '@bike4mind/server-utils/utils/chatCompletionDefaults';
import { ownerWithheldUsers, withholdAdminRole } from '@bike4mind/server-utils/auth/apiKeyAdminScope';
import { premiumLlmTools } from '@bike4mind/server-utils/premium-generated/premiumLlmTools.generated';
import { premiumLlmToolNames } from '@bike4mind/server-utils/premiumLlmToolNames';
import '@bike4mind/server-utils/navigation/registerContributedViews';
import { getCreateVideoJobDeps, getVideoJobDeps } from '@bike4mind/server-utils/generationJobs/wiring';
import { buildVideoToolConfig } from '@bike4mind/server-utils/videoGenerations/buildVideoToolConfig';
import { buildAudioToolJobs } from '@bike4mind/server-utils/generationJobs/audioJobWiring';
import { getVoiceVideoToolConfigResolver } from '@server/videoGenerations/voiceVideoToolConfig';
import { verifyVoiceSessionToken, type VoiceSessionContext } from '@server/voice/voiceSessionToken';
import { voiceSessionTokenExpiresAtMs } from '@bike4mind/server-utils/voice/voiceSessionLimits';
import { createTurnTimer, spokenUserTurns, type TurnStage } from '@server/voice/turnTimings';
import { questsHidingTurns, repeatedTurnIds, supersededTurnIds } from '@server/voice/supersededTurns';

// Built-in tools enabled for voice turns. Curated to ones that execute INLINE
// (no SQS/Lambda dispatch): web search, knowledge-base RAG, datetime,
// weather, and math. Deliberately excludes image generation, deep_research,
// jupyter/excel, and delegate_to_agent - those run out-of-process. `navigate_view`
// is auto-added by ChatCompletionProcess regardless. `video_generation` is added per
// turn (see runFullPipeline): it only enqueues a job, and the clip arrives later in the chat.
const VOICE_BUILTIN_TOOLS = [
  'web_search',
  'search_knowledge_base',
  'retrieve_knowledge_content',
  'current_datetime',
  'weather_info',
  'wolfram_alpha',
  'math_evaluate',
];

// No-op queue: satisfies the ChatCompletionProcess option type without ever
// dispatching to SQS. Voice turns run fully in-process; nothing should enqueue on this
// chat queue (a video job enqueues on its own generation queue, which this does not touch),
// and if some path tries, this swallows it instead of hitting the queue.
const noopQueue: IQueueService = {
  async sendMessage() {
    return undefined;
  },
};

// ElevenLabs ends the conversation ("custom_llm generation failed") when a reply carries no text.
const SILENT_TURN_REPLY = 'Are you still there?';

// How far back to look for an earlier copy of this turn: ElevenLabs re-sends a turn within seconds.
const DUPLICATE_LOOKBACK_MS = 60_000;

type RecentQuests = Awaited<ReturnType<typeof questRepository.findAllBySessionIdAndGreaterThanOrEqualToTimestamp>>;

/**
 * Whether a recent turn with the same words already started a video job. Any other repeat is answered:
 * ElevenLabs may keep the repeat and close the original before it speaks, and an empty reply to the
 * repeat then leaves the caller with no answer at all.
 *
 * A dropped connection marks the quest `stopped` but leaves any video job its tool call already created
 * (and billed) running, and a repeat gets a fresh quest, so the job's idempotency key never matches. The
 * video claim is taken before the job is created, so a repeat during the tool call still sees it. A
 * `done` turn does not count: a user may repeat the sentence to ask for another clip.
 */
function videoAlreadyStarted(recent: RecentQuests, message: string): boolean {
  return recent.some(
    q =>
      q.prompt === message &&
      (q.status === 'running' || q.status === 'stopped') &&
      (questGenerationJobs(q).some(job => job.kind === 'video') || (q.agentVideoClipsClaimed ?? 0) > 0)
  );
}

async function removeSupersededTurns(sessionCtx: VoiceSessionContext, questIds: string[], logger: Logger) {
  for (const messageId of questIds) {
    await sessionService
      .deleteSessionMessage(
        sessionCtx.userId,
        { sessionId: sessionCtx.sessionId, messageId },
        { db: { sessions: sessionRepository, chatHistories: questRepository } }
      )
      .catch((err: unknown) =>
        logger.warn({ err, messageId }, '[voice-v2/llm-proxy] failed to remove a superseded turn')
      );
  }
  logger.info({ sessionId: sessionCtx.sessionId, questIds }, '[voice-v2/llm-proxy] removed superseded turns');
}

/** Of these turns, the ones ElevenLabs has closed. */
async function stoppedTurnIds(questIds: string[]): Promise<string[]> {
  const stopped: string[] = [];
  for (const id of questIds) {
    const quest = await questRepository.findByIdWithStatus(id).catch(() => null);
    if (quest?.status === 'stopped') stopped.push(id);
  }
  return stopped;
}

/**
 * Run a single voice turn through the full B4M chat pipeline (RAG, tools, MCP,
 * mementos, credit accounting) and return the assistant's reply text.
 *
 * ChatCompletionProcess builds conversation context from the B4M session (the
 * voice_transcript quests persisted per turn), so we pass only the latest user
 * utterance as `message`. The process streams incrementally and mutates the
 * quest in place; we forward each streamed reply update via `onReplyStream` so
 * the proxy can emit SSE token deltas (keeping ElevenLabs under its
 * time-to-first-token timeout) and return the final reply once it resolves.
 */
async function runFullPipeline(
  sessionCtx: VoiceSessionContext,
  message: string,
  systemPrompt: string,
  logger: Logger,
  onReplyStream: (fullReplyText: string) => void,
  onQuestCreated: (questId: string) => void | Promise<void>,
  // ElevenLabs system tools (end_call, ...) the model may call; passed through to
  // the pipeline so it offers them to the model and we can echo the calls back.
  clientTools: Record<string, ToolDefinition>,
  onStage: (stage: TurnStage) => void,
  // Turns this one replaces: still in the chat while it runs, but no part of what the caller said.
  replacedTurnIds: string[]
): Promise<string> {
  const storedUser = await userRepository.findById(sessionCtx.userId);
  if (!storedUser) throw new Error(`Voice v2: user not found for id ${sessionCtx.userId}`);
  onStage('userLoaded');
  const user = sessionCtx.adminRoleWithheld ? withholdAdminRole(storedUser) : storedUser;

  const settings = await getSettingsMap(
    { adminSettings: adminSettingsRepository },
    { names: ['defaultEmbeddingModel'] }
  );
  const embeddingModel = getSettingsValue('defaultEmbeddingModel', settings);
  onStage('settingsLoaded');
  const organizationId = sessionCtx.organizationId || undefined;
  const videoToolConfigResolver = getVoiceVideoToolConfigResolver(sessionCtx, userId =>
    buildVideoToolConfig(userId, { availability: getVideoJobDeps(), createDeps: getCreateVideoJobDeps() })
  );

  const chatCompletionOptions = {
    ...getDefaultChatCompletionOptions(),
    // As chat.ts: audio_generation runs its job inline in this turn, so it stays in-process.
    audioToolJobs: buildAudioToolJobs(),
    queue: noopQueue,
    tokenizer: getSharedTokenizer(logger),
    user,
    sessionId: sessionCtx.sessionId,
    gpcSignalDetected: false,
    features: new Map<featureNames, ChatCompletionFeature>(),
    logger,
    // Forward streamed reply updates to the SSE writer in the handler.
    onReplyStream,
    onLlmMilestone: onStage,
    // No-op: we run process() inline in this request handler, so we deliberately
    // do NOT dispatch out-of-process (to the ChatCompletion service). invoke() requires
    // a callback (it throws if missing) but we want zero out-of-process work - the
    // whole completion happens synchronously here.
    invokeLambda: async () => {},
  };
  // A tool that re-reads the owner by id must see the same withheld role as `user`. Kept out of the
  // literal above so it still spreads getDefaultChatCompletionOptions() (see sessionSystemPromptWiring.repo.test.ts).
  if (sessionCtx.adminRoleWithheld) {
    chatCompletionOptions.db = {
      ...chatCompletionOptions.db,
      users: ownerWithheldUsers(sessionCtx.userId, chatCompletionOptions.db.users),
    };
  }
  if (replacedTurnIds.length > 0) {
    chatCompletionOptions.db = {
      ...chatCompletionOptions.db,
      quests: questsHidingTurns(chatCompletionOptions.db.quests, replacedTurnIds),
    };
  }

  const invokeBody = {
    sessionId: sessionCtx.sessionId,
    message,
    historyCount: 10,
    fabFileIds: [],
    messageFileIds: [],
    organizationId,
    // stream:true so the model emits tokens incrementally - ChatCompletionProcess
    // fires onReplyStream on each chunk, and the proxy relays SSE deltas.
    // No max_tokens: ChatCompletionProcess sizes it per model, so a reasoning model keeps room to answer.
    params: { model: sessionCtx.reasoningModelId, stream: true },
    promptMeta: { session: { id: sessionCtx.sessionId, userId: sessionCtx.userId, organizationId } },
    enableArtifacts: false,
    // Enable the inline built-in tools (web search, RAG, etc.) plus any ElevenLabs
    // client tools for this turn. Without the builtins the agent can't search the
    // web. Agents (subagent Lambda handoff) and Mementos (async
    // creation) stay off so the whole voice turn runs in-process - no separate
    // Lambda or SQS dispatch. The one exception is video_generation, which only enqueues a job.
    tools: [
      ...VOICE_BUILTIN_TOOLS,
      ...(videoToolConfigResolver ? ['video_generation'] : []),
      ...Object.keys(clientTools),
    ],
    // The save-intent gate would otherwise offer the data-lake tools past the list above.
    deniedTools: [...DATA_LAKE_TOOL_NAMES],
    enableMementos: false,
    enableAgents: false,
    // Speech streams from the raw reply, so a choices block would be read aloud; there are no buttons.
    skipReplyChoices: true,
    // Inject the voice agent's system prompt (ElevenLabs-rendered, incl. per-user
    // override) at the top of the context so it drives the response persona.
    ...(systemPrompt ? { extraContextMessages: [{ role: 'system' as const, content: systemPrompt }] } : {}),
  };

  const invokeService = new ChatCompletionInvoke(chatCompletionOptions);
  const quest = await invokeService.invoke({
    body: invokeBody,
    userId: sessionCtx.userId,
    authOrigin: sessionCtx.authOrigin,
    apiKeyId: sessionCtx.apiKeyId,
    fileInputsAllowed: sessionCtx.fileInputsAllowed,
    apiKeyBillingOwnerType: sessionCtx.apiKeyBillingOwnerType,
    ...(sessionCtx.publicLakeScope ? { publicLakeScope: sessionCtx.publicLakeScope } : {}),
    contributedToolNames: premiumLlmToolNames,
    inputMode: 'voice',
  });
  if (!quest) throw new Error('Voice v2: failed to create quest');
  // Surface the quest id so the handler can stop it if the client disconnects.
  await onQuestCreated(quest.id);
  onStage('questCreated');

  const processService = new ChatCompletionProcess(chatCompletionOptions);
  await processService.process({
    body: {
      ...invokeBody,
      ...(invokeService.autoNameDispatched ? { autoNameDispatched: true } : {}),
      questId: quest.id,
      userId: sessionCtx.userId,
      // From the verified token, never the request body. process() reads the tool context's auth
      // from this body only.
      authOrigin: sessionCtx.authOrigin,
      apiKeyId: sessionCtx.apiKeyId,
      fileInputsAllowed: sessionCtx.fileInputsAllowed,
      apiKeyBillingOwnerType: sessionCtx.apiKeyBillingOwnerType,
      ...(sessionCtx.publicLakeScope ? { publicLakeScope: sessionCtx.publicLakeScope } : {}),
      embeddingModel,
      queryComplexity: 'simple',
      dashboardParams: undefined,
      researchMode: undefined,
      imageConfig: undefined,
    },
    logger,
    prefetchedQuest: quest,
    prefetchedSession: invokeService.prefetchedSession,
    prefetchedOrganization: invokeService.prefetchedOrganization,
    // Offer ElevenLabs' client tools to the model alongside the built-ins. Their
    // executors only capture the call; ElevenLabs runs the real side effect.
    // Premium overlay tool implementations merge first so client tools win.
    externalTools: { ...premiumLlmTools, ...clientTools },
    contributedToolNames: premiumLlmToolNames,
    videoToolConfigResolver,
  });

  // process() mutates the quest in place. Use the last reply item (the visible
  // answer after any thinking reply) to match what onReplyStream forwarded.
  const reply = stripToolOutputMarker(quest.replies?.[quest.replies.length - 1] ?? quest.reply ?? '');
  // A settled budget error resolves without throwing and its reply never went through onReplyStream,
  // so speak it here rather than leave the caller in silence.
  if (processService.terminalError) onReplyStream(reply);
  return reply;
}

/** What the turn needs from its host: the Next API route or the ChatCompletion service. */
export interface VoiceLlmProxyTurnInput {
  body: unknown;
  res: VoiceTurnResponse;
  logger: Logger;
  requestId?: string;
}

/** The parts of a Node/Express/Next response a turn uses. */
export type VoiceTurnResponse = ServerResponse & {
  status: (code: number) => { json: (body: unknown) => unknown };
};

/**
 * One ElevenLabs Custom LLM turn: verifies the session token, gates on the credit hold, runs the
 * chat pipeline and streams the reply as OpenAI SSE deltas. Hosted by
 * pages/api/voice/v2/llm-proxy/chat/completions.ts and by the ChatCompletion service
 * (server/chatCompletion/external/voiceLlmProxyRoute.ts); the caller parses the body and
 * applies the network block.
 */
export async function handleVoiceLlmProxyTurn({ body: rawBody, res, logger, requestId }: VoiceLlmProxyTurnInput) {
  const timer = createTurnTimer();
  // Wall clock, so a turn can be lined up with the client's call latency marks.
  const arrivedAt = Date.now();
  const body = rawBody as OpenAIChatRequest & {
    elevenlabs_extra_body?: { b4m_session?: unknown };
  };

  // Every voice turn carries the signed session token minted by POST /sessions,
  // forwarded by the browser as `customLlmExtraBody.b4m_session`. We authenticate
  // the turn solely by verifying that token - its claims (userId, sessionId, ...)
  // are the trusted identity. The route is intentionally `auth: false` because
  // ElevenLabs can't present a B4M JWT in the Authorization header; the session
  // token is the auth instead. A missing/forged/expired token is rejected, so
  // reaching the proxy URL grants nothing without a valid token.
  const rawToken = body.elevenlabs_extra_body?.b4m_session;
  if (typeof rawToken !== 'string' || !rawToken) {
    logger.warn('[voice-v2/llm-proxy] missing b4m_session token');
    return res.status(401).json({ error: 'Missing b4m_session token' });
  }

  let sessionCtx: VoiceSessionContext;
  try {
    sessionCtx = verifyVoiceSessionToken(rawToken);
  } catch (err) {
    logger.warn({ err }, '[voice-v2/llm-proxy] invalid or expired b4m_session token');
    return res.status(401).json({ error: 'Invalid or expired b4m_session token' });
  }

  timer.mark('tokenVerified');

  const model = sessionCtx.reasoningModelId;

  // ElevenLabs calling the proxy with a valid token is server-to-server proof the call is live
  // (it also calls on user silence), so it marks the hold connected without trusting the browser.
  // The same write gates the turn: a token naming a hold that is no longer open (ended, swept, or
  // settled by a newer call) gets a 402 so ElevenLabs ends the call instead of talking for free.
  // A turn is also refused when the token names no hold, when the hold's window
  // (VOICE_SESSION_TOKEN_TTL_SECONDS from its start) has passed, or when the write fails: any of
  // them would otherwise serve turns the reserve does not cover.
  const holdStartedAt = sessionCtx.voiceHoldStartedAt ? new Date(sessionCtx.voiceHoldStartedAt) : null;
  const now = new Date();
  const holdOpen =
    holdStartedAt !== null &&
    now.getTime() <= voiceSessionTokenExpiresAtMs(holdStartedAt) &&
    (await sessionRepository.recordVoiceActivity(sessionCtx.sessionId, now, holdStartedAt).catch((err: unknown) => {
      logger.warn({ err }, '[voice-v2/llm-proxy] failed to record voice activity');
      return false;
    }));
  if (!holdOpen) {
    logger.info({ sessionId: sessionCtx.sessionId }, '[voice-v2/llm-proxy] voice hold is no longer open');
    return res.status(402).json({ error: 'Voice session has ended', request_id: requestId });
  }

  timer.mark('holdChecked');

  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  res.flushHeaders?.();

  // Early bail: no fresh user input this turn (silence / "..." marker). Speak a
  // static re-engagement line so the agent checks the user is still there -
  // no ChatCompletionProcess run, no quest created.
  const message = currentTurnUserMessage(body.messages);
  if (!message) {
    const lastRole = body.messages.at(-1)?.role;
    logger.info({ sessionId: sessionCtx.sessionId, lastRole }, '[voice-v2/llm-proxy] turn with no new user text');
    // A follow-up carrying a tool result has nothing to add: the reply that called the tool already spoke.
    writeStaticCompletion(res, model, lastRole === 'tool' ? '' : SILENT_TURN_REPLY);
    return;
  }
  // Never start a second billed video job for a repeated turn; say so instead.
  const recent = await questRepository.findAllBySessionIdAndGreaterThanOrEqualToTimestamp(
    sessionCtx.sessionId,
    new Date(Date.now() - DUPLICATE_LOOKBACK_MS)
  );
  const videoStarted = videoAlreadyStarted(recent, message);
  timer.mark('dedupChecked');
  if (videoStarted) {
    logger.info({ sessionId: sessionCtx.sessionId }, '[voice-v2/llm-proxy] duplicate turn - video already started');
    writeStaticCompletion(res, model, 'Your video is already being made and will show up in the chat.');
    return;
  }

  // Stop the replaced turns now so they stop spending tokens; they leave the chat once this turn ends,
  // by which time their own pipelines have wound down and cannot write them back.
  const superseded = supersededTurnIds(recent, message, body.messages);
  for (const id of superseded) void questRepository.markStopped(id).catch(() => {});
  // Earlier copies of this same turn are left running: which copy ElevenLabs keeps is unknown, and its
  // close stops the one it drops.
  const copies = repeatedTurnIds(recent, message, body.messages);

  const systemPrompt = extractSystemPrompt(body.messages);

  // Offer ElevenLabs' system tools (end_call, ...) to the model as real function
  // tools. The model decides using their own descriptions; calls it makes are
  // captured here and echoed back as native OpenAI tool_calls below. ElevenLabs
  // only sends these when configured on the agent, so this is empty otherwise.
  const collectedToolCalls: CapturedToolCall[] = [];
  const clientTools = buildClientToolPassthrough(body, call => collectedToolCalls.push(call));

  const chunkId = `chatcmpl-v2-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
  const created = Math.floor(Date.now() / 1000);

  // Relay streamed reply updates as OpenAI SSE token deltas. ChatCompletionProcess
  // hands us the full accumulated reply each tick; we strip any <think> reasoning
  // (never spoken), diff against what we've already written, and emit only the new
  // tail. Streaming the first tokens early keeps ElevenLabs under its
  // time-to-first-token timeout.
  let sent = '';
  const writeDelta = (fullReply: string) => {
    if (res.writableEnded) return;
    const visible = stripSpokenThinking(fullReply);
    const delta = diffAccumulated(sent, visible);
    if (delta) {
      timer.mark('firstText');
      res.write(openAiSseChunk({ id: chunkId, model, created, contentDelta: delta }));
    }
    // Advance the baseline to the longest text seen so we never re-emit
    // already-spoken content and a post-reasoning extension diffs cleanly.
    if (visible.length > sent.length) sent = visible;
  };

  // If ElevenLabs drops the connection mid-turn (user hangs up, barge-in, or its
  // time-to-first-token timer fires), stop the in-flight quest so the pipeline
  // doesn't keep running tools / burning tokens with no consumer. The pipeline's
  // cancellation watcher aborts the underlying request when the quest goes 'stopped'.
  let questId: string | null = null;
  let settled = false;
  let dropped = false;
  let outcome: 'ok' | 'aborted' | 'error' = 'ok';
  const stopDroppedTurn = (id: string) => {
    logger.warn(
      { sessionId: sessionCtx.sessionId, questId: id },
      '[voice-v2/llm-proxy] client disconnected - stopping turn'
    );
    return questRepository.markStopped(id).catch(() => {});
  };
  res.on('close', () => {
    if (settled) return;
    dropped = true;
    if (questId) void stopDroppedTurn(questId);
  });

  try {
    await runFullPipeline(
      sessionCtx,
      message,
      systemPrompt,
      logger,
      writeDelta,
      async id => {
        questId = id;
        // ElevenLabs hung up before the quest existed; stopped here, the pipeline ends before it calls the model.
        if (dropped) await stopDroppedTurn(id);
      },
      clientTools,
      timer.mark,
      [...superseded, ...copies]
    );
    if (!res.writableEnded) {
      // Call ElevenLabs system tools (e.g end_call)
      if (collectedToolCalls.length > 0) {
        logger.info(
          { sessionId: sessionCtx.sessionId, tools: collectedToolCalls.map(c => c.name) },
          '[voice-v2/llm-proxy] model invoked client tools'
        );
        res.write(
          openAiSseChunk({
            id: chunkId,
            model,
            created,
            toolCallDeltas: collectedToolCalls.map((call, index) => ({
              index,
              id: `${chunkId}-tc-${index}`,
              type: 'function',
              function: { name: call.name, arguments: call.arguments },
            })),
            finishReason: 'tool_calls',
          })
        );
      } else {
        res.write(openAiSseChunk({ id: chunkId, model, created, finishReason: 'stop' }));
      }
      res.write(openAiSseDone());
      res.end();
    }
  } catch (err) {
    const isAbort =
      err instanceof Error &&
      (err.name === 'AbortError' || err.message.includes('aborted') || err.message === 'Aborted');
    if (isAbort) {
      outcome = 'aborted';
      logger.debug({ err }, '[voice-v2/llm-proxy] request aborted (client disconnect)');
      if (!res.writableEnded) res.end();
      return;
    }
    // Flat strings next to `err`: the alert sink prints each field with `${value}`, which turned
    // the nested error object into `[object Object]`.
    // A credit refusal or a missing session is an expected outcome, not a pipeline fault; the spoken fallback below still runs.
    outcome = 'error';
    const failureFields = {
      err,
      errorName: err instanceof Error ? err.name : typeof err,
      errorMessage: err instanceof Error ? err.message : String(err),
      errorCause: describeErrorCause(err),
    };
    if (isTerminalCreditRefusal(err) || err instanceof NotFoundError) {
      logger.warn(failureFields, '[voice-v2/llm-proxy] full pipeline failed');
    } else {
      logger.error(failureFields, '[voice-v2/llm-proxy] full pipeline failed');
    }
    try {
      if (res.writableEnded) return;
      // Only speak the fallback if nothing was streamed yet - otherwise the agent
      // already started talking and we just close cleanly.
      if (!sent) {
        res.write(
          openAiSseChunk({
            id: chunkId,
            model,
            created,
            contentDelta: "Sorry, I couldn't process that request. Please try again.",
          })
        );
      }
      res.write(openAiSseChunk({ id: chunkId, model, created, finishReason: 'stop' }));
      res.write(openAiSseDone());
      res.end();
    } catch {
      // already closed
    }
  } finally {
    // The turn finished on its own - a subsequent connection 'close' is the normal
    // end of the stream, not a client abort, so the disconnect handler must no-op.
    settled = true;
    timer.mark('done');
    // A reply that finished as ElevenLabs hung up was saved as done over the stop, and a done turn is never replaced.
    if (dropped && questId) await questRepository.markStopped(questId).catch(() => {});
    const replaced = [...superseded, ...(await stoppedTurnIds(copies))];
    if (replaced.length > 0) {
      await removeSupersededTurns(sessionCtx, replaced, logger);
    }
    // Read after the reply has ended, so the lookup never holds up the caller.
    const usage = questId ? await readTurnUsage(questId) : undefined;
    // One line per turn: the source for per-stage p50/p95 in log queries.
    logger.info(
      {
        sessionId: sessionCtx.sessionId,
        questId,
        model,
        outcome,
        replyChars: sent.length,
        arrivedAt,
        userTurn: spokenUserTurns(body.messages),
        inputTokens: usage?.inputTokens,
        cacheReadInputTokens: usage?.cacheReadInputTokens,
        semaphoreWaitMs: usage?.semaphoreWaitMs,
        retries: usage?.retries,
        toolCalls: usage?.toolCalls,
        timings: timer.timings(),
      },
      '[voice-v2/llm-proxy] turn timings'
    );
  }
}

interface TurnUsage {
  inputTokens?: number;
  cacheReadInputTokens?: number;
  semaphoreWaitMs?: number;
  retries?: number;
  toolCalls?: number;
}

/** What the model was sent, and what besides the model itself sits between modelRequested and firstText. */
async function readTurnUsage(questId: string): Promise<TurnUsage | undefined> {
  try {
    const quest = await questRepository.findById(questId);
    if (!quest) return undefined;
    return {
      inputTokens: quest.promptMeta?.tokenUsage?.inputTokens,
      cacheReadInputTokens: quest.promptMeta?.tokenUsage?.cacheReadInputTokens,
      semaphoreWaitMs: quest.turnTiming?.semaphoreWaitMs,
      retries: quest.turnTiming?.retries.length,
      toolCalls: quest.promptMeta?.functionCalls?.length,
    };
  } catch {
    return undefined;
  }
}
