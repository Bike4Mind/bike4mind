import type { IUsageMinute, ShadowDetector } from '@bike4mind/common';

const MINUTE_MS = 60_000;
const DAY_MS = 24 * 60 * MINUTE_MS;

/**
 * Thresholds for the fast-key farming shadow detector. Changing one is a policy change: bump
 * FAST_KEY_FARMING_POLICY_VERSION so recorded detections say which policy produced them.
 */
export const FAST_KEY_FARMING_POLICY_VERSION = 2;
export const FAST_KEY_FARMING_THRESHOLDS = {
  /** 2FA enrolled within this many minutes of signup. */
  mfaWithinMinutes: 5,
  /** First API key created within this many minutes of signup. */
  keyWithinMinutes: 60,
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
 * usage outside the API. The sequence is common for real developers, so the detector built on this also
 * needs evaluateFastKeyCorroboration before it records a shadow detection, and it takes no action.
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

/**
 * What backs the fast-key pattern enough to record it (evaluateFastKeyCorroboration). Part of the same
 * policy: changing one bumps FAST_KEY_FARMING_POLICY_VERSION. The burst share and minutes match the
 * scriptedDrainMinShare and scriptedDrainMaxMinutes defaults (common/src/schemas/settings.ts).
 */
export const FAST_KEY_CORROBORATION_THRESHOLDS = {
  /** Lifetime spend above this multiple of the signup grants, on an account that pays for nothing. */
  spendGrantShare: 1,
  /** At least this share of the signup grants spent over any period, with no usage outside the API. */
  apiOnlySpendShare: 0.8,
  /** At least this share of the released grant spent within burstMinutes. */
  burstGrantShare: 0.6,
  burstMinutes: 60,
  /** API use in each of this many first 24-hour periods after signup. */
  sustainedDays: 3,
  /** Sustained use also needs at least this share of the signup grants spent, where there is one to measure. */
  sustainedSpendShare: 0.1,
} as const;

/** What the corroboration rule reads about one account whose sequence matched. */
export interface FastKeyCorroborationFacts {
  signedUpAt: Date;
  /** Detectors linking the account to others (shadowDetectionRepository.findLinkDetectors). */
  linkDetectors: ShadowDetector[];
  /** Other accounts whose email reaches the same inbox. */
  sameMailboxAccounts: number;
  /** Staged signup grant; null on an account without one, which leaves its spend unmeasurable. */
  grant: { creditsReleased: number; inviteBonusPaid: number } | null;
  /** Ever bought credits or holds an active plan: its spend is not only what the signup grants gave it. */
  paying: boolean;
  /** Usage since signup, oldest first. */
  usage: IUsageMinute[];
}

export type FastKeyCorroborationSignal =
  'link' | 'spendBeyondGrants' | 'apiOnlySpend' | 'apiOnlyBurst' | 'sustainedApiOnly';

export interface FastKeyCorroborationResult {
  corroborated: boolean;
  signals: FastKeyCorroborationSignal[];
  /** Kinds of link: each linking detector, and a shared mailbox. */
  linkKinds: number;
  /** Lifetime spend over the signup grants; null without a grant to compare with. */
  spendGrantShare: number | null;
  /** The largest spend in any burstMinutes over the released grant; null without a released grant. */
  peakBurstGrantShare: number | null;
  /** Of the first sustainedDays 24-hour periods, those with API use. */
  activeApiDays: number;
  nonApiUsageEvents: number;
  explanation: string;
}

const LINK_LABELS: Partial<Record<ShadowDetector, string>> = {
  accountCampaign: 'account campaign',
  signupNetworkBurst: 'signup network burst',
  signupIpLinkedToBlocked: 'signup IP of a blocked account',
  deviceLinkedToBlocked: 'device of a banned account',
};

/** The most credits spent within any `minutes`; `usage` is oldest first. */
function peakSpend(usage: IUsageMinute[], minutes: number): number {
  let peak = 0;
  let sum = 0;
  let start = 0;
  for (const row of usage) {
    sum += row.credits;
    while (row.at.getTime() - usage[start].at.getTime() >= minutes * MINUTE_MS) sum -= usage[start++].credits;
    peak = Math.max(peak, sum);
  }
  return peak;
}

/**
 * Whether anything beyond the signup sequence backs the pattern: a link to other accounts, spend beyond
 * the signup grants, most of them spent only through the API (in a burst or at any pace), or API-only use
 * on each of the first days. One is enough.
 */
export function evaluateFastKeyCorroboration(facts: FastKeyCorroborationFacts, now: Date): FastKeyCorroborationResult {
  const { signedUpAt, grant, usage } = facts;
  const {
    spendGrantShare: spendShare,
    apiOnlySpendShare,
    burstGrantShare,
    burstMinutes,
    sustainedDays,
    sustainedSpendShare,
  } = FAST_KEY_CORROBORATION_THRESHOLDS;

  const nonApiUsageEvents = usage.reduce((sum, row) => sum + row.nonApiEvents, 0);
  const apiOnly = nonApiUsageEvents === 0;
  const links = facts.linkDetectors.map(detector => LINK_LABELS[detector] ?? detector);
  if (facts.sameMailboxAccounts > 0) links.push('same mailbox');

  const spent = usage.reduce((sum, row) => sum + row.credits, 0);
  const granted = grant ? grant.creditsReleased + grant.inviteBonusPaid : 0;
  const spendGrantShare = granted > 0 ? spent / granted : null;
  const peakBurstGrantShare =
    grant && grant.creditsReleased > 0 ? peakSpend(usage, burstMinutes) / grant.creditsReleased : null;

  const activeApiDays = new Set(
    usage
      .filter(row => row.apiEvents > 0)
      // The first row's minute can start before signup.
      .map(row => Math.max(0, Math.floor((row.at.getTime() - signedUpAt.getTime()) / DAY_MS)))
      .filter(day => day < sustainedDays)
  ).size;
  const oldEnough = now.getTime() - signedUpAt.getTime() >= sustainedDays * DAY_MS;

  const held: [FastKeyCorroborationSignal, boolean, string][] = [
    ['link', links.length > 0, `linked to other accounts (${links.join(', ')})`],
    [
      'spendBeyondGrants',
      !facts.paying && grant !== null && spent > spendShare * granted,
      `spent ${spent} credits against ${granted} granted at signup`,
    ],
    [
      'apiOnlySpend',
      !facts.paying && apiOnly && spendGrantShare !== null && spendGrantShare >= apiOnlySpendShare,
      `spent ${Math.floor((spendGrantShare ?? 0) * 100)}% of its signup grants, only through the API`,
    ],
    [
      'apiOnlyBurst',
      apiOnly && peakBurstGrantShare !== null && peakBurstGrantShare >= burstGrantShare,
      `spent ${Math.floor((peakBurstGrantShare ?? 0) * 100)}% of its released grant within ${burstMinutes} minutes, only through the API`,
    ],
    [
      'sustainedApiOnly',
      apiOnly &&
        oldEnough &&
        activeApiDays === sustainedDays &&
        (spendGrantShare === null || spendGrantShare >= sustainedSpendShare),
      `used only the API, on each of its first ${sustainedDays} days`,
    ],
  ];
  const matched = held.filter(([, holds]) => holds);
  return {
    corroborated: matched.length > 0,
    signals: matched.map(([signal]) => signal),
    linkKinds: links.length,
    spendGrantShare,
    peakBurstGrantShare,
    activeApiDays,
    nonApiUsageEvents,
    explanation:
      matched.length > 0
        ? `Backed by: ${matched.map(([, , text]) => text).join('; ')}`
        : 'No link to other accounts, unusual spend or sustained API-only use',
  };
}
