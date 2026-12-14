import { isAxiosError } from 'axios';
import { z } from 'zod';
import { B4mApiError, createClient, parseRetryAfterSeconds, type B4mClient, type JsonBody } from '@bike4mind/sdk';
import { ApiClient, NotAuthenticatedError } from '../auth/ApiClient.js';
import { isProviderKeyFailure } from '../auth/providerKeyFailure.js';
import type { ConfigStore } from '../storage/ConfigStore.js';
import {
  type ArtifactResource,
  CreateImageJobResponseSchema,
  ImageJobSchema,
  type PublicImageJob,
  generatedAudioResponseSchema,
  type GeneratedAudioResponse,
  type BatchPresignedUrlRequestInputType,
  type IBriefcasePrompt,
  ttsBase64ResponseSchema,
  type CitableSourceSchema,
  ttsResponseTooLargeSchema,
  supportedVoiceGenerationVendor,
  SLUG_OWNED_BY_OTHER,
  type ChatHistoryItemType,
  type CommentPolicy,
  type GeneratedFile,
  type PromptBatchQueryType,
  type PublishResult,
  type PublishScopeTier,
  type PublishVisibility,
  type QuestOutcomeErrorCode,
  type SessionDeleteResponse,
  type TTSRequest,
  type UploadUrlRequest,
  type UploadUrlResponse,
} from '@bike4mind/common';

export const NOTEBOOK_ID_PATTERN = /^[a-f0-9]{24}$/i;

const STOP_REPLY_TIMEOUT_MS = 10 * 1000;

/** Only the route is known here: the solver roster and limits are fetched at runtime. */
const SOLVER_ROUTE = '/api/premium-optihashi/quantum/solve';

/**
 * The catalog and the key-scope lookup run before the stdio handshake completes, so they must not
 * inherit the client's 10-minute default: a hung backend would otherwise stall `initialize` for every
 * user, entitled or not.
 */
const SOLVER_CATALOG_TIMEOUT_MS = 5 * 1000;

/** Bob's routes. Bob is deployed apart from the host, so a server may not serve them. */
const BOB_ROUTE = '/api/premium-bob';

/**
 * One Bob run as `GET bob-run?id=&view=agent` answers it. Every field the tools read is required or
 * nullable here, so a server that ignores `view=agent` (and answers the app's own shape) fails the
 * parse rather than reading as a run with no report.
 */
const bobAgentRunSchema = z.looseObject({
  runId: z.string(),
  url: z.string(),
  status: z.enum(['reading', 'ok', 'failed']),
  progress: z.object({ done: z.number(), total: z.number() }).nullish(),
  createdAt: z.string(),
  settledAt: z.string().nullish(),
  error: z.string().nullish(),
  scanOnly: z.string().nullish(),
  reportMarkdown: z.string().nullish(),
  appPath: z.string(),
  publishedPath: z.string().nullish(),
  visibility: z.string().nullish(),
});

export type BobAgentRun = z.infer<typeof bobAgentRunSchema>;

const bobAgentComparisonSchema = z.looseObject({
  comparisonId: z.string(),
  status: z.enum(['reading', 'ok', 'failed']),
  you: bobAgentRunSchema.nullable(),
  them: bobAgentRunSchema.nullable(),
  summaryMarkdown: z.string().nullish(),
  appPath: z.string(),
});

export type BobAgentComparison = z.infer<typeof bobAgentComparisonSchema>;

/**
 * One row of `GET bob-run?list=recent`: a single-site run or a two-site comparison (`you` and
 * `them` are the two URLs). A server that predates comparison rows sends runs with no `kind`.
 */
const bobRecentRowSchema = z.union([
  z.looseObject({
    kind: z.literal('run').optional(),
    runId: z.string(),
    url: z.string(),
    createdAt: z.string().nullish(),
  }),
  z.looseObject({
    kind: z.literal('comparison'),
    comparisonId: z.string(),
    you: z.string(),
    them: z.string(),
    createdAt: z.string().nullish(),
  }),
]);

export type BobRecentRow = z.infer<typeof bobRecentRowSchema>;

const bobRecentListSchema = z.object({ runs: z.array(z.unknown()) });

/** A start's 200 refusal: the daily cap or a credits refusal, in Bob's words. */
const bobRefusalSchema = z.object({ ok: z.literal(false), error: z.string() });

/** The account a Bob start bills: an org id, null for personal, absent for the caller's home org. */
export type BobOrganizationId = string | null | undefined;

const bobOrganizationField = (organizationId: BobOrganizationId) =>
  organizationId === undefined ? {} : { organizationId };

const keyScopeListSchema = z.array(
  z.object({
    keyPrefix: z.string().optional(),
    scopes: z.array(z.string()).optional(),
    status: z.string().optional(),
  })
);

/**
 * An empty or dot-segment id collapses `/api/sessions/{id}` to `/api/sessions`, whose DELETE wipes every
 * notebook the caller owns, so write paths refuse anything that is not an ObjectId before any request.
 */
function writableNotebookId(notebookId: string): string {
  if (!NOTEBOOK_ID_PATTERN.test(notebookId)) {
    throw new Error(`Invalid notebook id: ${JSON.stringify(notebookId)}`);
  }
  return notebookId;
}

/**
 * A Bike4Mind notebook (session) as returned by the REST API. Only the fields the
 * MCP tools surface are typed; the rest pass through untouched.
 */
export interface RawNotebook {
  id: string;
  name?: string;
  lastUsedModel?: string | null;
  createdAt?: string;
  updatedAt?: string;
  firstCreated?: string;
  lastUpdated?: string;
  [key: string]: unknown;
}

/** `{ data, hasMore }` list envelope; the API may also return a bare array. */
interface ListEnvelope<T> {
  data: T[];
  hasMore?: boolean;
  total?: number;
}

/** The `wait: false` chat ACK: the turn is queued, its outcome arrives on the quest poll. */
export interface ChatAckResponse {
  id: string;
  status: string;
  // The requested model; the quest poll carries no model field.
  model?: string;
  // The notebook the turn was recorded in. An API-key caller that sent no `sessionId` (and any
  // caller sending `newConversation: true`) gets a freshly created notebook's id here.
  sessionId?: string;
  [key: string]: unknown;
}

