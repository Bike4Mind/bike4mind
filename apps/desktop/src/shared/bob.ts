import { z } from 'zod';

/**
 * Bob, the site reader, over its `/api/premium-bob/*` routes. Main makes every call (see
 * main/bob/BobApiClient.ts); the renderer gets only these parsed shapes and BobFailure, never a
 * token or a transport error. Bob is deployed apart from the host, so a server may not serve it.
 */

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const bobRunIdSchema = z.string().regex(UUID);

export const bobStartRequestSchema = z.object({ url: z.string().trim().min(1).max(2048) }).strict();
export type BobStartRequest = z.infer<typeof bobStartRequestSchema>;

export const bobScreenshotViewSchema = z.enum(['desktop', 'phone']);
export type BobScreenshotView = z.infer<typeof bobScreenshotViewSchema>;

export const bobScreenshotRequestSchema = z.object({ runId: bobRunIdSchema, view: bobScreenshotViewSchema }).strict();
export type BobScreenshotRequest = z.infer<typeof bobScreenshotRequestSchema>;

export const bobRunStatusSchema = z.enum(['reading', 'ok', 'failed']);
export type BobRunStatus = z.infer<typeof bobRunStatusSchema>;

/**
 * One run as `GET bob-run?id=&view=agent` answers it. Unknown fields are stripped so only these
 * cross the bridge; a server that ignores `view=agent` lacks `runId`/`appPath` and fails the parse.
 */
export const bobRunSchema = z.object({
  runId: z.string(),
  url: z.string(),
  status: bobRunStatusSchema,
  progress: z.object({ done: z.number(), total: z.number() }).nullish(),
  createdAt: z.string(),
  settledAt: z.string().nullish(),
  error: z.string().nullish(),
  errorGuide: z.object({ label: z.string(), href: z.string() }).nullish(),
  scanOnly: z.string().nullish(),
  reportMarkdown: z.string().nullish(),
  appPath: z.string(),
  publishedPath: z.string().nullish(),
  visibility: z.string().nullish(),
  shareLink: z.string().nullish(),
});
export type BobRun = z.infer<typeof bobRunSchema>;

/** `GET bob-run?quota`: runs left under the daily cap, and the selected account's credit outlook. */
export const bobQuotaSchema = z.object({
  limit: z.number(),
  left: z.number(),
  nextSlotAt: z.string().nullable(),
  lowCredits: z.boolean().optional(),
  scanOnly: z.string().optional(),
  freeRun: z.boolean().optional(),
});
export type BobQuota = z.infer<typeof bobQuotaSchema>;

/** One two-site comparison as `GET bob-compare?id=&view=agent` answers it. */
export const bobComparisonSchema = z.object({
  comparisonId: z.string(),
  status: bobRunStatusSchema,
  you: bobRunSchema.nullable(),
  them: bobRunSchema.nullable(),
  summaryMarkdown: z.string().nullish(),
  appPath: z.string(),
});
export type BobComparison = z.infer<typeof bobComparisonSchema>;

/** One row of `GET bob-run?list=recent`: a single-site run, or a comparison with its two urls. */
export const bobRecentRowSchema = z.union([
  z.object({
    kind: z.literal('comparison'),
    comparisonId: z.string(),
    you: z.string(),
    them: z.string(),
    createdAt: z.string().nullish(),
  }),
  z.object({
    kind: z.literal('run').optional(),
    runId: z.string(),
    url: z.string(),
    createdAt: z.string().nullish(),
  }),
]);
export type BobRecentRow = z.infer<typeof bobRecentRowSchema>;

export type BobAvailability = 'available' | 'unavailable' | 'signed-out';

/**
 * `refused` is Bob turning a request down in its own words (the daily cap, credits); `error` is
 * shown as is. `unavailable` means this server has no Bob.
 */
export type BobFailureKind = 'refused' | 'signed-out' | 'unavailable' | 'failed';

export interface BobFailure {
  ok: false;
  kind: BobFailureKind;
  error: string;
  /** How long the server asked to wait, in ms, when it said. */
  retryAfterMs?: number;
}

export type BobResult<T extends object> = ({ ok: true } & T) | BobFailure;

export interface BobScreenshot {
  bytes: Uint8Array;
  mimeType: 'image/png' | 'image/jpeg' | 'image/webp';
}

export type BobPollStopReason =
  'settled' | 'unwatched' | 'signed-out' | 'account-switched' | 'unavailable' | 'failed' | 'timed-out';

/** Pushed on `bob:run-changed`: a changed run, a stop, or both (the settling read). */
export interface BobRunChangedEvent {
  runId: string;
  run?: BobRun;
  stopped?: { reason: BobPollStopReason; error?: string };
}

export interface BobApi {
  /** Probed once per signed-in account and server, then cached. */
  availability(): Promise<BobAvailability>;
  /** Start a read billed to the selected account; main mints the run id and starts watching it. */
  start(request: BobStartRequest): Promise<BobResult<{ runId: string }>>;
  read(runId: string): Promise<BobResult<{ run: BobRun }>>;
  /** For the account a start would bill now. */
  quota(): Promise<BobResult<{ quota: BobQuota }>>;
  screenshot(request: BobScreenshotRequest): Promise<BobResult<{ screenshot: BobScreenshot }>>;
  /** Poll a run until it settles, pushing each change on onRunChanged. Watching twice is one poll. */
  watch(runId: string): Promise<BobResult<object>>;
  unwatch(runId: string): Promise<void>;
  onRunChanged(listener: (event: BobRunChangedEvent) => void): () => void;
}
