import { z } from 'zod';
import {
  COMPLETION_SOURCES,
  FEATURE_OPERATION_FEATURES,
  FEATURE_OPERATION_OUTCOMES,
  FEATURE_OUTCOME_SOURCES,
  FEATURE_REGISTRY,
  FEATURE_OPERATION_CLIENTS,
  FEATURE_RELEASE_KINDS,
  FEATURE_RELEASE_NOTE_MAX,
  FEATURE_RELEASE_PLANS,
} from '@bike4mind/common';
import { ANALYTICS_ACCOUNTS } from './analyticsOverview';

export const ADOPTION_FEATURES = FEATURE_OPERATION_FEATURES;
export const ADOPTION_LABELS: Record<(typeof ADOPTION_FEATURES)[number], string> = {
  chat: FEATURE_REGISTRY.chat.label,
  image_generation: FEATURE_REGISTRY.image_generation.label,
  image_edit: FEATURE_REGISTRY.image_edit.label,
};
export const ADOPTION_CLIENTS = [
  'all',
  ...COMPLETION_SOURCES.filter(source => source !== 'system'),
  'unknown',
] as const;
export const featureAdoptionQuerySchema = z.object({
  accounts: z.enum(ANALYTICS_ACCOUNTS).default('external'),
  client: z.enum(ADOPTION_CLIENTS).default('all'),
  days: z.coerce
    .number()
    .int()
    .refine(value => [7, 28, 90].includes(value))
    .default(7),
  end: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/)
    .optional(),
});
export type FeatureAdoptionQuery = z.infer<typeof featureAdoptionQuerySchema>;

