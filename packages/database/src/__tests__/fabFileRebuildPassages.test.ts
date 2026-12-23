import { describe, it, expect, beforeEach, vi } from 'vitest';
import { FabFile, FabFileChunk, fabFileRepository, fabFileChunkRepository } from '../models/content/FabFileModel';
import { REBUILD_PENDING_STALE_MS } from '@bike4mind/common';
import { setupMongoTest, testFabFileId as fid } from '../__test__/utils';

const TAG = 'datalake:rebuild-test';
// Meta-tag-only scope (fileTagPrefix null => buildDataLakeMembershipFilter returns the meta arm),
// so membership is exactly "carries the lake tag" regardless of owner.
const scope = { datalakeTag: TAG, fileTagPrefix: null, creatorUserId: 'owner' };

const makeFile = (over: Partial<Record<string, unknown>> = {}) => ({
  userId: 'owner',
  fileName: 'doc.txt',
  fileSize: 1000,
  mimeType: 'text/plain',
  type: 'FILE',
  // 'complete' = fully uploaded (schema default is 'pending'); a real lake file has finished
  // uploading before it can be chunked or fail a re-chunk.
  status: 'complete',
  chunked: true,
  tags: [{ name: TAG, strength: 1 }],
  ...over,
});

describe('FabFileChunkRepository.findUnderChunkedFabFileIds', () => {
  setupMongoTest();
  beforeEach(async () => {
    await FabFileChunk.deleteMany({});
  });

  it('returns only files with a chunk over the threshold, worst-first', async () => {
    // Insert f-mid FIRST so insertion order (f-mid, f-big) is the OPPOSITE of worst-first
    // (f-big 6000 > f-mid 2000). That makes the $sort load-bearing: without it the aggregation
    // would return f-mid first and this assertion would fail, so it can't silently regress.
    await FabFileChunk.create([
      { fabFileId: fid('f-mid'), text: 'c', tokenCount: 2000 },
      { fabFileId: fid('f-big'), text: 'a', tokenCount: 6000 },
      { fabFileId: fid('f-big'), text: 'b', tokenCount: 400 },
      { fabFileId: fid('f-ok'), text: 'd', tokenCount: 500 },
      { fabFileId: fid('f-ok'), text: 'e', tokenCount: 480 },
    ]);

    const ids = await fabFileChunkRepository.findUnderChunkedFabFileIds(
      [fid('f-big'), fid('f-mid'), fid('f-ok')],
      1500
    );

    expect(ids).toEqual([fid('f-big'), fid('f-mid')]); // worst-first (NOT insertion order), f-ok excluded
  });

  it('never returns a file outside the provided id set', async () => {
    await FabFileChunk.create([
      { fabFileId: fid('in'), text: 'x', tokenCount: 5000 },
      { fabFileId: fid('out'), text: 'y', tokenCount: 5000 },
    ]);

    expect(await fabFileChunkRepository.findUnderChunkedFabFileIds([fid('in')], 1500)).toEqual([fid('in')]);
  });

  it('an empty id list returns nothing (no scan)', async () => {
    await FabFileChunk.create([{ fabFileId: fid('anything'), text: 'z', tokenCount: 9000 }]);
    expect(await fabFileChunkRepository.findUnderChunkedFabFileIds([], 1500)).toEqual([]);
  });

  it('a file exactly at the threshold is NOT flagged (strictly greater than)', async () => {
    await FabFileChunk.create([{ fabFileId: fid('edge'), text: 'z', tokenCount: 1500 }]);
    expect(await fabFileChunkRepository.findUnderChunkedFabFileIds([fid('edge')], 1500)).toEqual([]);
  });
});

