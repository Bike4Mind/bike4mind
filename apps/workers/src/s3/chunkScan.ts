/**
 * Safety-net scan for the RAG ingestion pipeline.
 *
 * If the ingest event (MinIO webhook on self-host, S3 ObjectCreated on hosted) is ever missed -
 * or auto-chunk was disabled when the file landed - this sweep re-enqueues files that completed
 * upload but were never chunked. Consumed by the self-host worker (apps/workers/src/selfhost/main.ts)
 * and the hosted dataLakeBatchReconcile cron. Kept here so the selection filter is unit-testable
 * without importing either boot graph.
 */
import {
  CHUNK_STALL_REASONS,
  LEGACY_CHUNK_STALL_NOTES,
  MAX_VECTORIZE_REPAIR_ATTEMPTS,
  OWNER_ACTION_VECTORIZE_CAUSES,
  type VectorizeFailureCause,
} from '@bike4mind/common';

/** Only rescue files older than this, to avoid racing a webhook that is about to arrive. */
export const CHUNK_SCAN_MIN_AGE_MS = 2 * 60_000;
/** Global (not per-account) cap on files enqueued per scan pass, so a large backlog - even one
 * account's - is drained gradually without starving the run's time budget. */
export const CHUNK_SCAN_BATCH = 50;

/** A file claimed for chunking (isChunking:true) longer ago than this is treated as a stranded
 * claim - a worker hard-killed (OOM/timeout/deploy) before its `finally` cleared the flag - and is
 * eligible for rescue. Chosen to exceed the chunk handler's 13-minute hosted timeout
 * (infra/queues.ts), so on hosted a legitimately in-flight run is never reclaimed at all. Self-host
 * has no handler timeout, so a genuinely long run CAN be reclaimed there before it finishes - but
 * that no longer risks double-processing on either deployment: chunkFabfile's guarded-write
 * ownership check (#1802 Phase 2, chunk.ts) re-confirms this stamp before any write and aborts as a
 * benign no-op if a successor already took over. This value only trades off how soon a genuinely
 * stranded claim gets rescued against how long a reclaimed-but-still-running self-host worker keeps
 * doing now-discarded work before hitting that check.
 *
 * Two hosted consumers of this cutoff, not one: the daily `dataLakeBatchReconcile` sweep, AND
 * fabFileChunk.ts's own CAS re-evaluating it on every redelivery - so the practical hosted rescue
 * path is usually SQS's 60-minute visibility timeout re-delivering the message, which then sees the
 * claim as stale and proceeds, well before the daily sweep would ever see it. That also makes this
 * value load-bearing in the other direction: it must stay BELOW the queue's 60-minute visibility
 * timeout, or a redelivery would still see an in-flight-looking claim and decline, burning the
 * retry budget toward the DLQ instead of rescuing.
 *
 * Considered lowering this now that a claim is held for the WHOLE run (a hard-killed worker is
 * stuck claimed for up to this long, not just from wherever it died to its own premature release,
 * which no longer exists). Left at 30 minutes: since a too-early reclaim is now safe rather than
 * corrupting, the only cost of leaving this long is rescue latency for a genuinely stranded claim,
 * not correctness - and there's no production crash-rate data yet to justify tuning it against.
 * Lowering it further wouldn't meaningfully speed up hosted rescue anyway (SQS redelivery already
 * dominates), so the tradeoff is really self-host-only. */
export const CHUNK_CLAIM_STALE_MS = 30 * 60_000;

