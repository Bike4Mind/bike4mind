import { IShareableDocument, IShareableStaticMethods, ISpaceShare, IUserShare } from './ShareableDocumentTypes';
import { IBaseRepository, IMongoDocument } from '.';
import { IFabFileDocument } from './FabFileTypes';
import { IToolDocument } from './ToolTypes';
import { PromptMeta } from './PromptMetaTypes';
import type { SessionRetentionMode } from '../../sessionRetention';
import { SearchOptions } from '../../search';
import { ChatModelName } from '../../models';
import { MessageContentObject } from './MessageTypes';
import type { IUserDocument } from './UserTypes';
import type { DataLakeGroundingMode } from '../../constants/dataLakes';
import type { PersistedSessionSummaryTrigger } from '../../constants/sessionSummary';
import type { ApiErrorCode } from '../../apiErrorCodes';
import type { GenerationJobRef } from './GenerationJobTypes';
import type { IQuestCallback } from '../../schemas/generationCallback';
import type { ResearchModeParameters } from '../../schemas/llm';
import type { SuggestedChoices } from '../../utils/replyChoices';

/**
 * How long a pending action stays answerable (ms). Shared by the web and public-API resolver, the brief
 * composer and the brief serializer so the three agree on when an approval has lapsed.
 */
export const PENDING_ACTION_TTL_MS = 15 * 60 * 1000;

export const PENDING_ACTION_OUTCOMES = ['approved', 'denied', 'lapsed'] as const;
export type PendingActionResolutionOutcome = (typeof PENDING_ACTION_OUTCOMES)[number];

/** The last pending action taken off a quest, kept so a brief can report what became of it. */
export interface IPendingActionResolution {
  ts: number;
  outcome: PendingActionResolutionOutcome;
  at: Date;
}

/** Pending action for Slack/Web button-based confirmation flow */
export interface IPendingAction {
  tool: string;
  params: Record<string, unknown>;
  /** Unix timestamp in milliseconds for 15-min expiration check */
  ts: number;
  /** Set when `tool` is a custom connector tool: names the connection the confirm call runs against. */
  customConnector?: CustomConnectorPendingRef;
}

/**
 * Built-in blog tools whose pending action the confirm route runs (runBlogPendingAction in
 * @bike4mind/services/llm). Shared by the route and the chat card.
 */
export const BLOG_CONFIRMABLE_TOOLS: ReadonlySet<string> = new Set(['blog_publish', 'blog_edit']);

export interface CustomConnectorPendingRef {
  connectionId: string;
  slug: string;
  displayName: string;
  urlHost: string;
}

/**
 * Generalized UI side-effect protocol.
 * Tools return a __uiSideEffect sentinel in their result; ChatCompletionProcess
 * extracts it, persists it on the quest, and the client dispatches it.
 * Discriminated union - add new variants here as needed.
 */

/** A job-shop scheduling problem - the bare payload a formulate/edit tool populates. */
export type SchedulingProblemPayload = {
  name: string;
  description?: string;
  jobs: Array<{
    id: number;
    name: string;
    operations: Array<{ jobId: number; machineId: number; duration: number }>;
  }>;
  machines: Array<{ id: number; name: string }>;
};

/**
 * Optional solver-run outputs a solve tool can carry alongside a populated problem so the
 * client can surface the run without re-solving. `results`/`result` are opaque here (the
 * full set and/or a single winner; their shape is validated by the tool that emits them),
 * `errors` are per-solver failure messages, and `solvedAt` is an ISO solve timestamp.
 */
export type PopulatedSolveOutputs = {
  results?: unknown[];
  result?: unknown;
  errors?: string[];
  solvedAt?: string;
};

export type UiSideEffect =
  | {
      // A BARE scheduling problem populated by a formulate/edit tool. A solve tool's problem +
      // race rides `populateScheduleRace` (below), NOT this type, so this payload is never a
      // wrapper — a client bundle that predates the race feature reads it as the bare problem
      // and stays correct.
      type: 'populateProblem';
      payload: SchedulingProblemPayload;
    }
  | {
      // A solve tool's scheduling problem WRAPPED with its solver-run outputs. Deliberately a
      // distinct type from populateProblem: routing a wrapper through populateProblem would let
      // an older client persist the wrapper as the active brief. A client that predates this
      // type ignores it (its handler has no case) instead of mis-applying it.
      type: 'populateScheduleRace';
      payload: { problem: SchedulingProblemPayload } & PopulatedSolveOutputs;
    }
  | {
      // The unified families carry their familyId alongside the family-specific problem
      // shape, optionally wrapped with solve outputs. `problem` is validated server-side
      // before serialization.
      type: 'populateFamilyProblem';
      payload: { familyId: string; problem: unknown } & PopulatedSolveOutputs;
    };

export type SessionProps = {
  sessionName: string;
  dateStarted: string;
  user: string;
};

/**
 * Machine-readable error classifiers for `type: 'error'` quests. Set server-side
 * so the client can branch to a targeted error UI (see `IChatHistoryItem.errorCode`).
 * These are the billing classifiers a thrown error resolves to; the published
 * quest schemas derive from QUEST_OUTCOME_ERROR_CODES below, which adds the one
 * non-billing code.
 *
 * SSE-frame scoped, and a NARROWING of the platform-wide `API_ERROR_CODES`: a
 * thrown quest error is classified for billing reasons, never for the
 * provider-configuration reasons the HTTP surface reports. The `satisfies` is what keeps it a narrowing rather
 * than a second vocabulary - a code added here that is not in `API_ERROR_CODES`
 * fails the build. `run_budget_exhausted` lands on an image generation quest whose `run` budget
 * could not cover the render's credit hold (ImageGeneration.process). `admin_ai_budget_exhausted` lands on a
 * platform-paid admin assistant turn refused by the admin AI budget (chatPayer.ts).
 */
export const QUEST_ERROR_CODES = [
  'insufficient_credits',
  'spend_cap_exceeded',
  'spend_frozen',
  'free_quest_limit_reached',
  'run_budget_exhausted',
  'admin_ai_budget_exhausted',
] as const satisfies readonly ApiErrorCode[];
export type QuestErrorCode = (typeof QUEST_ERROR_CODES)[number];

/**
 * Every classifier a stored quest's `errorCode` can hold: the billing codes above plus
 * `content_blocked`, set when prompt moderation refuses the turn. A separate tuple because
 * getQuestErrorCode and resolveQuestErrorCode read QUEST_ERROR_CODES off thrown errors to pick
 * the billing branches, which a moderation refusal must never take.
 */
export const QUEST_OUTCOME_ERROR_CODES = [
  ...QUEST_ERROR_CODES,
  'content_blocked',
] as const satisfies readonly ApiErrorCode[];
export type QuestOutcomeErrorCode = (typeof QUEST_OUTCOME_ERROR_CODES)[number];

/**
 * Single source of truth for `IChatHistoryItem.type` / quest `type`. Restated by hand in
 * `schemas/actions.ts`, `schemas/chat.ts`, and `notebookExportService/types.ts` before this
 * const existed, which is exactly how `voice_transcript` went missing from the export contract
 * once already - derive from this tuple instead of retyping the union.
 */
export const CHAT_HISTORY_ITEM_TYPES = ['message', 'oob', 'error', 'system', 'voice_transcript'] as const;
export type ChatHistoryItemType = (typeof CHAT_HISTORY_ITEM_TYPES)[number];

/**
 * Requested-vs-delivered counts for one turn's attachments. `IChatHistoryItem.attachmentNotices`
 * explains the failures; this is the affirmative half, and it is the only thing that separates
 * "nothing was attached" from "everything attached was refused" - a distinction
 * `promptMeta.context.tokensBySource.fabFiles` cannot make, because it aggregates session,
 * message and system files into one count alongside the turn's own attachments.
 */