describe('FabFileRepository.findChunkedFilesByScope', () => {
  setupMongoTest();
  beforeEach(async () => {
    await FabFile.deleteMany({});
  });

  it('returns chunked lake files, excluding unchunked / deleted / archived / in-flight / non-member', async () => {
    const [member] = await FabFile.create([makeFile({ userId: 'u1' })]);
    await FabFile.create([
      makeFile({ userId: 'u1', chunked: false }),
      makeFile({ userId: 'u2', deletedAt: new Date() }),
      makeFile({ userId: 'u2', archivedAt: new Date() }),
      makeFile({ userId: 'u2', isChunking: true }), // claimed / in-flight -> excluded
      makeFile({ userId: 'u3', tags: [{ name: 'datalake:other', strength: 1 }] }),
    ]);

    const result = await fabFileRepository.findChunkedFilesByScope(scope);
    expect(result).toEqual([{ id: member._id.toString(), userId: 'u1' }]);
  });

  it('matches the prefix arm: a creator-owned file tagged under the lake prefix, not another owner', async () => {
    const prefixScope = { datalakeTag: TAG, fileTagPrefix: 'proj:', creatorUserId: 'owner' };
    const [ownerFile] = await FabFile.create([
      makeFile({ userId: 'owner', tags: [{ name: 'proj:reports', strength: 1 }] }),
    ]);
    await FabFile.create([
      // same prefix tag but a DIFFERENT owner -> the prefix arm's ownership conjunct excludes it
      makeFile({ userId: 'intruder', tags: [{ name: 'proj:reports', strength: 1 }] }),
    ]);

    const result = await fabFileRepository.findChunkedFilesByScope(prefixScope);
    expect(result).toEqual([{ id: ownerFile._id.toString(), userId: 'owner' }]);
  });
});

describe('FabFileRepository.findFilesOutsideEmbeddingSpaceByScope', () => {
  setupMongoTest();
  beforeEach(async () => {
    await FabFile.deleteMany({});
  });

  const CURRENT = 'text-embedding-3-small';
  const LEGACY = 'text-embedding-ada-002';
  /** A vectorized member, which is what makes a label a stale SPACE rather than a pending embed. */
  const labeled = (label: unknown, over: Record<string, unknown> = {}) =>
    makeFile({
      userId: 'owner',
      vectorizedChunkCount: 3,
      ...(label === undefined ? {} : { embeddingModel: label }),
      ...over,
    });

  it('returns only members PROVEN foreign, leaving every blank shape alone', async () => {
    const [stale] = await FabFile.create([labeled(LEGACY)]);
    await FabFile.create([
      labeled(CURRENT),
      // The three blank shapes. Blank is unattributable rather than foreign - the vectors may
      // already be current, and null is written deliberately for a file whose chunks span two
      // spaces - so this read must not offer any of them. That is a KNOWN gap and not an
      // oversight: retrieval withholds an unlabeled file too, and the label-repair pass is what
      // resolves it.
      labeled(undefined),
      labeled(null),
      labeled(''),
      // Foreign label but nothing embedded: no space to leave, and the next embed lands in the
      // current one unaided. Also the shape a wave's own reset leaves behind, which is what lets
      // the count fall as progress instead of pinning at the lake size.
      labeled(LEGACY, { vectorizedChunkCount: 0 }),
      labeled(LEGACY, { isChunking: true }),
      labeled(LEGACY, { deletedAt: new Date() }),
      labeled(LEGACY, { archivedAt: new Date() }),
      labeled(LEGACY, { tags: [{ name: 'datalake:other', strength: 1 }] }),
    ]);

    const result = await fabFileRepository.findFilesOutsideEmbeddingSpaceByScope(
      { ...scope, kind: 'owned' as const },
      CURRENT
    );
    expect(result).toEqual([{ id: stale._id.toString(), userId: 'owner' }]);
  });

  it('keeps the membership predicate under a PREFIX scope, where it is itself an $or', async () => {
    // The spread in this read is only safe while its own conditions name no top-level `$or`: the
    // prefix arm IS one, so a sibling would replace it and the read would offer every foreign-
    // labelled file in the install for this lake's re-embed. A non-member with the same stale label
    // is what catches that.
    const prefixScope = { kind: 'owned' as const, datalakeTag: TAG, fileTagPrefix: 'proj:', creatorUserId: 'owner' };
    const [ownerFile] = await FabFile.create([labeled(LEGACY, { tags: [{ name: 'proj:reports', strength: 1 }] })]);
    await FabFile.create([
      // Same prefix tag, different owner: the prefix arm's ownership conjunct excludes it.
      labeled(LEGACY, { userId: 'intruder', tags: [{ name: 'proj:reports', strength: 1 }] }),
      // No lake signal at all.
      labeled(LEGACY, { tags: [] }),
    ]);

    const result = await fabFileRepository.findFilesOutsideEmbeddingSpaceByScope(prefixScope, CURRENT);
    expect(result).toEqual([{ id: ownerFile._id.toString(), userId: 'owner' }]);
  });
});

