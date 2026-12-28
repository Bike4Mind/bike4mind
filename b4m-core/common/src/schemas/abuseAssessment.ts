import { z } from 'zod';
import { DECISION_MODEL_IDS } from '../decisions/catalog';
import {
  ACCOUNT_CAMPAIGN_AXES,
  ACCOUNT_CAMPAIGN_IGNORED_REASONS,
  ACCOUNT_CAMPAIGN_MEMBERSHIPS,
  ACCOUNT_CAMPAIGN_RELATIONSHIPS,
} from './accountCampaign';
import { RISK_EVIDENCE_MISSING_REASONS, RISK_EVIDENCE_VERSION, riskEvidenceFactValueSchemas } from './riskEvidence';
import { SHADOW_DETECTION_VERDICTS, SHADOW_DETECTORS } from './shadowDetection';
import { completionSynchronyEvidenceSchema } from './completionSynchrony';
import { completionSequenceEvidenceSchema } from './completionSequence';

/**
 * Advisory abuse assessments: a Decisions model's judgment of a shadow detection, made from an
 * allowlisted, pseudonymous feature summary (counts and flags; no IP, email, prompt or document
 * text) and stored for admin review next to the detection. The assessment itself writes nothing to
 * an account; automated containment (schemas/autoContainment.ts, autoContainmentConfig) is the one
 * reader that may act on it, and only in enforce mode. Produced by
 * packages/server-utils/src/security/abuseAssessment/abuseAssessment.ts; stored in the AbuseAssessment collection.
 */

/** Bump when the question, its choices or the summary's meaning changes; cached results key on it. */
export const ABUSE_ASSESSMENT_POLICY_VERSION = 9;

/**
 * The feature summary's shape. v1 carried the stored risk evidence per account; v2 adds each
 * account's profile (signup network and method, email shape, time to two-factor and to first spend,
 * spend by model, linked accounts); v3 adds the campaign facts of the whole detection. Stored v1 and v2
 * summaries stay readable through abuseAssessmentStoredItemSchema, which does not re-validate them.
 */
export const ABUSE_ASSESSMENT_EVIDENCE_VERSION = 3;

/** What the model may answer. */
export const ABUSE_ASSESSMENT_JUDGMENTS = ['abuse', 'legitimate_automation', 'insufficient_evidence'] as const;
export type AbuseAssessmentJudgment = (typeof ABUSE_ASSESSMENT_JUDGMENTS)[number];

/** A stored result: a judgment, or unknown when no usable answer came back. */
export const ABUSE_ASSESSMENT_RESULTS = [...ABUSE_ASSESSMENT_JUDGMENTS, 'unknown'] as const;
export type AbuseAssessmentResult = (typeof ABUSE_ASSESSMENT_RESULTS)[number];

/** Why a result is unknown. Diagnostics only; never vendor text. */
export const ABUSE_ASSESSMENT_FAILURE_CODES = [
  'provider_not_configured',
  'model_unavailable',
  'provider_overloaded',
  'provider_rejected',
  'provider_error',
  'malformed_response',
  'refused',
  'invalid_request',
] as const;
export type AbuseAssessmentFailureCode = (typeof ABUSE_ASSESSMENT_FAILURE_CODES)[number];

/** strong_link: assessed at once by a link rule (autoContainment/strongLink.ts, deviceLink.ts), not the sweep. */
export const ABUSE_ASSESSMENT_TRIGGERS = ['admin', 'sweep', 'strong_link'] as const;
export type AbuseAssessmentTrigger = (typeof ABUSE_ASSESSMENT_TRIGGERS)[number];

/** Input caps: accounts summarized per detection, signals copied, and the serialized summary size. */
export const ABUSE_ASSESSMENT_MAX_ACCOUNTS = 10;
export const ABUSE_ASSESSMENT_MAX_SIGNALS = 20;
// Sized for ten accounts with evidence and a v2 profile each.
export const ABUSE_ASSESSMENT_MAX_SUMMARY_CHARS = 24_000;