/**
 * Mongo filter selecting files the scan should re-enqueue for chunking.
 *
 * status:'complete' is the critical guard: it is set only once the object actually landed - by
 * the self-host upload proxy on a successful PUT (pages/api/files/[id]/upload.ts), by the MinIO
 * webhook, or by the hosted upload flow. Because the proxy marks complete independently of the
 * webhook, a lost webhook leaves a complete-but-unchunked file this scan can rescue. A failed or
 * not-yet-finished upload stays 'pending', so it is skipped here - otherwise the scan would
 * re-enqueue a never-uploaded record every cycle onto a chunk handler that can only fail (its
 * bytes never arrived), poison out, and churn forever. chunkCount / isChunking exclude
 * already-chunked and in-progress files.
 *
 * Two more churn guards, matching how the chunk handler records a terminal outcome
 * (fabFileChunk.ts): a file that chunked to zero gets a `noExtractableTextAt` stamp, and a file
 * whose chunking exhausted its SQS retries gets `error` set. Both are terminal for this scan -
 * re-enqueueing them would re-fail identically every cycle; recovery for those is the explicit
 * reprocess path, which clears the markers. `error` is deliberately NOT set on a non-final
 * attempt (fabFileChunk.ts's deferFailureIfRetryable gate, #1412) so a file mid-retry can still
 * match this filter and get swept again - bounded, self-resolving churn (each pass caps at
 * CHUNK_SCAN_BATCH, and the final attempt sets `error`, closing the window), not corruption,
 * since claimFileStatus/markFailedIfNotAlready gate all the accounting either path takes.
 *
 * Audio, images and video are excluded up front: SmartChunker returns 0 chunks for all three
 * BY DESIGN (audio is never vectorizable; images are passed to models as URLs; video has no
 * extraction path and falls to the unsupported-type default), so sweeping them would burn the
 * per-run cap on no-op queue round-trips and stamp historical media files with a misleading
 * `noExtractableTextAt`. Query must stay in sync with isMediaOnlyMimeType (audio + video) and
 * SmartChunker.chunkImage / chunkFile's default branch.
 *
 * TWO exceptions, and they are why the exclusion is an `$or` arm rather than a flat key.
 *
 * FIRST, a media file carrying `chunkRebuildRequestedAt` (#1939) is swept anyway. That stamp means a
 * reset took the file's state away and the enqueue that should have followed never landed - and this
 * sweep is the only door that reaches a file outside every data lake, so excluding it by mimeType
 * would leave the stamp with no automatic exit at all. `partitionByIndexAvailability` withholds a
 * stamped file, so the cost of no exit is a search that reports the file as "still being indexed,
 * returns on its own" forever: a permanently false partial-results warning, which is the cries-wolf
 * failure this whole feature is built to avoid, reached from the other side.
 *
 * SECOND, a media file whose stall reason is `rechunkPaused` is swept once the pause clears. The
 * halt write records that reason and nulls `chunkRebuildRequestedAt` in the same statement - correct
 * in itself, since a file must never read as both "paused, needs an administrator" and "rebuilding,
 * returns on its own", but for media that stamp was the only door above, so the halt stranded the
 * file permanently. `rechunkPaused` is the durable record of the same fact the stamp carried:
 * `markConvergencePaused` picks that reason precisely WHEN the stamp was set. Reading the reason
 * instead recovers the file without reintroducing the ambiguous double state. Scoped to that reason
 * alone - `unchunkedPaused` means the file arrived empty, so there is no rebuild to resume and
 * admitting it would sweep every paused image in the install on every pass.
 *
 * Bounded to one pass per file, by either exit. The sweep enqueues, the chunker returns 0 chunks as
 * it always would, and `commitFabFileChunks` clears BOTH the stamp and `chunkStallReason` and writes
 * the rollups - after which the handler's own `noExtractableTextAt` stamp excludes the file here
 * again. While the switch is still on, the pause exclusion above drops the file regardless, so the
 * second exception cannot re-enqueue work an operator is trying to stop.
 */
/**
 * A lake-membership predicate, built by the caller from `buildDataLakeMembershipFilter`
 * (`@bike4mind/database`). Opaque here on purpose: this module stays free of the boot graph so its
 * filter is unit-testable, and re-deriving membership locally would be a second copy of a predicate
 * the codebase deliberately keeps in one place. `chunkScan.e2e.test.ts` pins the composition of the
 * real predicate with the clause below against a live server.
 */
export type LakeMembershipFilter = Record<string, unknown>;

/**
 * The resolved convergence-pause picture for one sweep run. Built by `toChunkScanConvergencePause`
 * (dataLakes/convergencePauseScope.ts), which is also where the reasoning for the two arms lives.
 *
 * Only lakes carrying an OVERRIDE appear in `paused`/`running` - every other lake resolves to
 * `platformPaused`, so listing it would change nothing. Both arrays empty therefore means "platform
 * value only", which selects exactly what the platform-only exclusion selected before #2157.
 */
export interface ChunkScanConvergencePause {
  /** The platform switch value, compared with `=== true` by the caller (never coerced). */
  platformPaused: boolean;
  /** Lakes whose EFFECTIVE flag is ON. Load-bearing when the platform switch is OFF. */
  paused: readonly LakeMembershipFilter[];
  /** Lakes whose EFFECTIVE flag is OFF. Load-bearing when the platform switch is ON. */
  running: readonly LakeMembershipFilter[];
}

export interface ChunkScanFilterOptions {
  /**
   * Which stalled files to exclude, resolved per run against the pause switch AND any per-lake /
   * per-org / per-owner override (#2157).
   *
   * REQUIRED, and so is `opts` itself, for the reason the boolean it replaced was: an omitted value
   * would default to "exclude nothing", which is the pre-#2120 behaviour - the sweep would re-select
   * every paused file on every pass while the switch is ON. Silently reinstating that is the wrong
   * default, so a new caller has to state what it wants and the compiler asks. A test that does not
   * care passes `{ platformPaused: false, paused: [], running: [] }` explicitly.
   */
  convergencePause: ChunkScanConvergencePause;
}