describe('FabFileRepository.hasVectorizedFileInEmbeddingSpace', () => {
  setupMongoTest();
  beforeEach(async () => {
    await FabFile.deleteMany({});
  });

  const MODEL = 'text-embedding-3-small';
  // The completion stamp; the label only counts as authoritative once it is set.
  const STAMPED = new Date();

  it('ignores files that are deleted, unembedded, or labelled with another model', async () => {
    await FabFile.create([
      makeFile({
        embeddingModel: MODEL,
        vectorizedChunkCount: 3,
        chunkEmbeddingModelStampedAt: STAMPED,
        deletedAt: new Date(),
      }),
      makeFile({ embeddingModel: MODEL, vectorizedChunkCount: 0, chunkEmbeddingModelStampedAt: STAMPED }),
      makeFile({
        embeddingModel: 'text-embedding-ada-002',
        vectorizedChunkCount: 3,
        chunkEmbeddingModelStampedAt: STAMPED,
      }),
    ]);
    expect(await fabFileRepository.hasVectorizedFileInEmbeddingSpace(MODEL)).toBe(false);
  });

  it('ignores an in-flight file, whose requested label is not yet authoritative', async () => {
    // Chunking writes the requested model with a null stamp, and a non-final vectorize message
    // raises the count while leaving the label and stamp alone - so an in-flight file carries this
    // exact shape. Reading the label as proof of its space makes the file match its own
    // substitution and refuse every later message on a keyless stage.
    await FabFile.create([
      makeFile({ embeddingModel: MODEL, vectorizedChunkCount: 50, chunkEmbeddingModelStampedAt: null }),
    ]);
    expect(await fabFileRepository.hasVectorizedFileInEmbeddingSpace(MODEL)).toBe(false);
  });

  it('counts a file completed before the stamp field existed, which carries no stamp', async () => {
    // The stamp field post-dates the corpus: a file embedded before it has a real label and no stamp
    // at all (only an explicit null marks in-flight). It is settled, so the guard must still see it -
    // excluding it would restore the silent keyless substitution on the established deployments this
    // check exists to protect.
    await FabFile.create([makeFile({ embeddingModel: MODEL, vectorizedChunkCount: 3 })]);
    expect(await fabFileRepository.hasVectorizedFileInEmbeddingSpace(MODEL)).toBe(true);
  });

  it('finds a live file with vectors in that model, whatever lake it belongs to', async () => {
    await FabFile.create([
      makeFile({ embeddingModel: MODEL, vectorizedChunkCount: 3, chunkEmbeddingModelStampedAt: STAMPED, tags: [] }),
    ]);
    expect(await fabFileRepository.hasVectorizedFileInEmbeddingSpace(MODEL)).toBe(true);
  });
});

