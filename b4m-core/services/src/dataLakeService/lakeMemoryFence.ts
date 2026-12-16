import {
  assertLakeMemoryFenceClear,
  LakeMemoryFencedError,
  LAKE_MEMORY_EXTRACTION_LEASE_MS,
  LAKE_MEMORY_REHOME_LEASE_MS,
  type IDataLakeRepository,
} from '@bike4mind/common';

export interface LakeMemoryFenceDeps {
  dataLakeRepository: Pick<
    IDataLakeRepository,
    'claimLakeMemoryRehome' | 'releaseLakeMemoryRehome' | 'claimLakeMemoryExtraction' | 'releaseLakeMemoryExtraction'
  >;
  /** Backoff attempts for each lease (default 10). */
  maxAttempts?: number;
  /** First backoff in ms, doubled per attempt up to `maxBackoffMs` (default 100). */
  baseBackoffMs?: number;
  maxBackoffMs?: number;
  sleep?: (ms: number) => Promise<void>;
  now?: () => Date;
}

type FenceReadRepo = Pick<IDataLakeRepository, 'getLakeMemoryRehomeAt' | 'getLakeMemoryRehomeAtByTag'>;

/**
 * Refuses a lake-memory write while the lake's memory is being moved to a new owner. Reads the lease
 * fresh from the store, never from a lake document the caller already holds, because a document read
 * before the fence was claimed would let the write through. A stale stamp (a crashed holder) reads as
 * not held, the same rule the claim applies.
 */
export async function assertLakeMemoryWritable(
  ref: { lakeId: string } | { datalakeTag: string },
  deps: { dataLakeRepository: FenceReadRepo; now?: () => Date }
): Promise<void> {
  const stamp =
    'lakeId' in ref
      ? await deps.dataLakeRepository.getLakeMemoryRehomeAt(ref.lakeId)
      : await deps.dataLakeRepository.getLakeMemoryRehomeAtByTag(ref.datalakeTag);
  assertLakeMemoryFenceClear(stamp, (deps.now ?? (() => new Date()))());
}

const defaultSleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

async function claimWithBackoff(
  claim: (at: Date, staleBefore: Date) => Promise<boolean>,
  leaseMs: number,
  deps: LakeMemoryFenceDeps
): Promise<Date | null> {
  const maxAttempts = deps.maxAttempts ?? 10;
  const sleep = deps.sleep ?? defaultSleep;
  const now = deps.now ?? (() => new Date());
  let backoff = deps.baseBackoffMs ?? 100;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const at = now();
    if (await claim(at, new Date(at.getTime() - leaseMs))) return at;
    if (attempt < maxAttempts - 1) {
      await sleep(backoff);
      backoff = Math.min(backoff * 2, deps.maxBackoffMs ?? 5_000);
    }
  }
  return null;
}

/**
 * Hold the lake's memory-write fence while `fn` runs. Claims the fence first, so no new writer
 * starts, then the extraction lease, so an in-flight extraction is waited out (bounded retry with
 * backoff). Throws a retryable `LakeMemoryFencedError` when either lease cannot be won. Both leases
 * are released by compare-and-clear, so a stale takeover keeps its own.
 */
export async function withLakeMemoryFence<T>(
  lakeId: string,
  fn: () => Promise<T>,
  deps: LakeMemoryFenceDeps
): Promise<T> {
  const repo = deps.dataLakeRepository;
  const fenceAt = await claimWithBackoff(
    (at, staleBefore) => repo.claimLakeMemoryRehome(lakeId, at, staleBefore),
    LAKE_MEMORY_REHOME_LEASE_MS,
    deps
  );
  if (!fenceAt) throw new LakeMemoryFencedError({ reason: 'fence-held' });
  let extractionAt: Date | null = null;
  let fnFailed = false;
  // A release failure must not replace the error that made fn fail.
  const release = async (op: () => Promise<unknown>) => {
    try {
      await op();
    } catch (error) {
      if (!fnFailed) throw error;
    }
  };
  try {
    extractionAt = await claimWithBackoff(
      (at, staleBefore) => repo.claimLakeMemoryExtraction(lakeId, at, staleBefore),
      LAKE_MEMORY_EXTRACTION_LEASE_MS,
      deps
    );
    if (!extractionAt) throw new LakeMemoryFencedError({ reason: 'extraction-in-flight' });
    return await fn();
  } catch (error) {
    fnFailed = true;
    throw error;
  } finally {
    try {
      if (extractionAt) await release(() => repo.releaseLakeMemoryExtraction(lakeId, extractionAt!));
    } finally {
      await release(() => repo.releaseLakeMemoryRehome(lakeId, fenceAt));
    }
  }
}
