import { toAbsoluteUrl } from '@bike4mind/common';
import { resolveAppUrl } from './resolveAppUrl';

/** Opens the plans view; the route survives a sign-in redirect. */
const BILLING_PLANS_PATH = '/billing/plans';

/**
 * Present on a key's resolved limits when the unpaid-account ceiling, not the key's own limit, is its daily
 * limit and paying (after verifying the email, if needed) lifts it. Built by resolveUntrustedKeyLimits.
 */
export type UnpaidDailyLimit = { emailVerified: boolean };

export type UnpaidDailyLimitRefusal = { message: string; upgradeUrl: string };

/** Undefined when the deployment has no app URL to link to; the caller keeps its generic message. */
export function unpaidDailyLimitRefusal(
  { emailVerified }: UnpaidDailyLimit,
  { requestsPerDay, resetSeconds }: { requestsPerDay: number; resetSeconds: number }
): UnpaidDailyLimitRefusal | undefined {
  const appUrl = resolveAppUrl();
  if (!appUrl) return undefined;

  const upgradeUrl = toAbsoluteUrl(appUrl, BILLING_PLANS_PATH);
  const allowance = `${requestsPerDay} API ${requestsPerDay === 1 ? 'request' : 'requests'} per day with each key`;
  const explanation = emailVerified
    ? `accounts that haven't paid can make ${allowance}. Buy credits or subscribe`
    : `this account can make ${allowance}. Verify your email, then buy credits or subscribe`;
  return {
    message: `Daily limit reached: ${explanation} to use your key's full limit: ${upgradeUrl}. This limit resets in ${resetSeconds} seconds.`,
    upgradeUrl,
  };
}