describe('FabFileRepository.findConvergencePausedFilesByScope', () => {
  setupMongoTest();
  beforeEach(async () => {
    await FabFile.deleteMany({});
  });

  it('finds both arms: nothing retrievable, no error, marker set', async () => {
    // What a halted wave leaves behind. `findChunkedFilesByScope` needs chunked:true and
    // `countFailedFilesByScope` needs a non-empty error, so without this read the rebuild door
    // reported underChunkedCount 0 and hid its own button on the lake that needed it.
    const [strandedChunkArm] = await FabFile.create([
      makeFile({ userId: 'u1', chunked: false, chunkCount: 0, error: null, chunkStallReason: 'rechunkPaused' }),
    ]);
    // The VECTORIZE arm, and the one QA actually hit - it outnumbered the chunk arm ~33 to 1 live.
    // Chunks exist and are correctly sized, so `chunked:true` puts it in findChunkedFilesByScope's
    // set but findUnderChunkedFabFileIds has no oversized chunk to flag. It carries no vector, so the
    // search read path returns nothing for it: QA measured a lake at `Reachable 41%` offering neither
    // Converge nor Rebuild, because convergence graded these conformant and this read passed over them.
    const [strandedVectorizeArm] = await FabFile.create([
      makeFile({
        userId: 'u1',
        chunked: true,
        chunkCount: 45,
        vectorizedChunkCount: 0,
        error: null,
        chunkStallReason: 'vectorizePaused',
      }),
    ]);
    await FabFile.create([
      makeFile({ userId: 'u1', chunked: false, chunkCount: 0 }), // chunkless, but never had passages
      // Marker outlived a rescue-sweep rebuild (that path never resets, so `notes` survives) - the
      // file is healthy again and must NOT be re-selected. vectorizedChunkCount MUST be set to a
      // positive number here: leaving it at its 0 default describes a file with chunks and no vectors,
      // which is the stranded vectorize arm above, not a repaired file - so the fixture would pass
      // against a read that ignores the vector count entirely.
      makeFile({ userId: 'u1', chunkCount: 4, vectorizedChunkCount: 4, chunkStallReason: 'rechunkPaused' }),
      // Partially vectorized: some passages DO rank, so the repair door leaves it alone (same split
      // partitionByIndexAvailability makes).
      makeFile({ userId: 'u1', chunkCount: 90, vectorizedChunkCount: 40, chunkStallReason: 'vectorizePaused' }),
      makeFile({ userId: 'u2', chunkCount: 0, chunkStallReason: 'rechunkPaused', isChunking: true }),
      makeFile({ userId: 'u2', chunkCount: 0, chunkStallReason: 'rechunkPaused', deletedAt: new Date() }),
      makeFile({
        userId: 'u3',
        chunkCount: 0,
        chunkStallReason: 'rechunkPaused',
        tags: [{ name: 'datalake:other', strength: 1 }],
      }),
    ]);

    const result = await fabFileRepository.findConvergencePausedFilesByScope(scope);
    expect(result.map(r => r.id).sort()).toEqual(
      [strandedChunkArm._id.toString(), strandedVectorizeArm._id.toString()].sort()
    );
  });

  // #1939's arm: a rebuild the reset stamped and nothing ever committed. There is no marker to find
  // it by - a producer killed between the reset and its sends never reached the consumer that would
  // have written one - so the stamp's AGE is what separates "stranded" from "still on the queue".
  it('offers a stale pending rebuild, and leaves a fresh one alone', async () => {
    const stale = new Date(Date.now() - REBUILD_PENDING_STALE_MS - 60_000);
    const [stranded] = await FabFile.create([
      makeFile({ userId: 'u1', chunked: false, chunkCount: 0, error: null, notes: '', chunkRebuildRequestedAt: stale }),
    ]);
    await FabFile.create([
      // Enqueued moments ago: re-driving it would double-charge the embedder for a message that is
      // simply waiting for its worker.
      makeFile({ userId: 'u1', chunked: false, chunkCount: 0, notes: '', chunkRebuildRequestedAt: new Date() }),
      // Terminally failed with its stamp still on it. Re-driving repeats the same failure every
      // wave; countFailedFilesByScope is where these are reported instead.
      makeFile({ userId: 'u1', chunkCount: 0, notes: '', chunkRebuildRequestedAt: stale, error: 'boom' }),
      // Committed: the rebuild landed and cleared the stamp, so nothing is owed.
      makeFile({ userId: 'u1', chunkCount: 4, vectorizedChunkCount: 4, chunkRebuildRequestedAt: null }),
      // Another lake's member - the arm must not widen the membership predicate.
      makeFile({
        userId: 'u3',
        chunkCount: 0,
        chunkRebuildRequestedAt: stale,
        tags: [{ name: 'datalake:other', strength: 1 }],
      }),
    ]);

    const result = await fabFileRepository.findConvergencePausedFilesByScope(scope);
    expect(result.map(r => r.id)).toEqual([stranded._id.toString()]);
  });
});

