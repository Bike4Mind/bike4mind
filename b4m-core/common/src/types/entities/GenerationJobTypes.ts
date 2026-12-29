import type { IImageProviderUsage } from '../../imageProviderUsage';
import type { ClientSurface, CompletionSource } from '../analytics';
import type { GeneratedAssetSaveSkippedReason } from '../../generatedAsset';
import type { GenerationProviderJobHandle, ProviderOutput } from '../../generation';
import type { ImageProviderId, StoredImageRequest } from '../../image';
import type { MusicGenerationRequest, MusicProviderId } from '../../music';
import type { StoredSceneCompositionRequest } from '../../scene';
import type { SoundGenerationVendor } from '../../soundGeneration';
import type { ProviderJobHandle, VideoGenerationRequest, VideoProviderId } from '../../video';
import type { SpeechWordTiming, VoiceGenerationVendor, VoiceOutputFormat } from '../../voiceGeneration';
import type { StudioRenderPricing } from '../../studioComposition/render';
import type { StudioTimeline, StudioTimelineOutput } from '../../studioComposition/timeline';
import { IBaseRepository } from './BaseTypes';
import { IMongoDocument } from './common';
import { CreditHolderType, type CreditHoldRecord, type RunBudgetClaim } from './CreditHolderTypes';
import type { CompletionRunAttribution } from '../../schemas/cliCompletions';

/**
 * `compose` renders a Scene (a video with a music track muxed in) from files the caller already has; `render` encodes a
 * Studio Productions timeline to one output size.
 */
export const GENERATION_JOB_KINDS = ['video', 'music', 'image', 'speech', 'sound_effect', 'compose', 'render'] as const;
export type GenerationJobKind = (typeof GENERATION_JOB_KINDS)[number];

/** The kinds a chat message can start. `render` is Studio-only: it exports a Production, it never lands on a quest. */
export const QUEST_GENERATION_JOB_KINDS = ['video', 'music', 'image'] as const satisfies readonly GenerationJobKind[];
export type QuestGenerationJobKind = (typeof QUEST_GENERATION_JOB_KINDS)[number];

/**
 * The kinds an agent-mode run caps per run, one counter each on the run's Quest (QuestRepository.claimAgentGenerationSlot).
 * Wider than QUEST_GENERATION_JOB_KINDS: speech and sound effects are capped but answer inline, so they never get a card.
 */
export const AGENT_GENERATION_SLOT_KINDS = [
  ...QUEST_GENERATION_JOB_KINDS,
  'speech',
  'sound_effect',
] as const satisfies readonly GenerationJobKind[];
export type AgentGenerationSlotKind = (typeof AGENT_GENERATION_SLOT_KINDS)[number];

/** A job a chat message started, as stored on the quest: the kind picks the card and the endpoint that reads it. */
export type GenerationJobRef = { id: string; kind: QuestGenerationJobKind };

/**
 * The jobs a quest started, oldest first. Quests written before `generationJobs` existed only carry
 * `videoJobIds`, so those read as video jobs (no backfill).
 */
export const questGenerationJobs = (quest: {
  generationJobs?: readonly GenerationJobRef[];
  videoJobIds?: readonly string[];
}): GenerationJobRef[] => {
  const legacy = (quest.videoJobIds ?? []).map((id): GenerationJobRef => ({ id, kind: 'video' }));
  const byId = new Map<string, GenerationJobRef>();
  for (const ref of [...legacy, ...(quest.generationJobs ?? [])]) {
    if (!byId.has(ref.id)) byId.set(ref.id, { id: ref.id, kind: ref.kind });
  }
  return [...byId.values()];
};

export const GENERATION_JOB_STATES = [
  'pending',
  'running',
  'storing',
  'succeeded',
  'failed',
  'blocked',
  'cancelled',
] as const;
export type GenerationJobState = (typeof GENERATION_JOB_STATES)[number];

export const TERMINAL_GENERATION_JOB_STATES: readonly GenerationJobState[] = [
  'succeeded',
  'failed',
  'blocked',
  'cancelled',
];

export const GENERATION_JOB_SOURCES = ['api', 'studio', 'agent'] as const;
export type GenerationJobSource = (typeof GENERATION_JOB_SOURCES)[number];

