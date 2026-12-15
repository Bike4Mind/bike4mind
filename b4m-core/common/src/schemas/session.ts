import { z } from 'zod';
import { KB_TOOL_LIMIT_MAX, KB_TOOL_LIMIT_MIN, MAX_TOOL_CALLS_CEILING } from '../constants/llmLimits';
import { DATA_LAKE_GROUNDING_MODES } from '../constants/dataLakes';
import {
  CHAT_HISTORY_ITEM_TYPES,
  QUEST_OUTCOME_ERROR_CODES,
  SESSION_ORIGIN_CHANNELS,
} from '../types/entities/SessionTypes';
import { PaginationQuerySchema, paginatedResponseSchema } from './pagination';
import { SESSION_RETENTION_MODES } from '../sessionRetention';

// Shared by the request and response schemas below - kept to one definition so the two
// can't quietly diverge on what a tag looks like.
const SessionTagSchema = z.object({ name: z.string(), strength: z.number() });

const kbToolLimit = z.number().int().min(KB_TOOL_LIMIT_MIN).max(KB_TOOL_LIMIT_MAX).optional();

/**
 * Request schema for PUT /api/sessions/{id}. This is the exact field allowlist
 * sessionService.updateSession enforces (b4m-core/services/src/sessionService/update.ts,
 * which extends this schema with `id`) - shared so the public contract can never
 * document a field the service silently drops, or vice versa.
 */