describe('FabFileRepository.resetChunkStateByIds', () => {
  setupMongoTest();
  beforeEach(async () => {
    await FabFile.deleteMany({});
  });

  it('resets every file one at a time when run with concurrency 1', async () => {
    // More files than the default batch size (10), so a dropped option would show up as a peak > 1.
    const files = await FabFile.create(
      Array.from({ length: 12 }, () => makeFile({ chunked: true, chunkCount: 1, isChunking: false }))
    );
    const ids = files.map(f => f._id.toString());

    const original = FabFile.findOneAndUpdate.bind(FabFile);
    let inFlight = 0;
    let peak = 0;
    const spy = vi.spyOn(FabFile, 'findOneAndUpdate').mockImplementation(((...args: unknown[]) => {
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      const query = (original as (...a: unknown[]) => PromiseLike<unknown>)(...args);
      return Promise.resolve(query).finally(() => {
        inFlight -= 1;
      });
    }) as never);

    try {
      expect(await fabFileRepository.resetChunkStateByIds(ids, { concurrency: 1 })).toEqual(ids);
    } finally {
      spy.mockRestore();
    }

    expect(peak).toBe(1);
    expect(await FabFile.countDocuments({ _id: { $in: ids }, chunked: false })).toBe(12);
  });

  it('resets the chunk/vector flags INCLUDING error, so a re-enqueued job re-chunks', async () => {
    const [f] = await FabFile.create([
      makeFile({
        chunked: true,
        chunkCount: 1,
        isChunking: false,
        vectorized: true,
        vectorizedChunkCount: 1,
        // A file that chunked then FAILED vectorization: chunked:true + a stale error. If the reset
        // leaves `error` set, the file is stranded - invisible to re-detection (needs chunked:true)
        // AND to the rescue sweep (needs empty error). This assertion is the guard on that.
        error: 'vectorize timeout',
        chunkEmbeddingModelStampedAt: new Date(),
      }),
    ]);

    expect(await fabFileRepository.resetChunkStateByIds([f._id.toString()])).toEqual([f._id.toString()]);

    const after = await FabFile.findById(f._id).lean();
    expect(after?.isChunking).toBe(false); // NOT a claim - the worker's CAS owns exclusion
    expect(after?.chunked).toBe(false);
    expect(after?.chunkCount).toBe(0);
    expect(after?.vectorized).toBe(false);
    expect(after?.vectorizedChunkCount).toBe(0);
    expect(after?.error).toBeNull();
    expect(after?.chunkEmbeddingModelStampedAt).toBeNull();
    // #1939: stamped in the SAME write as everything above. The caller's queue send is a separate
    // operation that can fail - or never run, if the producer dies - and this is what keeps the
    // state it just created from being indistinguishable from an image.
    expect(after?.chunkRebuildRequestedAt).toBeInstanceOf(Date);
  });

  it('SKIPS a file a worker is mid-run on, so the reset cannot release a live lease', async () => {
    // The round-8 P1. The reset WRITES isChunking:false, so without the precondition it releases a
    // worker's claim and lets a second worker into chunkFabfile's delete-then-insert. The id must
    // also be absent from the return value, or the caller enqueues a file it did not reset.
    const [busy] = await FabFile.create([makeFile({ chunked: true, chunkCount: 1, isChunking: true })]);
    const [free] = await FabFile.create([makeFile({ chunked: true, chunkCount: 1, isChunking: false })]);

    const reset = await fabFileRepository.resetChunkStateByIds([busy._id.toString(), free._id.toString()]);

    expect(reset).toEqual([free._id.toString()]);
    const after = await FabFile.findById(busy._id).lean();
    expect(after?.isChunking).toBe(true); // lease survived
    expect(after?.chunked).toBe(true); // and its chunks were not un-flagged
    // Not stamped either: a file whose reset was skipped has no rebuild outstanding, and marking one
    // would report a healthy in-flight file as mid-rebuild for as long as the stamp sat there.
    expect(after?.chunkRebuildRequestedAt).toBeNull();
  });

  it('clears vectorizeEnqueueFailedAt, so a re-chunked file leaves the stranded sweep', async () => {
    // Same class of bug as `error` above, for the marker the stranded-vectorize sweep selects on.
    // The only other writer that clears it is the chunk handler's resume path, which is reachable
    // only for an already-chunked file - so a stamp surviving this reset would have the sweep
    // re-enqueue the file on every pass until it finishes chunking again.
    const [f] = await FabFile.create([
      makeFile({ chunked: true, chunkCount: 1, vectorizeEnqueueFailedAt: new Date('2026-01-01') }),
    ]);

    await fabFileRepository.resetChunkStateByIds([f._id.toString()]);

    expect((await FabFile.findById(f._id).lean())?.vectorizeEnqueueFailedAt).toBeNull();
  });

  // #2016. `notes` is the owner's own text, and this reset used to blank it - so every "Rebuild
  // passages" wave, every convergence wave and every per-file reprocess silently deleted whatever the
  // owner had typed. The two machine-written markers DO go, which is what keeps reprocess the
  // documented way back in for a file the rescue sweep or the kill switch has written off.
  it("preserves the owner's note while clearing both pipeline markers", async () => {
    const [f] = await FabFile.create([
      makeFile({
        chunked: true,
        chunkCount: 1,
        isChunking: false,
        notes: 'Signed copy - see clause 4 about the renewal window',
        chunkStallReason: 'rechunkPaused',
        noExtractableTextAt: new Date(),
      }),
    ]);

    await fabFileRepository.resetChunkStateByIds([f._id.toString()]);

    const after = await FabFile.findById(f._id).lean();
    expect(after?.notes).toBe('Signed copy - see clause 4 about the renewal window');
    expect(after?.chunkStallReason).toBeNull();
    expect(after?.noExtractableTextAt).toBeNull();
  });

  it('an empty id list is a no-op', async () => {
    expect(await fabFileRepository.resetChunkStateByIds([])).toEqual([]);
  });

  describe('supersedeRunning', () => {
    const supersede = (id: string) => fabFileRepository.resetChunkStateByIds([id], { supersedeRunning: true });

    it('resets a file a worker is mid-run on, and refuses that worker its commit', async () => {
      const stamp = new Date();
      const [f] = await FabFile.create([makeFile({ chunked: false, isChunking: true, chunkClaimedAt: stamp })]);
      const id = f._id.toString();
      expect(await fabFileRepository.confirmChunkClaim(id, stamp)).toBe(true);

      expect(await supersede(id)).toEqual([id]);

      const after = await FabFile.findById(id).lean();
      expect(after?.isChunking).toBe(false);
      expect(after?.chunkClaimedAt).toBeNull();
      expect(after?.chunkRebuildRequestedAt).toBeInstanceOf(Date);
      expect(await fabFileRepository.confirmChunkClaim(id, stamp)).toBe(false);
    });

    it('resets a chunked file and one whose earlier rebuild is still pending', async () => {
      const [done, pending] = await FabFile.create([
        makeFile({ chunked: true, chunkCount: 2, vectorized: true }),
        makeFile({ chunked: false, chunkCount: 0, chunkRebuildRequestedAt: new Date(0) }),
      ]);

      expect(await supersede(done._id.toString())).toEqual([done._id.toString()]);
      expect(await supersede(pending._id.toString())).toEqual([pending._id.toString()]);

      expect((await FabFile.findById(done._id).lean())?.vectorized).toBe(false);
      const restamped = (await FabFile.findById(pending._id).lean())?.chunkRebuildRequestedAt;
      expect(restamped?.getTime()).toBeGreaterThan(0);
    });

    it.each([
      ['has a passage count but no chunked flag', { chunked: false, chunkCount: 2 }],
      ['has a legacy vectorized flag but no passage count', { chunked: false, vectorized: true }],
      ['has a vectorized count but no passage count', { chunked: false, vectorizedChunkCount: 2 }],
      ['had its rebuild paused', { chunked: false, chunkCount: 0, chunkStallReason: 'rechunkPaused' as const }],
    ])('resets a file that %s', async (_label, state) => {
      const [f] = await FabFile.create([makeFile(state)]);
      const id = f._id.toString();

      expect(await supersede(id)).toEqual([id]);

      const after = await FabFile.findById(id).lean();
      expect(after?.chunkStallReason).toBeNull();
      expect(after?.chunkRebuildRequestedAt).toBeInstanceOf(Date);
    });

    it('leaves a never-chunked file and a deleted file alone', async () => {
      const [plain, deleted] = await FabFile.create([
        makeFile({ chunked: false }),
        makeFile({ chunked: true, chunkCount: 1, deletedAt: new Date() }),
      ]);

      expect(await supersede(plain._id.toString())).toEqual([]);
      expect(await supersede(deleted._id.toString())).toEqual([]);
      expect((await FabFile.findById(plain._id).lean())?.chunkRebuildRequestedAt).toBeNull();
    });
  });
});