export interface IAttachmentDelivery {
  /**
   * Ids the turn tried to inline, after dedup - NOT just what the caller attached. The chat door
   * counts session and message fab files plus the user's enabled and the admin's global system
   * files plus the inline knowledge subset; the agent door counts message and session fab files
   * plus every session knowledge id, and no system files. So `requested` is a denominator for
   * "what this turn tried to put in the prompt", and the two doors do not compute it the same way.
   * `droppedIds` is what answers "did MY file arrive" exactly, and is per-id exact on both.
   */
  requested: number;
  /** Of `requested`, how many placed any content into the prompt. */
  delivered: number;
  /** Of `delivered`, how many placed their ENTIRE content - the rest are excerpts or head slices. */
  fullyDelivered: number;
  /** `requested - delivered`. Every one of these also has a line in `attachmentNotices`. */
  dropped: number;
  /** The undelivered ids, so a caller can react without parsing the notice prose. */
  droppedIds: string[];
}

/**
 * Why a turn's LLM call was retried. Timeouts we raise ourselves are classified ahead of
 * overload so they never read as a provider fault (older backends worded them "may be
 * overloaded"). Must stay in sync with classifyTurnRetryReason in @bike4mind/services.
 */
export const TURN_RETRY_REASONS = [
  'stream_idle_timeout',
  'stream_truncated',
  'request_timeout',
  'rate_limit',
  'overloaded',
  'server_error',
  'transport',
  'tool_pairing',
  'other',
] as const;
export type TurnRetryReason = (typeof TURN_RETRY_REASONS)[number];

/**
 * Cap on the retries persisted per turn. A pathological turn stops growing the quest record
 * here, so a full list means "at least this many" - the UI renders it as "50+".
 */
export const MAX_RECORDED_TURN_RETRIES = 50;

/** One retry of the LLM call, recorded at the moment the retry was scheduled. */
export interface ITurnRetry {
  reason: TurnRetryReason;
  /** HTTP status of the failed attempt, when the error carried one. */
  status?: number;
  /** The provider's Retry-After, in ms. */
  retryAfterMs?: number;
  /** The provider's request id for the failed attempt - what a provider support ticket needs. */
  requestId?: string;
  /** Backoff before the next attempt, in ms. */
  delayMs: number;
  model: string;
  at: Date;
}

/**
 * Where one turn's wall-clock time went, persisted so a slow reply can be diagnosed from the
 * quest instead of from logs. All durations are ms. TTFB/TTFVT live in
 * `promptMeta.performance` (firstChunkTime/firstTokenTime) and the final model in `fallbackInfo`,
 * so neither is repeated here.
 */
export interface ITurnTiming {
  /** Turn started (the quest's timestamp) to processing started: request handling plus queue delay. */
  queueMs: number;
  /** Processing started to the first LLM request: context, history, data sources, tools. */
  contextBuildMs?: number;
  /** Summed wait for a provider concurrency slot, across every tool round. */
  semaphoreWaitMs: number;
  /** Turn started to the reply completing (or the turn failing). Unset while it is running. */
  totalMs?: number;
  retries: ITurnRetry[];
  /** Models switched to after the requested one failed. */
  fallbackHops: number;
}

/**
 * What ended a turn before it completed normally. Absent on a turn that ran to its own end.
 * - `user_stop` / `api_stop`: a stop request from the app / the public API.
 * - `voice_cancel`: the voice client disconnected mid-turn.
 * - `caller_deadline`: the synchronous caller's time budget ran out.
 * - `credit_cap`: the reply reached what the balance can pay for.
 * - `timeout` / `interrupted` / `failed`: the model call timed out / was cut off / errored.
 * - `refused`: declined before or during the turn (credits, account standing, moderation).
 * - `session_missing`: the session no longer existed when the turn was picked up.
 * - `worker_lost`: the process running the turn died; another process settled it.
 */
export const TURN_STOP_CAUSES = [
  'user_stop',
  'api_stop',
  'voice_cancel',
  'caller_deadline',
  'credit_cap',
  'timeout',
  'interrupted',
  'failed',
  'refused',
  'session_missing',
  'worker_lost',
] as const;
export type TurnStopCause = (typeof TURN_STOP_CAUSES)[number];

export interface ITurnStop {
  cause: TurnStopCause;
  at: Date;
}

export const turnStopNow = (cause: TurnStopCause): ITurnStop => ({ cause, at: new Date() });

/**
 * What a turn was doing. `tool_call` spans the arguments streaming, the tool running and the wait
 * for the follow-up request's first output; `finishing` is everything after the model was done.
 */
export const TURN_PHASES = ['preparing', 'waiting_for_model', 'thinking', 'writing', 'tool_call', 'finishing'] as const;
export type TurnPhase = (typeof TURN_PHASES)[number];

/** Frames pushed to the user's open sockets during one turn. Counts and sizes only. */
export interface ITurnDelivery {
  frames: number;
  /** Frames sent while the user had no open socket. Expected for API callers. */
  noConnectionFrames: number;
  /** Frames at least one live socket did not receive (a closed socket is not counted). */
  failedFrames: number;
  /** As built, before the sender left anything out to fit the socket limit. */
  maxFrameBytes: number;
  /** Last frame a socket accepted, in ms from processing start. */
  lastDeliveredMs?: number;
}

/**
 * Why a turn was silent, slow or empty, readable from the quest alone. Numbers and fixed labels
 * only: never prompt, reply, reasoning or tool text. All `...Ms` fields count from the start of
 * processing. Saved with the running turn's heartbeat, so a turn whose process died keeps the last
 * picture (`observedMs` says how old it is). Server-only: see CHAT_MESSAGE_WITHHELD_FIELDS.
 */
export interface ITurnDiagnostics {
  /** When this snapshot was taken; on a finished turn, its end. */
  observedMs: number;
  phase: TurnPhase;
  /** Time spent in each phase so far, summed over retries and tool rounds. */
  phaseMs: Partial<Record<TurnPhase, number>>;
  /** Model attempts, counting fallbacks and turn-level retries. */
  attempts: number;
  firstEventMs?: number;
  /** Last parsed provider event. */
  lastEventMs?: number;
  /** Last sign of life, keepalive bytes included. Recent while `lastEventMs` is old = alive but quiet. */
  lastSignalMs?: number;
  /** Time since the last sign of life, or since the current attempt started if it gave none. */
  quietMs: number;
  /** Whether the provider adapter reports keepalive bytes; without it a quiet model looks dead. */
  reportsKeepalive: boolean;
  firstThinkingMs?: number;
  /** Longest wait between two signs of life, the trailing wait included. */
  longestSignalGapMs: number;
  /** Longest stretch in which no reply text appeared, the trailing stretch included. */
  longestSilenceMs: number;
  /** Reply characters streamed to the user, over every attempt. */
  charsShown: number;
  delivery?: ITurnDelivery;
}

export interface IChatHistoryItem {
  id?: string;
  sessionId: string;
  conversationItemId?: string;
  openaiMessageId?: string;
  claudeMessageId?: string;

  /** Chat item type:
   * - message: A message from the user
   * - system: A prompt generated by the system
   * - oob: Out-of-band data such as a link to a website
   * - error: An error message
   */
  type: ChatHistoryItemType;

  /** When the prompt was captured/generated */
  timestamp: Date;

  /** The prompt text. This may be generated by a user or system (see .type),
   * and intended for either (see .next) */
  prompt: string;
  fabFileIds?: string[];
  /** Who sent `fabFileIds`, set server-side in the same write. Copies carry it unchanged; missing opens no attachment. */
  attachmentsSentBy?: string;
  agentIds?: string[];

  /** Reply/Replies to the prompt from LLM - only one will be used */
  reply?: string | null;
  replies?: string[];

  /**
   * Structured content blocks for assistant replies (tool_use, thinking, etc.)
   * This preserves the full message structure needed for Anthropic API tool pairing.
   */
  structuredReplies?: Array<{
    role: 'assistant';
    content: MessageContentObject[];
  }>;

  /**
   * Tool results corresponding to tool_use blocks in structuredReplies.
   * Stored separately to enable proper message reconstruction with correct ordering.
   */
  toolResults?: Array<{
    tool_use_id: string;
    content: string;
    is_error?: boolean;
  }>;

  /** QuestMaster's formatted reply, if QuestMaster is enabled */
  questMasterReply?: string | null;

  /** Path to the image in the storage bucket */
  images?: string[];

  /** Path to the video in the storage bucket */
  videos?: string[];

  /** Legacy: video jobs started before `generationJobs`; read through questGenerationJobs, never written. */
  videoJobIds?: string[];