export interface QuestResponse {
  id: string;
  status: string;
  sessionId: string;
  // `reply` is the visible answer text, `replies` the raw reply slots. Both are persisted while the
  // turn streams, so a running quest may already carry partial text.
  reply?: string | null;
  replies?: string[];
  // A failed turn still finishes `status: 'done'` with the explanation in the reply text, so
  // `type: 'error'` is the only reliable failure signal; `errorCode` names the reason only for the
  // failures that have one (billing, a moderation refusal) and its absence never means success.
  type?: ChatHistoryItemType;
  errorCode?: QuestOutcomeErrorCode;
  // Generated-file basenames, and `files` resolves each to a short-lived presigned URL (valid for
  // about an hour).
  images?: string[];
  files?: GeneratedFile[];
  // Sources the reply was grounded in (`CitableSourceSchema` in @bike4mind/common).
  promptMeta?: { citables?: RawCitable[]; [key: string]: unknown } | null;
  [key: string]: unknown;
}

export type RawCitable = z.infer<typeof CitableSourceSchema> & { [key: string]: unknown };

/** One matching session from POST /api/sessions/semantic-search (`scores` entries). */
export interface SessionScore {
  sessionId: string;
  sessionName?: string;
  maxSimilarity: number;
  matchingMessages: number;
  [key: string]: unknown;
}

interface SemanticSearchResponse {
  sessionIds: string[];
  count: number;
  scores?: SessionScore[];
  [key: string]: unknown;
}

export interface RawFile {
  id: string;
  fileName?: string;
  [key: string]: unknown;
}

/** Arguments for POST /api/ai/sound-effects; mirrors `soundEffectsRequestSchema`. */
export interface SoundEffectArgs {
  provider: string;
  text: string;
  durationSeconds?: number;
  promptInfluence?: number;
  format?: string;
}

/** A data lake as returned by GET /api/v1/data-lakes (`DataLakeResource`, snake_case). */
export interface RawDataLake {
  id: string;
  name: string;
  slug: string;
  datalake_tag?: string;
  description?: string | null;
  built_in?: boolean;
  status?: string;
  file_count?: number;
  can_manage?: boolean;
  access_reason?: string;
  is_followed?: boolean;
  [key: string]: unknown;
}

/** Arguments for POST /api/v1/image-jobs (always `mode: 'generate'`, one image); a subset of `CreateImageJobBody`. */
export interface GenerateImageArgs {
  prompt: string;
  model: string;
  size?: string;
}

export interface RawProject {
  id: string;
  name?: string;
  createdAt?: string;
  updatedAt?: string;
  [key: string]: unknown;
}

export interface RawArtifact {
  id: string;
  title?: string;
  [key: string]: unknown;
}

/**
 * GET /api/artifacts answers with an offset-based envelope of its own rather than
 * the `{ data, hasMore }` shape every other list route uses, so {@link ListEnvelope}
 * and `toList` do not apply here.
 */
interface ArtifactListEnvelope {
  artifacts: RawArtifact[];
  pagination?: { total: number; limit: number; offset: number; hasMore: boolean };
}

/** GET /api/artifacts/:id response; `content` ships only when includeContent=true. */
export interface ArtifactWithContent {
  artifact: RawArtifact;
  content?: unknown;
}

export interface CreateArtifactArgs {
  type: ArtifactResource['type'];
  title: string;
  content: string;
  description?: string;
  notebookId?: string;
  projectId?: string;
  tags?: string[];
}

export interface CreatedArtifact {
  id: string;
  type: ArtifactResource['type'];
  title: string;
  version: number;
  notebookId?: string;
  projectId?: string;
  createdAt: string;
}

/** Where an artifact is already published, from GET /api/publish/artifacts?sourceArtifactId. */
export interface ExistingPublication {
  publicId: string;
  tier: PublishScopeTier;
  scopeId: string;
  slug: string;
  visibility: PublishVisibility;
  description?: string;
  commentPolicy?: CommentPolicy;
}

/**
 * A Briefcase prompt. Catalog entries are metadata only; `promptText` ships only
 * on the by-id fetch. Name/description are picked from the stored
 * `IBriefcasePrompt` so an upstream rename is a compile error here, not a silent
 * passthrough.
 */
export type RawBriefcasePrompt = Pick<IBriefcasePrompt, 'name' | 'description'> & {
  id: string;
  promptText?: string;
};

interface Page {
  limit: number;
  cursor?: string;
}

const pageQuery = ({ limit, cursor }: Page) => ({ limit, ...(cursor ? { cursor } : {}) });

/**
 * Typed wrapper over {@link ApiClient} exposing exactly the Bike4Mind REST
 * endpoints the MCP tools call. All routes are `baseApi()` routes that accept
 * either an OAuth JWT or an instance API key, so a caller supplies whichever it
 * has via the underlying ApiClient.
 *
 * Operations with a public contract go through `@bike4mind/sdk` (`this.sdk`), whose fetch is the
 * ApiClient's, so auth and refresh are shared. The axios `this.client` calls are routes with no public
 * contract, plus four that do have one but whose v1 shape would change the MCP output: the session and
 * project lists (v1 pages by cursor, the tools by page number) and getFile/getProject (the tools return the
 * whole document; v1 is a narrower snake_case resource).
 */
export class B4mApiClient {
  private readonly client: ApiClient;
  private readonly sdk: B4mClient;
  readonly baseURL: string;
  private readonly apiKey?: string;

  constructor(baseURL: string, configStore?: ConfigStore, apiKey?: string) {
    this.baseURL = baseURL;
    this.apiKey = apiKey;
    this.client = new ApiClient(baseURL, configStore, apiKey);
    this.sdk = createClient({ baseUrl: baseURL, fetch: this.client.fetch });
  }