export const SessionUpdateRequestSchema = z.object({
  // .min(1): the service writes this with `name || session.name`, so an empty string
  // would silently no-op instead of erroring - reject it explicitly at the boundary.
  name: z.string().min(1).optional(),
  // Full replacement list of attached knowledge (fabFile) ids. Setting this together
  // with forceKnowledgeRetrieval: true is what turns on grounded retrieval for the session.
  // Not shape-checked on purpose: callers echo the stored list back (a rename PUTs the whole
  // session), so a legacy entry must not block an unrelated write. updateSession drops unusable
  // ids instead - see services/src/utils/objectIds.ts for why dropping beats rejecting.
  knowledgeIds: z.array(z.string()).optional(),
  artifactIds: z.array(z.string()).optional(),
  tags: z.array(SessionTagSchema).optional(),
  lastUsedModel: z
    .string()
    .min(1)
    .nullish()
    .describe(
      'Pin a specific model id, or omit/send null to leave the current pin unchanged. Sending null does NOT clear it.'
    ),
  // Data Lake mode toggles this on an existing session. surface is intentionally left out
  // (and unchanged) so the chat stays in the main sidebar list. See datalake-in-chat-mode design.
  forceKnowledgeRetrieval: z.boolean().optional(),
  // The active lake set. Named `lakeScope`, deliberately NOT `retrievalTags` (the stored field
  // this writes to) - a caller that echoes a whole session document back (a rename PUTs the
  // stored session as-is) then carries a `retrievalTags: []` Mongoose hydrates onto every session
  // that never touched this, and a same-named request field would read that echo as "ground on no
  // lake" for every such write. Naming the request field something the stored document does not
  // have makes that echo unspellable: `{ ...session, name }` has no `lakeScope` key to strip, so
  // the parse (a plain z.object) silently drops it, exactly as it always dropped an unknown key.
  //
  // Tri-state on ONE field rather than exposing the stored `lakeScopeExplicit` sidecar: a caller
  // who sent `[]` and forgot the flag would get the exact OPPOSITE of what they asked for (every
  // lake instead of none), which is not a contract to hand anyone. updateSession derives the
  // sidecar from which of the three arms this is.
  //
  // Not access-checked at this boundary on purpose - resolveLakeMemoryScope intersects these
  // against the caller's entitled tags at retrieval time, so an unreachable tag narrows the
  // scope rather than widening it, and rejecting it here would break the ordinary case of a
  // caller echoing back a scope it has since lost one lake of.
  lakeScope: z
    .array(z.string())
    .nullable()
    .optional()
    .describe(
      'The data lakes this session searches, as lake tags (the `datalake_tag` of each lake from ' +
        'GET /api/v1/data-lakes). Send a list to search only those lakes, `[]` to search no ' +
        'lake at all, or `null` to clear the choice so retrieval falls back to every lake you can ' +
        'reach. Omit to leave the current choice unchanged. Tags naming a lake you cannot reach ' +
        'are ignored at retrieval time rather than rejected here. A non-empty list also turns forced ' +
        'retrieval on for a session that has never set it, unless `forceKnowledgeRetrieval` is sent ' +
        'in the same request; a value the session already stores is left as it is. Conversely `[]` ' +
        'leaves a session with forced retrieval nothing to retrieve from, so its forced retrieval ' +
        'is skipped rather than run against every lake.'
    ),
  includeLibraryFiles: z
    .boolean()
    .optional()
    .describe(
      'Whether the session grounds on your own library (files you own, or that are shared with you ' +
        'or your groups) alongside its lakes. `false` confines retrieval to lake content, including when ' +
        "every lake is in scope; the session's attached files still reach the model and stay searchable " +
        'by its knowledge-base tools. Omit to leave it unchanged; ' +
        'while never set, the library is excluded only when a lake was picked for the session (Data ' +
        'Lakes mode or an explicit lake scope), not when lake tags were derived from an attached file. ' +
        'While `forceKnowledgeRetrieval` is `false` the library is included regardless; the stored value ' +
        'applies again once it is turned back on.'
    ),
  promptCacheTtl: z
    .enum(['5m', '1h'])
    .optional()
    .describe(
      'How long the prompt cache of this chat lives between messages: `5m` (the default) or `1h`. ' +
        'A 1-hour cache costs more to write and the same to read; it applies only on models that ' +
        'support it, and other models keep the 5-minute cache. Omit to leave it unchanged.'
    ),
  kbMaxSearches: kbToolLimit.describe(
    'Knowledge-base searches allowed per completion, 1-10. Omit to leave it unchanged; the default is 3.'
  ),
  kbMaxRetrieves: kbToolLimit.describe(
    'Knowledge-base retrieves allowed per completion, 1-10. Omit to leave it unchanged; the default is 2.'
  ),
  // Defaults to true, matching what every caller did before this flag existed. Pass
  // false when the session gained a file WITHOUT the user asking for it to travel -
  // an upload that lands in notebook context by default has consented to this
  // notebook, not to the whole project. (Mechanics/irreversibility are in .describe()
  // below - that text is what reaches the published spec, this comment isn't.)
  propagateToProjects: z
    .boolean()
    .optional()
    .describe(
      'Defaults to true when omitted. When knowledgeIds grows, the newly-added file ids are also ' +
        'appended to every project that contains this session, granting every member of that project ' +
        'access to those files. This propagation is append-only and cannot be undone through the UI - ' +
        'pass false if newly-attached files should not be shared with the project.'
    ),
});

export type SessionUpdateRequest = z.infer<typeof SessionUpdateRequestSchema>;

/** Most ids one bulk write request may carry; clients chunk larger selections into several requests. */
export const MAX_BULK_ITEMS = 100;

/** Path parameter for session-scoped endpoints, e.g. GET/PUT /api/sessions/{id}. */
export const SessionIdParamSchema = z.object({
  id: z.string().min(1),
});

/**
 * Practical response subset for GET and PUT /api/sessions/{id} - the fields a caller needs to
 * read a session or confirm an update took effect. ISession (types/entities/SessionTypes.ts) carries many
 * more server-internal fields not documented as public API surface here.
 */
