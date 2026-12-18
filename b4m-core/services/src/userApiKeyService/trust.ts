import {
  API_KEY_TRUST_REQUIRED_ERROR_CODE,
  ForbiddenError,
  IAdminSettingsRepository,
  IUser,
  settingsMap,
} from '@bike4mind/common';
import { getSettingsMap, getSettingsValue } from '@bike4mind/utils/settings';

const MS_PER_DAY = 24 * 60 * 60 * 1000;

export type ApiKeyTrustSettings = {
  gateEnabled: boolean;
  minAccountAgeDays: number;
  /** False drops the account-age path for API keys (see resolveApiKeyTrust); omitted means true. */
  accountAgeTrustsKeys?: boolean;
  maxActiveKeysUntrusted: number;
  untrustedRateLimitPerMinute: number;
  /** The quotas below are off at 0 or when omitted by an existing caller. */
  untrustedRequestsPerDay?: number;
  untrustedTokensPerMinute?: number;
  untrustedMaxConcurrent?: number;
};

export const loadApiKeyTrustSettings = async (db: {
  adminSettings: Pick<IAdminSettingsRepository, 'findAll' | 'findBySettingNames'>;
}): Promise<Required<ApiKeyTrustSettings>> => {
  const settings = await getSettingsMap(db, {
    names: [
      'apiKeyTrustGateEnabled',
      'apiKeyMinAccountAgeDays',
      'apiKeyAccountAgeTrustsKeys',
      'maxActiveKeysUntrusted',
      'apiKeyUntrustedRateLimitPerMin',
      'apiKeyUntrustedRequestsPerDay',
      'apiKeyUntrustedTokensPerMin',
      'apiKeyUntrustedMaxConcurrent',
    ],
  });
  // Each schema prefaults to its declared default, so parsing undefined yields that default.
  return {
    gateEnabled: getSettingsValue(
      'apiKeyTrustGateEnabled',
      settings,
      settingsMap.apiKeyTrustGateEnabled.schema.parse(undefined)
    ),
    minAccountAgeDays: getSettingsValue(
      'apiKeyMinAccountAgeDays',
      settings,
      settingsMap.apiKeyMinAccountAgeDays.schema.parse(undefined)
    ),
    accountAgeTrustsKeys: getSettingsValue(
      'apiKeyAccountAgeTrustsKeys',
      settings,
      settingsMap.apiKeyAccountAgeTrustsKeys.schema.parse(undefined)
    ),
    maxActiveKeysUntrusted: getSettingsValue(
      'maxActiveKeysUntrusted',
      settings,
      settingsMap.maxActiveKeysUntrusted.schema.parse(undefined)
    ),
    untrustedRateLimitPerMinute: getSettingsValue(
      'apiKeyUntrustedRateLimitPerMin',
      settings,
      settingsMap.apiKeyUntrustedRateLimitPerMin.schema.parse(undefined)
    ),
    untrustedRequestsPerDay: getSettingsValue(
      'apiKeyUntrustedRequestsPerDay',
      settings,
      settingsMap.apiKeyUntrustedRequestsPerDay.schema.parse(undefined)
    ),
    untrustedTokensPerMinute: getSettingsValue(
      'apiKeyUntrustedTokensPerMin',
      settings,
      settingsMap.apiKeyUntrustedTokensPerMin.schema.parse(undefined)
    ),
    untrustedMaxConcurrent: getSettingsValue(
      'apiKeyUntrustedMaxConcurrent',
      settings,
      settingsMap.apiKeyUntrustedMaxConcurrent.schema.parse(undefined)
    ),
  };
};

// createdAt comes from mongoose timestamps and is not on IUser. id is the fallback clock: its ObjectId
// timestamp dates accounts that predate timestamps.
export type ApiKeyTrustSubject = Pick<
  IUser,
  'isAdmin' | 'emailVerified' | 'apiKeyTrustApproved' | 'lastCreditsPurchasedAt'
> & {
  isPersona?: boolean | null;
  createdAt?: Date | string | null;
  id?: string | null;
};

const accountCreatedMs = (user: ApiKeyTrustSubject): number | null => {
  if (user.createdAt) {
    const ms = new Date(user.createdAt).getTime();
    if (Number.isFinite(ms)) return ms;
  }
  if (user.id && /^[0-9a-f]{24}$/i.test(user.id)) return parseInt(user.id.slice(0, 8), 16) * 1000;
  return null;
};

/**
 * How one mint stands with the trust gate. createUserApiKey requires every caller to state
 * one, so a new creation path cannot silently skip the gate.
 * - `exempt`: the caller already authorized the mint on the user's behalf (an admin minting).
 * - `trusted`: the account passes, or the gate is off.
 * - `untrusted`: `email_unverified` may not mint at all; `not_yet_trusted` may hold up to
 *   `maxActiveKeys` active keys until `trustedAfter` or a purchase / admin approval;
 *   `paid_standing_required` (account age not counted) holds the same cap until a purchase / admin approval.
 */
export type ApiKeyTrustAssessment =
  | { status: 'exempt' }
  | { status: 'trusted' }
  | { status: 'untrusted'; reason: 'email_unverified' }
  | { status: 'untrusted'; reason: 'not_yet_trusted'; maxActiveKeys: number; trustedAfter: Date }
  | { status: 'untrusted'; reason: 'paid_standing_required'; maxActiveKeys: number };