export const GENERATION_JOB_ERROR_CODES = [
  'content_blocked',
  'provider_timeout',
  'provider_error',
  'orphaned_submit',
  'region_unavailable',
  'output_too_large',
  'input_image_not_found',
  'enqueue_failed',
  'cancelled',
  'account_blocked',
  /** An input file the job reads is missing, unreadable, or outside the kind's limits (a compose job's media). */
  'unsupported_input',
] as const;
export type GenerationJobErrorCode = (typeof GENERATION_JOB_ERROR_CODES)[number];

export type GenerationJobError = {
  code: GenerationJobErrorCode;
  message: string;
  /**
   * The provider's HTTP status, when it answered with one. Kept here because rawProviderError is never read back
   * (select: false), and the synchronous audio routes map it to their response status.
   */
  providerStatus?: number;
  /** For a provider at capacity (providerStatus 429): how long the caller should wait before retrying. */
  retryAfterSeconds?: number;
  /**
   * Set on an orphaned_submit when our own step deadline aborted the submit: an expected, handled outcome that the
   * synchronous audio routes log at warn rather than error.
   */
  cutOffByStepDeadline?: boolean;
};

export type VideoJobOutput = {
  location: 'files' | 'generated';
  s3Key: string;
  fileId?: string;
  contentType: string;
  bytes: number;
  durationSeconds: number;
};

export type VideoJobPayload = {
  request: VideoGenerationRequest;
  providerId: VideoProviderId;
  providerHandle?: ProviderJobHandle;
  providerOutput?: ProviderOutput;
  reportedDurationSeconds?: number;
  output?: VideoJobOutput;
  /**
   * The provider generated the clip, billed it, then blocked it: terminal handling settles the hold instead of
   * releasing it. Persisted with the blocked state so a sweep recovery after a crash makes the same choice.
   */
  billedBlock?: boolean;
};

/** The validated request as persisted: defaults resolved, without the in-memory validation brand. */
export type StoredMusicRequest = MusicGenerationRequest & { durationSeconds: number; instrumental: boolean };

/** Same storage fields as VideoJobOutput, so kind-agnostic readers (job updates, signed URLs) serve both. */
export type MusicJobOutput = VideoJobOutput & {
  /** What the provider sang, as plain lines; absent for instrumental output. */
  lyrics?: string;
};

/**
 * Music providers return the finished song from one blocking call, so the output is stored in the submit step:
 * provider bytes never reach this payload.
 */
export type MusicJobPayload = {
  request: StoredMusicRequest;
  providerId: MusicProviderId;
  /** The notebook the song was made in, for in-chat producers. */
  sessionId?: string;
  reportedDurationSeconds?: number;
  output?: MusicJobOutput;
  /** As VideoJobPayload.billedBlock. */
  billedBlock?: boolean;
};

/** Same storage fields as VideoJobOutput minus the duration a still image does not have. */
export type ImageJobOutput = Omit<VideoJobOutput, 'durationSeconds'>;

/** Image job work beyond a plain render. `cutout`: remove the background of its edit_source (a product shot). */
export const IMAGE_JOB_PURPOSES = ['cutout'] as const;
export type ImageJobPurpose = (typeof IMAGE_JOB_PURPOSES)[number];

/**
 * One image per job. Most providers return the finished image from one blocking call, so the output is moderated
 * and stored in the submit step. An async provider (BFL) queues a task instead: the handle is kept while the job
 * polls, and the provider's delivery URL (never its bytes) until the store step downloads it.
 */
export type ImageJobPayload = {
  imageProviderUsage?: IImageProviderUsage;
  request: StoredImageRequest;
  /** Absent for a plain render. Server-set: a client cannot ask for it on the image-jobs route. */
  purpose?: ImageJobPurpose;
  /**
   * Server-set, never read back by a client: inputs the request made only for this batch (the in-chat edit's mask and
   * source copy), deleted once every job in the batch is terminal (imageJobHandler onTerminal).
   */
  discardInputFileIds?: string[];
  providerId: ImageProviderId;
  providerHandle?: GenerationProviderJobHandle<ImageProviderId>;
  providerOutput?: ProviderOutput;
  /** Shared by the jobs one "make N" request created, so a surface can show them as one batch. */
  groupId?: string;
  /**
   * How many jobs the request asked for. The batch is persisted one job at a time, so an early finisher can see a
   * partial group; completion waits until this many are stored and terminal. A batch that aborts mid-persist never
   * reaches it and is not announced. Absent on jobs made before it existed.
   */
  groupSize?: number;
  output?: ImageJobOutput;
  /** As VideoJobPayload.billedBlock. */
  billedBlock?: boolean;
};

