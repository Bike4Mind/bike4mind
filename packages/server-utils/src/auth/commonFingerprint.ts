import { countSignupsWithFingerprint } from '@bike4mind/database/models/auth/deviceLinkAccounts';

/**
 * The common-JA4 guard shared by the signup network burst policy, the device-link rule and the
 * account campaign sweep: a JA4 on this many signups over the baseline is a mainstream client
 * (one browser build), never evidence that two accounts share an operator.
 */
export const COMMON_FINGERPRINT_BASELINE_DAYS = 30;
export const COMMON_FINGERPRINT_MIN_SIGNUPS = 50;

const DAY_MS = 24 * 60 * 60 * 1000;

export async function isCommonSignupFingerprint(ja4: string, now: Date = new Date()): Promise<boolean> {
  const since = new Date(now.getTime() - COMMON_FINGERPRINT_BASELINE_DAYS * DAY_MS);
  return (await countSignupsWithFingerprint({ ja4, since })) >= COMMON_FINGERPRINT_MIN_SIGNUPS;
}