export const SessionResponseSchema = z.object({
  id: z.string(),
  // Same value as `id`. Existing callers read `_id` off the create response.
  _id: z.string().optional(),
  name: z.string(),
  userId: z.string(),
  organizationId: z.string().optional(),
  knowledgeIds: z.array(z.string()).optional(),
  artifactIds: z.array(z.string()).optional(),
  tags: z.array(SessionTagSchema).optional(),
  forceKnowledgeRetrieval: z.boolean().optional(),
  // Both halves of the lake scope, because `retrievalTags` alone cannot be read back: Mongoose
  // hydrates an unset array to [], so "grounds on no lake" and "never chose" are the same value
  // on the wire. `lakeScopeExplicit` is what separates them, and a caller confirming a write
  // needs the same distinction the retrieval path uses (see resolveLakeMemoryScope).
  retrievalTags: z.array(z.string()).optional(),
  lakeScopeExplicit: z
    .boolean()
    .optional()
    .describe('True when `retrievalTags` is a deliberate choice, so an empty list means "no lake" rather than "any".'),
  includeLibraryFiles: z
    .boolean()
    .optional()
    .describe('Whether the session grounds on your own library alongside its lakes. Absent when never set.'),
  promptCacheTtl: z
    .enum(['5m', '1h'])
    .optional()
    .describe("The chat's prompt-cache lifetime. Absent when never set, which follows your default."),
  kbMaxSearches: kbToolLimit.describe('Knowledge-base searches allowed per completion. Absent uses the default of 3.'),
  kbMaxRetrieves: kbToolLimit.describe(
    'Knowledge-base retrieves allowed per completion. Absent uses the default of 2.'
  ),
  lastUsedModel: z.string().nullish(),
  retentionMode: z
    .enum(SESSION_RETENTION_MODES)
    .optional()
    .describe('`temporary` for a temporary chat. Absent on an ordinary notebook.'),
  // Plain z.date(), not z.coerce.date(): these are always set on a session (ISession has
  // them as required Date fields), and coerce accepts null (Date(null) -> epoch) which
  // zod-to-openapi then renders as a falsely-nullable field in the generated spec.
  firstCreated: z.date(),
  lastUpdated: z.date(),
  updatedAt: z
    .date()
    .optional()
    .describe(
      'When anything on the session last changed, including a rename or a delete. `lastUpdated` moves only ' +
        'with chat activity. Absent only on sessions older than this field.'
    ),
  deletedAt: z
    .date()
    .optional()
    .describe('Set only on a deleted session, which only `GET /api/v1/sessions` with `updated_since` returns.'),
});

export type SessionResponse = z.infer<typeof SessionResponseSchema>;

/** Request body for POST /api/v1/sessions/{id}/clone. */
// A bodiless POST reaches Next as '' (no content-type -> text/plain), not undefined, so '' is
// folded into "absent" before the default applies.
export const SessionCloneRequestSchema = z.preprocess(
  body => (body === '' ? undefined : body),
  z
    .object({
      targetSurface: z.string().nullable().optional(),
    })
    .default({})
);

export type SessionCloneRequest = z.infer<typeof SessionCloneRequestSchema>;

/** Query for GET /api/v1/sessions: the pagination convention plus flat filters. */
export const ListSessionsQuerySchema = PaginationQuerySchema.extend({
  search: z
    .string()
    .min(1)
    .max(200)
    .optional()
    .describe(
      'Case-insensitive substring match on the session name, its summary, or a tag name. Leading and trailing whitespace is ignored; a whitespace-only term lists all sessions.'
    ),
  surface: z
    .string()
    .min(1)
    .optional()
    .describe('Lists only sessions of this product surface. When omitted, only sessions with no surface are listed.'),
  origin: z
    .enum(SESSION_ORIGIN_CHANNELS)
    .optional()
    .describe('Lists only sessions created through this channel. `web` also matches sessions with no recorded origin.'),
  updated_since: z.iso
    .datetime({ offset: true })
    .optional()
    .describe(
      'Lists only sessions changed at or after this time, oldest change first, including deleted sessions ' +
        '(with `deletedAt` set) so a sync can drop its copy. Pass the latest `updatedAt` you have read, ' +
        'ideally minus a few minutes to absorb clock skew between servers; rows you already have come back ' +
        'and can be skipped.'
    ),
});