/** Unknown results are attempted at most this many times per evidence version. */
export const ABUSE_ASSESSMENT_MAX_ATTEMPTS = 3;

// Keys are code-authored identifiers; the pattern keeps any free text out of the provider payload.
const featureKeySchema = z.string().regex(/^[A-Za-z][A-Za-z0-9_]{0,63}$/);
const accountRefSchema = z.string().regex(/^acct_\d{1,3}$/);
const finiteNumber = z.number().finite();

function projectedFactSchema<T extends z.ZodTypeAny>(value: T) {
  return z.discriminatedUnion('status', [
    z.strictObject({
      status: z.literal('observed'),
      value,
      sampleCount: z.number().int().nonnegative(),
      truncated: z.boolean(),
    }),
    z.strictObject({ status: z.literal('missing'), reason: z.enum(RISK_EVIDENCE_MISSING_REASONS) }),
    z.strictObject({ status: z.literal('failed') }),
  ]);
}

const v = riskEvidenceFactValueSchemas;

/** A risk evidence summary without provenance, timestamps or error text. */
export const abuseAssessmentAccountEvidenceSchema = z.strictObject({
  signupNetwork: projectedFactSchema(v.signupNetwork),
  edgeFingerprint: projectedFactSchema(v.edgeFingerprint),
  wafSignals: projectedFactSchema(v.wafSignals),
  authActivity: projectedFactSchema(v.authActivity),
  apiKeys: projectedFactSchema(v.apiKeys),
  usage: projectedFactSchema(v.usage),
  concurrency: projectedFactSchema(v.concurrency),
  sensitiveActions: projectedFactSchema(v.sensitiveActions),
});
export type AbuseAssessmentAccountEvidence = z.infer<typeof abuseAssessmentAccountEvidenceSchema>;

export const abuseAssessmentRequestActivitySchema = z.discriminatedUnion('status', [
  z.strictObject({
    status: z.literal('observed'),
    coverage: z.literal('partial_api_key_log'),
    windowDays: z.number().int().positive(),
    sampleCount: z.number().int().nonnegative(),
    truncated: z.boolean(),
    successful: z.number().int().nonnegative(),
    unauthorized: z.number().int().nonnegative(),
    forbidden: z.number().int().nonnegative(),
    rateLimited: z.number().int().nonnegative(),
    serverErrors: z.number().int().nonnegative(),
    successfulIdentityChecks: z.number().int().nonnegative(),
    adminRequests: z.number().int().nonnegative(),
  }),
  z.strictObject({ status: z.literal('failed') }),
]);
export type AbuseAssessmentRequestActivity = z.infer<typeof abuseAssessmentRequestActivitySchema>;
/** Model ids are catalog identifiers recorded server-side; the pattern still keeps free text out. */
export const modelIdSchema = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,79}$/);
const nonNegativeInt = z.number().int().nonnegative();

export const ABUSE_ASSESSMENT_SIGNUP_METHODS = ['otc', 'oauth', 'email', 'other'] as const;
export const ABUSE_ASSESSMENT_MAX_PROFILE_MODELS = 5;

/**
 * Account-level facts beside the stored evidence (v2). Flags, durations and counts only: the
 * signup network is reduced to hosting/anonymous flags, the address to its shape, and linked
 * accounts to counts per shared trait.
 */
