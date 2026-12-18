import { describe, expect, it } from 'vitest';
import { computeComponentAutomatic, probeEffectiveState } from './componentState';
import type { DisplayState } from '@bike4mind/common/status';
import { stepProbeState } from './hysteresis';
import { createVendorFeedProbe } from './probes/vendorFeed';
import { makeContext } from './probes/__fixtures__/context';
import { findVendor } from './vendorCatalog';

const NOW = new Date('2026-01-01T01:00:00Z');
const ago = (seconds: number) => new Date(NOW.getTime() - seconds * 1000);
const stored = (state: DisplayState, ageSec = 10) => ({ state, lastResultAt: ago(ageSec) });

const probe = (key: string, tier: 'public' | 'admin', intervalSec = 60, componentKey = 'web-app') => ({
  key,
  componentKey,
  tier,
  intervalSec,
});

describe('probeEffectiveState', () => {
  it.each([
    ['fresh', 'major_outage', 10, 60, 'major_outage'],
    ['exactly 3 intervals old', 'major_outage', 180, 60, 'major_outage'],
    ['older than 3 intervals', 'major_outage', 181, 60, 'unknown'],
    ['a 5 minute probe at 14 minutes', 'degraded', 840, 300, 'degraded'],
    ['a 5 minute probe at 16 minutes', 'degraded', 960, 300, 'unknown'],
    ['a stored operational that went stale', 'operational', 400, 60, 'unknown'],
  ] as const)('%s', (_name, state, age, interval, expected) => {
    expect(probeEffectiveState(stored(state, age), interval, NOW)).toBe(expected);
  });

  it('reads unknown with no stored state', () => {
    expect(probeEffectiveState(null, 60, NOW)).toBe('unknown');
  });

  it('a projection over stale states yields unknown', () => {
    const states = new Map([['app.health', stored('operational', 1)]]);
    const input = {
      componentKey: 'web-app',
      monitoring: 'probed' as const,
      probes: [probe('app.health', 'public')],
      states,
    };
    expect(computeComponentAutomatic({ ...input, now: NOW })?.automaticState).toBe('operational');
    expect(computeComponentAutomatic({ ...input, now: new Date(NOW.getTime() + 600_000) })?.automaticState).toBe(
      'unknown'
    );
  });
});

describe('a probe listed on a component of another key', () => {
  const mail = probe('mail.transport', 'public', 300, 'notifications');
  const input = (componentKey: string, probeKeys?: string[], source = 'core') => ({
    componentKey,
    source,
    probeKeys,
    monitoring: 'probed' as const,
    probes: [mail],
    states: new Map([['mail.transport', stored('partial_outage')]]),
    now: NOW,
  });

  it('feeds both its own row and the row that lists it', () => {
    expect(computeComponentAutomatic(input('notifications'))?.automaticState).toBe('partial_outage');
    expect(computeComponentAutomatic(input('sign-in-email', ['mail.transport']))?.automaticState).toBe(
      'partial_outage'
    );
  });

  it('does not feed a row that does not list it', () => {
    expect(computeComponentAutomatic(input('sign-in-email'))).toBeNull();
  });

  it('a contributed row listing a probe of another component does not mirror it', () => {
    expect(computeComponentAutomatic(input('widgets', ['mail.transport'], 'contributed'))).toBeNull();
  });

  it('a parent that lists only its oauth children ignores a failing mail probe and reads the worst oauth', () => {
    const oauth = probe('oauth.google', 'public', 300, 'sign-in-google');
    const parent = (oauthState: DisplayState) =>
      computeComponentAutomatic({
        componentKey: 'sign-in',
        source: 'core',
        probeKeys: ['oauth.google'],
        monitoring: 'probed',
        probes: [mail, oauth],
        states: new Map([
          ['mail.transport', stored('partial_outage')],
          ['oauth.google', stored(oauthState)],
        ]),
        now: NOW,
      });
    expect(parent('operational')?.automaticState).toBe('operational');
    expect(parent('partial_outage')?.automaticState).toBe('partial_outage');
  });
});