export type ListSessionsQuery = z.infer<typeof ListSessionsQuerySchema>;

export const ListSessionsResponseSchema = paginatedResponseSchema(SessionResponseSchema);

export type ListSessionsResponse = z.infer<typeof ListSessionsResponseSchema>;

/** Response for DELETE /api/sessions/{id}. */
export const SessionDeleteResponseSchema = z.object({
  newLastNotebookId: z
    .string()
    .nullable()
    .describe(
      "The caller's most recently updated remaining session, which the product UI opens next; null when none remains."
    ),
});

export type SessionDeleteResponse = z.infer<typeof SessionDeleteResponseSchema>;

/**
 * Request schema for POST /api/v1/sessions. Declares every client-settable field of
 * createSessionParametersSchema (b4m-core/services/src/sessionService/create.ts), which stays the
 * inner gate, plus the route-only `dataLakeId` and `preauthorizedLakeIds`. The copy-path fields
 * (`summary`, `summaryAt`, `summaryTrigger`, `taggedAt`, `clonedSourceId`, `forkedSourceId`) are
 * deliberately absent. A default (stripping) object: an unknown key is dropped, never rejected.
 */
export const CreateSessionRequestSchema = z.object({
  name: z.string(),
  organizationId: z
    .string()
    .min(1)
    .optional()
    .describe('Organization context for new content. Requires membership; immutable after creation.'),
  projectId: z.string().optional().describe('Adds the new session to this project.'),
  dataLakeId: z
    .string()
    .nullish()
    .describe(
      'Seeds retrieval defaults from this data lake and turns on forced retrieval. Get ids from `GET /api/v1/data-lakes`.'
    ),
  // Loose on purpose: the route ignores a non-array and filters non-string entries itself, so a
  // typed array would newly reject bodies it accepts today.
  preauthorizedLakeIds: z
    .unknown()
    .optional()
    .describe('Data lakes the caller manages, armed for this session. At most 10; requires management rights.'),
  knowledgeIds: z.array(z.string()).optional(),
  artifactIds: z.array(z.string()).optional(),
  agentIds: z.array(z.string()).optional(),
  systemPromptText: z.string().optional().describe('Write-only: never returned in a session response.'),
  systemPromptId: z.string().optional(),
  surface: z.string().optional(),
  enabledTools: z.array(z.string()).optional(),
  disabledTools: z.array(z.string()).optional(),
  disableUserIntegrations: z.boolean().optional(),
  forceKnowledgeRetrieval: z.boolean().optional(),
  retrievalTags: z.array(z.string()).optional(),
  lakeScopeExplicit: z.boolean().optional(),
  includeLibraryFiles: z.boolean().optional(),
  corpusGroundingMode: z
    .enum(DATA_LAKE_GROUNDING_MODES)
    .optional()
    .describe('Honored only when a lake is named by `retrievalTags` without `dataLakeId`.'),
  retrievalExcludeFilenameMarkers: z.array(z.string()).optional(),
  retrievalVectorizedOnly: z.boolean().optional(),
  citationStyle: z.enum(['named', 'indexed']).optional(),
  temperature: z.number().optional(),
  maxToolCalls: z.number().int().positive().max(MAX_TOOL_CALLS_CEILING).optional(),
  kbMaxSearches: kbToolLimit.describe('Knowledge-base searches allowed per completion. Absent uses the default of 3.'),
  kbMaxRetrieves: kbToolLimit.describe(
    'Knowledge-base retrieves allowed per completion. Absent uses the default of 2.'
  ),
  autoNamePlaceholder: z.string().optional(),
  tags: z.array(SessionTagSchema).optional(),
  lastUsedModel: z.string().nullish(),
  retentionMode: z
    .enum(SESSION_RETENTION_MODES)
    .optional()
    .describe(
      'Send `temporary` for a temporary chat: kept out of notebook lists and search, never shared, ' +
        'exported or used for memory, and deleted 30 days after it is created. `standard` or absent ' +
        'creates an ordinary notebook. A temporary chat never joins a project, so `projectId` is ignored.'
    ),
});

