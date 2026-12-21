import type { ShadowDetectionSignal, ShadowDetectionVerdict } from '@bike4mind/common';
import { describe, expect, it } from 'vitest';
import {
  replaySignupBurstV3,
  summarizeSignupBurstReplay,
  type SignupBurstReplayInput,
} from './signupNetworkBurstReplay';

const RELAY_ASN = 13335;
const CARRIER_ASN = 21928;
const RESIDENTIAL_ASN = 64512;
const OPTS = { minUncorroboratedPerIp: 3, maxPerAsn: 0 };

const ipSignups = (observed: number | null): ShadowDetectionSignal => ({
  key: 'ipSignups',
  label: 'Self-serve signups from this IP',
  observed,
  threshold: 1,
});
const corroboration = (key: string): ShadowDetectionSignal => ({ key, label: key, observed: 1, threshold: null });

function detection(
  asn: number | null,
  signals: ShadowDetectionSignal[],
  overrides: Partial<SignupBurstReplayInput> = {}
): SignupBurstReplayInput {
  return {
    policyVersion: 2,
    signals,
    network: asn === null ? null : { ip: null, asn, asnOrg: null, country: null, hosting: null },
    verdict: null,
    verdicts: [],
    ...overrides,
  };
}

function graded(verdict: ShadowDetectionVerdict, source?: 'automation'): Partial<SignupBurstReplayInput> {
  return {
    verdict,
    verdicts: [{ verdict, reason: 'graded', reviewerId: 'reviewer', reviewedAt: new Date(0), source }],
  };
}

describe('replaySignupBurstV3', () => {
  const asnSignups = (observed: number | null): ShadowDetectionSignal => ({
    key: 'asnSignups',
    label: 'asn',
    observed,
    threshold: 2,
  });

  it('keeps an ASN-scope burst off shared egress', () => {
    expect(replaySignupBurstV3(detection(RESIDENTIAL_ASN, [asnSignups(3)]), OPTS)).toEqual({
      v3Records: true,
      sharedEgress: null,
      reason: 'asnBurst',
    });
  });

  it('keeps an ASN-scope burst on shared egress only over the any-network threshold', () => {
    expect(replaySignupBurstV3(detection(RELAY_ASN, [asnSignups(40)]), OPTS)).toEqual({
      v3Records: false,
      sharedEgress: 'relay',
      reason: 'droppedOnSharedEgress',
    });
    const anyNetwork = { ...OPTS, maxPerAsn: 30 };
    expect(replaySignupBurstV3(detection(RELAY_ASN, [asnSignups(30)]), anyNetwork).v3Records).toBe(false);
    expect(replaySignupBurstV3(detection(RELAY_ASN, [asnSignups(31)]), anyNetwork).reason).toBe('asnBurst');
    expect(replaySignupBurstV3(detection(RELAY_ASN, [asnSignups(null)]), anyNetwork).reason).toBe('asnBurst');
  });

  it('falls through to the IP burst when a shared-egress ASN burst no longer applies', () => {
    const signals = [asnSignups(40), ipSignups(2), corroboration('sharedJa4')];
    expect(replaySignupBurstV3(detection(RELAY_ASN, signals), OPTS).reason).toBe('secondAxis');
  });

  it('reports a hosting-labelled relay detection v2 never read corroboration for as not read', () => {
    const signals = [ipSignups(2), corroboration('anonymousNetwork')];
    const hosted = { network: { ip: null, asn: RELAY_ASN, asnOrg: null, country: null, hosting: true } };
    expect(replaySignupBurstV3(detection(RELAY_ASN, signals, hosted), OPTS)).toEqual({
      v3Records: false,
      sharedEgress: 'relay',
      reason: 'notReadOnSharedEgress',
    });
    expect(summarizeSignupBurstReplay([detection(RELAY_ASN, signals, hosted)], OPTS)).toMatchObject({
      droppedBySharedEgress: { relay: 0, carrier: 0 },
      notReadBySharedEgress: { relay: 1, carrier: 0 },
    });
  });

  it('keeps an IP count at the uncorroborated threshold and a truncated (null) count', () => {
    expect(replaySignupBurstV3(detection(CARRIER_ASN, [ipSignups(3)]), OPTS).reason).toBe('uncorroboratedCount');
    expect(replaySignupBurstV3(detection(CARRIER_ASN, [ipSignups(null)]), OPTS).reason).toBe('uncorroboratedCount');
  });

  it('keeps the v2 decision off shared egress, including a missing network', () => {
    const signals = [ipSignups(2), corroboration('siblingSpent')];
    expect(replaySignupBurstV3(detection(RESIDENTIAL_ASN, signals), OPTS)).toEqual({
      v3Records: true,
      sharedEgress: null,
      reason: 'notSharedEgress',
    });
    expect(replaySignupBurstV3(detection(null, signals), OPTS).reason).toBe('notSharedEgress');
    expect(replaySignupBurstV3(detection(RESIDENTIAL_ASN, []), OPTS)).toEqual({
      v3Records: true,
      sharedEgress: null,
      reason: 'notSharedEgress',
    });
  });

  it('keeps a shared-egress burst only with a second-axis signal', () => {
    const weak = [ipSignups(2), corroboration('siblingSpent'), corroboration('anonymousNetwork')];
    expect(replaySignupBurstV3(detection(CARRIER_ASN, weak), OPTS)).toEqual({
      v3Records: false,
      sharedEgress: 'carrier',
      reason: 'droppedOnSharedEgress',
    });
    expect(replaySignupBurstV3(detection(CARRIER_ASN, [...weak, corroboration('sharedJa4')]), OPTS)).toEqual({
      v3Records: true,
      sharedEgress: 'carrier',
      reason: 'secondAxis',
    });
    expect(
      replaySignupBurstV3(detection(RELAY_ASN, [ipSignups(2), corroboration('siblingDeleted')]), OPTS).reason
    ).toBe('secondAxis');
  });

  it('drops a shared-egress detection with no signals', () => {
    expect(replaySignupBurstV3(detection(RELAY_ASN, []), OPTS).v3Records).toBe(false);
  });
});

