import { z } from 'zod';

/**
 * The deterministic case brief the admin Detections page shows beside a shadow detection (see
 * ./shadowDetection.ts): a conclusion, the plain-English reasons behind it, and what to do. Built
 * server-side by packages/server-utils/src/security/detectionCaseBrief/caseBrief.ts from the facts
 * below; nothing here acts on an account.
 */

export const DETECTION_CASE_ACCOUNT_STATUSES = ['active', 'suspended', 'deleted', 'missing'] as const;

/** Shape flags read from an account's address and username; each is a farming marker on its own. */
export const detectionCaseShapeSchema = z.object({
  /** A plus tag that looks random (canonicalEmail isRandomLookingTag). */
  randomPlusTag: z.boolean(),
  /** A Gmail local part dotted so heavily that it reads as a variant of another mailbox. */
  dottedGmail: z.boolean(),
  /** On the static disposable list, or its registrable domain has a signup hold an admin blocked. */
  disposableDomain: z.boolean(),
  /** A per-user subdomain of a privacy relay (x@me.alias.example), which mints addresses at will. */
  aliasDomain: z.boolean(),
  /** A name followed by a hex counter (signupRiskScore looksGeneratedLocalPart). */
  generatedLocalPart: z.boolean(),
  /** A username holding a run of 5+ neighbouring keys on one keyboard row (asdfg, lkjhg). */
  keyboardMashUsername: z.boolean(),
});
export type DetectionCaseShape = z.infer<typeof detectionCaseShapeSchema>;

/** One account a listed detection (or its burst peers) names, with the facts its brief reads. */
export const detectionCaseAccountSchema = z.object({
  userId: z.string(),
  status: z.enum(DETECTION_CASE_ACCOUNT_STATUSES),
  /** Local part masked (`ab***@example.test`); null with no address. The user page shows the full one. */
  maskedEmail: z.string().nullable(),
  username: z.string().nullable(),
  signedUpAt: z.date().nullable(),
  /** Credits spent in the last 30 days, from usage events. Never derived from the balance. */
  spent30d: z.number(),
  /** The signup grant (signup plus unlock credits); null when the account has no grant record. */
  grantCredits: z.number().nullable(),
  /** Current balance; context only, since a held grant leaves it at 0 without any spend. */
  balance: z.number().nullable(),
  activeApiKeys: z.number().int(),
  shape: detectionCaseShapeSchema,
});
export type DetectionCaseAccount = z.infer<typeof detectionCaseAccountSchema>;

export const DETECTION_CASE_CONCLUSIONS = ['likely_abuse', 'likely_legitimate', 'needs_review'] as const;
export type DetectionCaseConclusion = (typeof DETECTION_CASE_CONCLUSIONS)[number];

/** Stable keys, so the page and tests can match a reason without parsing its text. */
export const DETECTION_CASE_REASON_KEYS = [
  'part_of_larger_case',
  'single_account',
  'shared_device',
  'common_device',
  'no_shared_device',
  'ip_only_match',
  'shared_carrier_network',
  'throwaway_domain_group',
  'alias_domain_group',
  'username_pattern',
  'matching_setup_steps',
  'suspended_for_abuse',
  'disposable_domain',
  'alias_domain',
  'random_plus_tags',
  'dotted_gmail',
  'keyboard_mash_username',
  'generated_local_part',
  'sibling_drained_grant',
  'same_name',
  'same_first_name',
  'distinct_names',
  'no_farming_markers',
  'little_spend',
  'significant_spend',
  'close_signups',
] as const;
export type DetectionCaseReasonKey = (typeof DETECTION_CASE_REASON_KEYS)[number];

export const detectionCaseReasonSchema = z.object({
  key: z.enum(DETECTION_CASE_REASON_KEYS),
  text: z.string(),
});
export type DetectionCaseReason = z.infer<typeof detectionCaseReasonSchema>;

export const detectionCaseActionSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('suspend'), userIds: z.array(z.string()).min(1) }),
  z.object({ kind: z.literal('block_domain'), domain: z.string(), userIds: z.array(z.string()).min(1) }),
  z.object({ kind: z.literal('none') }),
]);
export type DetectionCaseAction = z.infer<typeof detectionCaseActionSchema>;

/**
 * Why an active account in a likely-abuse case is left out of its recommended action:
 * - not_device_linked: it joined the case by signup network or timing, not by the shared device.
 * - no_own_evidence: it shares the device but carries no farming marker and has not drained its grant.
 * - not_on_throwaway_domain: the case rests on a throwaway mail domain this account does not use.
 * - throwaway_domain_only: on another throwaway domain, whose accounts share nothing else.
 * - not_in_qualifying_group: in the case, but not among the accounts its conclusion rests on.
 */
