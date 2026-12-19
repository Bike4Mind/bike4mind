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

/** Both sides read fine and Bob has not written the two up yet; the write-up lands a few minutes later. */
export function bobComparisonAwaitsWriteUp(comparison: BobComparison): boolean {
  return (
    comparison.status === 'ok' &&
    comparison.you?.status === 'ok' &&
    comparison.them?.status === 'ok' &&
    !comparison.summaryMarkdown
  );
}

export const bobCompareStartRequestSchema = z
  .object({ you: z.string().trim().min(1).max(2048), them: z.string().trim().min(1).max(2048) })
  .strict();
export type BobCompareStartRequest = z.infer<typeof bobCompareStartRequestSchema>;

/** One of the caller's other runs `GET bob-run?compare=<runId>` offers to compare a report with. */
export const bobCompareCandidateSchema = z.object({
  runId: z.string(),
  url: z.string(),
  createdAt: z.string(),
  panel: z.boolean(),
  machineRead: z.boolean(),
  label: z.string().nullish(),
  panelName: z.string().nullish(),
  noReport: z.boolean().nullish(),
});
export type BobCompareCandidate = z.infer<typeof bobCompareCandidateSchema>;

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

const bobScreenAreaSchema = z.enum(['top', 'middle', 'bottom']);
export type BobScreenArea = z.infer<typeof bobScreenAreaSchema>;

export const bobVisualSchema = z.object({
  screenshot: bobScreenshotViewSchema,
  area: bobScreenAreaSchema,
  what: z.string(),
  text: z.string().nullish(),
});
export type BobVisual = z.infer<typeof bobVisualSchema>;

export const bobVoteSchema = z.enum(['yes', 'no', 'conditional']);
export type BobVote = z.infer<typeof bobVoteSchema>;

const bobPersonaReadSchema = z.object({
  understood_offer: z.string(),
  liked: z.array(z.string()),
  confused: z.array(z.object({ quote: z.string(), why: z.string() })),
  would_act: bobVoteSchema,
  action: z.string().nullish(),
  missing: z.array(z.string()),
});

export const bobFindingSchema = z.object({
  tag: z.string(),
  title: z.string(),
  whereItBroke: z.string(),
  personas: z.array(z.string()),
  evidence: z.string().nullish(),
  quote: z.string().nullish(),
  verified_absent: z.string().nullish(),
  visual: bobVisualSchema.nullish(),
});
export type BobFinding = z.infer<typeof bobFindingSchema>;

export const bobCheckSchema = z.object({
  id: z.string(),
  tier: z.string(),
  status: z.string(),
  value: z.string(),
  evidence: z.string(),
});
export type BobCheck = z.infer<typeof bobCheckSchema>;

export const bobMachineReadSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('scanned'),
    row: z.object({
      site: z.string(),
      probed_at: z.string(),
      unreachable: z.object({ reason: z.string() }).nullish(),
      scores: z.object({ total: z.object({ pct: z.number().nullable() }) }),
      checks: z.array(bobCheckSchema),
    }),
    requests: z.number(),
  }),
  z.object({ kind: z.literal('refused'), site: z.string(), reason: z.string() }),
  z.object({ kind: z.literal('failed'), site: z.string(), reason: z.string() }),
]);
export type BobMachineRead = z.infer<typeof bobMachineReadSchema>;

export const bobRunReportSchema = z.object({
  header: z.object({
    url: z.string(),
    date: z.string(),
    model: z.string(),
    panel: z.object({ label: z.string(), readers: z.array(z.object({ id: z.string(), name: z.string() })) }).nullish(),
  }),
  wouldAct: z.object({ yes: z.number(), conditional: z.number(), no: z.number(), of: z.number() }),
  personaCards: z.array(z.object({ personaId: z.string(), read: bobPersonaReadSchema })),
  failedPersonas: z.array(z.string()),
  merge: z.object({
    verdict_summary: z.string(),
    findings: z.array(bobFindingSchema),
    splits: z.array(
      z.object({
        personas_a: z.array(z.string()),
        personas_b: z.array(z.string()),
        insight: z.string(),
        receipt: z.string().nullish(),
      })
    ),
  }),
  limits: z.array(z.string()),
  machineRead: bobMachineReadSchema.nullish(),
  scanOnly: z.string().nullish(),
});
export type BobRunReport = z.infer<typeof bobRunReportSchema>;