export type CreateSessionRequest = z.infer<typeof CreateSessionRequestSchema>;

/** Query for GET /api/v1/sessions/{id}/quests: the pagination convention plus the listing order. */
export const ListSessionQuestsQuerySchema = PaginationQuerySchema.extend({
  order: z
    .enum(['asc', 'desc'])
    .default('asc')
    .describe(
      'Listing order: `asc` is oldest first (the default), `desc` is newest first. A cursor only continues the order it was issued for.'
    ),
});

export type ListSessionQuestsQuery = z.infer<typeof ListSessionQuestsQuerySchema>;

/** An approval a tool is waiting on before it runs (confirm or cancel in the product UI). */
export const SessionQuestPendingActionSchema = z.object({
  tool: z.string().describe('The tool awaiting approval.'),
  params: z.record(z.string(), z.unknown()).describe('The arguments the tool would run with.'),
  ts: z.number().describe('When the approval was requested, in Unix milliseconds. It lapses after 15 minutes.'),
  customConnector: z
    .object({
      displayName: z.string().describe('The connection the call goes to, as named in the product.'),
      urlHost: z.string().describe('The host the connection sends the call to.'),
    })
    .optional()
    .describe(
      'Set when the tool belongs to a custom connector. Show it, so the call target is visible before approval.'
    ),
});

export type SessionQuestPendingAction = z.infer<typeof SessionQuestPendingActionSchema>;

/**
 * One turn of a session's conversation. A deliberately small projection of the stored quest: the
 * fields needed to render a chat history. Poll `GET /api/v1/quests/{id}` for a turn's files and tool output.
 */
export const SessionQuestSchema = z.object({
  id: z.string(),
  prompt: z.string().nullable().describe('What the user sent. Null for a turn that carries no prompt.'),
  reply: z
    .string()
    .nullable()
    .describe('The visible answer, as `GET /api/v1/quests/{id}` reports it. Null while there is none yet.'),
  status: z
    .enum(['pending', 'running', 'done', 'stopped'])
    .optional()
    .describe('`done` and `stopped` are terminal. Absent on turns written before status tracking.'),
  type: z
    .enum(CHAT_HISTORY_ITEM_TYPES)
    .optional()
    .describe('`error` marks a failed turn; `reply` then holds the failure text.'),
  errorCode: z
    .enum(QUEST_OUTCOME_ERROR_CODES)
    .optional()
    .describe('Machine-readable failure class, present only on `type: "error"` turns that have one.'),
  createdAt: z.date().describe('When the turn started; the sort key of the listing.'),
  creditsUsed: z.number().optional().describe('Credits billed for the turn. Absent until it is billed.'),
  pendingAction: SessionQuestPendingActionSchema.optional().describe(
    'Set while a tool awaits approval on this turn. Only the session owner is shown it; a session shared with you never carries it.'
  ),
});

export type SessionQuest = z.infer<typeof SessionQuestSchema>;

export const ListSessionQuestsResponseSchema = paginatedResponseSchema(SessionQuestSchema);

export type ListSessionQuestsResponse = z.infer<typeof ListSessionQuestsResponseSchema>;

/** Path parameters for /api/v1/sessions/{id}/messages/{messageId}. */
export const SessionMessageParamSchema = z.object({
  id: z.string().min(1),
  messageId: z.string().min(1),
});

/**
 * Request for PUT /api/v1/sessions/{id}/messages/{messageId}. The same field allowlist the handler
 * applies to the stored message; any other key is ignored.
 */