  /** Generation jobs (video, music, image) this quest started, one live card each. Read through questGenerationJobs. */
  generationJobs?: GenerationJobRef[];

  /** Agent-mode video clips this run has claimed; the per-run cap's counter (QuestRepository.claimAgentGenerationSlot). */
  agentVideoClipsClaimed?: number;

  /** Agent-mode songs this run has claimed; the per-run cap's counter (QuestRepository.claimAgentGenerationSlot). */
  agentMusicTracksClaimed?: number;

  /** Agent-mode images this run has claimed; the per-run cap's counter (QuestRepository.claimAgentGenerationSlot). */
  agentImagesClaimed?: number;

  /** Agent-mode speech clips this run has claimed; the per-run cap's counter (QuestRepository.claimAgentGenerationSlot). */
  agentSpeechClipsClaimed?: number;

  /** Agent-mode sound effects this run has claimed; the per-run cap's counter (QuestRepository.claimAgentGenerationSlot). */
  agentSoundEffectsClaimed?: number;

  /** save_content_to_data_lake saves this turn has claimed; the per-turn cap's counter (QuestRepository.claimLakeSaveSlot). */
  lakeSaveCount?: number;

  /** TODO unclear purpose: Possibly out-of-band data such as link to website? */
  oob?: string;
  promptMeta?: PromptMeta;

  status?: 'stopped' | 'running' | 'done';
  creditsUsed?: number;
  deletedAt?: Date;

  /**
   * Machine-readable classifier for an `type: 'error'` quest, set server-side so
   * the client can render a targeted error state instead of the raw `reply` text.
   * `insufficient_credits` drives the inline "Add Credits" CTA in the reply bubble;
   * `content_blocked` marks a turn prompt moderation refused.
   */
  errorCode?: QuestOutcomeErrorCode;

  /**
   * Completion callback armed by an API caller's `callbackUrl` (generation jobs only). Never
   * part of any client or poll payload: it names the caller's endpoint and signing key.
   */
  callback?: IQuestCallback;

  /** Set with `oauthClientId` when a federated exchange key created the quest; absent for every other caller. */
  apiKeyId?: string;
  /** Connected app of the exchange key that created the quest. */
  oauthClientId?: string;

  /**
   * The ID of the QuestMaster plan that was created from this chat history item
   */
  questMasterPlanId?: string;

  /**
   * Set when this Quest was created by `persistRunAsQuest` (the agent_execute
   * completion/failure/abort path). Points to the originating `AgentExecution`
   * document so the client can lazy-load the iteration trace on demand for
   * a "Show reasoning" disclosure under the reply bubble. Undefined for
   * normal `chat_completion` quests.
   */
  agentExecutionId?: string;

  /**
   * Set when this turn is a "correct and retry" of an earlier turn: the user told us the
   * previous answer was wrong, and this turn carries their correction. Points at the quest
   * being corrected, which is always the PREVIOUS ATTEMPT rather than the original - correcting
   * a correction chains onto it, so walking `correctsQuestId` backwards yields the whole
   * attempt history in order.
   *
   * Server-derived: set only by ChatCompletionInvoke after confirming the referenced quest
   * belongs to the same session, never trusted from the request body as given.
   *
   * Session-bound, so it does not survive a copy: sessionService clone/fork/snip strip it rather
   * than spreading it into the new session, and resolveCorrectionContext re-checks the target's
   * sessionId on read. Two guards because access is checked when you copy, not when the pointer is
   * later dereferenced - a link that outlived its session would otherwise still resolve.
   *
   * Read by the evaluation-pair export, which turns a chain link into the triple
   * (previous answer, what the user said was wrong, corrected answer).
   */
  correctsQuestId?: string;

  /**
   * Ms from the client sending the prompt to rendering the first token, posted back by the client
   * mid-stream (quests/[id]/client-timing). Top-level rather than under `promptMeta.performance`
   * because the completion pipeline saves `promptMeta` whole from an in-memory copy that never has
   * it, so the stream's final save would erase it. Older quests carry it at the promptMeta path.
   */
  clientFirstTokenTime?: number;

  /**
   * Provenance of the routing decision that produced this quest (M4).
   * Drives the `AutoRouteBadge` rendering above auto-routed responses
   * (classifier- or rule-based complexity-routed) so users see when
   * Agent mode was auto-engaged and can dismiss it for the remainder of the
   * session.
   */
  routingSource?: 'mention' | 'agent_literal' | 'toggle' | 'classifier' | 'user-default' | 'complexity';

  /**
   * Whether this quest/message is pinned by the user
   */
  pinned?: boolean;

  /**
   * Research Mode results when parallel processing is used
   */
  researchModeResults?: Array<{
    configurationId: string;
    /** The configuration's requested model; absent on results saved before it was stored. */
    model?: string;
    label?: string;
    /** The configuration's settings for the run; absent when it set none or on older results. */
    parameters?: ResearchModeParameters;
    success: boolean;
    response?: string;
    error?: string;
    completionInfo?: {
      inputTokens: number;
      outputTokens: number;
    };
  }>;

  /**
   * Deep Research state containing complete research information
   */
  deepResearchState?: {
    findings: Array<{
      text: string;
      source: string;
    }>;
    activities: Array<{
      type: 'search' | 'extract' | 'analyze' | 'reasoning' | 'synthesis' | 'thought';
      status: 'pending' | 'complete' | 'error';
      message: string;
      timestamp: string;
      depth: number;
    }>;
    sources: Array<{
      url: string;
      type: string;
      title: string;
      description: string;
      status: 'found' | 'analyzing' | 'complete' | 'error';
      timestamp: string;
    }>;
    depth: number;
    completed: boolean;
    nextSearchQueries: string[];
    completedSteps: number;
    totalExpectedSteps: number;
    topic?: string;
    startTime?: number;
    endTime?: number;
  };

  /**
   * Fallback model information when a fallback occurred during generation. `null` clears a value
   * persisted by an earlier attempt: repository updates are a `$set`, which drops `undefined`.
   */
  fallbackInfo?: {
    sessionId: string;
    primaryModel: string;
    primaryModelName: string;
    fallbackModel: string;
    fallbackModelName: string;
    /** Provider path of each side; see FallbackInfoSchema for why these are optional. */
    primaryModelBackend?: string;
    fallbackModelBackend?: string;
    reason?: string;
    timestamp: number;
  } | null;

  /**
   * Prompt enhancement information for image generation
   */
  promptEnhancement?: {
    originalPrompt: string;
    enhancedPrompt: string;
    promptWasEnhanced: boolean;
    /** Resolver intent - drives the banner's framing (continuation = "context applied" vs fresh = "enhanced"). */
    intent?: 'fresh' | 'continuation';
  };

  /**
   * Pre-computed embedding for semantic search
   * Generated by Zen Garden Spider grooming operation
   */
  embedding?: {
    /** The embedding vector (e.g., 1536 dimensions for OpenAI ada-002) */
    vector: number[];
    /** The embedding model used (e.g., 'text-embedding-ada-002') */
    model: string;
    /** When the embedding was generated */
    generatedAt: Date;
    /** MD5 hash of the content that was embedded (to detect if re-generation needed) */
    contentHash: string;
  };

  /**
   * Pending action for button-based confirmation flow.
   * Used for MCP tool confirmations and image model selection.
   * Discriminated by `tool`:
   *   - `'image_generation'`: awaiting model selection via picker UI (params.prompt, params.userId)
   *   - other: MCP tool confirmation (params contain tool arguments)
   */
  pendingAction?: IPendingAction;

  /** Written by the claim that takes `pendingAction` off the quest (pendingActionExecutor.claimPendingAction). */
  pendingActionResolution?: IPendingActionResolution;

  /**
   * Slack notification info for async message editing
   * Used by Quest Processor to edit the status message with final response
   * Enables handling large tables that exceed Frontend Lambda timeout
   */
  slackNotification?: {
    workspaceId: string; // Slack workspace ID to look up bot token
    channelId: string; // Slack channel ID
    threadTs: string; // Thread timestamp for replies
    messageTs: string; // Message timestamp to edit
    isPaintCommand?: boolean; // Whether this quest was triggered by /paint command
  };