  private toList<T>(result: T[] | ListEnvelope<T>): { data: T[]; hasMore: boolean } {
    if (Array.isArray(result)) {
      return { data: result, hasMore: false };
    }
    return { data: result.data ?? [], hasMore: result.hasMore ?? false };
  }

  async listNotebooks(args: {
    search?: string;
    limit: number;
    page?: number;
  }): Promise<{ data: RawNotebook[]; hasMore: boolean }> {
    const result = await this.client.get<RawNotebook[] | ListEnvelope<RawNotebook>>('/api/sessions', {
      params: {
        ...(args.search ? { search: args.search } : {}),
        pagination: { page: args.page ?? 1, limit: args.limit },
      },
    });
    return this.toList(result);
  }

  async getNotebook(notebookId: string): Promise<RawNotebook> {
    return this.sdk.call('getSession', { params: { id: notebookId } });
  }

  async createNotebook(args: { name: string; projectId?: string; dataLakeId?: string }): Promise<RawNotebook> {
    return this.sdk.call('createSession', {
      body: {
        name: args.name,
        ...(args.projectId ? { projectId: args.projectId } : {}),
        ...(args.dataLakeId ? { dataLakeId: args.dataLakeId } : {}),
      },
    });
  }

  async renameNotebook(notebookId: string, name: string): Promise<RawNotebook> {
    return this.sdk.call('updateSession', { params: { id: writableNotebookId(notebookId) }, body: { name } });
  }

  /** Returns the new (cloned) notebook. */
  async cloneNotebook(notebookId: string): Promise<RawNotebook> {
    return this.sdk.call('cloneSession', { params: { id: writableNotebookId(notebookId) }, body: {} });
  }

  async deleteNotebook(notebookId: string): Promise<SessionDeleteResponse> {
    const res = await this.sdk.call('deleteSession', {
      params: { id: writableNotebookId(notebookId) },
      redirect: 'manual',
    });
    // A key with an exposure ceiling gets 202: the delete waits for the owner's approval at confirm_url.
    if ('confirm_url' in res) {
      throw new Error(`Deleting this notebook needs the owner's approval first: ${res.confirm_url}`);
    }
    return res;
  }

  /** GET /api/v1/data-lakes is cursor-paginated (`{ data, next_cursor }` body), so `toList` does not apply. */
  async listDataLakes(args: {
    limit: number;
    cursor?: string;
    public_lakes?: 'all' | 'followed';
  }): Promise<{ data: RawDataLake[]; nextCursor: string | null }> {
    const result = await this.sdk.call('listDataLakes', {
      query: {
        limit: args.limit,
        ...(args.cursor ? { cursor: args.cursor } : {}),
        ...(args.public_lakes ? { public_lakes: args.public_lakes } : {}),
      },
    });
    return { data: result.data ?? [], nextCursor: result.next_cursor ?? null };
  }

  /** GET /api/v1/public-data-lakes: the public catalog, cursor-paginated. */
  async listPublicDataLakes(args: { limit: number; cursor?: string; search?: string }) {
    const result = await this.sdk.call('listPublicDataLakes', {
      query: {
        limit: args.limit,
        ...(args.cursor ? { cursor: args.cursor } : {}),
        ...(args.search ? { search: args.search } : {}),
      },
    });
    return { data: result.data ?? [], nextCursor: result.next_cursor ?? null };
  }

  async followLake(lakeId: string) {
    return this.sdk.call('followDataLake', { params: { id: lakeId } });
  }

  async unfollowLake(lakeId: string) {
    return this.sdk.call('unfollowDataLake', { params: { id: lakeId } });
  }

  async listResearchConfigs(lakeId: string, page: Page) {
    const result = await this.sdk.call('listDataLakeResearchConfigs', {
      params: { id: lakeId },
      query: pageQuery(page),
    });
    return { data: result.data ?? [], nextCursor: result.next_cursor ?? null };
  }

  async getResearchConfig(lakeId: string, configId: string) {
    return (await this.sdk.call('getDataLakeResearchConfig', { params: { id: lakeId, config_id: configId } })).data;
  }

  async createResearchConfig(lakeId: string, body: JsonBody<'createDataLakeResearchConfig'>) {
    return (await this.sdk.call('createDataLakeResearchConfig', { params: { id: lakeId }, body })).data;
  }

  async updateResearchConfig(lakeId: string, configId: string, body: JsonBody<'updateDataLakeResearchConfig'>) {
    return (await this.sdk.call('updateDataLakeResearchConfig', { params: { id: lakeId, config_id: configId }, body }))
      .data;
  }

  async deleteResearchConfig(lakeId: string, configId: string): Promise<void> {
    await this.sdk.call('deleteDataLakeResearchConfig', {
      params: { id: lakeId, config_id: configId },
      redirect: 'manual',
    });
  }

  async moveResearchSite(lakeId: string, configId: string, body: JsonBody<'moveDataLakeResearchSite'>) {
    return (await this.sdk.call('moveDataLakeResearchSite', { params: { id: lakeId, config_id: configId }, body }))
      .data;
  }

  async startResearchRun(lakeId: string, configId: string) {
    return (await this.sdk.call('startDataLakeResearchRun', { params: { id: lakeId }, body: { config_id: configId } }))
      .data;
  }

  async getResearchRun(lakeId: string, runId: string) {
    return (await this.sdk.call('getDataLakeResearchRun', { params: { id: lakeId, run_id: runId } })).data;
  }

  async listResearchRuns(lakeId: string, page: Page) {
    const result = await this.sdk.call('listDataLakeResearchRuns', { params: { id: lakeId }, query: pageQuery(page) });
    return { data: result.data ?? [], nextCursor: result.next_cursor ?? null };
  }

  async listProposals(lakeId: string, args: Page & { status?: 'pending' | 'approved' | 'declined' }) {
    const result = await this.sdk.call('listDataLakeProposals', {
      params: { id: lakeId },
      query: { ...pageQuery(args), ...(args.status ? { status: args.status } : {}) },
    });
    return { data: result.data ?? [], nextCursor: result.next_cursor ?? null };
  }