describe('summarizeSignupBurstReplay', () => {
  const dropped = [ipSignups(2), corroboration('siblingSpent')];
  const kept = [ipSignups(2), corroboration('sharedJa4')];

  it('counts v2 and v3 per verdict and computes precision over human grades only', () => {
    const summary = summarizeSignupBurstReplay(
      [
        detection(CARRIER_ASN, kept, graded('confirmed_abuse')),
        detection(CARRIER_ASN, dropped, graded('legitimate_human')),
        detection(RELAY_ASN, dropped, graded('legitimate_automation')),
        detection(CARRIER_ASN, dropped, graded('insufficient_evidence')),
        detection(CARRIER_ASN, dropped, graded('confirmed_abuse', 'automation')),
        detection(CARRIER_ASN, dropped),
      ],
      OPTS
    );
    expect(summary.replayed).toBe(6);
    expect(summary.byVerdict.confirmed_abuse).toEqual({ v2: 1, v3: 1 });
    expect(summary.byVerdict.legitimate_human).toEqual({ v2: 1, v3: 0 });
    expect(summary.byVerdict.automation).toEqual({ v2: 1, v3: 0 });
    expect(summary.byVerdict.unreviewed).toEqual({ v2: 1, v3: 0 });
    expect(summary.droppedBySharedEgress).toEqual({ relay: 1, carrier: 4 });
    expect(summary.precision).toEqual({ v2: 1 / 3, v3: 1 });
  });

  it('skips detections recorded under another policy version', () => {
    const summary = summarizeSignupBurstReplay(
      [detection(CARRIER_ASN, dropped, { policyVersion: 1 }), detection(CARRIER_ASN, dropped, { policyVersion: 3 })],
      OPTS
    );
    expect(summary).toMatchObject({ replayed: 0, skippedOtherPolicy: 2 });
  });

  it('reports null precision when nothing human-graded remains', () => {
    const summary = summarizeSignupBurstReplay(
      [
        detection(CARRIER_ASN, kept, graded('insufficient_evidence')),
        detection(CARRIER_ASN, kept, graded('confirmed_abuse', 'automation')),
      ],
      OPTS
    );
    expect(summary.precision).toEqual({ v2: null, v3: null });
  });
});