describe('computeComponentAutomatic', () => {
  const run = (
    probes: ReturnType<typeof probe>[],
    states: [string, ReturnType<typeof stored>][],
    monitoring = 'probed' as const
  ) => computeComponentAutomatic({ componentKey: 'web-app', monitoring, probes, states: new Map(states), now: NOW });

  it.each([
    [
      'worst of the public probes',
      [
        ['a', stored('degraded')],
        ['b', stored('major_outage')],
      ],
      'major_outage',
    ],
    [
      'all operational',
      [
        ['a', stored('operational')],
        ['b', stored('operational')],
      ],
      'operational',
    ],
    [
      'all unknown',
      [
        ['a', stored('operational', 9999)],
        ['b', stored('major_outage', 9999)],
      ],
      'unknown',
    ],
    ['no state at all', [], 'unknown'],
    [
      'known beats unknown',
      [
        ['a', stored('degraded')],
        ['b', stored('major_outage', 9999)],
      ],
      'degraded',
    ],
  ] as const)('%s', (_name, states, expected) => {
    const result = run([probe('a', 'public'), probe('b', 'public')], states as never);
    expect(result?.automaticState).toBe(expected);
  });

  it('admin-tier probes never feed public state', () => {
    const result = run(
      [probe('a', 'public'), probe('ext', 'admin')],
      [
        ['a', stored('operational')],
        ['ext', stored('major_outage')],
      ]
    );
    expect(result?.automaticState).toBe('operational');
  });

  it('a component with only admin-tier probes is manual', () => {
    expect(run([probe('ext', 'admin')], [['ext', stored('major_outage')]])).toBeNull();
  });

  it('a component with no probes is manual', () => {
    expect(run([], [])).toBeNull();
  });

  it('ignores probes of other components', () => {
    const result = run(
      [probe('a', 'public'), probe('z', 'public', 60, 'chat')],
      [
        ['a', stored('operational')],
        ['z', stored('major_outage')],
      ]
    );
    expect(result?.automaticState).toBe('operational');
  });
});

describe('vendor rows', () => {
  const vendorInput = (states: [string, ReturnType<typeof stored>][]) => ({
    componentKey: 'provider-openai',
    monitoring: 'vendor' as const,
    probes: [
      probe('vendor.openai', 'public', 300, 'provider-openai'),
      probe('llm.synthetic.openai', 'admin', 300, 'provider-openai'),
      probe('llm.passive.openai', 'public', 60, 'provider-openai'),
    ],
    states: new Map(states),
    now: NOW,
  });

  const feedStep = (indicator: 'none' | 'minor' | 'major' | 'critical' | 'unknown') =>
    stepProbeState(null, { outcome: 'ok', indicator } as never, {
      kind: 'vendorFeed',
      probeKey: 'vendor.openai',
      componentKey: 'provider-openai',
      failImpact: 'partial',
      thresholds: { fail: 1, recover: 1 },
      resultAt: ago(30),
      scheduledAt: ago(30),
    });

  it.each(['none', 'minor', 'major', 'critical', 'unknown'] as const)(
    'feed indicator %s survives the round trip',
    indicator => {
      const result = computeComponentAutomatic(vendorInput([['vendor.openai', feedStep(indicator)]]));
      expect(result?.vendorFeed?.indicator).toBe(indicator);
      expect(result?.vendorFeed?.checkedAt).toEqual(ago(30));
    }
  );

  it('a failed fetch keeps the stored state, which stays known until 900 s after the last good fetch', async () => {
    const good = feedStep('none');
    const probe = createVendorFeedProbe(findVendor('provider', 'openai') as never, 'provider-openai');
    const failure = await probe.run(
      makeContext({
        vendorFetch: (async () => {
          throw new Error('refused');
        }) as never,
      })
    );
    expect(failure.indicator).toBeUndefined();
    const after = stepProbeState(good, failure, {
      kind: 'vendorFeed',
      probeKey: 'vendor.openai',
      componentKey: 'provider-openai',
      failImpact: 'partial',
      thresholds: { fail: 1, recover: 1 },
      resultAt: ago(0),
      scheduledAt: ago(0),
    });
    expect(after.state).toBe('operational');
    const states = new Map([['vendor.openai', after]]);
    const at900 = new Date(good.lastResultAt.getTime() + 900_000);
    const past = new Date(good.lastResultAt.getTime() + 900_001);
    const read = (now: Date) => computeComponentAutomatic({ ...vendorInput([]), states, now })?.vendorFeed?.indicator;
    expect(read(at900)).toBe('none');
    expect(read(past)).toBe('unknown');
  });

  it('a vendor probe that is not public tier is ignored', () => {
    const input = vendorInput([['vendor.openai', feedStep('none')]]);
    const probes = input.probes.map(p => (p.key === 'vendor.openai' ? { ...p, tier: 'admin' as const } : p));
    expect(computeComponentAutomatic({ ...input, probes })).toBeNull();
  });

  it('our own signals never change the vendor row', () => {
    const result = computeComponentAutomatic(
      vendorInput([
        ['vendor.openai', stored('operational')],
        ['llm.synthetic.openai', stored('major_outage')],
        ['llm.passive.openai', stored('major_outage')],
      ])
    );
    expect(result?.automaticState).toBe('operational');
    expect(result?.vendorFeed?.indicator).toBe('none');
  });

  it('a feed that has not refreshed for 15 minutes reads unknown', () => {
    const result = computeComponentAutomatic(vendorInput([['vendor.openai', stored('operational', 901)]]));
    expect(result?.vendorFeed?.indicator).toBe('unknown');
    expect(result?.automaticState).toBe('unknown');
  });

  it('a vendor with no stored state has no feed reading', () => {
    expect(computeComponentAutomatic(vendorInput([]))).toEqual({ automaticState: 'unknown', vendorFeed: null });
  });

  it('a vendor whose feed has never returned an indicator has no feed reading', () => {
    const neverFetched = stepProbeState(
      null,
      { outcome: 'fail', errorClass: 'network' },
      {
        kind: 'vendorFeed',
        probeKey: 'vendor.openai',
        componentKey: 'provider-openai',
        failImpact: 'partial',
        thresholds: { fail: 1, recover: 1 },
        resultAt: ago(30),
        scheduledAt: ago(30),
      }
    );
    expect(computeComponentAutomatic(vendorInput([['vendor.openai', neverFetched]]))).toEqual({
      automaticState: 'unknown',
      vendorFeed: null,
    });
  });

  it('a vendor row without a feed probe is manual', () => {
    const input = { ...vendorInput([]), probes: [probe('llm.synthetic.openai', 'admin', 300, 'provider-openai')] };
    expect(computeComponentAutomatic(input)).toBeNull();
  });
});