  async decideProposal(lakeId: string, proposalId: string, body: JsonBody<'decideDataLakeProposal'>) {
    return this.sdk.call('decideDataLakeProposal', { params: { id: lakeId, proposal_id: proposalId }, body });
  }

  async getConfigHistory(lakeId: string, limit?: number, includeFiles?: boolean) {
    return (
      await this.sdk.call('getDataLakeConfigHistory', {
        params: { id: lakeId },
        query: { ...(limit === undefined ? {} : { limit }), ...(includeFiles ? { include: 'files' as const } : {}) },
      })
    ).data;
  }

  async undoConfigChange(lakeId: string, eventId: string) {
    return this.sdk.call('undoDataLakeConfigChange', { params: { id: lakeId, event_id: eventId } });
  }

  async listFunctions(limit: number, cursor?: string) {
    return this.sdk.call('listFunctions', { query: { limit, ...(cursor ? { cursor } : {}) }, redirect: 'manual' });
  }

  async getFunction(id: string) {
    return (await this.sdk.call('getFunction', { params: { id }, redirect: 'manual' })).data;
  }

  async invokeFunction(id: string, input: Record<string, unknown>) {
    return this.sdk.call('invokeFunction', { params: { id }, body: { input }, redirect: 'manual' });
  }

  async sendChat(args: {
    notebookId?: string;
    message: string;
    model?: string;
    systemPrompt?: string;
  }): Promise<ChatAckResponse> {
    const body: JsonBody<'sendChatMessage'> = {
      // No notebookId means "start a fresh conversation": without newConversation a JWT caller
      // would post into the user's last-opened notebook (the very context bleed this endpoint was
      // fixed to remove for API keys). The new notebook's id comes back in the response.
      ...(args.notebookId ? { sessionId: args.notebookId } : { newConversation: true }),
      message: args.message,
      ...(args.model ? { model: args.model } : {}),
      ...(args.systemPrompt ? { systemPrompt: args.systemPrompt } : {}),
      // Queue the turn and poll its quest rather than hold one request open for the whole
      // completion, so the tool can report progress and honour cancellation while it waits.
      wait: false,
    };
    return this.sdk.call('sendChatMessage', { body });
  }

  async getQuest(questId: string): Promise<QuestResponse> {
    // The spec types `promptMeta` as an open record; QuestResponse narrows the citables the tools read.
    return (await this.sdk.call('getQuest', { params: { id: questId } })) as QuestResponse;
  }

  /** Stop one generating turn. A server that predates `questId` stops the notebook's latest turn. */
  async stopReply(notebookId: string, questId: string): Promise<unknown> {
    // Sent while the MCP client's cancel is in flight, so it gets a short bound, not the 10-minute default.
    return this.client.post(
      `/api/sessions/${writableNotebookId(notebookId)}/chat/stop-reply`,
      { questId },
      { timeout: STOP_REPLY_TIMEOUT_MS }
    );
  }

  async searchKnowledgeBase(args: { query: string; limit: number; minSimilarity?: number }): Promise<SessionScore[]> {
    const result = await this.client.post<SemanticSearchResponse>('/api/sessions/semantic-search', {
      query: args.query,
      topK: args.limit,
      ...(args.minSimilarity !== undefined ? { minSimilarity: args.minSimilarity } : {}),
    });
    return result.scores ?? [];
  }

  async listFiles(args: {
    search?: string;
    limit: number;
    page?: number;
  }): Promise<{ data: RawFile[]; hasMore: boolean }> {
    const result = await this.client.get<RawFile[] | ListEnvelope<RawFile>>('/api/files/search', {
      params: {
        ...(args.search ? { search: args.search } : {}),
        pagination: { page: args.page ?? 1, limit: args.limit },
      },
    });
    return this.toList(result);
  }

  async getFile(fileId: string): Promise<RawFile> {
    return this.client.get<RawFile>(`/api/files/${encodeURIComponent(fileId)}`);
  }

  async requestFileUpload(file: BatchPresignedUrlRequestInputType['files'][number]): Promise<{
    files: { fileId: string; url: string }[];
  }> {
    return this.client.post('/api/files/generate-presigned-urls-batch', { files: [file] });
  }

  async uploadFileBytes(uploadUrl: string, bytes: Buffer, mimeType: string): Promise<void> {
    // Create-only: the URL names a freshly minted key, and S3 refuses a create-only presign without it.
    const headers = { 'Content-Type': mimeType, 'If-None-Match': '*' };
    if (uploadUrl.startsWith('//')) throw new Error('Unexpected file upload URL');
    const url = new URL(uploadUrl, this.baseURL);
    if (uploadUrl.startsWith('/')) {
      if (url.origin !== new URL(this.baseURL).origin || !/^\/api\/files\/[^/]+\/upload$/.test(url.pathname)) {
        throw new Error('Unexpected file upload proxy URL');
      }
      await this.client.put(url.pathname, bytes, { headers });
      return;
    }
    if (url.protocol !== 'https:' && url.protocol !== 'http:') throw new Error('Unexpected file upload URL');
    const res = await fetch(url, { method: 'PUT', headers, body: bytes });
    if (!res.ok) throw new Error(`file upload failed (${res.status})`);
  }

  async deleteFile(fileId: string): Promise<void> {
    await this.client.delete(`/api/files/${encodeURIComponent(fileId)}`);
  }

  async attachFileToProject(fileId: string, projectId: string): Promise<void> {
    await this.client.post(`/api/projects/${encodeURIComponent(projectId)}/files`, { fileIds: [fileId] });
  }

  /** Generate a sound effect. The SDK requests base64 and rebuilds an old server's raw-bytes answer. */
  async generateSoundEffect(args: SoundEffectArgs): Promise<GeneratedAudioResponse> {
    const body = {
      provider: args.provider,
      text: args.text,
      ...(args.durationSeconds !== undefined ? { durationSeconds: args.durationSeconds } : {}),
      ...(args.promptInfluence !== undefined ? { promptInfluence: args.promptInfluence } : {}),
      ...(args.format ? { format: args.format } : {}),
    } as Parameters<B4mClient['soundEffects']>[0];
    return generatedAudioResponseSchema.parse(await this.sdk.soundEffects(body));
  }