export const abuseAssessmentAccountProfileSchema = z.strictObject({
  signupMethod: z.enum(ABUSE_ASSESSMENT_SIGNUP_METHODS),
  signupNetwork: z.strictObject({
    asnKnown: z.boolean(),
    /** Datacenter ASN or WAF anonymous-IP label; null when neither is known. */
    hosting: z.boolean().nullable(),
    datacenter: z.boolean().nullable(),
    /** WAF anonymous-IP (VPN, proxy, relay) label; null when the WAF did not check. */
    anonymousIp: z.boolean().nullable(),
    ja4Present: z.boolean(),
  }),
  email: z
    .strictObject({
      plusAddressed: z.boolean(),
      randomLookingPlusTag: z.boolean(),
      generatedLocalPart: z.boolean(),
      consumerMailDomain: z.boolean(),
    })
    .nullable(),
  /** Minutes from signup to setting up two-factor that is now enabled; null when not enabled. */
  minutesToTwoFactor: nonNegativeInt.nullable(),
  /** Minutes from signup to the first credit spend; null with no spend in the lookback. */
  minutesToFirstSpend: nonNegativeInt.nullable(),
  spend: z
    .strictObject({
      totalCredits: z.number().finite().nonnegative(),
      byModel: z
        .array(
          z.strictObject({
            /** null for spend recorded without a model. */
            model: modelIdSchema.nullable(),
            creditShare: z.number().min(0).max(1),
            events: nonNegativeInt,
            creditsPerEvent: z.number().finite().nonnegative(),
          })
        )
        .max(ABUSE_ASSESSMENT_MAX_PROFILE_MODELS),
    })
    .nullable(),
  /**
   * Other accounts created within the strong-link window of this one that share a trait with it.
   * Per-trait counts overlap; `total` counts each account once. `truncated` when the scan hit its cap.
   */
  linkedAccounts: z
    .strictObject({
      windowHours: nonNegativeInt,
      total: nonNegativeInt,
      blocked: nonNegativeInt,
      sharedSignupIp: nonNegativeInt,
      sharedJa4: nonNegativeInt,
      sharedMailbox: nonNegativeInt,
      sharedMailDomain: nonNegativeInt,
      truncated: z.boolean(),
    })
    .nullable(),
});
export type AbuseAssessmentAccountProfile = z.infer<typeof abuseAssessmentAccountProfileSchema>;

export const abuseAssessmentAccountSchema = z.strictObject({
  /** Pseudonymous and per assessment: acct_1 here says nothing about acct_1 elsewhere. */
  ref: accountRefSchema,
  accountAgeHours: z.number().int().nonnegative().nullable(),
  /** Hours between the evidence being computed and the detection; null with no evidence. */
  evidenceAgeHours: z.number().int().nullable(),
  evidence: abuseAssessmentAccountEvidenceSchema.nullable(),
  requests: abuseAssessmentRequestActivitySchema.optional(),
  /** Null when unreadable; earlier producers may omit this additive field. */
  profile: abuseAssessmentAccountProfileSchema.nullable().optional(),
});
export type AbuseAssessmentAccount = z.infer<typeof abuseAssessmentAccountSchema>;

/**
 * Group-level evidence (account clustering) as an optional input. A producer maps its own groups
 * into this shape; members are referenced only by the assessment's own account refs.
 */
export const abuseAssessmentGroupEvidenceSchema = z.strictObject({
  source: featureKeySchema,
  version: z.number().int().positive(),
  memberCount: z.number().int().nonnegative(),
  memberRefs: z.array(accountRefSchema).max(ABUSE_ASSESSMENT_MAX_ACCOUNTS),
  signals: z
    .array(z.strictObject({ key: featureKeySchema, value: z.union([finiteNumber, z.boolean(), z.null()]) }))
    .max(ABUSE_ASSESSMENT_MAX_SIGNALS),
});
export type AbuseAssessmentGroupEvidence = z.infer<typeof abuseAssessmentGroupEvidenceSchema>;