/**
 * A clip's storage fields; its duration is known only when the audio could be measured (MP3). `filesSkipReason`:
 * why a clip that was to be saved to Files landed in the generated bucket instead.
 */
export type AudioJobOutput = Omit<VideoJobOutput, 'durationSeconds'> & {
  durationSeconds?: number;
  filesSkipReason?: GeneratedAssetSaveSkippedReason;
};

/** The validated speech request as persisted: `provider` is the one asked for, with the default applied. */
export type StoredSpeechRequest = {
  text: string;
  provider: VoiceGenerationVendor;
  model?: string;
  voice?: string;
  format?: VoiceOutputFormat;
  stability?: number;
  similarityBoost?: number;
  languageCode?: string;
};

/**
 * Speech providers return the finished clip from one blocking call, so the output is stored in the submit step,
 * as for music.
 */
export type SpeechJobPayload = {
  request: StoredSpeechRequest;
  /**
   * Vendors to try in order, the requested one first. A later one stands in only when an earlier one has no usable
   * key or rejects it, so nothing was generated. Fixed at create, since the hold is sized to cover each of them.
   */
  candidates: VoiceGenerationVendor[];
  /** The user's stored voice preference at create; read by OpenAI only. */
  preferredVoice?: string;
  /** false for a throwaway preview: the clip is kept outside Files. */
  saveToFiles: boolean;
  /** The notebook the clip was made in, for in-chat producers. */
  sessionId?: string;
  /** The vendor that produced the clip and the model it is billed on; set on success. */
  producedBy?: { provider: VoiceGenerationVendor; model: string };
  output?: AudioJobOutput;
  /** Per-word timing of `request.text` in the clip, when the producing vendor reported alignment. */
  wordTimings?: SpeechWordTiming[];
};

/** The validated sound-effect request as persisted, with the default provider applied. */
export type StoredSoundEffectRequest = {
  text: string;
  provider: SoundGenerationVendor;
  durationSeconds?: number;
  promptInfluence?: number;
  format?: string;
};

/** As SpeechJobPayload: one blocking provider call, stored in the submit step. */
export type SoundEffectJobPayload = {
  request: StoredSoundEffectRequest;
  providerId: SoundGenerationVendor;
  /** As SpeechJobPayload.saveToFiles. */
  saveToFiles: boolean;
  sessionId?: string;
  /** The client a public API request came from (cli, desktop, mcp, api), stamped on its ledger row and usage event. */
  usageSource?: CompletionSource;
  output?: AudioJobOutput;
};

/**
 * Same storage fields as VideoJobOutput: the Scene is a video file. `filesSkipReason`: why Files refused the Scene
 * (over the per-file size limit or the user's storage quota), so it landed in the generated bucket instead.
 */
export type ComposeJobOutput = VideoJobOutput & { filesSkipReason?: GeneratedAssetSaveSkippedReason };

/**
 * A Scene is rendered by our own worker (ffmpeg), not a provider: submit downloads the inputs, muxes them and stores
 * the result in one step, so no provider handle or bytes ever reach this payload. Nothing is billed in v1.
 */
export type ComposeJobPayload = {
  request: StoredSceneCompositionRequest;
  output?: ComposeJobOutput;
};

/**
 * What one render job encodes, snapshotted at create: later edits to the Production do not change an export that is
 * already queued. The timeline is the versioned spec, stored unchanged.
 */
export type StoredRenderRequest = {
  compositionId: string;
  /** The Production's title at export time; names the output file. */
  title: string;
  output: StudioTimelineOutput;
  timeline: StudioTimeline;
};

/** The price snapshot the hold was computed from, so settlement charges exactly what the hold priced. */
export type RenderJobPricing = {
  usdPerOutputSecond: StudioRenderPricing['usdPerOutputSecond'][keyof StudioRenderPricing['usdPerOutputSecond']];
  billedSeconds: number;
  usd: number;
};

/**
 * One output size per job. The render worker encodes outside the engine and reports through a status object in the
 * generated bucket (studioRenderStatusKey); the store step then saves the MP4 to Files.
 */
export type RenderJobPayload = {
  request: StoredRenderRequest;
  pricing: RenderJobPricing;
  /** Shared by the jobs of one export, one per selected size. */
  groupId: string;
  groupSize: number;
  /** The worker's finished encode, read from its status object, until the store step saves it to Files. */
  rendered?: { s3Key: string; bytes: number; durationSeconds: number };
  output?: VideoJobOutput;
};

