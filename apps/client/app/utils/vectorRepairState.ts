import {
  hasChunkContent,
  MAX_VECTORIZE_REPAIR_ATTEMPTS,
  VECTOR_REPAIR_MIN_AGE_MS,
  type IFabFileDocument,
} from '@bike4mind/common';

export type VectorRepairState = 'retrying' | 'gaveUp' | 'credits' | 'repairing';

export type VectorRepairFile = Pick<
  IFabFileDocument,
  | 'vectorized'
  | 'chunkCount'
  | 'error'
  | 'chunkStallReason'
  | 'vectorizeFailureCause'
  | 'vectorizeRepairAttempts'
  | 'vectorizeRepairAttemptedAt'
  | 'vectorizeEnqueueFailedAt'
  | 'vectorsPendingSince'
>;

const isRecent = (at: Date | string | null | undefined, now: number) =>
  !!at && now - new Date(at).getTime() < VECTOR_REPAIR_MIN_AGE_MS;

/** null when the file is searchable, has no chunks yet, or is still on its first normal run. */
export function getVectorRepairState(file: VectorRepairFile, now = Date.now()): VectorRepairState | null {
  if (file.vectorized || !hasChunkContent(file) || file.chunkStallReason) return null;
  if (file.vectorizeFailureCause === 'credits') return 'credits';
  if (file.vectorizeFailureCause === 'access') return 'gaveUp';
  // A claim leaves the old `error` in place, so the cleared cause is what marks a run in progress.
  if (!file.vectorizeFailureCause && !file.vectorizeEnqueueFailedAt && isRecent(file.vectorizeRepairAttemptedAt, now)) {
    return 'repairing';
  }
  const failed = !!file.error || !!file.vectorizeFailureCause || !!file.vectorizeEnqueueFailedAt;
  if ((file.vectorizeRepairAttempts ?? 0) >= MAX_VECTORIZE_REPAIR_ATTEMPTS) return 'gaveUp';
  if (failed) return 'retrying';
  return file.vectorsPendingSince && !isRecent(file.vectorsPendingSince, now) ? 'retrying' : null;
}

export function getVectorRepairText(state: VectorRepairState, isSharedToMe: boolean): string {
  if (state === 'retrying') return "Not searchable yet. We'll try again automatically.";
  if (state === 'repairing') return 'Making this file searchable...';
  if (isSharedToMe) return "This file isn't searchable. Its owner can retry it.";
  if (state === 'credits') return 'Not enough credits to make this file searchable. Add credits, then retry.';
  return "Couldn't make this file searchable.";
}