export type UntrustedApiKeyAssessment = Extract<ApiKeyTrustAssessment, { status: 'untrusted' }>;

/**
 * Trusted = platform admin, or emailVerified AND (purchase or active plan OR account age >= minAccountAgeDays OR
 * admin-approved). Account age comes from createdAt, then the id's ObjectId timestamp; with neither the account
 * counts as new. `honorAccountAge: false` skips the age path, leaving paid standing as the only way out.
 * Test personas never earn trust by age. `hasActivePlan` is lazy because it is the only check that hits the database,
 * and the cheap user-field checks settle most accounts first.
 */
export const assessApiKeyTrust = async (
  user: ApiKeyTrustSubject,
  options: {
    settings: ApiKeyTrustSettings;
    hasActivePlan: () => Promise<boolean>;
    honorAccountAge?: boolean;
    now?: Date;
  }
): Promise<ApiKeyTrustAssessment> => {
  const { settings, hasActivePlan, now = new Date() } = options;
  // A test persona is pre-verified at mint, so its age says nothing about who holds it.
  const honorAccountAge = (options.honorAccountAge ?? true) && user.isPersona !== true;
  if (!settings.gateEnabled || user.isAdmin) return { status: 'trusted' };
  if (!user.emailVerified) return { status: 'untrusted', reason: 'email_unverified' };
  if (user.apiKeyTrustApproved || user.lastCreditsPurchasedAt) return { status: 'trusted' };

  if (!honorAccountAge) {
    if (await hasActivePlan()) return { status: 'trusted' };
    return { status: 'untrusted', reason: 'paid_standing_required', maxActiveKeys: settings.maxActiveKeysUntrusted };
  }

  const trustedAfter = new Date((accountCreatedMs(user) ?? now.getTime()) + settings.minAccountAgeDays * MS_PER_DAY);
  if (now >= trustedAfter) return { status: 'trusted' };

  if (await hasActivePlan()) return { status: 'trusted' };
  return {
    status: 'untrusted',
    reason: 'not_yet_trusted',
    maxActiveKeys: settings.maxActiveKeysUntrusted,
    trustedAfter,
  };
};

export type PaidStandingSubject = Pick<IUser, 'isAdmin' | 'apiKeyTrustApproved' | 'lastCreditsPurchasedAt'>;

/**
 * The signals assessApiKeyTrust accepts other than account age: platform admin, admin approval,
 * a purchase, or an active plan. Also the paid tier for thinking visibility (thinkingVisibility.ts).
 * Wider than entitlement paid standing (packages/server-utils/src/entitlements/paidStanding.ts): admins and
 * admin-approved key owners pass here, where that predicate treats them as exemptions, not paid.
 */
export const hasPaidStanding = async (
  user: PaidStandingSubject,
  hasActivePlan: () => Promise<boolean>
): Promise<boolean> =>
  Boolean(user.isAdmin || user.apiKeyTrustApproved || user.lastCreditsPurchasedAt) || (await hasActivePlan());

/**
 * Whether an untrusted owner already holding `activePersonalKeys` user-billed keys may mint one
 * more. The single rule behind both the mint (create.ts) and the eligibility route the UI reads.
 */
export const untrustedOwnerMayMint = (assessment: UntrustedApiKeyAssessment, activePersonalKeys: number): boolean =>
  assessment.reason !== 'email_unverified' && activePersonalKeys < assessment.maxActiveKeys;

/** User-facing explanation naming what would unlock key creation. */
export const describeApiKeyTrustRequirement = (assessment: UntrustedApiKeyAssessment): string => {
  if (assessment.reason === 'email_unverified') {
    return 'Verify your email address to create API keys.';
  }
  const accounts = assessment.reason === 'not_yet_trusted' ? 'New accounts' : 'Free accounts';
  const unlock =
    assessment.reason === 'not_yet_trusted'
      ? `purchase credits or a plan, wait until ${assessment.trustedAfter.toISOString().slice(0, 10)}, or contact support`
      : 'purchase credits or a plan, or contact support';
  if (assessment.maxActiveKeys <= 0) {
    return `${accounts} cannot create API keys yet. To unlock them, ${unlock}.`;
  }
  const plural = assessment.maxActiveKeys === 1 ? '' : 's';
  return `${accounts} may hold ${assessment.maxActiveKeys} active API key${plural}. To create more, ${unlock}.`;
};

/** 403 tagged `api_key_trust_required`; the reason fields let a client render its own copy. */
export const apiKeyTrustRequiredError = (assessment: UntrustedApiKeyAssessment): ForbiddenError =>
  new ForbiddenError(describeApiKeyTrustRequirement(assessment), {
    errorCode: API_KEY_TRUST_REQUIRED_ERROR_CODE,
    trustReason: assessment.reason,
    ...(assessment.reason !== 'email_unverified' && { maxActiveKeys: assessment.maxActiveKeys }),
    ...(assessment.reason === 'not_yet_trusted' && { trustedAfter: assessment.trustedAfter.toISOString() }),
  });