/** Each kind's payload; the job type is a union discriminated on `kind`. */
export type GenerationJobPayloads = {
  video: VideoJobPayload;
  music: MusicJobPayload;
  image: ImageJobPayload;
  speech: SpeechJobPayload;
  sound_effect: SoundEffectJobPayload;
  compose: ComposeJobPayload;
  render: RenderJobPayload;
};

export const GENERATION_JOB_DELIVERY_KINDS = ['slack'] as const;

/** Where a finished job is posted besides the websocket update: the Slack thread that requested it. */
export type GenerationJobDelivery = {
  kind: (typeof GENERATION_JOB_DELIVERY_KINDS)[number];
  workspaceId: string;
  channelId: string;
  threadTs: string;
};

type GenerationJobFields = {
  ownerType: CreditHolderType.User | CreditHolderType.Organization;
  ownerId: string;
  requestedBy: string;
  /** The UserApiKey that authenticated the creating request; stamped on the settlement ledger row. */
  apiKeyId?: string;
  source: GenerationJobSource;
  /** The client the creating request came from; absent when unknown. Usage analytics only, never returned to callers. */
  client?: ClientSurface;
  /** Created from an impersonated session, so not counted as the user's own use. */
  impersonated?: boolean;
  /** Left out of feature usage, e.g. made by a scheduled run. Usage analytics only, never returned to callers. */
  notCounted?: boolean;
  state: GenerationJobState;
  progress?: number;
  pollCount: number;
  attempts: number;
  cancelRequested: boolean;
  submitAttemptedAt?: Date | null;
  leaseUntil?: Date | null;
  nextPollAt?: Date | null;
  deadlineAt: Date;
  idempotencyKey?: string;
  creditHold: CreditHoldRecord | null;
  /** The completion run the job was made for; its settlement ledger row carries it as `metadata.run`. */
  run?: CompletionRunAttribution;
  /**
   * The share of `run`'s budget claimed with `creditHold`, released when the hold ends: down to the charge on
   * settlement, to 0 on a release. Absent for an unbudgeted run, or when no hold was taken.
   */
  runClaim?: RunBudgetClaim;
  settledCredits?: number;
  error?: GenerationJobError;
  rawProviderError?: unknown;
  terminalHandlingClaimedAt?: Date | null;
  terminalHandledAt?: Date | null;
  /** Set once on a group's anchor job (its lowest id) when the group's completion event is claimed. */
  groupCompletionNotifiedAt?: Date | null;
  questId?: string;
  delivery?: GenerationJobDelivery;
  createdAt?: Date;
  updatedAt?: Date;
};

type GenerationJobByKind = {
  [K in GenerationJobKind]: GenerationJobFields & { kind: K; payload: GenerationJobPayloads[K] };
};

export type IGenerationJob = GenerationJobByKind[GenerationJobKind];

/** The job of one kind (or of a union of kinds). */
export type IGenerationJobOf<K extends GenerationJobKind> = Extract<IGenerationJob, { kind: K }>;

export type IGenerationJobDocument = IGenerationJob & IMongoDocument;

export type IGenerationJobDocumentOf<K extends GenerationJobKind> = Extract<IGenerationJobDocument, { kind: K }>;

/**
 * The text a job was made from, for titles and notifications: audio kinds take `text`, a Scene (which has no prompt)
 * its optional title, a render its title, the rest a prompt.
 */
export const generationJobPrompt = (job: IGenerationJob): string => {
  switch (job.kind) {
    case 'speech':
    case 'sound_effect':
      return job.payload.request.text;
    case 'compose':
      return job.payload.request.title ?? '';
    case 'render':
      return job.payload.request.title;
    default:
      return job.payload.request.prompt;
  }
};

export const isGenerationJobOfKind = <K extends GenerationJobKind>(
  job: IGenerationJobDocument,
  kind: K
): job is IGenerationJobDocumentOf<K> => job.kind === kind;

export type GenerationJobCommit = Partial<
  Pick<
    IGenerationJob,
    | 'state'
    | 'payload'
    | 'progress'
    | 'pollCount'
    | 'attempts'
    | 'nextPollAt'
    | 'error'
    | 'rawProviderError'
    | 'submitAttemptedAt'
  >
>;

