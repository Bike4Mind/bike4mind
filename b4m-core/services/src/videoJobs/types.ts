import type {
  ApiKeyBillingOwnerType,
  CompletionRunAttribution,
  GeneratedAssetLineageEntry,
  GeneratedAssetMetadata,
  GenerationJobDelivery,
  GenerationJobSource,
  IGenerationJobDocumentOf,
  IGenerationJobRepository,
  ModelBackend,
  UsageEventStatus,
  VideoGenerationSettings,
  VideoInputImageRef,
  VideoProviderId,
  VideoValidationErrorCode,
} from '@bike4mind/common';
import type { Logger } from '@bike4mind/observability';
import type { VideoProviderRegistry } from '@bike4mind/utils/videoProviders';
import type { CreditHoldAdapters } from '../creditService/creditHold';
import type { KeySpendMeterDb } from '../billing/keyMonthlySpendCap';
import type { DailyLimitReached, DailySpendCapDeps } from '../generationJobs/dailySpendCap';
import type { GenerationJobEngine } from '../generationJobs/engine';
import type { RunBudgetAdapters } from '../generationJobs/types';
import type { SaveGeneratedAssetResult } from '../generatedAssets';
import type { PaidSpendCheck } from '../generationJobs/createJob';

export { isUsableApiKey } from '../generationJobs/apiKey';

// Stamped on the job as deadlineAt at create; the engine fails a pending or running job past it.
export const VIDEO_JOB_MAX_WALL_CLOCK_MS = 20 * 60_000;

export type VideoJobDeps = {
  repository: IGenerationJobRepository;
  providers: VideoProviderRegistry;
  getSettings(): Promise<{ enforceCredits: boolean; videoGeneration: VideoGenerationSettings | undefined }>;
  resolveApiKey(providerId: VideoProviderId, userId: string): Promise<string | null>;
  /** Owner-only for either kind; null for anything the requester cannot use (missing, foreign, malformed). */
  loadInputImage(userId: string, ref: VideoInputImageRef): Promise<{ bytes: Buffer; mimeType: string } | null>;
  /**
   * saveGeneratedAsset bound to the user's files. Idempotent per `generation.jobId`, which the store step relies
   * on: it can run twice for one job (a crash before its terminal commit). An abort of `signal`, the step's
   * lease-bounded signal, must reject rather than report an ordinary save failure.
   */
  saveToFiles(params: {
    userId: string;
    bytes: Buffer;
    contentType: string;
    generation: GeneratedAssetMetadata & { jobId: string };
    derivedFrom?: GeneratedAssetLineageEntry[];
    /** A chat-made job's quest; the save links the file to its notebook, which scopes the grants that notebook mints. */
    questId?: string;
    signal: AbortSignal;
  }): Promise<SaveGeneratedAssetResult>;
  saveToGeneratedBucket(params: {
    key: string;
    bytes: Buffer;
    contentType: string;
    signal: AbortSignal;
  }): Promise<{ s3Key: string }>;
  credits: CreditHoldAdapters;
  enqueue(jobId: string, delaySeconds: number): Promise<void>;
  recordUsage(event: {
    job: IGenerationJobDocumentOf<'video'>;
    creditsCharged: number;
    costUsd: number;
    durationSeconds: number;
    /** `refusal` for a block the provider billed: spend with no video delivered. */
    status: Extract<UsageEventStatus, 'ok' | 'refusal'>;
  }): Promise<void>;
  /** Claims and releases a job's share of a completion run's budget; required to create a job with a `run`. */
  runBudget?: RunBudgetAdapters;
  now(): Date;
  /** Per-key monthly spend cap and meter (billing/keyMonthlySpendCap.ts); see createJob.ts and settlement.ts. */
  keySpend?: KeySpendMeterDb;
  logger: Logger;
};

export type CreateVideoJobDeps = VideoJobDeps &
  DailySpendCapDeps & {
    /** organizationId is the org the job bills (input.user.organizationId), so its model policy applies. */
    assertModelAdmission(
      userId: string,
      modelId: string,
      adminRoleWithheld?: boolean,
      organizationId?: string | null,
      orgModelBackend?: ModelBackend | null,
      viaApiKey?: boolean
    ): Promise<void>;
    engine: Pick<GenerationJobEngine, 'failBeforeStart'>;
  };

export type CreateVideoJobInput = {
  user: { id: string; organizationId: string | null; adminRoleWithheld?: boolean };
  /** Untrusted: parsed and validated by createVideoJob. */
  request: unknown;
  source: GenerationJobSource;
  /** The UserApiKey that authenticated the request, kept on the job for its settlement row. */
  apiKeyId?: string;
  /**
   * Whether that key bills its owner or an organization. No longer read by the spend freeze check, which keeps
   * the acting user for every key.
   */
  apiKeyBillingOwnerType?: ApiKeyBillingOwnerType;
  idempotencyKey?: string;
  questId?: string;
  delivery?: GenerationJobDelivery;
  /** The completion run the job is made for: its hold is claimed against the run's budget (resolvePaidCallRun). */
  run?: CompletionRunAttribution;
  /** Set by a chat turn whose paid tools have their own limit: checked before the hold (checkCallerSpend). */
  checkPaidSpend?: PaidSpendCheck;
};

export type CreateVideoJobErrorCode =
  | VideoValidationErrorCode
  | 'invalid_request'
  | 'model_disabled'
  | 'model_unavailable'
  | 'insufficient_credits'
  | 'input_image_not_found'
  | 'idempotency_key_reused'
  // Never returned by createVideoJob itself: the agent-mode per-run cap (agentExecutor.videoToolConfig.ts).
  | 'clip_limit_reached'
  // Never returned by createVideoJob itself: the voice turn was stopped before the job started (voiceVideoToolConfig.ts).
  | 'turn_cancelled';

export type CreateVideoJobResult =
  | { ok: true; job: IGenerationJobDocumentOf<'video'>; created: boolean }
  | { ok: false; status: 400 | 402 | 403 | 404 | 422; code: CreateVideoJobErrorCode; message: string }
  | DailyLimitReached;