/**
 * A file the chunk pipeline has marked as stalled, in either representation.
 *
 * Two arms because #2016's migration and this code do not deploy atomically: the stall reason now
 * lives in its own field, but a pre-migration row still carries it as prose in the owner's `notes`.
 * Mirrors `isChunkStalledFile`. Delete the `notes` arm with the rest of the legacy reads, one release
 * after the migration has landed everywhere.
 *
 * A function rather than a module-level const so the constants are read when the filter is BUILT, not
 * when this module is imported. Several handler tests mock `@bike4mind/common` wholesale and reach
 * this module transitively; an import-time read throws "No X export is defined on the mock" and takes
 * the entire file down with it, before a single test runs.
 */
const stalledFile = () => ({
  $or: [{ chunkStallReason: { $in: [...CHUNK_STALL_REASONS] } }, { notes: { $in: [...LEGACY_CHUNK_STALL_NOTES] } }],
});

/**
 * The condition a STALLED file must satisfy to be excluded from the sweep, or `undefined` when
 * nothing is excluded. Pure, and separate from the filter literal so the four (platform x override)
 * shapes are seam-testable.
 *
 * The exclusion is scoped by lake rather than global because the pause switch is (#1676): the
 * platform value is the base, and a per-lake / per-org / per-owner override can point either way. So
 * the direction the platform switch points decides which side of the override set is the exception:
 *
 *  - platform ON: every lake is paused EXCEPT those overriding back to OFF, so being a member of a
 *    `running` lake is what RESCUES a stalled file from the exclusion. With no such override this
 *    collapses to the unconditional exclusion #2120 shipped.
 *  - platform OFF: nothing is paused except lakes overriding to ON, so only a `paused` lake's members
 *    are excluded. With no such override there is nothing to exclude at all - the pre-#2120
 *    behaviour, and the automatic rebuild a stall marker's own wording promises.
 *
 * The lake arm is ANDed with `STALLED_FILE` rather than spread into it: `STALLED_FILE` already owns a
 * top-level `$or`, and a `paused` arm is another one - as sibling keys in one literal the second
 * silently wins and the stall test vanishes, which would exclude every member of a paused lake
 * whether it had stalled or not.
 *
 * Note what this is NOT: the correctness gate. A file can belong to a paused AND a running lake, and
 * the arms above give the two platform directions different answers for it. That is acceptable
 * because being selected only costs a rescue-cap slot - `isConvergenceHalted` re-resolves the pause
 * flag against the `lakeId` the enqueue stamps, and THAT is what decides whether the file is
 * re-chunked (#2157).
 */
export const buildConvergencePauseExclusion = (
  pause: ChunkScanConvergencePause
): Record<string, unknown> | undefined => {
  if (pause.platformPaused) {
    return pause.running.length > 0 ? { $and: [stalledFile(), { $nor: [...pause.running] }] } : stalledFile();
  }
  return pause.paused.length > 0 ? { $and: [stalledFile(), { $or: [...pause.paused] }] } : undefined;
};