/**
 * Who a commit is written for, and so when it still applies:
 * - `lease`: a worker's step. A worker whose lease expired mid-step (a slow provider call, a paused process) must
 *   not overwrite the job a newer worker has since advanced, so it applies only while the stored leaseUntil
 *   still equals the token it acquired.
 * - `unstarted`: a caller failing a job no worker has touched. It applies only while the job is pending, was never
 *   submitted and holds no live lease, so a worker that already started always wins.
 */
export type GenerationJobCommitGuard = { kind: 'lease'; leaseToken: Date } | { kind: 'unstarted'; now: Date };

// A lowercase 24-hex ObjectId string; exact, so the stored id equals the supplied one.
export const GENERATION_JOB_ID_PATTERN = /^[0-9a-f]{24}$/;

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;

export type GenerationJobCreateInput = DistributiveOmit<IGenerationJob, 'createdAt' | 'updatedAt'> & {
  /**
   * Caller-generated id, so a create whose outcome is unknown (an error after the insert may have landed)
   * can be resolved by looking the job up. Must match GENERATION_JOB_ID_PATTERN; anything else throws.
   */
  id?: string;
};

export type StalledJobLimits = { inFlight: number; terminal: number };

export type ListByRequesterQuery = {
  requestedBy: string;
  kind: GenerationJobKind;
  state?: GenerationJobState;
  source?: GenerationJobSource;
  /** Exclusive: only jobs whose id sorts before this one (the previous page's last id). */
  beforeId?: string;
  /** Only render jobs of this Production (payload.request.compositionId); meaningful with kind 'render'. */
  compositionId?: string;
  limit: number;
};

export interface IGenerationJobRepository extends IBaseRepository<IGenerationJobDocument> {
  createJob(input: GenerationJobCreateInput): Promise<IGenerationJobDocument>;
  findByIdempotencyKey(
    ownerType: IGenerationJob['ownerType'],
    ownerId: string,
    key: string
  ): Promise<IGenerationJobDocument | null>;
  /**
   * Leases the job until `leaseUntil`, which doubles as the lease token for commit. A lease is only granted once
   * the previous one has expired, so a newer lease always carries a later token than the one it replaced.
   */
  acquireLease(id: string, now: Date, leaseUntil: Date): Promise<IGenerationJobDocument | null>;
  /**
   * Records that a submit is about to reach the provider, and with `markRunning` (a sync kind, whose submit is the
   * whole provider call) moves the job to running. Null when a cancel was requested first: the provider must not
   * be called. Pairs with requestCancel's `beforeSubmitOnly` so a racing cancel and submit cannot both win.
   */
  markSubmitAttempted(id: string, at: Date, options: { markRunning: boolean }): Promise<IGenerationJobDocument | null>;
  /** Applies the update and releases the lease. Null when the guard no longer holds (or the job is gone). */
  commit(
    id: string,
    update: GenerationJobCommit,
    guard: GenerationJobCommitGuard
  ): Promise<IGenerationJobDocument | null>;
  /**
   * Only a pending or running job can be cancelled; storing output is already paid for. With `beforeSubmitOnly`
   * (a sync kind, billed from the moment its provider call starts) only a pending job not yet submitted can be.
   */
  requestCancel(id: string, options: { beforeSubmitOnly: boolean }): Promise<IGenerationJobDocument | null>;
  claimTerminalHandling(id: string, at: Date): Promise<boolean>;
  /** Written by a kind's onTerminal right after credits move; the job's lease is not involved. */
  recordSettlement(id: string, settledCredits: number): Promise<void>;
  markTerminalHandled(id: string, at: Date): Promise<void>;
  /** The image jobs one "make N" request created, for that requester; at most IMAGE_JOB_BATCH_MAX. */
  findByGroup(requestedBy: string, groupId: string): Promise<IGenerationJobDocument[]>;
  /** True for exactly one caller per job: the claim that a group's completion event is emitted once. */
  claimGroupCompletionNotice(id: string, at: Date): Promise<boolean>;
  /** Separate limits so an in-flight backlog can never starve terminal handling (credit release). */
  findStalled(overdueBefore: Date, limits: StalledJobLimits): Promise<IGenerationJobDocument[]>;
  /** Newest first, by id. Visibility is the requester, not the credit owner: org members never see each other's jobs. */
  listByRequester(query: ListByRequesterQuery): Promise<IGenerationJobDocument[]>;
}
