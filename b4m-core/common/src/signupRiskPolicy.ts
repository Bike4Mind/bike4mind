import { z } from 'zod';

/**
 * Signals the staged signup grant assessment (signupGrantRiskPolicy) can score. Distinct from the
 * account risk score's SIGNUP_RISK_SIGNALS in schemas/settings.ts; @bike4mind/services re-exports
 * this list under that name from userService/signupRisk.ts.
 */
export const SIGNUP_GRANT_RISK_SIGNALS = [
  'datacenter',
  'canonicalEmailCollision',
  'disposableDomain',
  'blockedDomain',
  // A +tag at a provider that delivers it to the untagged inbox, and one that looks machine-generated.
  'plusAddressTag',
  'randomPlusAddressTag',
  'challengeVerified',
  'ipSignups',
  'asnSignups',
  'prefixSignups',
  // The signup IP was a published Tor exit, and how many other accounts created in the week before
  // this one share its username pattern.
  'torExit',
  'usernamePatternSignups',
] as const;

export type SignupGrantRiskSignal = (typeof SIGNUP_GRANT_RISK_SIGNALS)[number];

const others = (value: unknown, rest: string) =>
  `${typeof value === 'number' ? value : 'Several'} other ${value === 1 ? 'signup' : 'signups'} ${rest}`;

/** Why a signal counted toward a hold, in words an admin can act on. `value` is what was observed. */
export const SIGNUP_GRANT_RISK_REASON: Readonly<Record<SignupGrantRiskSignal, (value: unknown) => string>> = {
  datacenter: value => (value === false ? 'Did not sign up from a datacenter' : 'Signed up from a datacenter'),
  canonicalEmailCollision: value =>
    value === false ? 'Email inbox has not claimed credits before' : 'Email inbox already claimed signup credits',
  disposableDomain: value => (value === false ? 'Email domain is not disposable' : 'Disposable email domain'),
  blockedDomain: value => (value === false ? 'Email domain is not blocked' : 'Blocked email domain'),
  plusAddressTag: value => (value === false ? 'Email has no plus tag' : 'Email uses a plus tag'),
  randomPlusAddressTag: value =>
    value === false ? 'Email has no random-looking plus tag' : 'Email uses a random-looking plus tag',
  challengeVerified: value => (value === false ? 'Signup challenge not passed' : 'Signup challenge passed'),
  ipSignups: value => others(value, 'that day came from the same IP'),
  asnSignups: value => others(value, 'that hour came from the same network'),
  prefixSignups: value => others(value, 'that day came from the same IP range'),
  torExit: value => (value === false ? 'Did not sign up from a Tor exit' : 'Signed up from a Tor exit'),
  usernamePatternSignups: value => others(value, `this week ${value === 1 ? 'shares' : 'share'} this username pattern`),
};

type HeldAssessment = { status: string; reasons: readonly string[]; signals?: Partial<Record<string, unknown>> };

/** The reasons behind an assessment in the review or reduced band, one line each; never empty. */
export function signupGrantHoldReasons(assessment: HeldAssessment): string[] {
  if (assessment.status !== 'evaluated') return ['The signup policy could not be read.'];
  const lines = SIGNUP_GRANT_RISK_SIGNALS.filter(signal => assessment.reasons.includes(signal)).map(signal =>
    SIGNUP_GRANT_RISK_REASON[signal](assessment.signals?.[signal])
  );
  // Nothing matched, so a check the policy requires had no answer.
  return lines.length > 0 ? lines : ['A signup check could not be completed.'];
}

/** Facts from sources that can go stale or time out: an unknown value may never add to a score. */
const UNKNOWN_IS_NEUTRAL: ReadonlySet<SignupGrantRiskSignal> = new Set(['torExit', 'usernamePatternSignups']);

const finiteNonnegative = z.number().finite().min(0).max(Number.MAX_SAFE_INTEGER);
const ruleSchema = z
  .object({
    signal: z.enum(SIGNUP_GRANT_RISK_SIGNALS),
    comparison: z.enum(['eq', 'gte']),
    threshold: finiteNonnegative,
    weight: finiteNonnegative,
    missing: z.enum(['review', 'score']),
    missingWeight: finiteNonnegative,
  })
  .strict()
  .superRefine((rule, ctx) => {
    const countSignal = rule.signal.endsWith('Signups');
    if (
      (countSignal && !Number.isSafeInteger(rule.threshold)) ||
      (!countSignal && (rule.comparison !== 'eq' || (rule.threshold !== 0 && rule.threshold !== 1)))
    ) {
      ctx.addIssue({ code: 'custom', message: 'Invalid signal comparison' });
    }
    if (UNKNOWN_IS_NEUTRAL.has(rule.signal) && (rule.missing !== 'score' || rule.missingWeight !== 0)) {
      ctx.addIssue({ code: 'custom', message: 'An unknown value of this signal must score 0' });
    }
  });

/** The shape of the signupGrantRiskPolicy setting. Read by the staged grant payout and checked on save. */
export const signupRiskPolicySchema = z.discriminatedUnion('enabled', [
  z.object({ enabled: z.literal(false) }).strict(),
  z
    .object({
      enabled: z.literal(true),
      version: z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/),
      rules: z.array(ruleSchema).min(1).max(SIGNUP_GRANT_RISK_SIGNALS.length),
      reducedAt: finiteNonnegative.positive(),
      reviewAt: finiteNonnegative.positive(),
      reducedFraction: z.number().finite().gt(0).lt(1),
    })
    .strict()
    .superRefine((policy, ctx) => {
      if (policy.reviewAt <= policy.reducedAt) {
        ctx.addIssue({ code: 'custom', message: 'Bands must be strictly ordered' });
      }
      if (new Set(policy.rules.map(rule => rule.signal)).size !== policy.rules.length) {
        ctx.addIssue({ code: 'custom', message: 'Signals must be unique' });
      }
      const maximumScore = policy.rules.reduce((sum, rule) => sum + Math.max(rule.weight, rule.missingWeight), 0);
      if (!Number.isSafeInteger(Math.ceil(maximumScore))) {
        ctx.addIssue({ code: 'custom', message: 'Score exceeds numeric bounds' });
      }
    }),
]);

export type SignupRiskPolicy = z.infer<typeof signupRiskPolicySchema>;