export const DETECTION_CASE_EXCLUSION_REASONS = [
  'not_device_linked',
  'no_own_evidence',
  'not_on_throwaway_domain',
  'throwaway_domain_only',
  'not_in_qualifying_group',
] as const;
export type DetectionCaseExclusionReason = (typeof DETECTION_CASE_EXCLUSION_REASONS)[number];

export const detectionCaseExclusionSchema = z.object({
  userId: z.string(),
  reason: z.enum(DETECTION_CASE_EXCLUSION_REASONS),
});
export type DetectionCaseExclusion = z.infer<typeof detectionCaseExclusionSchema>;

/**
 * How the audit reason of a suspension taken from a likely-abuse brief starts (caseBriefReason in
 * apps/client/app/components/admin/DetectionCaseBrief.tsx); it reads back as an abuse suspension.
 */
export const LIKELY_ABUSE_BRIEF_REASON_PREFIX = 'Case brief: Likely abuse.';

/** An account's place in one case: whether the detection names it or it is a burst peer. */
export const detectionCaseMemberSchema = z.object({
  userId: z.string(),
  role: z.enum(['named', 'peer']),
  /** Minutes to the nearest other account's signup in this case; null when either time is unknown. */
  gapMinutes: z.number().nullable(),
  sharesDevice: z.boolean(),
});
export type DetectionCaseMember = z.infer<typeof detectionCaseMemberSchema>;

export const DETECTION_CASE_USAGE_TOP_MODELS = 5;

/** The case's 30-day spend across all its members, from the same usage events as each account's `spent30d`. */
export const detectionCaseUsageSchema = z.object({
  credits: z.number().nonnegative(),
  accountsWithUsage: z.number().int().nonnegative(),
  /** Members whose latest credit use is in the 24 hours before the list was read. */
  accountsUsed24h: z.number().int().nonnegative(),
  firstUsageAt: z.date().nullable(),
  lastUsageAt: z.date().nullable(),
  /** What the case's active accounts can still use; blocked, deleted and missing accounts do not count. */
  atRisk: z.object({
    /** Sum of the positive balances; null when an active account's balance could not be read. */
    credits: z.number().nonnegative().nullable(),
    activeAccounts: z.number().int().nonnegative(),
    workingKeys: z.number().int().nonnegative(),
  }),
  /** True when some accounts were omitted from the case members. */
  partial: z.boolean(),
  /** Largest first; `model` is null for usage recorded without one. */
  models: z
    .array(
      z.object({ model: z.string().nullable(), credits: z.number().positive(), events: z.number().int().positive() })
    )
    .max(DETECTION_CASE_USAGE_TOP_MODELS),
  /** Credits in usage buckets outside the top models. */
  otherCredits: z.number().nonnegative(),
});
export type DetectionCaseUsage = z.infer<typeof detectionCaseUsageSchema>;

const briefBase = {
  /** One line for the table row. */
  headline: z.string(),
  reasons: z.array(detectionCaseReasonSchema),
  members: z.array(detectionCaseMemberSchema),
  /** Included by the admin list loader when it requests the model breakdown. */
  usage: detectionCaseUsageSchema.optional(),
};

export const detectionCaseBriefSchema = z.discriminatedUnion('conclusion', [
  z.object({
    ...briefBase,
    conclusion: z.literal('likely_abuse'),
    recommendedVerdict: z.literal('confirmed_abuse'),
    recommendedAction: detectionCaseActionSchema,
    /** Every active account the recommended action leaves out, so the action never under-covers silently. */
    excludedFromAction: z.array(detectionCaseExclusionSchema),
  }),
  z.object({
    ...briefBase,
    conclusion: z.literal('likely_legitimate'),
    recommendedVerdict: z.literal('legitimate_human'),
    recommendedAction: z.object({ kind: z.literal('none') }),
  }),
  z.object({
    ...briefBase,
    conclusion: z.literal('needs_review'),
    /** No verdict is suggested: the evidence does not point either way. */
    recommendedVerdict: z.null(),
    recommendedAction: z.object({ kind: z.literal('none') }),
  }),
]);
export type DetectionCaseBrief = z.infer<typeof detectionCaseBriefSchema>;

/** Whether a brief reads likely_abuse only because a larger case holds all its accounts, not on evidence of its own. */
export const isPartOfLargerCase = (brief: Pick<DetectionCaseBrief, 'reasons'>): boolean =>
  brief.reasons.some(reason => reason.key === 'part_of_larger_case');

export const detectionCaseBriefEntrySchema = z.object({
  detectionId: z.string(),
  brief: detectionCaseBriefSchema,
});
export type DetectionCaseBriefEntry = z.infer<typeof detectionCaseBriefEntrySchema>;
