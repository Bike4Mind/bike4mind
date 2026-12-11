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