  /**
   * User-facing lines for attachments submitted with this turn that did not arrive intact - not
   * found, unreadable, unsupported, or delivered only in part. Rendered under the reply; the same
   * text is also given to the model in a system message, so an attachment failure is never silent
   * and never surface-specific.
   */
  attachmentNotices?: string[];

  /**
   * Affirmative delivery report for this turn's attachments - see {@link IAttachmentDelivery}.
   * Written whenever the turn carried any attachment, including the all-succeeded case that
   * produces no notices at all; that case is exactly the one nothing else records.
   */
  attachmentDelivery?: IAttachmentDelivery;

  /** Where this turn's time went - see {@link ITurnTiming}. Absent on turns that predate it. */
  turnTiming?: ITurnTiming;

  /** What ended this turn early - see {@link TURN_STOP_CAUSES}. Server-only. */
  turnStop?: ITurnStop;

  /** What this turn was doing and when - see {@link ITurnDiagnostics}. Server-only. */
  turnDiagnostics?: ITurnDiagnostics;

  /** When the user last asked to retry a dead stream; read by the running turn's watcher. Server-only. */
  retryRequestedAt?: Date;

  /**
   * Navigation intents from the navigate_view tool.
   * Rendered as inline action buttons in the chat response.
   */
  navigationIntents?: Array<{
    viewId: string;
    label: string;
    description: string;
    navigationType: 'route' | 'tab' | 'action';
    target: string;
    reason: string;
    surface?: string;
  }>;

  /**
   * Next-step options parsed from the reply's trailing choices block (see utils/replyChoices).
   * Rendered with navigationIntents as one numbered button row; the block itself is stripped
   * from the stored reply text.
   */
  suggestedChoices?: SuggestedChoices;

  /**
   * Attachment list for interactive download buttons (Slack and web UI)
   * Stores attachment metadata from MCP list tools (jira_list_attachments, confluence_list_attachments)
   * for generating interactive download buttons
   */
  attachmentList?: {
    source: 'jira' | 'confluence';
    issueKey?: string; // For Jira attachments
    pageId?: string; // For Confluence attachments
    pageTitle?: string; // For Confluence (user-friendly display name)
    attachments: Array<{
      id: string;
      filename: string;
      emoji: string;
      sizeFormatted: string;
      mimeType?: string;
      author?: string; // Who uploaded the attachment
    }>;
  };

  /**
   * Generalized UI side-effects from tool results.
   * Extracted by ChatCompletionProcess from __uiSideEffect sentinels and
   * dispatched client-side by UiSideEffectDispatcher.
   */
  uiSideEffects?: UiSideEffect[];

  /**
   * Jupyter notebook execution state.
   * Tracks the status of notebook generation and execution via Keep commands.
   */
  jupyterNotebook?: IJupyterNotebookState;
}

/**
 * Jupyter notebook execution state interface.
 * Used for tracking notebook generation and execution progress.
 */
export interface IJupyterNotebookState {
  /** Current status of the notebook execution */
  status: 'pending' | 'generating' | 'executing' | 'completed' | 'failed';
  /** Local path where the notebook is stored */
  notebookPath?: string;
  /** FabFile ID of the stored executed notebook */
  fabFileId?: string;
  /** Jupyter kernel name used for execution */
  kernelName?: string;
  /** Total number of cells in the notebook */
  cellCount?: number;
  /** Number of cells successfully executed */
  executedCells?: number;
  /** Last error message if execution failed */
  lastError?: string;
  /** Number of retry attempts for failed cells */
  retryCount?: number;
  /** When execution started */
  startedAt?: Date;
  /** When execution completed (success or failure) */
  completedAt?: Date;
}

export interface IChatHistoryItemDocument extends Omit<IChatHistoryItem, 'id'>, IMongoDocument {}

////////

/**
 * Entity mention source - where the entity was mentioned
 */
export type EntityMentionSource = 'user' | 'assistant' | 'tool_result';

/**
 * GitHub repository entity
 */
export interface IGitHubRepoEntity {
  owner: string;
  repo: string;
  mentionedAt: Date;
  source: EntityMentionSource;
}

/**
 * GitHub PR entity
 */
export interface IGitHubPREntity {
  owner: string;
  repo: string;
  number: number;
  title?: string;
  mentionedAt: Date;
  source: EntityMentionSource;
}

/**
 * GitHub issue entity
 */
export interface IGitHubIssueEntity {
  owner: string;
  repo: string;
  number: number;
  title?: string;
  mentionedAt: Date;
  source: EntityMentionSource;
}

/**
 * Jira project entity
 */
export interface IJiraProjectEntity {
  key: string;
  name?: string;
  mentionedAt: Date;
  source: EntityMentionSource;
}

/**
 * Jira issue entity
 */
export interface IJiraIssueEntity {
  key: string;
  summary?: string;
  mentionedAt: Date;
  source: EntityMentionSource;
}

/**
 * Confluence space entity
 */
export interface IConfluenceSpaceEntity {
  key: string;
  name?: string;
  mentionedAt: Date;
  source: EntityMentionSource;
}

/**
 * Confluence page entity
 */
export interface IConfluencePageEntity {
  id: string;
  title: string;
  spaceKey?: string;
  mentionedAt: Date;
  source: EntityMentionSource;
}

/**
 * Conversation context for low-effort prompt handling.
 * Tracks recently mentioned entities from GitHub, Jira, and Confluence
 * to enable reference resolution (e.g., "review that PR").
 */
export interface IConversationContext {
  github?: {
    repos: IGitHubRepoEntity[];
    prs: IGitHubPREntity[];
    issues: IGitHubIssueEntity[];
  };
  jira?: {
    projects: IJiraProjectEntity[];
    issues: IJiraIssueEntity[];
  };
  confluence?: {
    spaces: IConfluenceSpaceEntity[];
    pages: IConfluencePageEntity[];
  };
  lastUpdated: Date;
}

////////

/** Where a session was created. Absent on sessions that predate the field; render those as 'web'. */
export const SESSION_ORIGIN_CHANNELS = ['web', 'api', 'slack', 'cli', 'desktop', 'agent'] as const;
export type SessionOriginChannel = (typeof SESSION_ORIGIN_CHANNELS)[number];

export interface ISessionOrigin {
  channel: SessionOriginChannel;
  /**
   * The API key that created the session, set only for channel 'api'. Never serialized to a
   * client (see redactSessionForClient), so a viewer the session is shared with cannot see it.
   */
  apiKeyId?: string;
  /** Created by a Slack workflow step; only such notebooks can be named by a later workflow step. */
  slackWorkflow?: boolean;
}

/** List filters on top of the existing search/surface/pagination params (see searchOwnSessions). */
export interface SessionListFilters {
  /** Only sessions from this channel. 'web' also matches sessions with no recorded origin. */
  origin?: SessionOriginChannel;
  /** Exclude sessions from this channel. Excluding 'web' also excludes sessions with no origin. */
  excludeOrigin?: SessionOriginChannel;
  /** true: only sessions with generated images; false: only sessions without. */
  hasImages?: boolean;
}

/** Largest page GET /api/sessions serves; a larger `pagination[limit]` is clamped, not rejected. */
export const MAX_SESSION_LIST_LIMIT = 100;

/** Orders searchByUserId can resume by keyset. Any other `orderBy.field` pages by offset only. */
export const SESSION_LIST_KEYSET_FIELDS = ['lastUpdated', '_id'] as const;
export type SessionListKeysetField = (typeof SESSION_LIST_KEYSET_FIELDS)[number];

export function isSessionListKeysetField(field: string): field is SessionListKeysetField {
  return (SESSION_LIST_KEYSET_FIELDS as readonly string[]).includes(field);
}

/** The last row a searchByUserId page served. `at` is its sort value when ordered by lastUpdated. */
export type SessionListKeyset = { id: string; at?: Date };

export interface SessionListPageOptions {
  /** Resume after this row (keyset) instead of skipping to `pagination.page`. */
  after?: SessionListKeyset;
}

/** `last` is set when another page exists and the order supports keyset paging. */
export type SessionListPage = { data: ISessionDocument[]; hasMore: boolean; last?: SessionListKeyset };