  async synthesizeSpeech(args: Omit<TTSRequest, 'encoding'>) {
    const result = await this.sdk.tts(args as Parameters<B4mClient['tts']>[0]);
    if (result.kind === 'audio') {
      return { kind: 'audio' as const, data: ttsBase64ResponseSchema.parse(result.data) };
    }
    // Only a server predating the oversized-audio URL offload puts a saved copy on the 413. The billed audio is
    // then only reachable through its FabFile, so keep the id even when no signed URL was minted.
    const oversized = ttsResponseTooLargeSchema.parse(result.data);
    const fallbackFrom = supportedVoiceGenerationVendor.safeParse(result.fallbackFrom);
    return {
      kind: 'saved-too-large' as const,
      data: { ...oversized, fabFileId: result.data.fabFileId },
      ...(fallbackFrom.success ? { fallbackFrom: fallbackFrom.data } : {}),
    };
  }

  /** Start one image job. `idempotencyKey` makes a retried submit return the same job, not a second bill. */
  async createImageJob(args: GenerateImageArgs, idempotencyKey: string): Promise<PublicImageJob> {
    const body = {
      model: args.model,
      mode: 'generate',
      prompt: args.prompt,
      count: 1,
      ...(args.size ? { size: args.size } : {}),
    } as JsonBody<'createImageJob'>;
    const response = await this.sdk.call('createImageJob', { body, headers: { 'Idempotency-Key': idempotencyKey } });
    const [job] = CreateImageJobResponseSchema.parse(response).data;
    if (!job) throw new Error('the server accepted the image request but returned no job');
    return job;
  }

  async getImageJob(jobId: string): Promise<PublicImageJob> {
    return ImageJobSchema.parse(await this.sdk.call('getImageJob', { params: { id: jobId } }));
  }

  /** Ask the server to cancel a job. A running job refuses (409) and finishes, so callers treat this as best effort. */
  async cancelImageJob(jobId: string): Promise<PublicImageJob> {
    return ImageJobSchema.parse(await this.sdk.call('cancelImageJob', { params: { id: jobId } }));
  }

  async listProjects(args: {
    search?: string;
    limit: number;
    page?: number;
  }): Promise<{ data: RawProject[]; hasMore: boolean }> {
    const result = await this.client.get<RawProject[] | ListEnvelope<RawProject>>('/api/projects', {
      params: {
        ...(args.search ? { search: args.search } : {}),
        pagination: { page: args.page ?? 1, limit: args.limit },
      },
    });
    return this.toList(result);
  }

  async getProject(projectId: string): Promise<RawProject> {
    return this.client.get<RawProject>(`/api/projects/${encodeURIComponent(projectId)}`);
  }

  async createProject(args: {
    name: string;
    description: string;
    sessionIds?: string[];
    fileIds?: string[];
  }): Promise<RawProject> {
    const project = await this.sdk.call('createProject', {
      body: {
        name: args.name,
        description: args.description,
        ...(args.sessionIds?.length ? { session_ids: args.sessionIds } : {}),
        ...(args.fileIds?.length ? { file_ids: args.fileIds } : {}),
      },
    });
    return {
      id: project.id,
      name: project.name,
      description: project.description,
      sessionIds: project.session_ids,
      fileIds: project.file_ids,
      createdAt: project.created_at ?? undefined,
      updatedAt: project.updated_at ?? undefined,
    };
  }

  /**
   * GET /api/artifacts takes flat `limit`/`offset` params (not the nested
   * `pagination` object the session/file/project routes use) and hard-caps
   * `limit` at 100 via a strict zod parse, so callers must not exceed it.
   */
  async listArtifacts(args: {
    search?: string;
    limit: number;
    offset?: number;
  }): Promise<{ data: RawArtifact[]; hasMore: boolean }> {
    const result = await this.client.get<ArtifactListEnvelope>('/api/artifacts', {
      params: {
        ...(args.search ? { search: args.search } : {}),
        limit: args.limit,
        offset: args.offset ?? 0,
      },
    });
    return { data: result.artifacts ?? [], hasMore: result.pagination?.hasMore ?? false };
  }

  async getArtifact(artifactId: string): Promise<ArtifactWithContent> {
    // The route tests `req.query.includeContent === 'true'` as a string, and omits
    // content entirely otherwise, so send the literal string.
    return this.client.get<ArtifactWithContent>(`/api/artifacts/${encodeURIComponent(artifactId)}`, {
      params: { includeContent: 'true' },
    });
  }

  /** POST /api/v1/artifacts: creates a private artifact at version 1. */
  async createArtifact(args: CreateArtifactArgs): Promise<CreatedArtifact> {
    const artifact = await this.sdk.call('createArtifact', {
      body: {
        type: args.type,
        title: args.title,
        content: args.content,
        ...(args.description !== undefined ? { description: args.description } : {}),
        ...(args.notebookId ? { session_id: args.notebookId } : {}),
        ...(args.projectId ? { project_id: args.projectId } : {}),
        ...(args.tags?.length ? { tags: args.tags } : {}),
      },
    });
    return {
      id: artifact.id,
      type: artifact.type,
      title: artifact.title,
      version: artifact.version,
      notebookId: artifact.session_id ?? undefined,
      projectId: artifact.project_id ?? undefined,
      createdAt: artifact.created_at,
    };
  }

  /**
   * The caller's own most recent publication of an artifact, or null. The route is
   * owner-scoped for `sourceArtifactId`, so another user's page never matches.
   */
  async findPublishedArtifact(artifactId: string): Promise<ExistingPublication | null> {
    const result = await this.client.get<{ artifacts?: ExistingPublication[] }>('/api/publish/artifacts', {
      params: { sourceArtifactId: artifactId, limit: 1 },
    });
    return result.artifacts?.[0] ?? null;
  }

