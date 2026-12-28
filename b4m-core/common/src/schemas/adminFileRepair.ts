import { z } from 'zod';
import { OWNER_ACTION_VECTORIZE_CAUSES, VECTORIZE_FAILURE_CAUSES } from '../types/entities/FabFileTypes';

/** How many files one "Retry group" takes, oldest first. */
export const FILE_REPAIR_GROUP_LIMIT = 500;
/** A cause group can be retried once per window (ms). */
export const FILE_REPAIR_GROUP_WINDOW_MS = 60 * 60 * 1000;

export const RetryFileRepairGroupSchema = z.object({
  cause: z
    .enum(VECTORIZE_FAILURE_CAUSES)
    .refine(cause => !OWNER_ACTION_VECTORIZE_CAUSES.includes(cause), 'Only the file owner can fix this cause'),
  reason: z.unknown().optional(),
});

// Counts only by design: no file id, name, owner or raw error text may be added here.
export type FileRepairGroup = {
  cause: (typeof VECTORIZE_FAILURE_CAUSES)[number];
  /** Waiting for another automatic try. */
  repairing: number;
  gaveUp: number;
  oldestAt: string;
  ownerMustAct: boolean;
  /** Set while the hourly limit holds. */
  retryAvailableAt: string | null;
};

export type FileRepairSummary = {
  totals: { repairing: number; readyToRetry: number; waitingOnOwner: number };
  groups: FileRepairGroup[];
  checkedAt: string;
};

export type FileRepairRetryResult = { retried: number; failed: number };