/** Keyset page of a user's own sessions, newest first by id (GET /api/v1/sessions). */
export type ListSessionsByUserQuery = {
  userId: string;
  /** Same semantics as searchByUserId: case-insensitive match on name, summary or tag name. */
  search?: string;
  /** Same semantics as searchByUserId: unset lists only sessions with no surface. */
  surface?: string;
  filters?: SessionListFilters;
  /** Exclusive: only sessions whose id sorts before this one (the previous page's last id). */
  beforeId?: string;
  limit: number;
};

/**
 * listChangesByUserId: the same own-list filters, but every session changed at or after `since`,
 * deleted ones included, ordered by (updatedAt, _id) ascending.
 */
export type ListSessionChangesByUserQuery = Omit<ListSessionsByUserQuery, 'beforeId'> & {
  since: Date;
  /** Exclusive keyset position: the previous page's last (updatedAt, _id). */
  after?: { at: Date; id: string };
};

/** Set by the server on a session walking a core tutorial; no request schema carries it. */
export interface SessionTutorialMarker {
  owner: 'core';
  moduleId: string;
}

export interface ISession {
  /** Space reader shares (packages/database SpaceShareableSchema). */
  spaces?: ISpaceShare[];
  /** Set by the shared-notebooks list when the caller reaches this notebook only through that Space; never stored. */
  sharedViaSpace?: { id: string; name: string };
  id: string;
  name: string;
  userId: string;
  /** Immutable ownership at creation; absent means personal or legacy, never inferred for deletion. */
  retentionOrganizationId?: string;
  organizationId?: string;
  lastUpdated: Date;
  firstCreated: Date;
  language?: string;
  knowledgeIds?: Array<IFabFileDocument['id']>;
  /** Server-only: the pinned files the owner pinned, lowercased. See notebookOpenedFileIds. */
  ownerPinnedFileIds?: string[];
  artifactIds?: string[];
  toolIds?: Array<IToolDocument['id']>;
  agentIds?: string[];
  /**
   * Optional session-level system prompt, injected verbatim as a system message
   * during chat completion (alongside org/project prompts). Generic capability -
   * lets a product surface scope a session's behavior without a project record.
   */
  systemPromptText?: string;
  /**
   * Optional reference to a curated system prompt in the admin registry (SystemPromptModel), by
   * `promptId`. When set to a session-activatable id (e.g. 'triage_router'), that registry prompt's
   * current content is injected as the session's system message - the versioned, admin-editable
   * counterpart to the raw `systemPromptText`, so the prompt can be tuned with no deploy. Like
   * `systemPromptText`, it suppresses the generic brand-identity prompt.
   */
  systemPromptId?: string;
  /**
   * Optional product surface that owns this session (e.g. 'libreoncology').
   * Default sessions have no surface. Generic capability - lets any product surface
   * mark its sessions so they stay out of the main B4M list and can scope their own
   * session rail (consumed branchlessly by the surface filter in `SessionModel`).
   */
  surface?: string;
  /**
   * Absent or 'standard' for an ordinary notebook; 'temporary' keeps the session out of every list,
   * search, share, publish, export and memory path and has it deleted after 30 days. Set by the
   * server at creation (resolveSessionRetentionMode) and immutable. See sessionRetention.ts.
   */
  retentionMode?: SessionRetentionMode;
  /**
   * Optional session-level tool allowlist that is always offered to the model,
   * unioned with the per-request tool selection. Generic capability - lets a
   * product surface guarantee certain tools (e.g. knowledge retrieval) are
   * available regardless of the client's Smart/Fast toggle. Holds B4MLLMTools
   * names. Mirrors how `systemPromptText` scopes a session without a project.
   */
  enabledTools?: string[];
  /**
   * The Studio production this notebook directs, set by the agent start of a Direct launch after the server
   * checks the caller owns the composition and has Productions open. While set, every turn runs in agent mode
   * with the director tools and system context (client: useSendMessage; executor: agentExecutor.directedSession).
   * Not copied by clone/fork/snip.
   */
  productionCompositionId?: string;
  /**
   * Tools that must NOT be offered to the model for this session, even if the
   * request or global auto-adds include them. Applied as a denylist after all
   * other tool resolution. Generic capability - lets a product surface restrict
   * to an approved toolset (e.g. "curated sources only": no web search).
   */
  disabledTools?: string[];
  /**
   * Server-owned: tools the completion path added on its own because a turn's message called for them
   * (blog, data-lake save, skill). Only ever grows, so the tool list a session sends stays the same
   * from turn to turn: any change to it invalidates the provider's whole prompt cache. Never written
   * from a client.
   */
  autoAddedTools?: string[];
  /**
   * When true, suppress the user's personal integrations for this session - their
   * MCP servers and agent delegation are not layered onto the session's toolset, so
   * it runs only its curated, server-owned tools. Generic capability - lets a product
   * surface (e.g. /opti) guarantee an isolated toolset, honored branchlessly by the
   * completion path. Mirrors how `enabledTools`/`disabledTools` scope a session.
   *
   * Intentionally bundles two capabilities (suppress MCP servers AND disable agent
   * delegation) because /opti - the only consumer today - needs both. If a future surface
   * needs to isolate one without the other, split this into two fields rather than overloading
   * it further.
   */
  disableUserIntegrations?: boolean;
  /**
   * When true, every user turn forces a server-side retrieval against the user's
   * tag-scoped data lakes, injecting the results as grounded context with citations
   * before the model answers. Generic capability - guarantees grounded, cited
   * answers for reference-product surfaces independent of model tool-use choices.
   */
  forceKnowledgeRetrieval?: boolean;
  /**
   * Optional tag allowlist that scopes forced knowledge retrieval to a subset of the
   * user's accessible lake (e.g. a single disease-site course: ['mock:breast']).
   * When set, only files carrying one of these tags are candidates for retrieval.
   * Generic capability - lets a surface focus the grounded tutor on one topic.
   */
  retrievalTags?: string[];
  /**
   * Whether `retrievalTags` above is a deliberate lake selection rather than an absent or derived
   * default. It is what makes "the user deselected every lake" expressible: Mongoose hydrates an
   * omitted array to `[]`, so an empty `retrievalTags` cannot say that on its own, and the
   * lake-memory hot card would otherwise read it as "no scoping wanted" and widen to every entitled
   * lake (see resolveLakeMemoryScope). Also suppresses the file-driven scope derivation, so
   * attaching a lake file does not silently re-scope a session the user scoped by hand.
   */
  lakeScopeExplicit?: boolean;
  /**
   * Whether a lake-scoped chat also grounds on the user's own library (owned, shared and group
   * files) alongside the lake. Unset falls back to "only when no lake is named", which is the
   * pre-existing behavior; resolve it through effectiveIncludeLibraryFiles, never read it raw.
   */
  includeLibraryFiles?: boolean;
  /** Prompt-cache lifetime chosen for this chat; unset follows the user's default. */
  promptCacheTtl?: '5m' | '1h';
  /**
   * Lake ids a manager was admitted to for THIS session even though they are not a member of the
   * lake (manage-but-not-member admission) - set ONLY by pages/api/v1/sessions/index.ts, AFTER its
   * own canManageLake check, as a write separate from session creation. Never part of
   * createSession's input type (fork/clone/snip cannot copy it - a type error, not a runtime
   * check) and never part of SessionUpdateRequestSchema (no session can grant itself this after
   * the fact). Consumed only by the retrieval/injection widening in getDynamicDataLakeTags and
   * getDataLakePrompts, and only once re-vetted against the request's authenticated principal -
   * see ToolContext.sessionPreauthorizedLakeIds. Absent/empty = no widening.
   */
  preauthorizedLakeIds?: string[];
  /**
   * How this session grounds an attached data-lake corpus (inline vs retrieve vs auto-by-size),
   * resolved ONCE at create time from the lake this session was created for (see
   * resolveLakeSessionDefaults). The completion path's corpus defer plan reads this to decide
   * whether to keep the corpus inlined or defer the tool-retrievable subset to
   * search_knowledge_base, generalizing the size-only rule to an explicit per-lake choice. Unset on
   * a session not created for a lake, which the plan treats as its pre-existing size-only behavior.
   */
  corpusGroundingMode?: DataLakeGroundingMode;
  /**
   * Generic retrieval exclusion: filename markers (case-insensitive, matched as a LEADING
   * marker at a word boundary - the marker must start the name and be followed by end-of-string
   * or a non-word character, so `MARK - x.pdf` matches while `MARKdown.pdf` does not; NOT a bare
   * prefix) whose files are kept OUT of session-scoped knowledge retrieval, so retrieval agrees
   * with the surface's document-listing predicate. Coverage: the chat-completion path and agent
   * execution (parent toolbelt + delegated subagents). Owner-scoped charter/deep-agent tools run
   * without a session and honor it only when a caller passes it explicitly. Host core carries no
   * product-specific marker literals; a consumer supplies them at session-create time and MUST
   * keep them in sync with its own listing predicate. Neutral default (unset/empty) = no exclusion.
   */
  retrievalExcludeFilenameMarkers?: string[];
  /**
   * When true, only vectorized lake files are retrievable in the session-scoped retrieval arms
   * (unvectorized files are excluded), matching a listing predicate that hides not-yet-vectorized
   * documents. Generic capability; neutral default (unset) = vectorized and unvectorized both
   * retrievable.
   */
  retrievalVectorizedOnly?: boolean;
  /**
   * How forced knowledge retrieval instructs the model to cite sources.
   * 'named' (default when unset) - cite by readable document name, today's behavior.
   * 'indexed' - the injected retrieval context numbers each distinct source document
   * and instructs the model to cite by bracketed index `[N]` only; the emitted
   * citables array order is the index order, so `[N]` resolves to `citables[N-1]`.
   * INVARIANT (load-bearing for that lookup): the forced-retrieval citables must
   * remain the contiguous, index-aligned PREFIX of `quest.promptMeta.citables` -
   * tool-contributed citables may only append after them. A merge-order change that
   * breaks this misaligns every marker in-range (wrong document on click) with no
   * client-side way to detect it.
   * Generic capability - any surface that renders numbered citation markers can set
   * it (set by LibreOncology pathway sessions today); unset sessions are unaffected.
   */
  citationStyle?: 'named' | 'indexed';
  /**
   * Optional fixed sampling temperature for this session, applied server-side with
   * precedence over the request's value. Generic capability - lets a product surface
   * pin lower variance for accuracy-sensitive domains (e.g. clinical reference).
   */
  temperature?: number;
  /**
   * Optional cap on the number of tool-call rounds for this session, applied
   * server-side. Generic capability - lets a product surface bound an eager model's
   * tool loop (e.g. a latency-sensitive sales/demo surface) regardless of the request.
   * Neutral default (unset) = the engine's normal unbounded tool loop.
   */
  maxToolCalls?: number;
  /** Per-session overrides of the knowledge-base tools' per-completion caps, integers 1-10; unset keeps the defaults (3 and 2). */
  kbMaxSearches?: number;
  kbMaxRetrieves?: number;
  /**
   * Fields the user set explicitly that a contributed workspace may own. On that workspace its resolver
   * still decides them; moving or copying off it keeps them (see `WorkspaceSessionSettingsTable` in
   * surfaces.ts). Recorded at
   * create for each such field set where the session's workspace does not own it; copies carry it.
   */
  userSetFields?: string[];
  /**
   * The placeholder name a product surface stamped on this session at create
   * time. Generic capability - auto-naming treats a session still bearing its
   * placeholder as rename-eligible (bypassing the recent-update duplicate
   * guard), while a session the user has renamed keeps that protection.
   * Neutral default (unset) = only the core placeholder names apply.
   */
  autoNamePlaceholder?: string;
  /** Null once the walk ends; the stored write is a $set, which drops undefined. */
  tutorial?: SessionTutorialMarker | null;
  openaiConversationId?: string;
  claudeConversationId?: string;
  summary?: string;
  summaryAt?: Date;
  summaryTrigger?: PersistedSessionSummaryTrigger;
  contextSummary?: string;
  contextSummaryUpToQuestId?: string; // string ObjectId — boundary; messages ≤ this are excluded from verbatim history
  contextSummaryAt?: Date;
  contextSummaryModelId?: ChatModelName;
  deletedAt?: Date;
  tags?: { name: string; strength: number }[];
  taggedAt?: Date; // When tags were last generated for this session
  // When tagging last spent a completion without producing tags; see isTagAttemptDue. Nullable
  // because clearing it needs an explicit null - mongoose drops `undefined` from the `$set`.
  tagLastAttemptAt?: Date | null;
  clonedSourceId?: string | null;
  forkedSourceId?: string | null;
  isAutoNamed?: boolean;
  lastUsedModel?: string | null;
  summaryModelId?: ChatModelName;
  curatedNotebookFileId?: string; // Points to the latest curated markdown file
  curatedAt?: Date; // When the notebook was last curated
  curationContentHash?: string; // Hash of the last curation's inputs (content + type + options); lets an unchanged re-curation reuse the file and skip the LLM
  messageCount?: number; // Lazy-loaded count of messages in this session - calculated on first read
  /** Set once at creation (see ISessionOrigin); the schema marks it immutable. */
  origin?: ISessionOrigin;
  /**
   * Running total of images generated into this session's quests. Monotonic: deleting a quest
   * does not decrement it, so treat it as "has ever held generated images", not a live tally.
   */
  imageCount?: number;
  slackMetadata?: {
    channelId: string;
    threadTs?: string; // Optional - undefined for non-threaded DMs
    createdFromSlack: boolean;
    workspaceId?: string; // Slack workspace ID for async notification
  };
  /**
   * Conversation context for low-effort prompt handling.
   * Tracks recently mentioned entities to enable reference resolution.
   */
  conversationContext?: IConversationContext;