/**
 * One run as `GET bob-run?id=` (no view) answers it: the report the web report view draws. Unknown fields are
 * stripped. A shape this app does not read fails the parse, and the view falls back to `reportMarkdown`.
 */
export const bobFullRunSchema = z.object({
  _id: z.string(),
  url: z.string(),
  status: bobRunStatusSchema,
  error: z.string().nullish(),
  report: bobRunReportSchema.nullish(),
  machineRead: bobMachineReadSchema.nullish(),
  screenshots: z.array(z.object({ screenshot: bobScreenshotViewSchema })).nullish(),
});
export type BobFullRun = z.infer<typeof bobFullRunSchema>;

/** One re-check of one check, as `bob-recheck` stores it. It never replaces the scan's own reading. */
export const bobRecheckSchema = z.object({
  checkId: z.string(),
  at: z.string(),
  was: z.string(),
  state: z.string(),
  value: z.string(),
  evidence: z.string(),
  batchId: z.string().nullish(),
  ruleChanged: z.boolean().nullish(),
});
export type BobRecheck = z.infer<typeof bobRecheckSchema>;

export const bobRecheckRequestSchema = z
  .object({ runId: bobRunIdSchema, checkId: z.string().min(1).max(200), batchId: bobRunIdSchema.optional() })
  .strict();
export type BobRecheckRequest = z.infer<typeof bobRecheckRequestSchema>;

/** The limit a re-check refusal names: a 429's rate limit or `busy` lease, or the 409 `crawl-delay`. */
export const bobRecheckLimitSchema = z.enum(['cooldown', 'window', 'per-run', 'busy', 'crawl-delay']);
export type BobRecheckLimit = z.infer<typeof bobRecheckLimitSchema>;

export const bobComparisonIdSchema = bobRunIdSchema;

/** Who can open a published copy signed in. Anything but `organization` reads as private, as on the web. */
export type BobVisibility = 'private' | 'organization';
const bobVisibilityOf = z
  .string()
  .nullish()
  .transform((value): BobVisibility => (value === 'organization' ? 'organization' : 'private'));

/** `PUT bob-republish?id=`: the run's live report copy, published again when it was gone. */
export const bobReportCopySchema = z.object({
  fullId: z.string().min(1),
  fullPath: z.string().min(1),
  fullVisibility: bobVisibilityOf,
  republished: z.boolean().optional(),
});
export type BobReportCopy = z.infer<typeof bobReportCopySchema>;

/** `PUT bob-compare?id=`: a comparison's private copy. */
export const bobComparisonCopySchema = z.object({ publicId: z.string().min(1), path: z.string().min(1) });
export type BobComparisonCopy = z.infer<typeof bobComparisonCopySchema>;

/** A published copy as the renderer sees it: the web link main built from the server and the copy's path. */
export interface BobShare {
  url: string;
  visibility: BobVisibility;
  /** True when Bob published a fresh copy because the stored one was gone. */
  republished: boolean;
}

export const bobHistoryListSchema = z.enum(['recent', 'archived']);
export type BobHistoryList = z.infer<typeof bobHistoryListSchema>;

/** Where the next older page of the recent list starts: before an instant, leaving out the runs already shown at it. */
export const bobHistoryCursorSchema = z
  .object({ before: z.iso.datetime(), exclude: z.array(bobRunIdSchema).max(100) })
  .strict();
export type BobHistoryCursor = z.infer<typeof bobHistoryCursorSchema>;

/** Only the recent list pages; the archived list comes whole. */
export const bobHistoryRequestSchema = z
  .object({ list: bobHistoryListSchema, cursor: bobHistoryCursorSchema.optional() })
  .strict()
  .refine(request => request.list === 'recent' || request.cursor === undefined);
export type BobHistoryRequest = z.infer<typeof bobHistoryRequestSchema>;

const bobHistoryRowFields = {
  createdAt: z.string(),
  favorite: z.boolean(),
  label: z.string().nullish(),
  archivedAt: z.string().nullish(),
  panelName: z.string().nullish(),
};