  /** POST /api/publish/artifact/upload-url: opens a publish draft and mints one upload URL per file. */
  async requestPublishUpload(request: UploadUrlRequest): Promise<UploadUrlResponse> {
    return this.client.post<UploadUrlResponse>('/api/publish/artifact/upload-url', request);
  }

  /**
   * PUT one draft file to the URL upload-url minted. Plain fetch, never the app
   * client: that client injects auth headers, which break an S3 presigned
   * signature. Self-host mints a relative proxy URL, so resolve against baseURL,
   * and sends its upload token in the `headers` the entry came with.
   */
  async uploadPublishDraftFile(
    upload: Pick<UploadUrlResponse['uploadUrls'][number], 'url' | 'headers'>,
    body: string,
    mimeType: string
  ): Promise<void> {
    const res = await fetch(new URL(upload.url, this.baseURL), {
      method: 'PUT',
      headers: { ...upload.headers, 'Content-Type': mimeType },
      body,
    });
    if (!res.ok) throw new Error(`publish upload failed (${res.status})`);
  }

  /** POST /api/publish/artifact/finalize: validates the uploaded draft and makes it live. */
  async finalizePublish(draftId: string): Promise<PublishResult> {
    return this.client.post<PublishResult>('/api/publish/artifact/finalize', { draftId });
  }

  /**
   * POST /api/briefcase/catalog: a key -> prompts map, one entry per query key.
   *
   * The route runs csrfProtection, which exempts API-key requests but rejects a
   * login (JWT bearer) request that carries no Origin - and Node sends none. CSRF
   * defends browsers, so a non-browser client naming the backend's own origin is
   * the intended pass, not a bypass.
   */
  async getBriefcaseCatalog(
    queries: readonly PromptBatchQueryType[]
  ): Promise<Record<string, RawBriefcasePrompt[] | undefined>> {
    const result = await this.client.post<{ catalog: Record<string, RawBriefcasePrompt[]> }>(
      '/api/briefcase/catalog',
      { queries },
      { headers: { Origin: new URL(this.baseURL).origin } }
    );
    return result.catalog;
  }

  async getBriefcasePrompt(promptId: string): Promise<RawBriefcasePrompt> {
    const result = await this.client.get<{ prompt: RawBriefcasePrompt }>(
      `/api/briefcase/prompts/${encodeURIComponent(promptId)}`
    );
    return result.prompt;
  }

  /**
   * Scopes held by the API key this client authenticates with, read from the caller's own key list by
   * matching the key's stored prefix. Undefined for a login (JWT) caller, who has no scopes to check;
   * an empty list when the key is not found or cannot be told apart from another, so a caller that cannot be
   * identified is never treated as scoped. Stored prefixes differ in length (older keys keep a shorter one),
   * and the list can include other keys, so the longest matching prefix wins and a tie at that length is refused.
   * A key that may not list keys (403: the list needs `api-keys:manage`) reads its scopes from the refusal's
   * `X-Api-Key-Scopes` header instead, and gets undefined from a server that sends none.
   */
  getOwnKeyScopes(): Promise<string[] | undefined> {
    // One lookup per client, shared by every tool group that asks at startup; a failure is not kept.
    this.ownKeyScopes ??= this.readOwnKeyScopes().catch(error => {
      this.ownKeyScopes = undefined;
      throw error;
    });
    return this.ownKeyScopes;
  }

  private ownKeyScopes?: Promise<string[] | undefined>;

  private async readOwnKeyScopes(): Promise<string[] | undefined> {
    const apiKey = this.apiKey;
    if (!apiKey) return undefined;
    let response: unknown;
    try {
      response = await this.client.get<unknown>('/api/user-api-keys', { timeout: SOLVER_CATALOG_TIMEOUT_MS });
    } catch (error) {
      if (httpFailure(error)?.status === 403) return scopesFromHeader(error);
      throw error;
    }
    const keys = keyScopeListSchema.parse(response);
    const matches = keys.filter(k => k.status === 'active' && !!k.keyPrefix && apiKey.startsWith(k.keyPrefix));
    const longest = matches.reduce((length, key) => Math.max(length, key.keyPrefix?.length ?? 0), 0);
    const best = matches.filter(k => k.keyPrefix?.length === longest);
    return best.length === 1 ? (best[0].scopes ?? []) : [];
  }

  /** GET on the entitlement-gated solver route: the runnable rosters and limits for this caller. */
  async getSolverCatalog(): Promise<unknown> {
    return this.client.get<unknown>(SOLVER_ROUTE, { timeout: SOLVER_CATALOG_TIMEOUT_MS });
  }

  /** POST on the same route: run a bounded solver race. The body is validated server-side. */
  async runSolverRace(body: Record<string, unknown>): Promise<unknown> {
    return this.client.post<unknown>(SOLVER_ROUTE, body);
  }

  /** GET the tools the server advertises for this caller (overlay routes the CLI has no code for). */
  async getToolManifest(): Promise<unknown> {
    return this.client.get<unknown>('/api/mcp/tools', { timeout: SOLVER_CATALOG_TIMEOUT_MS });
  }

  /** Call a route named by a manifest entry. `query` and `body` are already split by the caller. */
  async callManifestRoute(
    method: 'GET' | 'POST' | 'PATCH',
    path: string,
    parts: { query?: Record<string, unknown>; body?: Record<string, unknown> }
  ): Promise<unknown> {
    if (method === 'GET') return this.client.get<unknown>(path, { params: parts.query });
    if (method === 'POST') return this.client.post<unknown>(path, parts.body, { params: parts.query });
    // ApiClient has no patch(); the raw axios instance keeps the same auth and refresh interceptors.
    const response = await this.client.getAxiosInstance().patch<unknown>(path, parts.body, { params: parts.query });
    return response.data;
  }

  /** POST bob-run: start one site read under a caller-minted run id. Throws Bob's words on a refusal. */
  async startBobRun(args: { url: string; runId: string; organizationId?: BobOrganizationId }): Promise<void> {
    const body = { url: args.url, runId: args.runId, ...bobOrganizationField(args.organizationId) };
    throwBobRefusal(await this.client.post<unknown>(`${BOB_ROUTE}/bob-run`, body));
  }