  /**
   * Credits reserved at voice session start for pre-payment.
   * Reconciled against actual cost at session end.
   * Set to null after reconciliation.
   */
  voiceReservedCredits?: number | null;

  /**
   * Timestamp when the voice session started.
   * Used to enforce the 60-minute hard cap.
   */
  voiceSessionStartedAt?: Date | null;

  /**
   * When the open voice call was first seen connected (the client's connect report or the first
   * provider turn). Null until then and cleared when the hold settles; a call that never
   * connected is not billed.
   */
  voiceConnectedAt?: Date | null;

  /** Latest sign of life from the open voice call (client heartbeat, provider turn or transcript frame). */
  voiceLastActivityAt?: Date | null;

  /**
   * Credits billed so far against the open realtime voice hold, one response at a time.
   * Set to 0 when a realtime hold opens and removed when it closes; absent for other holds.
   */
  voiceBilledCredits?: number;

  /**
   * Who paid the open voice hold's reserve, set when it opens and cleared when it settles. Every
   * refund and debit against the hold goes to this user, never to whoever sends the closing frame.
   */
  voiceHoldUserId?: string | null;

  /**
   * The UserApiKey that opened the voice hold, set and cleared with voiceHoldUserId. Stamped on every
   * ledger row billed against the hold, for per-key spend rollups; absent for a JWT caller.
   */
  voiceHoldApiKeyId?: string | null;

  /**
   * The least the open voice hold settles for once connected, set and cleared with voiceHoldUserId.
   * Absent for a hold billed by connected time alone.
   */
  voiceMinimumCredits?: number;

  /**
   * Latest point the open voice hold's billing starts, connect beat or not; set and cleared with
   * voiceHoldUserId. Absent for a hold billed from its first connect signal alone.
   */
  voiceConnectBy?: Date;

  /**
   * The open voice call's lease id in the platform call cap (voiceCallCapacity.ts), set and cleared
   * with voiceHoldUserId, so ending the call frees its own slot. Absent when no cap applied.
   */
  voiceCallSlotId?: string;

  /**
   * The provider's id for the open voice hold's conversation, learned server-side when the call's
   * token was minted; set and cleared with voiceHoldUserId. Settlement bills the duration the
   * provider recorded for it (settleVoiceHold.ts). Absent for a hold whose provider gave none.
   */
  voiceProviderConversationId?: string;
}

///////////