export const buildFabFileChunkScanFilter = (
  cutoff: Date,
  staleClaimBefore: Date | undefined,
  opts: ChunkScanFilterOptions
) => {
  const pauseExclusion = buildConvergencePauseExclusion(opts.convergencePause);
  return {
    status: 'complete' as const,
    chunkCount: 0,
    createdAt: { $lt: cutoff },
    deletedAt: null,
    // `null` matches an absent field too, so a file that has never chunked to zero still qualifies.
    // A stored stamp rather than a prefix match on `notes` (#2016), which is the owner's own text.
    noExtractableTextAt: null,
    // Stalled files, excluded only for the lakes whose EFFECTIVE pause value is ON - see
    // buildConvergencePauseExclusion for the four shapes and why the conditionality is load-bearing
    // in BOTH directions. A top-level `$nor` rather than sibling `$nin`s because the exclusion now
    // carries a lake conjunct, which cannot live inside a field expression; with no override either
    // way it selects exactly what those `$nin`s selected (pinned against a real server in
    // chunkScan.e2e.test.ts).
    ...(pauseExclusion ? { $nor: [pauseExclusion] } : {}),
    error: { $in: [null, ''] },
    // Both clauses below are `$or`s, so they are nested under ONE `$and` rather than written as
    // sibling keys: two `$or` keys in the same object literal silently clobber each other (last key
    // wins), which here would drop either the media exclusion or the in-flight exclusion entirely.
    $and: [
      // Media exclusion, with two exceptions - see the doc comment above.
      //
      // The second arm is the halt-survivor. `markConvergencePaused` nulls `chunkRebuildRequestedAt`
      // in the same statement that records the stall reason, and that clear is correct: a file must
      // never read as both "paused, needs an administrator" and "rebuilding, returns on its own".
      // But for MEDIA that stamp is the only door into this sweep (0 chunks by design), so the halt
      // used to strand the file permanently - clearing the switch did not bring it back and only a
      // second manual reprocess did. `rechunkPaused` is the durable record of the same fact the
      // stamp carried: that write chooses it precisely WHEN `chunkRebuildRequestedAt` was set, so a
      // rebuild really was requested. Reading the reason instead of the stamp recovers the file
      // without reintroducing the ambiguous double state.
      //
      // It terminates by two independent doors. Once the switch clears, one run commits and clears
      // `chunkStallReason` unconditionally (fabFileService/chunk.ts), and a zero-chunk commit also
      // stamps `noExtractableTextAt`, which this filter requires to be null.
      //
      // While the switch is on the pause exclusion above usually drops the file (`rechunkPaused` is
      // in CHUNK_STALL_REASONS) - but NOT unconditionally, and the exception is worth knowing before
      // trusting this as a guarantee. That exclusion is "stalled AND not in a running lake", so a
      // file in a lake overriding back to running is still selected. That is normally
      // self-terminating: pickScopedLake stamps the running lake's id, the handler reads OFF and
      // rebuilds. It loops only when an UNGRADED lake also holds the file, because pickScopedLake
      // then deliberately stamps no id (so a running lake cannot rewrite a paused lake's passages),
      // the handler falls back to the platform value and re-halts to a byte-identical state. Cost is
      // one rescue-cap slot per pass until the switch lifts, and it is not new as a mechanism - a
      // non-media `rechunkPaused` file in that same configuration has always looped this way, so
      // this arm makes media consistent with it rather than introducing a class of bug.
      {
        $or: [
          { mimeType: { $not: /^(audio|image|video)\// } },
          { chunkRebuildRequestedAt: { $ne: null } },
          { chunkStallReason: 'rechunkPaused' as const },
        ],
      },
      // Normally exclude in-flight files (isChunking:true). When a stale-claim cutoff is supplied, ALSO
      // rescue a claim older than it: a hard worker crash never runs the finally that clears isChunking,
      // so without this the file stays claimed and invisible forever. The `chunkClaimedAt:null` arm is
      // the BACKFILL: any file already stuck isChunking:true before chunkClaimedAt existed has no stamp,
      // which a `$lt` skips - so without it those files would stay unrescuable forever. It's safe
      // because every code path that sets isChunking:true now stamps chunkClaimedAt in the same write,
      // so a null stamp on an isChunking:true file can only be a pre-migration straggler, never a
      // legitimately in-flight one. The sweep does NOT re-claim before enqueue - it sends what this
      // filter selected, and a file already in flight loses the chunk worker's compare-and-set
      // (fabFileChunk.ts) and returns without re-chunking. Consequence worth knowing: a file that has
      // been reset and enqueued but not yet picked up still matches here, so a sweep pass landing in
      // that window re-sends it. The duplicate is harmless - it loses the CAS, or hits the `chunked`
      // guard after a successful run - but it does spend one of CHUNK_SCAN_BATCH's slots. The window is
      // normally sub-second, and the hosted sweep runs daily (infra/cron.ts), so this is a self-host
      // consideration in practice.
      staleClaimBefore
        ? {
            $or: [
              { isChunking: { $ne: true } },
              { isChunking: true, chunkClaimedAt: { $lt: staleClaimBefore } },
              { isChunking: true, chunkClaimedAt: null },
            ],
          }
        : { isChunking: { $ne: true } },
    ],
  };
};

/** Grace period before the stranded-vectorize sweep touches a file, so it cannot race the chunk
 * handler's own SQS retries of the same failed enqueue. */
export const VECTORIZE_ENQUEUE_RESCUE_MIN_AGE_MS = 15 * 60_000;

/**
 * Mongo filter selecting files whose chunks were committed but whose vectorize fan-out failed -
 * fabFileChunk.ts stamps `vectorizeEnqueueFailedAt` when its enqueue throws.
 *
 * These files are invisible to buildFabFileChunkScanFilter above: that one requires
 * chunkCount: 0, and these files HAVE chunks. Nothing else selects them: the chunk handler's
 * idempotency guard skips a redelivery's re-chunk, and buildVectorRepairScanFilter deliberately
 * excludes stamped files.
 *
 * Rescue is a chunk-queue re-enqueue, like the un-chunked sweep, and is non-destructive: the
 * chunk handler refuses to re-chunk an already-chunked file and only re-sends the fan-out for
 * chunks that still lack a vector, clearing the stamp when it succeeds. Deliberately NOT gated on
 * enableAutoChunk (unlike the un-chunked sweep): that setting governs whether new uploads get
 * chunked, and this only finishes handing off work that was already chunked.
 *
 * `staleClaimBefore` carries the same three-arm stale-claim semantics as
 * buildFabFileChunkScanFilter, and for the same reason: resumeVectorizeEnqueue does real work under
 * the claim (a vectorless-chunk read plus N sends), so a worker hard-killed inside that window never
 * runs the finally that clears isChunking. Without the arm every automatic door is shut on that file
 * - the un-chunked sweep needs chunkCount: 0, findConvergencePausedFilesByScope excludes in-flight,
 * and the reprocess endpoint refuses a file being chunked - leaving only SQS redelivery and, past
 * the retry ladder, a manual DLQ replay.
 */
export const buildStrandedVectorizeScanFilter = (cutoff: Date, staleClaimBefore?: Date) => ({
  // $type is load-bearing, not decoration, but not for narrowing: `$lt` is type-bracketed, so a bare
  // `$lt: cutoff` already excludes the null default and a missing field. $type is here because it
  // matches the partial index's own predicate (FabFileModel.ts) and is therefore what lets the
  // planner use that index - drop it and this sweep becomes a full scan of the largest collection in
  // the system. The IXSCAN assertion in fabFileVectorizeStranded.test.ts is what holds that.
  vectorizeEnqueueFailedAt: { $type: 'date' as const, $lt: cutoff },
  // Redundant against the marker in practice, but it makes this sweep's domain disjoint from
  // buildFabFileChunkScanFilter's (which requires chunkCount: 0) by construction rather than by
  // whichever writer happens to have cleared the marker: an un-chunked file is the other sweep's
  // business whatever stamps it carries.
  chunked: true,
  deletedAt: null,
  // Normally exclude in-flight files. When a stale-claim cutoff is supplied, ALSO rescue a claim
  // older than it, including the `chunkClaimedAt: null` backfill arm for files stuck claimed from
  // before that stamp existed - see buildFabFileChunkScanFilter, whose arms these mirror exactly.
  // Kept as a residual `$or` beside the stamp predicate rather than folded into it, so the partial
  // vectorizeEnqueueFailedAt index still leads the plan (fabFileVectorizeStranded.test.ts asserts
  // the IXSCAN).
  ...(staleClaimBefore
    ? {
        $or: [
          { isChunking: { $ne: true } },
          { isChunking: true, chunkClaimedAt: { $lt: staleClaimBefore } },
          { isChunking: true, chunkClaimedAt: null },
        ],
      }
    : { isChunking: { $ne: true } }),
});

/** A rescue is free unless the file was also refused for a reason only its owner can clear. */
export const isFreeRescue = (cause?: VectorizeFailureCause | null) =>
  !cause || !OWNER_ACTION_VECTORIZE_CAUSES.includes(cause);

/** Age before a file still short of vectors counts as stuck rather than in flight. */
export const VECTOR_REPAIR_MIN_AGE_MS = 6 * 60 * 60_000;

/**
 * Files whose chunks were committed but never all got vectors, whatever the cause. Selects on
 * `vectorsPendingSince` (partial index), not on `error`, which may be cleared or never written.
 * Enqueue failures are left to buildStrandedVectorizeScanFilter so one file is not sent twice.
 */
export const buildVectorRepairScanFilter = (cutoff: Date, staleClaimBefore: Date) => ({
  vectorsPendingSince: { $type: 'date' as const, $lt: cutoff },
  chunkCount: { $gt: 0 },
  deletedAt: null,
  chunkStallReason: null,
  vectorizeEnqueueFailedAt: null,
  vectorizeFailureCause: { $nin: OWNER_ACTION_VECTORIZE_CAUSES },
  vectorizeRepairAttempts: { $not: { $gte: MAX_VECTORIZE_REPAIR_ATTEMPTS } },
  vectorizeRepairAttemptedAt: { $not: { $gte: cutoff } },
  $or: [
    { isChunking: { $ne: true } },
    { isChunking: true, chunkClaimedAt: { $lt: staleClaimBefore } },
    { isChunking: true, chunkClaimedAt: null },
  ],
});