  async getBobRun(runId: string): Promise<BobAgentRun> {
    const result = await this.client.get<unknown>(`${BOB_ROUTE}/bob-run`, { params: { id: runId, view: 'agent' } });
    return this.parseBobView(z.object({ run: bobAgentRunSchema }), result, 'run').run;
  }

  /** POST bob-compare: start a read of each site, linked as one comparison. Throws Bob's words on a refusal. */
  async startBobComparison(args: {
    comparisonId: string;
    you: { url: string; runId: string };
    them: { url: string; runId: string };
    organizationId?: BobOrganizationId;
  }): Promise<void> {
    const { organizationId, ...ids } = args;
    const body = { ...ids, ...bobOrganizationField(organizationId) };
    throwBobRefusal(await this.client.post<unknown>(`${BOB_ROUTE}/bob-compare`, body));
  }

  async getBobComparison(comparisonId: string): Promise<BobAgentComparison> {
    const result = await this.client.get<unknown>(`${BOB_ROUTE}/bob-compare`, {
      params: { id: comparisonId, view: 'agent' },
    });
    return this.parseBobView(z.object({ comparison: bobAgentComparisonSchema }), result, 'comparison').comparison;
  }

  /** POST bob-recheck: re-run one check of a run against its site. Answers with the new reading. */
  async recheckBob(args: { runId: string; checkId: string }): Promise<unknown> {
    const result = await this.client.post<{ recheck?: unknown }>(`${BOB_ROUTE}/bob-recheck`, args);
    throwBobRefusal(result);
    return result.recheck;
  }

  /**
   * GET bob-run?list=recent: the caller's finished runs and comparisons, newest first. The server caps
   * `limit`. A row of a kind this CLI does not know is dropped, so a newer server cannot break the list.
   */
  async listBobReports(limit?: number): Promise<BobRecentRow[]> {
    const result = await this.client.get<unknown>(`${BOB_ROUTE}/bob-run`, {
      params: { list: 'recent', ...(limit !== undefined ? { limit } : {}) },
    });
    return bobRecentListSchema.parse(result).runs.flatMap(row => {
      const parsed = bobRecentRowSchema.safeParse(row);
      return parsed.success ? [parsed.data] : [];
    });
  }

  /** GET bob-run?quota: runs left under the daily cap, for the account a start would bill. */
  async getBobQuota(organizationId?: BobOrganizationId): Promise<Record<string, unknown>> {
    // The route reads an empty organizationId as the personal account and an absent one as the home org.
    const result = await this.client.get<{ quota?: Record<string, unknown> }>(`${BOB_ROUTE}/bob-run`, {
      params: { quota: '', ...(organizationId === undefined ? {} : { organizationId: organizationId ?? '' }) },
    });
    return result.quota ?? {};
  }

  private parseBobView<T>(schema: z.ZodType<T>, body: unknown, what: string): T {
    const parsed = schema.safeParse(body);
    if (!parsed.success) {
      throw new Error(
        `the Bike4Mind server at ${this.baseURL} answered the Bob ${what} without its agent view; it likely predates these tools`
      );
    }
    return parsed.data;
  }
}

/** A 2xx `{ ok: false, error }` from Bob is a refusal (the daily cap, credits), not a transport error. */
function throwBobRefusal(body: unknown): void {
  const refusal = bobRefusalSchema.safeParse(body);
  if (refusal.success) throw new Error(refusal.data.error);
}

/**
 * Turn an API failure into an actionable, transport-agnostic message. `scope` is
 * the recommended API-key scope for the failing tool. A 403 can come from a
 * missing scope OR from a route-level authorization check (CASL forbidden,
 * suspended account), so the message stays broad rather than asserting a scope
 * gap that may not be the cause.
 */
