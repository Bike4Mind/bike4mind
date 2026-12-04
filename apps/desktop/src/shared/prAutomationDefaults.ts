import type { PrOption } from './pullRequest';

/**
 * Which PR automations a newly bound PR starts with, from Settings. See PrMonitor.applyAutomationDefaults.
 * The author keys apply to the user's own PRs; the `review*` keys to a PR the conversation reviews.
 */
export type PrAutomationDefaults = Record<PrDefaultKey, boolean>;

/** autoReview is left out: it belongs to reviewer bindings only, which have their own keys below. */
export type PrDefaultOption = Exclude<PrOption, 'autoReview'>;

export type PrReviewDefaultKey = 'reviewAutoReview' | 'reviewAutoMerge' | 'reviewAutoArchive';

export type PrDefaultKey = PrDefaultOption | PrReviewDefaultKey;

export const PR_AUTOMATION_OPTIONS: readonly PrDefaultOption[] = ['autoFix', 'autoMerge', 'autoArchive'];

export const PR_REVIEW_AUTOMATION_KEYS: readonly PrReviewDefaultKey[] = [
  'reviewAutoReview',
  'reviewAutoMerge',
  'reviewAutoArchive',
];

/** The review bar's box each review default ticks. */
export const PR_REVIEW_DEFAULT_OPTION: Readonly<Record<PrReviewDefaultKey, PrOption>> = {
  reviewAutoReview: 'autoReview',
  reviewAutoMerge: 'autoMerge',
  reviewAutoArchive: 'autoArchive',
};

export const PR_DEFAULT_KEYS: readonly PrDefaultKey[] = [...PR_AUTOMATION_OPTIONS, ...PR_REVIEW_AUTOMATION_KEYS];

export const DEFAULT_PR_AUTOMATIONS: PrAutomationDefaults = {
  autoFix: false,
  autoMerge: false,
  autoArchive: false,
  reviewAutoReview: false,
  reviewAutoMerge: false,
  reviewAutoArchive: false,
};

export function isPrDefaultKey(value: unknown): value is PrDefaultKey {
  return PR_DEFAULT_KEYS.includes(value as PrDefaultKey);
}

/** Anything but an explicit `true` reads as off, the side that cannot merge anything. */
export function parsePrAutomationDefaults(value: unknown): PrAutomationDefaults {
  const stored = typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : {};
  const parsed = { ...DEFAULT_PR_AUTOMATIONS };
  for (const key of PR_DEFAULT_KEYS) parsed[key] = stored[key] === true;
  return parsed;
}