const assessmentCampaignSchema = z.strictObject({
  members: z
    .array(
      z.strictObject({
        ref: accountRefSchema,
        membership: z.enum(ACCOUNT_CAMPAIGN_MEMBERSHIPS),
      })
    )
    .max(ABUSE_ASSESSMENT_MAX_ACCOUNTS),
  evidence: z
    .array(
      z.strictObject({
        relationship: z.enum(ACCOUNT_CAMPAIGN_RELATIONSHIPS),
        axis: z.enum(ACCOUNT_CAMPAIGN_AXES),
        population: z.number().int().nonnegative(),
        memberRefs: z.array(accountRefSchema).max(ABUSE_ASSESSMENT_MAX_ACCOUNTS),
      })
    )
    .max(ABUSE_ASSESSMENT_MAX_SIGNALS),
  ignored: z
    .array(
      z.strictObject({
        relationship: z.enum(ACCOUNT_CAMPAIGN_RELATIONSHIPS),
        reason: z.enum(ACCOUNT_CAMPAIGN_IGNORED_REASONS),
        population: z.number().int().nonnegative(),
        memberCount: z.number().int().nonnegative(),
      })
    )
    .max(ABUSE_ASSESSMENT_MAX_SIGNALS),
  truncated: z.boolean(),
});

export const assessmentCompletionSequenceSchema = z.discriminatedUnion('status', [
  completionSequenceEvidenceSchema
    .omit({ firstObservedAt: true, lastObservedAt: true })
    .extend({
      status: z.literal('observed'),
      reviewOnly: z.literal(true),
      memberRefs: z.array(accountRefSchema).min(3).max(10),
    })
    .strict(),
  z.strictObject({
    status: z.literal('incomplete'),
    reviewOnly: z.literal(true),
    reason: z.enum(['members_omitted', 'source_missing']),
  }),
]);

export const assessmentCompletionSynchronySchema = z.discriminatedUnion('status', [
  completionSynchronyEvidenceSchema
    .omit({ firstObservedAt: true, lastObservedAt: true, scannedAt: true })
    .extend({
      status: z.literal('observed'),
      reviewOnly: z.literal(true),
      memberRefs: z.array(accountRefSchema).min(3).max(10),
    })
    .strict(),
  z.strictObject({
    status: z.literal('incomplete'),
    reviewOnly: z.literal(true),
    reason: z.enum(['members_omitted', 'source_missing']),
  }),
]);

/**
 * What the detection's accounts have in common, over every account on it (not only the summarized
 * ones), from the same facts as the case brief (packages/server-utils/src/security/campaignFacts).
 * Counts only: no username, address or domain name. Null where a read failed.
 */
export const abuseAssessmentCampaignFactsSchema = z.strictObject({
  accounts: nonNegativeInt,
  /** The most accounts whose usernames are one prefix with a random-looking or numeric suffix. */
  sameUsernamePatternAccounts: nonNegativeInt,
  /** The most accounts on one throwaway mail domain. */
  sameThrowawayDomainAccounts: nonNegativeInt.nullable(),
  /** The most accounts on one mail domain that is not a public provider; a company domain counts. */
  sameNonPublicDomainAccounts: nonNegativeInt,
  /** Accounts an admin already suspended for abuse. */
  suspendedForAbuseAccounts: nonNegativeInt.nullable(),
});
export type AbuseAssessmentCampaignFacts = z.infer<typeof abuseAssessmentCampaignFactsSchema>;