/**
 * How long a notebook whose tagging completion produced no usable tags stays ineligible.
 *
 * A parse failure still spends (and bills) an operations-model call, so a notebook the model can
 * never produce tags for costs one call per grooming run. Stamping `taggedAt` on that failure
 * would bound the spend but close the gate forever on a notebook that was never tagged: no
 * operator or automated path clears `taggedAt`, only a user re-importing that one notebook. A
 * cooldown bounds the spend without that, the same trade
 * `apps/client/server/s3/moderationRescueSweep.ts` makes and for the same reason - a terminal
 * give-up state is unrecoverable when there is no operator re-run route.
 *
 * Bounds the SPIDER's dispatch only. `sessionSummarization.ts` auto-tags after a summary and
 * `pages/api/sessions/[id]/tag.ts` tags on request; both publish the event directly and are
 * deliberately not held back - a user asking for tags should not be refused by a groomer's budget.
 */
export const TAG_RETRY_BACKOFF_MS = 24 * 60 * 60_000;

/**
 * A stamp at or before this instant has served its backoff.
 *
 * Both halves of the gate derive their boundary from this one function so they cannot disagree by
 * a millisecond at the edge - the in-memory test is `stamp <= cutoff` and the Mongo test is
 * `$lte: cutoff`, which are the same comparison against the same value.
 */
function tagRetryCutoff(now: number): Date {
  return new Date(now - TAG_RETRY_BACKOFF_MS);
}

/**
 * The spider's in-memory half of the tagging retry gate.
 *
 * MUST agree with `tagAttemptDueFilter` below. The gate decides what is dispatched and the filter
 * decides what the credit pre-flight prices; the two disagreeing is exactly the defect
 * `apps/workers/src/events/sessionTaggingGate.e2e.test.ts` exists to catch, which is why both
 * forms live here rather than one beside each caller.
 */
export function isTagAttemptDue(session: Pick<ISession, 'tagLastAttemptAt'>, now: number = Date.now()): boolean {
  if (!session.tagLastAttemptAt) return true;
  return new Date(session.tagLastAttemptAt).getTime() <= tagRetryCutoff(now).getTime();
}

/**
 * The Mongo half of the gate above. `null` matches a missing field as well as a null one.
 *
 * Wrapped in `$and` rather than returned as a bare `$or` because the soft-delete idiom in this
 * codebase is itself a top-level `$or`; spread beside one, a second `$or` key would silently
 * replace the first and widen the filter to every soft-deleted row.
 */
export function tagAttemptDueFilter(now: number = Date.now()) {
  return {
    $and: [{ $or: [{ tagLastAttemptAt: null }, { tagLastAttemptAt: { $lte: tagRetryCutoff(now) } }] }],
  };
}

export interface ISessionDocument extends ISession, IShareableDocument {}

export interface ISessionFavoriteItem {
  _id: string;
  id: string;
  name: string;
  userId: string;
  lastUpdated: Date;
  surface?: string;
  deletedAt?: Date;
  tags?: { name: string; strength: number }[];
  users?: IUserShare[];
}

export interface ISessionRepository extends IBaseRepository<ISessionDocument> {
  shareable: IShareableStaticMethods<ISessionDocument>;
  /**
   * Partial update that re-checks update access and not-deleted in the write filter; null when the
   * session is gone, deleted, or no longer writable by `user`.
   */
  updateWithUpdateAccess: (
    user: Pick<IUserDocument, 'id' | 'groups'>,
    data: Partial<ISessionDocument> & { id: string },
    opts?: { includeGlobalWrite?: boolean }
  ) => Promise<ISessionDocument | null>;
  /**
   * updateWithUpdateAccess that adds `knowledgeIds` ($addToSet) rather than replacing the stored list,
   * so a concurrent detach is not undone by a caller's stale read.
   */
  addKnowledgeIdsWithUpdateAccess: (
    user: Pick<IUserDocument, 'id' | 'groups'>,
    data: Partial<Omit<ISessionDocument, 'knowledgeIds'>> & { id: string },
    knowledgeIds: string[],
    /** `ownerPinnedFileIds`: the added ids the owner pinned themselves. Never from a request body. */
    opts?: { includeGlobalWrite?: boolean; ownerPinnedFileIds?: string[] }
  ) => Promise<ISessionDocument | null>;
  /** The detaching counterpart of addKnowledgeIdsWithUpdateAccess ($pull): every other id is left alone. */
  removeKnowledgeIdsWithUpdateAccess: (
    user: Pick<IUserDocument, 'id' | 'groups'>,
    data: Partial<Omit<ISessionDocument, 'knowledgeIds'>> & { id: string },
    knowledgeIds: string[],
    opts?: { includeGlobalWrite?: boolean }
  ) => Promise<ISessionDocument | null>;
  upsertByOpenaiConversationId: <Txn>(
    openaiConversationId: string,
    update: Partial<ISession>,
    ctx?: Txn | null
  ) => Promise<ISessionDocument>;
  upsertByClaudeConversationId: <Txn>(
    claudeConversationId: string,
    update: Partial<ISession>,
    ctx?: Txn | null
  ) => Promise<ISessionDocument>;
  /**
   * Search for sessions accessible by the user
   *
   * @param userId - The user ID
   * @param search - The search string
   * @param filters - The filters
   * @param pagination - The pagination
   * @param order - The order
   * @returns The sessions
   */
  search: (
    search: string,
    filters: {
      userId?: string;
      shared?: boolean;
    },
    pagination: {
      page: number;
      limit: number;
    },
    orderBy: {
      field: string;
      direction: 'asc' | 'desc';
    }
  ) => Promise<{
    data: ISessionDocument[];
    hasMore: boolean;
    total: number;
  }>;
  /**
   * Find a session by ID and user ID
   *
   * @param id - The session ID
   * @param userId - The user ID
   * @returns The session
   */
  findByIdAndUserId: (id: string, userId: string) => Promise<ISessionDocument | null>;

  /**
   * Find all sessions with a knowledge ID
   *
   * @param knowledgeId - The knowledge ID
   * @returns The sessions
   */
  findAllWithKnowledgeId: (knowledgeId: string) => Promise<ISessionDocument[]>;

  /** Attaches `replacementId`; it inherits the owner's mark if `retiredId` had one. */
  addReplacementKnowledgeId: (sessionId: string, retiredId: string, replacementId: string) => Promise<void>;

  /**
   * Atomically remove the given file ids from every session's `knowledgeIds` (a `$pull`, so
   * concurrent callers cannot overwrite each other's removals). Resolves to the sessions modified.
   */
  pullKnowledgeIds: (fabFileIds: string[]) => Promise<number>;

  /**
   * As `pullKnowledgeIds`, but for ONE session only. Resolves to whether that session was modified.
   */
  pullKnowledgeIdsFromSession: (sessionId: string, fabFileIds: string[]) => Promise<boolean>;

  /**
   * As `pullKnowledgeIds`, but only from live sessions OWNED by one of `userIds` - bounded by the
   * (deletedAt, userId) indexes, where the unscoped form has to scan for the unindexed knowledgeIds.
   * Resolves to the sessions modified.
   */
  pullKnowledgeIdsForUsers: (userIds: string[], fabFileIds: string[]) => Promise<number>;

  /**
   * Search for sessions by user ID
   *
   * @param search - The search query
   * @param userId - The user ID
   * @param options - The search options
   * @returns The sessions
   */
  searchByUserId: (
    search: string | undefined,
    userId: string,
    options: SearchOptions<ISessionDocument>,
    surface?: string,
    filters?: SessionListFilters,
    page?: SessionListPageOptions
  ) => Promise<SessionListPage>;

  /**
   * Cursor-paginated twin of searchByUserId: ordered by `_id` descending and bounded by `limit`,
   * so a page boundary stays put while sessions are added or edited (lastUpdated moves, _id does
   * not). Callers pass `limit + 1` to learn whether another page exists without a count query.
   */
  listByUserId: (query: ListSessionsByUserQuery) => Promise<ISessionDocument[]>;

  listChangesByUserId: (query: ListSessionChangesByUserQuery) => Promise<ISessionDocument[]>;

  /** Atomically adds `count` generated images to the session's imageCount (one $inc). */
  incrementImageCount: (sessionId: string, count: number) => Promise<void>;