export const SessionMessageUpdateRequestSchema = z.object({
  reply: z.string().optional().describe('Replaces the stored reply text.'),
  replies: z.array(z.string()).optional().describe('Replaces the stored list of alternative replies.'),
  pinned: z.boolean().optional().describe('Pins or unpins the message.'),
  selectedChoiceIndex: z
    .number()
    .int()
    .min(0)
    .optional()
    .describe(
      'Index of the suggested choice that was picked. Only the pick is writable, only once, and only ' +
        'when it is inside the options the server stored; otherwise it is ignored.'
    ),
});

export type SessionMessageUpdateRequest = z.infer<typeof SessionMessageUpdateRequestSchema>;

/** Response for DELETE /api/v1/sessions/{id}/messages/{messageId}. */
export const SessionMessageDeleteResponseSchema = z.object({
  msg: z.string().describe('Confirmation text.'),
});

/**
 * Request for POST /api/v1/sessions/semantic-search. Defaults are declared here so the published
 * spec shows them.
 */
export const SessionSemanticSearchRequestSchema = z.object({
  query: z
    .string()
    .min(1)
    .regex(/\S/, 'query must contain a non-whitespace character')
    .describe('What to look for in the content of your sessions.'),
  minSimilarity: z
    .number()
    .min(0)
    .max(1)
    .default(0.3)
    .describe('Lowest cosine similarity a message needs to count as a match.'),
  topK: z.number().int().min(1).max(200).default(50).describe('Most sessions to return.'),
  hybridMode: z
    .boolean()
    .default(true)
    .describe('Require a keyword match before semantic ranking. `false` ranks every message by similarity alone.'),
  useReRanking: z
    .boolean()
    .default(false)
    .describe('Verify the best candidates with a language model and drop the ones it judges irrelevant.'),
});

export type SessionSemanticSearchRequest = z.infer<typeof SessionSemanticSearchRequestSchema>;

const SessionSemanticSearchScoreSchema = z.object({
  sessionId: z.string(),
  sessionName: z.string().optional(),
  maxSimilarity: z.number().describe('Cosine similarity of the best matching message.'),
  matchingMessages: z.number().int().describe('Messages in the session at or above `minSimilarity`.'),
  bestMatch: z
    .object({
      similarity: z.number(),
      snippet: z.string().describe('Opening of the best matching message, with its prompt and reply.'),
    })
    .optional(),
});

export const SessionSemanticSearchResponseSchema = z.object({
  sessionIds: z.array(z.string()).describe('Matching sessions, best first.'),
  count: z.number().int(),
  scores: z
    .array(SessionSemanticSearchScoreSchema)
    .optional()
    .describe('Per-session scores in the same order as `sessionIds`. Omitted when you have no sessions.'),
  partial: z
    .boolean()
    .optional()
    .describe('`true` when some messages were skipped because too many needed a fresh embedding.'),
  suggestSpider: z.boolean().optional().describe('`true` when many messages were skipped for that reason.'),
  debug: z
    .object({
      query: z.string(),
      correctedQuery: z.string().optional(),
      queryExpansionTimeMs: z.number().optional(),
      minSimilarity: z.number(),
      hybridMode: z.boolean(),
      keywords: z.array(z.string()),
      keywordMatchCount: z.number().int().nullable(),
      messagesWithEmbedding: z.number().int(),
      messagesGenerated: z.number().int(),
      messagesSkipped: z.number().int(),
      maxOnTheFlyEmbeddings: z.number().int(),
      reRankingUsed: z.boolean(),
      reRankingTimeMs: z.number().optional(),
      candidatesReRanked: z.number().int().optional(),
      candidatesFiltered: z.number().int().optional(),
    })
    .optional()
    .describe('How the search ran. Omitted when you have no sessions.'),
});

export type SessionSemanticSearchResponse = z.infer<typeof SessionSemanticSearchResponseSchema>;