/** Published summary shapes. Strict allowlists also keep earlier producer payloads readable. */
export const abuseAssessmentFeatureSummarySchema = z.strictObject({
  evidenceVersion: z.union([
    z.literal(RISK_EVIDENCE_VERSION),
    z.literal(2),
    z.literal(ABUSE_ASSESSMENT_EVIDENCE_VERSION),
  ]),
  detection: z.strictObject({
    detector: z.enum(SHADOW_DETECTORS),
    detectorPolicyVersion: z.number().int(),
    windowMinutes: finiteNumber.nullable(),
    hostingNetwork: z.boolean().nullable(),
    signals: z
      .array(
        z.strictObject({ key: featureKeySchema, observed: finiteNumber.nullable(), threshold: finiteNumber.nullable() })
      )
      .max(ABUSE_ASSESSMENT_MAX_SIGNALS),
    /** Optional so stored summaries from earlier policy versions remain readable. */
    campaign: assessmentCampaignSchema.optional(),
  }),
  accounts: z.array(abuseAssessmentAccountSchema).max(ABUSE_ASSESSMENT_MAX_ACCOUNTS),
  /** Accounts on the detection beyond the cap. */
  accountsOmitted: z.number().int().nonnegative(),
  group: abuseAssessmentGroupEvidenceSchema.nullable(),
  /** Null when unreadable; summaries before evidence v3 omit it. */
  campaignFacts: abuseAssessmentCampaignFactsSchema.nullable().optional(),
  completionSequence: assessmentCompletionSequenceSchema.optional(),
  completionSynchrony: assessmentCompletionSynchronySchema.optional(),
});
export type AbuseAssessmentFeatureSummary = z.infer<typeof abuseAssessmentFeatureSummarySchema>;

/**
 * The evidence factors the model is asked about, as yes/no questions in the same call as the
 * judgment. The provider returns only probabilities, so a reason is a fixed key the admin UI words
 * itself: nothing the model writes is stored or shown. Questions live in abuseAssessment.ts.
 */
export const ABUSE_ASSESSMENT_REASON_KEYS = [
  'anonymizedNetwork',
  'generatedLookingEmail',
  'rushedOnboarding',
  'linkedAccounts',
  'sharedDevice',
  'sharedUsernamePattern',
  'concentratedExpensiveSpend',
  'signupBurst',
  'ordinaryUse',
] as const;
export type AbuseAssessmentReasonKey = (typeof ABUSE_ASSESSMENT_REASON_KEYS)[number];
/** At most this many reasons are stored per assessment, strongest first. */
export const ABUSE_ASSESSMENT_MAX_REASONS = 3;

export const abuseAssessmentReasonSchema = z.object({
  key: z.enum(ABUSE_ASSESSMENT_REASON_KEYS),
  probability: z.number().min(0).max(1),
});
export type AbuseAssessmentReason = z.infer<typeof abuseAssessmentReasonSchema>;

export const abuseAssessmentProbabilitySchema = z.object({
  value: z.enum(ABUSE_ASSESSMENT_JUDGMENTS),
  probability: z.number(),
});

export const abuseAssessmentItemSchema = z.object({
  id: z.string(),
  detectionId: z.string(),
  result: z.enum(ABUSE_ASSESSMENT_RESULTS),
  /** The model's distribution; empty for unknown. Not calibrated for abuse; read it as a hint. */
  probabilities: z.array(abuseAssessmentProbabilitySchema),
  confidence: z.number().nullable(),
  /** The factors the model found most present; older producers may omit this additive field. */
  reasons: z.array(abuseAssessmentReasonSchema).max(ABUSE_ASSESSMENT_MAX_REASONS).optional(),
  /** The configured model, and the version the provider reported answering with. */
  model: z.enum(DECISION_MODEL_IDS),
  modelVersion: z.string().nullable(),
  policyVersion: z.number().int(),
  evidenceVersion: z.number().int(),
  evidenceHash: z.string(),
  featureSummary: abuseAssessmentFeatureSummarySchema,
  failure: z.enum(ABUSE_ASSESSMENT_FAILURE_CODES).nullable(),
  attempts: z.number().int(),
  costUsd: z.number(),
  trigger: z.enum(ABUSE_ASSESSMENT_TRIGGERS),
  requestedBy: z.string().nullable(),
  assessedAt: z.date(),
});
export type AbuseAssessmentItem = z.infer<typeof abuseAssessmentItemSchema>;

export const abuseAssessmentListQuerySchema = z.object({
  detectionId: z.string().regex(/^[a-f0-9]{24}$/i, 'Not a valid id'),
});

/**
 * An assessment as listed back. Rows are kept 365 days and outlive the evidence version and model
 * catalog they were made under, so the summary and model are returned as recorded rather than
 * re-validated against today's schema.
 */
