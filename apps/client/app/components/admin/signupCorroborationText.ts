import type { ShadowDetectionRow } from '@client/app/hooks/data/shadowDetections';

// Keys must match SIGNUP_NETWORK_CORROBORATIONS in apps/client/server/auth/signupNetworkAlerts.ts (asserted in its test).
export const SIGNUP_CORROBORATION_TEXT: Readonly<Record<string, string>> = {
  anonymousNetwork: 'hosting or anonymous-IP network',
  sharedJa4: 'same TLS fingerprint (JA4) as an earlier signup on this IP',
  sharedMailbox: 'same mailbox as an earlier signup on this IP',
  sharedMailDomain: 'same mail domain as an earlier signup on this IP',
  siblingSpent: 'an earlier signup on this IP already spent credits',
  siblingDeleted: 'an account that signed up on this IP was deleted',
  siblingBlocked: 'an earlier signup on this IP is banned, suspended or dispute-locked',
  siblingLockstep: 'signed up within minutes of an earlier signup on this IP',
};

/** The signals that corroborated a v3+ signup network burst, in words; null for other rows. */
export function signupCorroborationText(row: Pick<ShadowDetectionRow, 'detector' | 'policyVersion' | 'signals'>) {
  if (row.detector !== 'signupNetworkBurst' || row.policyVersion < 3) return null;
  const texts = row.signals.flatMap(signal =>
    Object.hasOwn(SIGNUP_CORROBORATION_TEXT, signal.key) ? [SIGNUP_CORROBORATION_TEXT[signal.key]] : []
  );
  return texts.length > 0 ? `Corroborated by: ${texts.join('; ')}` : null;
}