// The handoff the mocked worker tests cannot see: a producer resets a file, and the worker's claim
// must then actually acquire it. A previous round added an `isChunking:{$ne:true}` precondition to a
// path whose producer SET isChunking:true, so every message was rejected and nothing was ever
// re-chunked - green CI throughout, because the worker suite mocks findOneAndUpdate. These run the
// real query against a real document.
describe('reset -> worker claim handoff (real DB)', () => {
  setupMongoTest();
  beforeEach(async () => {
    await FabFile.deleteMany({});
  });

  const STALE_MS = 30 * 60_000;
  // Byte-for-byte the claim in apps/workers/src/queueHandlers/fabFileChunk.ts. If that query
  // changes, this must change with it - which is the point.
  const workerClaim = async (id: string) => {
    const now = new Date();
    const staleClaimBefore = new Date(now.getTime() - STALE_MS);
    return FabFile.findOneAndUpdate(
      {
        _id: id,
        $or: [
          { isChunking: { $ne: true } },
          { isChunking: true, chunkClaimedAt: { $lt: staleClaimBefore } },
          { isChunking: true, chunkClaimedAt: null },
        ],
      },
      { $set: { isChunking: true, chunkClaimedAt: now } }
    );
  };

  it('the worker ACQUIRES a file the producer just reset', async () => {
    const [f] = await FabFile.create([makeFile({ chunked: true, chunkCount: 1 })]);
    const id = f._id.toString();
    await fabFileRepository.resetChunkStateByIds([id]);

    expect(await workerClaim(id)).not.toBeNull();
    expect((await FabFile.findById(id).lean())?.isChunking).toBe(true);
  });

  it('a CONCURRENT duplicate delivery loses the claim and must not run', async () => {
    const [f] = await FabFile.create([makeFile({ chunked: true, chunkCount: 1 })]);
    const id = f._id.toString();
    await fabFileRepository.resetChunkStateByIds([id]);

    expect(await workerClaim(id)).not.toBeNull(); // delivery 1 wins
    expect(await workerClaim(id)).toBeNull(); // delivery 2 finds it in flight
  });

  it('an SQS retry re-acquires once the first attempt released the claim', async () => {
    const [f] = await FabFile.create([makeFile({ chunked: true, chunkCount: 1 })]);
    const id = f._id.toString();
    await fabFileRepository.resetChunkStateByIds([id]);

    expect(await workerClaim(id)).not.toBeNull();
    // What the handler's `finally` does on every exit.
    await FabFile.updateOne({ _id: id }, { $set: { isChunking: false } });
    expect(await workerClaim(id)).not.toBeNull(); // retry ladder survives
  });

  it('a SUPERSEDED run releasing does not clear its successor claim', async () => {
    // The release is a CAS on the stamp the run claimed with. Without that, run A's `finally` clears
    // the flag of whoever re-claimed after it (the stale arm, or a later wave), re-opening arm 1 for
    // a third worker while the second is still inside chunkFabfile - one takeover becomes a cascade.
    const [f] = await FabFile.create([makeFile({ chunked: false, chunkCount: 0 })]);
    const id = f._id.toString();

    const aStamp = new Date(Date.now() - 60 * 60_000);
    await FabFile.updateOne({ _id: id }, { $set: { isChunking: true, chunkClaimedAt: aStamp } });

    // B supersedes A via the stale arm, taking a fresh stamp.
    expect(await workerClaim(id)).not.toBeNull();

    // A now finishes and runs its release, matched on ITS stamp.
    await FabFile.updateOne({ _id: id, chunkClaimedAt: aStamp }, { $set: { isChunking: false } });

    expect((await FabFile.findById(id).lean())?.isChunking).toBe(true); // B still holds it
  });

  it('a run superseded by a content rewrite cannot release the claim of the rebuild that follows', async () => {
    const [f] = await FabFile.create([makeFile({ chunked: false, chunkCount: 0 })]);
    const id = f._id.toString();
    const oldStamp = new Date(Date.now() - 1000);
    await FabFile.updateOne({ _id: id }, { $set: { isChunking: true, chunkClaimedAt: oldStamp } });

    await fabFileRepository.resetChunkStateByIds([id], { supersedeRunning: true });
    expect(await workerClaim(id)).not.toBeNull();
    await FabFile.updateOne({ _id: id, chunkClaimedAt: oldStamp }, { $set: { isChunking: false } });

    expect((await FabFile.findById(id).lean())?.isChunking).toBe(true);
  });

  it('a claim stranded by a hard crash is reclaimable once stale', async () => {
    const [f] = await FabFile.create([
      makeFile({ chunked: false, chunkCount: 0, isChunking: true, chunkClaimedAt: new Date(Date.now() - 60 * 60_000) }),
    ]);
    expect(await workerClaim(f._id.toString())).not.toBeNull();
  });
});