export function mapApiError(error: unknown, baseURL: string, scope?: string): string {
  // No credential at all: name both fixes instead of "log in again".
  if (error instanceof NotAuthenticatedError) {
    return 'not authenticated: no credential configured (set B4M_API_KEY or run `b4m login`)';
  }
  const failure = httpFailure(error);
  if (!failure) return error instanceof Error ? error.message : String(error);
  const { status, data } = failure;
  if (status === 401) {
    // A provider-key failure also wears a 401 (e.g. /api/ai/tts); re-authenticating
    // to Bike4Mind would not fix it, so surface the server's message instead.
    const providerKeyMessage = providerKeyFailureMessage(data);
    if (providerKeyMessage) return providerKeyMessage;
    return 'authentication failed (run `b4m login` or set B4M_API_KEY)';
  }
  if (status === 403) {
    // requireFeatureEnabled answers 403 too; no key scope fixes an instance-disabled feature.
    if ((data as { code?: unknown } | undefined)?.code === 'FEATURE_DISABLED') {
      return 'feature disabled on this Bike4Mind instance (ask an admin to enable it)';
    }
    // The publish routes answer 403 when the slug belongs to another publisher; no key
    // scope fixes that.
    if (apiErrorCode(error) === SLUG_OWNED_BY_OTHER) {
      return extractServerMessage(data) ?? 'this publish slug belongs to another publisher';
    }
    // csrfProtection answers 403 when no Origin matches the deployment's APP_URL and
    // names the expected origin in the body - the actual fix for a login (JWT) caller,
    // where the key-scope fallback below would misdirect. Other 403s keep that fallback.
    // The match is wording-based: must stay in sync with the ForbiddenError messages in
    // apps/client/server/middlewares/csrfProtection.ts.
    const serverMessage = extractServerMessage(data);
    // A route that classifies its refusal with an errorCode says why; the key-scope guess below would misdirect.
    if (serverMessage && typeof (data as { errorCode?: unknown } | undefined)?.errorCode === 'string') {
      return serverMessage;
    }
    // Data lake routes answer a scope refusal with required_scopes; any other 403 there is an authorization
    // refusal (manage rights, lake owner state) whose own message is the useful part.
    const scopeRefusal = Array.isArray((data as { required_scopes?: unknown } | undefined)?.required_scopes);
    if (scope?.startsWith('datalake:') && !scopeRefusal && serverMessage) {
      return /\bmanage\b|review proposals/i.test(serverMessage)
        ? `${serverMessage} (the key's owner needs manage rights on this lake; a different scope does not help)`
        : serverMessage;
    }
    if (serverMessage && /CSRF|request origin/i.test(serverMessage)) return serverMessage;
    // Must stay in sync with the ForbiddenError text in
    // apps/client/server/services/publish/checkScopePermission.ts.
    if (serverMessage && /own user scope/i.test(serverMessage))
      return `${serverMessage} (publish_artifact only publishes artifacts you own)`;
    const base = "API key forbidden: check the key's scopes and account access";
    return scope ? `${base} (recommended scope: ${scope})` : base;
  }
  // SDK calls hit /api/v1 routes; a missing resource there answers with the JSON error envelope,
  // so a 404 without one means the route itself is missing - a server older than this CLI.
  if (status === 404 && error instanceof B4mApiError && !extractServerMessage(data)) {
    return `the Bike4Mind server at ${baseURL} does not have this API route; it likely predates this CLI (upgrade the server or use an older CLI)`;
  }
  if (status === 429) {
    const retryAfterSeconds = apiErrorRetryAfterSeconds(error);
    const serverMsg = extractServerMessage(data);
    const base = serverMsg || 'rate limit exceeded';
    return retryAfterSeconds !== undefined ? `${base} (retry after ${retryAfterSeconds}s)` : base;
  }
  if (isAxiosError(error)) {
    // A request timeout (axios aborts with ECONNABORTED; a connect timeout is ETIMEDOUT)
    // carries no response, so map it before the response-body fallbacks below.
    if (error.code === 'ECONNABORTED' || error.code === 'ETIMEDOUT' || /timeout/i.test(error.message)) {
      return `request to Bike4Mind at ${baseURL} timed out`;
    }
    if (error.code === 'ECONNREFUSED' || error.message.includes('ECONNREFUSED')) {
      return `cannot reach Bike4Mind at ${baseURL}`;
    }
  }
  const serverMsg = extractServerMessage(data);
  if (serverMsg) {
    return serverMsg;
  }
  return error instanceof Error ? error.message : String(error);
}

/**
 * {@link mapApiError} for Bob's routes, which do enforce their scopes. A scope 403 (Bob's own
 * `missing_scope`, or the host gate's `required_scopes`) names the scope to grant; a 429 or 503 that
 * carries `retryAfterMs` says how long to wait; a 404 with no error body means the server has no Bob.
 */
export function mapBobApiError(error: unknown, baseURL: string, scope: string): string {
  const failure = httpFailure(error);
  const message = extractServerMessage(failure?.data);
  const body = failure?.data && typeof failure.data === 'object' ? (failure.data as Record<string, unknown>) : {};
  if (failure?.status === 403 && (body.code === 'missing_scope' || Array.isArray(body.required_scopes))) {
    return `${message ?? 'API key forbidden'} (grant the key ${scope})`;
  }
  if ((failure?.status === 429 || failure?.status === 503) && typeof body.retryAfterMs === 'number') {
    return `${message ?? 'Bob is busy'} (retry after ${Math.ceil(body.retryAfterMs / 1000)}s)`;
  }
  if (failure?.status === 404 && !message) {
    return `Bob is not available on the Bike4Mind server at ${baseURL}`;
  }
  return mapApiError(error, baseURL, scope);
}

/**
 * Status and body of an HTTP failure from either transport: a `B4mApiError` from the SDK calls or an
 * AxiosError from the axios ones (with no status when the request never got a response). Undefined for
 * anything else.
 */
/**
 * The key's own scopes from the `X-Api-Key-Scopes` header the server sets on every response to a valid key
 * (apps/client/server/middlewares/apiKeyAuth.ts), its scope 403 included. Undefined when an older server sent none.
 */
function scopesFromHeader(error: unknown): string[] | undefined {
  const header: unknown = isAxiosError(error) ? error.response?.headers?.['x-api-key-scopes'] : undefined;
  if (typeof header !== 'string') return undefined;
  return header.split(',').filter(scope => scope.length > 0);
}

function httpFailure(error: unknown): { status?: number; data?: unknown } | undefined {
  if (error instanceof B4mApiError) return { status: error.status, data: error.body };
  if (isAxiosError(error)) return { status: error.response?.status, data: error.response?.data };
  return undefined;
}

/** The machine-readable `code` a route put on its error body, when it set one. */
export function apiErrorCode(error: unknown): string | undefined {
  const data = httpFailure(error)?.data;
  if (!data || typeof data !== 'object') return undefined;
  const code = (data as Record<string, unknown>).code;
  return typeof code === 'string' ? code : undefined;
}

/** The HTTP status of a failed API call from either transport. */
export function apiErrorStatus(error: unknown): number | undefined {
  return httpFailure(error)?.status;
}

/** The Retry-After of a failed API call from either transport, in seconds. */
export function apiErrorRetryAfterSeconds(error: unknown): number | undefined {
  if (error instanceof B4mApiError) return error.retryAfterSeconds;
  return isAxiosError(error) ? parseRetryAfterSeconds(error.response?.headers?.['retry-after']) : undefined;
}

/** Pull a human-readable message out of a JSON error body (`error` or `message` field). */
function extractServerMessage(data: unknown): string | undefined {
  if (data && typeof data === 'object') {
    const record = data as Record<string, unknown>;
    if (typeof record.error === 'string') return record.error;
    if (typeof record.message === 'string') return record.message;
  }
  return undefined;
}

function providerKeyFailureMessage(data: unknown): string | undefined {
  if (!isProviderKeyFailure(data)) return undefined;
  const base = extractServerMessage(data) ?? 'the AI provider could not be used';
  return `${base} (configure or fix the provider API key in Bike4Mind; this is not a Bike4Mind login problem)`;
}
