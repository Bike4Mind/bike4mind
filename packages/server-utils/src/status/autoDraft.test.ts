import { describe, expect, it } from 'vitest';
import type { DisplayState, StatusComponentRuntime } from '@bike4mind/common/status';
import { detectionEvidence } from './autoDraft';

const NOW = new Date('2026-01-01T01:00:00Z');
const CHANGED = new Date('2026-01-01T00:40:00Z');

const runtime = (key: string, extra: Record<string, unknown> = {}): StatusComponentRuntime =>
  ({
    component: { key, source: 'core', probeKeys: [], ...extra },
    automaticState: 'partial_outage',
  }) as unknown as StatusComponentRuntime;

const probes = [
  { key: 'oauth.google', componentKey: 'sign-in-google', tier: 'public' as const, intervalSec: 300 },
  { key: 'mail.transport', componentKey: 'notifications', tier: 'public' as const, intervalSec: 300 },
];
const states = (entries: [string, DisplayState][]) =>
  new Map(entries.map(([key, state]) => [key, { state, lastChangeAt: CHANGED }]));

describe('detectionEvidence', () => {
  it('names the probe and its change time for a parent row fed through probeKeys', () => {
    const parent = runtime('sign-in', { probeKeys: ['oauth.google'] });
    const result = detectionEvidence([parent], {
      now: NOW,
      probes,
      probeStates: states([
        ['oauth.google', 'partial_outage'],
        ['mail.transport', 'partial_outage'],
      ]),
    });
    expect(result.failingProbes.map(p => p.key)).toEqual(['oauth.google']);
    expect(result.firstFailureAt).toEqual(CHANGED);
  });

  it('still finds a probe by its own component key', () => {
    const result = detectionEvidence([runtime('notifications')], {
      now: NOW,
      probes,
      probeStates: states([['mail.transport', 'major_outage']]),
    });
    expect(result.failingProbes.map(p => p.key)).toEqual(['mail.transport']);
  });

  it('a contributed row listing a core probe key gets no evidence from it', () => {
    const result = detectionEvidence([runtime('widgets', { source: 'contributed', probeKeys: ['oauth.google'] })], {
      now: NOW,
      probes,
      probeStates: states([['oauth.google', 'partial_outage']]),
    });
    expect(result.failingProbes).toEqual([]);
    expect(result.firstFailureAt).toEqual(NOW);
  });
});
