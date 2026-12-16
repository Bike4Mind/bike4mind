import type { ShadowDetector } from '@bike4mind/common';

/** Display names for the abuse detectors: the Detections page, the AI advisory strip and badge. */
export const DETECTOR_LABELS: Record<ShadowDetector, string> = {
  signupNetworkBurst: 'Signup network burst',
  accountCampaign: 'Account campaign',
  completionSequence: 'Coordinated API completions',
  completionSynchrony: 'Synchronized API calls',
  youngAccountSpend: 'Young-account spend',
  paymentRisk: 'Payment risk',
  signupIpLinkedToBlocked: 'Signup IP linked to blocked',
  signupDomainHold: 'Signup domain hold assessment',
  deviceLinkedToBlocked: 'Device linked to banned account',
  scriptedGrantDrain: 'Scripted grant drain',
  fastKeyFarming: 'Fast-key farming',
  apiProbe: 'API probing',
};

/** Detector families with a settled suspension policy; null for a detector without one. */
export type SuspendReasonFamily = 'multiAccount' | 'automatedMisuse';

/**
 * Which family a confirmed detection's suspension belongs to, for the reason and credits the Detections
 * page's bulk suspend pre-fills (suspendPrefill). Every detector needs an entry, so a new one is a
 * compile error until its policy is decided.
 */
export const DETECTOR_SUSPEND_FAMILY: Record<ShadowDetector, SuspendReasonFamily | null> = {
  signupNetworkBurst: 'multiAccount',
  accountCampaign: 'multiAccount',
  signupIpLinkedToBlocked: 'multiAccount',
  deviceLinkedToBlocked: 'multiAccount',
  fastKeyFarming: 'automatedMisuse',
  completionSequence: null,
  completionSynchrony: null,
  youngAccountSpend: null,
  paymentRisk: null,
  signupDomainHold: null,
  scriptedGrantDrain: null,
  apiProbe: null,
};

/** Shown to the suspended user, so it names the conduct and nothing about how it was detected. */
const SUSPEND_FAMILY_PREFILL: Record<SuspendReasonFamily, { reason: string; setCreditsToZero: boolean }> = {
  multiAccount: { reason: 'Multiple accounts to obtain free credits', setCreditsToZero: true },
  automatedMisuse: { reason: 'Automated misuse', setCreditsToZero: false },
};

export type SuspendPrefill = { reason: string | null; setCreditsToZero: boolean };

/**
 * The reason and credits default for suspending the accounts of these detections: one family's when
 * they all share it, nothing for a mix or a detector without a family, since a mix is never guessed.
 */
export const suspendPrefill = (detectors: readonly ShadowDetector[]): SuspendPrefill => {
  const families = new Set(detectors.map(detector => DETECTOR_SUSPEND_FAMILY[detector]));
  const [family] = families;
  if (families.size !== 1 || !family) return { reason: null, setCreditsToZero: false };
  return SUSPEND_FAMILY_PREFILL[family];
};