  /**
   * Find the most recently updated session by user ID
   *
   * @param userId - The user ID
   * @returns The session
   */
  findRecentlyUpdatedByUserId: (userId: string) => Promise<ISessionDocument | null>;
  /**
   * The user's most recently created, live temporary session on `surface` created after
   * `createdAfter`; null when there is none. One of the few reads that opts in to temporary
   * sessions (see sessionRetention.ts).
   */
  findLatestTemporaryByUserAndSurface: (
    userId: string,
    surface: string,
    createdAfter: Date
  ) => Promise<ISessionDocument | null>;
  /**
   * Ids of temporary sessions due for erasure, oldest first, at most `limit`: the admin assistant's
   * and those created through the public API once created before `createdBefore`, and any other once
   * it is deleted (closed by its user) or was last updated before `idleBefore`. Never a held one.
   * Feeds the temporary-session cleanup job.
   */
  findExpiredTemporarySessionIds: (
    cutoffs: { createdBefore: Date; idleBefore: Date; closedBefore: Date; excludeIds?: string[] },
    limit: number
  ) => Promise<string[]>;

  /**
   * Find all sessions by IDs
   *
   * @param ids - The session IDs
   * @param options - `includeDeleted` opts into soft-deleted sessions (default: exclude)
   * @returns The sessions
   */
  findAllByIds: (
    ids: string[],
    options?: { includeDeleted?: boolean; includeTemporary?: boolean }
  ) => Promise<ISessionDocument[]>;

  /**
   * One ascending-by-`_id` page of these ids (live rows only), resuming strictly after `afterId`.
   * `hasMore` is true when a row exists past the page. Rows carry only the public session fields
   * (see toPublicSession), so they are for rendering, never for writing back.
   */
  findPageByIds: (
    ids: string[],
    options: { afterId?: string; limit: number }
  ) => Promise<{ data: ISessionDocument[]; hasMore: boolean }>;

  /**
   * Find all session IDs by user ID
   *
   * @param userId - The user ID
   * @returns The session IDs
   */
  findSessionIdsByUserId: (userId: string) => Promise<string[]>;

  /**
   * Attach an agent to a session
   *
   * @param sessionId - The session ID
   * @param agentId - The agent ID to attach
   * @returns The updated session
   */
  attachAgent: (sessionId: string, agentId: string) => Promise<ISessionDocument>;

  /**
   * Record tools the completion path auto-added, atomically and add-only ($addToSet), so concurrent
   * turns cannot drop one another's entries.
   *
   * @param sessionId - The session ID
   * @param toolNames - Tool names to add to `autoAddedTools`
   */
  addAutoAddedTools: (sessionId: string, toolNames: string[]) => Promise<void>;

  /**
   * Detach an agent from a session
   *
   * @param sessionId - The session ID
   * @param agentId - The agent ID to detach
   * @returns The updated session
   */
  detachAgent: (sessionId: string, agentId: string) => Promise<ISessionDocument>;

  /**
   * Get all agents attached to a session
   *
   * @param sessionId - The session ID
   * @returns Array of agent IDs
   */
  getAttachedAgents: (sessionId: string) => Promise<string[]>;

  /**
   * Add an artifact to a session
   *
   * @param sessionId - The session ID
   * @param artifactId - The artifact ID to add
   * @returns The updated session
   */
  addArtifact: (sessionId: string, artifactId: string) => Promise<ISessionDocument>;

  /**
   * Remove an artifact from a session
   *
   * @param sessionId - The session ID
   * @param artifactId - The artifact ID to remove
   * @returns The updated session
   */
  removeArtifact: (sessionId: string, artifactId: string) => Promise<ISessionDocument>;

  /**
   * Get all artifacts attached to a session
   *
   * @param sessionId - The session ID
   * @returns Array of artifact IDs
   */
  getAttachedArtifacts: (sessionId: string) => Promise<string[]>;

  /**
   * Lazy-load message count for a session if not already calculated
   *
   * @param sessionId - The session ID
   * @returns The message count
   */
  ensureMessageCount: (sessionId: string) => Promise<number>;

  /**
   * Populate message counts for an array of sessions (lazy-load pattern)
   *
   * @param sessions - Array of session documents
   * @returns The same array with messageCount populated
   */
  populateMessageCounts: (sessions: ISessionDocument[]) => Promise<ISessionDocument[]>;

  /**
   * Count sessions for a user (excludes soft-deleted)
   *
   * @param userId - The user ID
   * @returns The count of active sessions
   */
  countByUserId: (userId: string) => Promise<number>;

  /**
   * Count active voice sessions for a user (sessions with voiceSessionStartedAt set within the last 60 minutes)
   *
   * @param userId - The user ID
   * @returns The count of active voice sessions
   */
  countActiveVoiceSessionsByUserId: (userId: string) => Promise<number>;

  /**
   * Count open voice holds platform-wide that started after `startedAfter` (pass the longest a call can
   * run, so holds left open by calls that never ended drop out). Feeds the ActiveCalls voice metric.
   */
  countOpenVoiceHolds: (startedAfter: Date) => Promise<number>;

  /**
   * The user's open ElevenLabs voice holds that started after `startedAfter`, deleted notebooks
   * included. Leaves out realtime holds (billed per response) and holds that reserved no credits.
   */
  findOpenAgentVoiceHoldsByUserId: (
    userId: string,
    startedAfter: Date
  ) => Promise<
    Array<{
      sessionId: string;
      voiceSessionStartedAt: Date;
      voiceConnectedAt: Date | null;
      voiceLastActivityAt: Date | null;
      voiceProviderConversationId: string | null;
    }>
  >;

  /**
   * Add `credits` to the billed total of the voice hold that started at `startedAt`. Resolves the
   * total billed before this charge, or null when that hold is no longer open.
   */
  addVoiceBilledCredits: (sessionId: string, startedAt: Date, credits: number) => Promise<number | null>;

  /**
   * Oldest-first sessions whose voice credit hold was reserved before `startedBefore` (or, for a
   * realtime hold, before `realtimeStartedBefore`) and never settled, at most `limit` of them.
   * `realtime` marks a hold billed per response (it carries `voiceBilledCredits`).
   */
  findStaleVoiceHolds: (
    startedBefore: Date,
    realtimeStartedBefore: Date,
    limit: number
  ) => Promise<
    Array<{
      id: string;
      userId: string;
      voiceReservedCredits: number;
      voiceSessionStartedAt: Date;
      voiceConnectedAt: Date | null;
      voiceLastActivityAt: Date | null;
      realtime: boolean;
    }>
  >;

  /**
   * Record that the session's open voice call is connected and alive at `at`: sets
   * voiceConnectedAt the first time and advances voiceLastActivityAt. With `holdStartedAt`, only the
   * hold that started then is touched; with `realtimeOnly`, only a realtime hold (one carrying
   * voiceBilledCredits). Resolves false (and writes nothing) when no matching open hold exists.
   */
  recordVoiceActivity: (
    sessionId: string,
    at: Date,
    holdStartedAt?: Date | null,
    options?: { realtimeOnly?: boolean }
  ) => Promise<boolean>;

  /**
   * Atomically clear the voice hold that started at `startedAt`. Resolves, for the single caller
   * that cleared it, what realtime responses had billed against it (null for a hold never billed per
   * response); null when it was already settled or replaced by a newer call. With `realtimeOnly`,
   * a hold without the realtime marker (an ElevenLabs call) is left untouched and resolves null.
   */
  claimVoiceHold: (
    sessionId: string,
    startedAt: Date,
    options?: { realtimeOnly?: boolean }
  ) => Promise<{ billedCredits: number | null; payerId: string | null; apiKeyId: string | null } | null>;

  /**
   * Write a fresh call's hold, only while the session still holds `priorStartedAt` (the hold read
   * before the reserve was taken) or no hold at all. A realtime hold gets the billed-credits marker;
   * any other has it removed. Resolves false (and writes nothing) when a concurrent bootstrap won.
   */
  openVoiceHold: (
    sessionId: string,
    priorStartedAt: Date | null,
    hold: {
      voiceReservedCredits: number | null;
      voiceSessionStartedAt: Date;
      realtime: boolean;
      payerId: string;
      apiKeyId?: string;
    }
  ) => Promise<boolean>;
}