const count = z.number().int().nonnegative();
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const isRealDay = (day: string) => {
  const date = new Date(`${day}T00:00:00Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === day;
};
export const featureReleaseInputSchema = z
  .object({
    feature: z.enum(FEATURE_OPERATION_FEATURES),
    kind: z.enum(FEATURE_RELEASE_KINDS),
    effectiveDay: z.string().regex(DAY).refine(isRealDay, 'Effective day must be a real UTC date.'),
    clients: z
      .array(z.enum(FEATURE_OPERATION_CLIENTS))
      .max(FEATURE_OPERATION_CLIENTS.length)
      .refine(clients => new Set(clients).size === clients.length, 'Clients must not repeat.'),
    plans: z.enum(FEATURE_RELEASE_PLANS),
    note: z.string().trim().min(1).max(FEATURE_RELEASE_NOTE_MAX),
    reason: z.string().trim().min(1).max(FEATURE_RELEASE_NOTE_MAX),
  })
  .strict();
export type FeatureReleaseInput = z.infer<typeof featureReleaseInputSchema>;
const releaseEntrySchema = z.object({
  id: z.string(),
  kind: z.enum(FEATURE_RELEASE_KINDS),
  effectiveDay: z.string(),
  clients: z.array(z.enum(FEATURE_OPERATION_CLIENTS)),
  plans: z.enum(FEATURE_RELEASE_PLANS),
  note: z.string(),
  createdAt: z.string(),
});
export type AdoptionReleaseEntry = z.infer<typeof releaseEntrySchema>;
const eligibilitySchema = z.object({
  available: z.boolean(),
  clients: z.array(z.enum(FEATURE_OPERATION_CLIENTS)),
  plans: z.enum(FEATURE_RELEASE_PLANS),
});
export type AdoptionEligibility = z.infer<typeof eligibilitySchema>;
const releasePeriodSchema = z.object({
  /** State at the start of the period; null when no history entry precedes it. */
  eligibility: eligibilitySchema.nullable(),
  /** An entry took effect inside the period, so the period mixes two eligibility states. */
  changedWithin: z.boolean(),
  /** Active users in the audience while the feature was open to all of them; null where that is not reliable. */
  eligiblePopulation: count.nullable(),
});
export const ADOPTION_MATURITY = ['unknown', 'immature', 'eligibility_changed', 'mature'] as const;
const releaseSchema = z.object({
  launchedOn: z.string().nullable(),
  maturity: z.enum(ADOPTION_MATURITY),
  /** State on the last day of the current period; null when no history entry precedes it. */
  latestEligibility: eligibilitySchema.nullable(),
  current: releasePeriodSchema,
  previous: releasePeriodSchema,
  history: z.array(releaseEntrySchema),
});
export type AdoptionRelease = z.infer<typeof releaseSchema>;
const contributionSchema = z.object({
  userId: z.string(),
  operations: count,
  previousOperations: count,
  /** Recorded attempts in the current period, from operation telemetry; 0 before coverage. */
  attempts: count,
  attemptSuccesses: count,
});
const outcomeCountsSchema = z.object({
  attempted: count,
  succeeded: count,
  failed: count,
  stopped: count,
  unresolved: count,
  users: count,
  failureReasons: z.array(z.object({ reason: z.string(), operations: count })),
});
export type AdoptionOutcomeCounts = z.infer<typeof outcomeCountsSchema>;
const outcomesSchema = z.object({
  /** When attempt recording began for the feature (ISO), or null if it never has. */
  coverageSince: z.string().nullable(),
  /** Null unless recording covered the whole period: a partial period would understate attempts. */
  current: outcomeCountsSchema.nullable(),
  previous: outcomeCountsSchema.nullable(),
});
const featureSchema = z.object({
  feature: z.enum(ADOPTION_FEATURES),
  label: z.string(),
  successfulUsers: z.number().int().nonnegative(),
  previousUsers: z.number().int().nonnegative().nullable(),
  userChange: z.number().int().nullable(),
  successfulOperations: z.number().int().nonnegative(),
  repeatUsers: z.number().int().nonnegative().nullable(),
  repeatDenominator: z.number().int().nonnegative().nullable(),
  outcomes: outcomesSchema,
  release: releaseSchema,
  users: z.array(contributionSchema),
});
export const featureAdoptionResponseSchema = z.object({
  query: featureAdoptionQuerySchema,
  window: z.object({ from: z.string(), to: z.string(), previousFrom: z.string(), previousTo: z.string() }),
  coverage: z.literal('unknown'),
  /** True when the active population exceeded the counting budget, so every eligible population is null. */
  populationOverBudget: z.boolean(),
  features: z.array(featureSchema),
});
export type FeatureAdoption = z.infer<typeof featureAdoptionResponseSchema>;
export type AdoptionFeature = FeatureAdoption['features'][number];

export const ADOPTION_RECEIPTS_PAGE_SIZE = 50;
export const adoptionReceiptsQuerySchema = featureAdoptionQuerySchema.extend({
  feature: z.enum(ADOPTION_FEATURES),
  userId: z.string().regex(/^[a-f\d]{24}$/i),
  cursor: z
    .string()
    .regex(/^[a-f\d]{24}$/i)
    .optional(),
});
export type AdoptionReceiptsQuery = z.infer<typeof adoptionReceiptsQuerySchema>;
const receiptSchema = z.object({
  id: z.string(),
  operationId: z.string(),
  client: z.enum(ADOPTION_CLIENTS),
  outcomeSource: z.enum(FEATURE_OUTCOME_SOURCES),
  registryVersion: z.number().int(),
  attempts: z.number().int().positive(),
  firstAttemptAt: z.string(),
  lastAttemptAt: z.string(),
  outcome: z.enum(FEATURE_OPERATION_OUTCOMES).nullable(),
  outcomeReason: z.string().nullable(),
  previous: z.boolean(),
});
export type AdoptionReceipt = z.infer<typeof receiptSchema>;
export const adoptionReceiptsResponseSchema = z.object({
  receipts: z.array(receiptSchema),
  nextCursor: z.string().nullable(),
});

export function adoptionQueryParams(query: FeatureAdoptionQuery): string {
  return new URLSearchParams({
    accounts: query.accounts,
    client: query.client,
    days: String(query.days),
    ...(query.end ? { end: query.end } : {}),
  }).toString();
}

/** The last day of a release-aware comparison: `days` complete days from `effectiveDay`, after an equal window before it. */
export function releaseComparisonEnd(effectiveDay: string, days: number): string {
  const end = new Date(`${effectiveDay}T00:00:00Z`);
  end.setUTCDate(end.getUTCDate() + days - 1);
  return end.toISOString().slice(0, 10);
}