describe('FabFileRepository.countFailedFilesByScope', () => {
  setupMongoTest();
  beforeEach(async () => {
    await FabFile.deleteMany({});
  });

  it('counts lake files with an error and no chunks, ignoring healthy / empty-error / deleted / pending / non-member', async () => {
    await FabFile.create([
      makeFile({ chunked: false, chunkCount: 0, error: 'corrupt pdf' }), // counts
      makeFile({ chunked: false, chunkCount: 0, error: 'unparseable' }), // counts
      makeFile({ chunked: true, chunkCount: 5 }), // healthy -> no
      makeFile({ chunked: false, chunkCount: 0, error: '' }), // empty error -> no
      makeFile({ chunked: false, chunkCount: 0, error: 'x', deletedAt: new Date() }), // deleted -> no
      makeFile({ chunked: false, chunkCount: 0, error: 'mid-upload', status: 'pending' }), // still uploading -> no
      makeFile({ chunked: false, chunkCount: 0, error: 'y', tags: [{ name: 'datalake:other', strength: 1 }] }), // non-member -> no
    ]);

    expect(await fabFileRepository.countFailedFilesByScope(scope)).toBe(2);
  });
});

describe('FabFileRepository.countRebuildingFilesByScope', () => {
  setupMongoTest();
  beforeEach(async () => {
    await FabFile.deleteMany({});
  });

  it('counts reset, uncommitted rebuilds inside the stale bound, and nothing the other two counts report', async () => {
    const reset = { chunked: false, chunkCount: 0, vectorizedChunkCount: 0 };
    const fresh = new Date(Date.now() - 60_000);
    await FabFile.create([
      makeFile({ ...reset, chunkRebuildRequestedAt: fresh }), // counts
      makeFile({ ...reset, chunkRebuildRequestedAt: fresh, isChunking: true }), // being chunked now -> counts
      makeFile({ ...reset, chunkRebuildRequestedAt: fresh, error: '' }), // the other empty-error arm -> counts
      makeFile({ ...reset, chunkRebuildRequestedAt: fresh, error: 'Connection lost' }), // failed -> no
      makeFile({ ...reset, chunkRebuildRequestedAt: new Date(Date.now() - REBUILD_PENDING_STALE_MS - 60_000) }), // stale -> no
      makeFile({ chunked: true, chunkCount: 5 }), // committed -> no
      makeFile({ ...reset, chunkRebuildRequestedAt: fresh, deletedAt: new Date() }), // deleted -> no
      makeFile({ ...reset, chunkRebuildRequestedAt: fresh, archivedAt: new Date() }), // archived -> no
      makeFile({ ...reset, chunkRebuildRequestedAt: fresh, tags: [{ name: 'datalake:other', strength: 1 }] }), // non-member -> no
    ]);

    expect(await fabFileRepository.countRebuildingFilesByScope(scope)).toBe(3);
    expect(await fabFileRepository.countFailedFilesByScope(scope)).toBe(1);
    expect(await fabFileRepository.findConvergencePausedFilesByScope(scope)).toHaveLength(1);
  });
});
