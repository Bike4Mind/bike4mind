const MINUTE_MS = 60_000;

/**
 * Thresholds for the fast-key farming shadow detector. Changing one is a policy change: bump
 * FAST_KEY_FARMING_POLICY_VERSION so recorded detections say which policy produced them.
 */
export const FAST_KEY_FARMING_POLICY_VERSION = 1;
export const FAST_KEY_FARMING_THRESHOLDS = {
  /** 2FA enrolled within this many minutes of signup. */
  mfaWithinMinutes: 30,
  /** First API key created within this many minutes of signup. */
  keyWithinMinutes: 30,
} as const;
export type FastKeyFarmingThresholds = { mfaWithinMinutes: number; keyWithinMinutes: number };

/** What the detector reads about one account; every timestamp is a server write time. */
export interface FastKeyFarmingFacts {
  signedUpAt: Date;
  /** Self-serve and free: no organization and no active plan. */
  selfServeFree: boolean;
  /** First mfa_enrolled auth audit event. */
  mfaEnrolledAt: Date | null;
  /** First personal API key. */
  firstApiKeyAt: Date | null;
  /** Usage ledger events since signup that were not made with an API key. */
  nonApiUsageEvents: number;
}

export interface FastKeyFarmingResult {
  triggered: boolean;
  minutesToMfa: number | null;
  minutesToKey: number | null;
  explanation: string;
}

const minutesSince = (from: Date, to: Date | null) =>
  to ? Math.max(0, Math.round(((to.getTime() - from.getTime()) / MINUTE_MS) * 10) / 10) : null;

/**
 * The fast-key farming sequence on one account: 2FA and an API key both soon after signup, and no
 * usage outside the API. Each condition alone is common for real developers; only all four together
 * fire, and the detector built on this records a shadow detection and takes no action.
 */
export function evaluateFastKeyFarming(
  facts: FastKeyFarmingFacts,
  thresholds: FastKeyFarmingThresholds = FAST_KEY_FARMING_THRESHOLDS
): FastKeyFarmingResult {
  const minutesToMfa = minutesSince(facts.signedUpAt, facts.mfaEnrolledAt);
  const minutesToKey = minutesSince(facts.signedUpAt, facts.firstApiKeyAt);
  const result = (triggered: boolean, explanation: string) => ({ triggered, minutesToMfa, minutesToKey, explanation });

  if (!facts.selfServeFree) return result(false, 'Not a self-serve free account');
  if (minutesToMfa === null) return result(false, '2FA not enrolled');
  if (minutesToKey === null) return result(false, 'No API key created');
  if (minutesToMfa > thresholds.mfaWithinMinutes) {
    return result(false, `2FA enrolled ${minutesToMfa} minutes after signup`);
  }
  if (minutesToKey > thresholds.keyWithinMinutes) {
    return result(false, `First API key created ${minutesToKey} minutes after signup`);
  }
  if (facts.nonApiUsageEvents > 0) {
    return result(false, `${facts.nonApiUsageEvents} usage events outside the API`);
  }
  return result(
    true,
    `2FA enrolled ${minutesToMfa} and first API key created ${minutesToKey} minutes after signup, with no usage outside the API`
  );
}
