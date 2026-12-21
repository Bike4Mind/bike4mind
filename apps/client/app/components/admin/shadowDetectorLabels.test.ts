import { describe, expect, it } from 'vitest';
import { SHADOW_DETECTORS } from '@bike4mind/common';
import { DETECTOR_LABELS, DETECTOR_SUSPEND_FAMILY, suspendPrefill } from './shadowDetectorLabels';

describe('DETECTOR_SUSPEND_FAMILY', () => {
  it.each(SHADOW_DETECTORS)('decides a suspension family for %s', detector => {
    expect(Object.keys(DETECTOR_SUSPEND_FAMILY)).toContain(detector);
    expect(Object.keys(DETECTOR_LABELS)).toContain(detector);
  });
});

describe('suspendPrefill', () => {
  it('pre-fills the multi-account reason and zeroes credits for the multi-account family', () => {
    expect(suspendPrefill(['signupNetworkBurst', 'accountCampaign', 'deviceLinkedToBlocked'])).toEqual({
      reason: 'Multiple accounts to obtain free credits',
      setCreditsToZero: true,
    });
  });

  it('pre-fills automated misuse and keeps credits for fast-key farming', () => {
    expect(suspendPrefill(['fastKeyFarming', 'fastKeyFarming'])).toEqual({
      reason: 'Automated misuse',
      setCreditsToZero: false,
    });
  });

  it('pre-fills nothing for a mix of families', () => {
    expect(suspendPrefill(['signupNetworkBurst', 'fastKeyFarming'])).toEqual({
      reason: null,
      setCreditsToZero: false,
    });
  });

  it('pre-fills nothing for a detector without a family, alone or mixed in', () => {
    expect(suspendPrefill(['paymentRisk'])).toEqual({ reason: null, setCreditsToZero: false });
    expect(suspendPrefill(['accountCampaign', 'apiProbe'])).toEqual({ reason: null, setCreditsToZero: false });
  });

  it('pre-fills nothing for no detections', () => {
    expect(suspendPrefill([])).toEqual({ reason: null, setCreditsToZero: false });
  });
});