/** One row of `GET bob-run?list=`: a settled single-site run, or a comparison of two. Unknown fields are stripped. */
export const bobHistoryRowSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('run'), runId: z.string(), url: z.string(), ...bobHistoryRowFields }),
  z.object({
    kind: z.literal('comparison'),
    comparisonId: z.string(),
    you: z.string(),
    them: z.string(),
    youRunId: z.string(),
    themRunId: z.string(),
    ...bobHistoryRowFields,
  }),
]);
export type BobHistoryRow = z.infer<typeof bobHistoryRowSchema>;

/** The id `bob-run?id=` takes to change or delete the row. */
export function bobHistoryRowId(row: BobHistoryRow): string {
  return row.kind === 'run' ? row.runId : row.comparisonId;
}

export interface BobHistoryPage {
  rows: BobHistoryRow[];
  /** Null when nothing older is left to ask for. */
  cursor: BobHistoryCursor | null;
}

/** Bob's limit on a report's name, in characters. */
export const BOB_LABEL_MAX = 80;

/** A null or blank label clears the name. */
export const bobRunUpdateSchema = z
  .object({
    id: bobRunIdSchema,
    favorite: z.boolean().optional(),
    label: z
      .string()
      .max(BOB_LABEL_MAX * 4)
      .nullable()
      .optional(),
    archived: z.boolean().optional(),
  })
  .strict()
  .refine(update => update.favorite !== undefined || update.label !== undefined || update.archived !== undefined);
export type BobRunUpdate = z.infer<typeof bobRunUpdateSchema>;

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
  /** The re-check limit that refused the request, when it named one. */
  limit?: BobRecheckLimit;
  /** The request field the server named as the problem (`url`, or `you`/`them` for a comparison), so the form shows it there. */
  field?: string;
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

/** Pushed on `bob:comparison-changed`, as BobRunChangedEvent is for a run. */
export interface BobComparisonChangedEvent {
  comparisonId: string;
  comparison?: BobComparison;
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
  /** The full run behind the report view. */
  report(runId: string): Promise<BobResult<{ run: BobFullRun }>>;
  /** The run's re-checks, oldest first. */
  rechecks(runId: string): Promise<BobResult<{ rechecks: BobRecheck[] }>>;
  /** Re-check one check of a settled run. Free. */
  recheck(request: BobRecheckRequest): Promise<BobResult<{ recheck: BobRecheck }>>;
  /** The run's report copy and its web link, publishing it again if it is gone. */
  publishReport(runId: string): Promise<BobResult<{ share: BobShare }>>;
  /** Publish a finished comparison and return its web link. */
  publishComparison(comparisonId: string): Promise<BobResult<{ share: BobShare }>>;
  /** Save the run's report as Markdown through a save dialog in main. `saved` is false when cancelled. */
  downloadReport(runId: string): Promise<BobResult<{ saved: boolean }>>;
  /** Poll a run until it settles, pushing each change on onRunChanged. Watching twice is one poll. */
  watch(runId: string): Promise<BobResult<object>>;
  unwatch(runId: string): Promise<void>;
  onRunChanged(listener: (event: BobRunChangedEvent) => void): () => void;
  /** Start a read of each site, linked as one comparison billed to the selected account. */
  compareStart(request: BobCompareStartRequest): Promise<BobResult<{ comparisonId: string }>>;
  compareRead(comparisonId: string): Promise<BobResult<{ comparison: BobComparison }>>;
  /** The caller's other runs a report can be compared with, newest first. */
  compareCandidates(runId: string): Promise<BobResult<{ candidates: BobCompareCandidate[] }>>;
  /** Poll a comparison until both sides and the write-up settle, pushing each change on onComparisonChanged. */
  compareWatch(comparisonId: string): Promise<BobResult<object>>;
  compareUnwatch(comparisonId: string): Promise<void>;
  onComparisonChanged(listener: (event: BobComparisonChangedEvent) => void): () => void;
  /** One page of past runs and comparisons; the recent list carries every favorite on its first page. */
  history(request: BobHistoryRequest): Promise<BobResult<{ page: BobHistoryPage }>>;
  /** Label, favorite or archive a run or comparison. A full Favorites is a refusal. */
  updateRun(update: BobRunUpdate): Promise<BobResult<object>>;
  /** Delete a run or comparison. One still reading is a refusal; one already gone is done. */
  deleteRun(id: string): Promise<BobResult<object>>;
}
