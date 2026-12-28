import { z } from 'zod';

export const ACTIVITY_INSIGHTS_MAX_SUBJECTS = 5000;
export const ACTIVITY_INSIGHTS_METRICS_MAX_TIME_MS = 120_000;
// Leave time for the server to send its response after enforcing the query limit.
export const ACTIVITY_INSIGHTS_SOCKET_TIMEOUT_MS = ACTIVITY_INSIGHTS_METRICS_MAX_TIME_MS + 30_000;

// Counter logs also contain service principals; only person IDs participate in retention admission.
export const ACTIVITY_INSIGHTS_PERSON_ID_PATTERN = /^[a-f\d]{24}$/i;
export const ACTIVITY_INSIGHTS_DELETED_SUBJECT_ID = '0'.repeat(24);
export function isActivityInsightsPersonId(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    ACTIVITY_INSIGHTS_PERSON_ID_PATTERN.test(value) &&
    value !== ACTIVITY_INSIGHTS_DELETED_SUBJECT_ID
  );
}
export const ActivityInsightsResult = z
  .object({
    message: z.string().min(1).max(100_000),
    displayDate: z.string().min(1).max(128),
    hasInsights: z.boolean(),
    hadProviderCall: z.boolean(),
  })
  .strict();
export const ActivityInsightsReceipt = z
  .object({
    reportId: z.string().regex(/^[a-f\d]{24}$/),
    ownerToken: z.string().min(1),
    intentHash: z.string().length(64),
    state: z.enum(['running', 'retryable', 'delivery_pending', 'delivery_accepted', 'completed']),
    admissionGeneration: z.number().int().min(0).max(2).default(0),
    leaseExpiresAt: z.number().finite(),
    subjectsBound: z.boolean().default(false),
    subjectIds: z.array(z.string().min(1).max(128)).max(ACTIVITY_INSIGHTS_MAX_SUBJECTS).default([]),
    result: ActivityInsightsResult.optional(),
  })
  .strict()
  .refine(receipt => !receipt.result || receipt.subjectsBound, {
    message: 'Report subject provenance must be bound before storing output',
    path: ['result'],
  })
  .refine(
    receipt =>
      (receipt.state !== 'delivery_pending' && receipt.state !== 'delivery_accepted') ||
      (receipt.subjectsBound && receipt.result !== undefined),
    {
      message: 'Delivery requires a stored report with bound subject provenance',
      path: ['state'],
    }
  );
export type IActivityInsightsResult = z.infer<typeof ActivityInsightsResult>;
export type IActivityInsightsReceipt = z.infer<typeof ActivityInsightsReceipt>;