describe('the media row fed by the generation job probe', () => {
  const jobs = probe('jobs.generation', 'public', 300, 'media');
  const input = (state: DisplayState, ageSec = 10) => ({
    componentKey: 'media',
    source: 'core',
    monitoring: 'probed' as const,
    probes: [jobs],
    states: new Map([['jobs.generation', stored(state, ageSec)]]),
    now: NOW,
  });

  it('shows the probe state, and unknown once the probe goes quiet', () => {
    expect(computeComponentAutomatic(input('partial_outage'))?.automaticState).toBe('partial_outage');
    expect(computeComponentAutomatic(input('degraded'))?.automaticState).toBe('degraded');
    expect(computeComponentAutomatic(input('operational', 1_000))?.automaticState).toBe('unknown');
  });
});

describe('provider key probes on provider rows', () => {
  const keyProbe = probe('provider.openai', 'admin', 240, 'provider-openai');

  it('leave a vendor row reading the feed only, however the key check fails', () => {
    const feed = probe('vendor.openai', 'public', 300, 'provider-openai');
    const withKeyOutage = computeComponentAutomatic({
      componentKey: 'provider-openai',
      monitoring: 'vendor',
      probes: [feed, keyProbe],
      states: new Map([
        ['vendor.openai', stored('operational')],
        ['provider.openai', stored('major_outage')],
      ]),
      now: NOW,
    });
    const feedOnly = computeComponentAutomatic({
      componentKey: 'provider-openai',
      monitoring: 'vendor',
      probes: [feed],
      states: new Map([['vendor.openai', stored('operational')]]),
      now: NOW,
    });
    expect(withKeyOutage).toEqual(feedOnly);
  });

  it('leave a manual provider row with no automatic state', () => {
    expect(
      computeComponentAutomatic({
        componentKey: 'provider-openai',
        monitoring: 'manual',
        probes: [keyProbe],
        states: new Map([['provider.openai', stored('major_outage')]]),
        now: NOW,
      })
    ).toBeNull();
  });
});