export const abuseAssessmentStoredItemSchema = abuseAssessmentItemSchema.extend({
  model: z.string(),
  featureSummary: z.record(z.string(), z.unknown()),
});
export type AbuseAssessmentStoredItem = z.infer<typeof abuseAssessmentStoredItemSchema>;

export const abuseAssessmentListSchema = z.object({ data: z.array(abuseAssessmentStoredItemSchema) });
export type AbuseAssessmentList = z.infer<typeof abuseAssessmentListSchema>;

export const abuseAssessmentRunRequestSchema = z.object({
  detectionId: z.string().regex(/^[a-f0-9]{24}$/i, 'Not a valid id'),
});

/** Why no assessment was produced; distinct from an unknown result, which is stored. */
export const ABUSE_ASSESSMENT_SKIP_REASONS = [
  'disabled',
  'no_model',
  'model_not_callable',
  'budget_exhausted',
  'call_cap_reached',
  'busy',
  'in_flight',
  'attempts_exhausted',
  'detection_not_found',
  /** The detector records its own Decisions verdict (SELF_ASSESSED_SHADOW_DETECTORS). */
  'self_assessed',
  /** A replay ran out of its request time; rerun the remaining examples. */
  'time_budget',
] as const;
export type AbuseAssessmentSkipReason = (typeof ABUSE_ASSESSMENT_SKIP_REASONS)[number];

export const abuseAssessmentRunResponseSchema = z.discriminatedUnion('status', [
  z.object({ status: z.literal('assessed'), cached: z.boolean(), item: abuseAssessmentItemSchema }),
  z.object({ status: z.literal('skipped'), reason: z.enum(ABUSE_ASSESSMENT_SKIP_REASONS) }),
]);
export type AbuseAssessmentRunResponse = z.infer<typeof abuseAssessmentRunResponseSchema>;

/** Replay bounds: a fixed labeled set, run once per candidate model. */
export const ABUSE_ASSESSMENT_REPLAY_MAX_EXAMPLES = 50;
export const ABUSE_ASSESSMENT_REPLAY_MAX_MODELS = 3;

export const abuseAssessmentReplayRequestSchema = z.object({
  detectionIds: z
    .array(z.string().regex(/^[a-f0-9]{24}$/i, 'Not a valid id'))
    .min(1)
    .max(ABUSE_ASSESSMENT_REPLAY_MAX_EXAMPLES),
  models: z.array(z.enum(DECISION_MODEL_IDS)).min(1).max(ABUSE_ASSESSMENT_REPLAY_MAX_MODELS),
});

/** One example under one model. `label` is the detection's human verdict, null if ungraded. */
export const abuseAssessmentReplayRowSchema = z.object({
  exampleId: z.string(),
  label: z.enum(SHADOW_DETECTION_VERDICTS).nullable(),
  model: z.enum(DECISION_MODEL_IDS),
  result: z.enum(ABUSE_ASSESSMENT_RESULTS),
  probabilities: z.array(abuseAssessmentProbabilitySchema),
  confidence: z.number().nullable(),
  failure: z.enum(ABUSE_ASSESSMENT_FAILURE_CODES).nullable(),
});
export type AbuseAssessmentReplayRow = z.infer<typeof abuseAssessmentReplayRowSchema>;

export const abuseAssessmentReplayResponseSchema = z.object({
  status: z.enum(['completed', 'stopped']),
  /** Why the run stopped early; the rows before it are still returned. */
  reason: z.enum(ABUSE_ASSESSMENT_SKIP_REASONS).nullable(),
  /** Requested ids that matched no detection. */
  missing: z.array(z.string()),
  rows: z.array(abuseAssessmentReplayRowSchema),
});
export type AbuseAssessmentReplayResponse = z.infer<typeof abuseAssessmentReplayResponseSchema>;
