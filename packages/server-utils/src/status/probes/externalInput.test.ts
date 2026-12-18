import { describe, expect, it } from 'vitest';
import { EXTERNAL_STALE_AFTER_MS, externalReachabilityProbe, readExternalReachability } from './externalInput';
import { makeContext } from './__fixtures__/context';

const NOW = Date.parse('2026-01-01T00:10:00Z');
const file = (state: string, ageMs: number) => ({
  schemaVersion: 1,
  seq: 4,
  state,
  since: '2026-01-01T00:00:00Z',
  checkedAt: new Date(NOW - ageMs).toISOString(),
});

describe('external reachability', () => {
  it.each([
    ['fresh up', file('up', 10_000), 'up'],
    ['fresh down', file('down', 10_000), 'down'],
    ['exactly 180 s old is still read', file('down', EXTERNAL_STALE_AFTER_MS), 'down'],
    ['older than 180 s is unknown', file('down', EXTERNAL_STALE_AFTER_MS + 1), 'unknown'],
    ['a timestamp 60 s ahead is tolerated', file('up', -60_000), 'up'],
    ['a timestamp more than 60 s ahead is stale', file('up', -60_001), 'unknown'],
    ['unrecognised state', file('flapping', 1000), 'unknown'],
    ['bad timestamp', { ...file('up', 0), checkedAt: 'not a date' }, 'unknown'],
    ['missing timestamp', { state: 'up' }, 'unknown'],
    ['no file', null, 'unknown'],
  ])('%s', (_name, input, expected) => {
    expect(readExternalReachability(input, NOW)).toBe(expected);
  });

  it.each([
    ['down is a fail', file('down', 1000), 'fail'],
    ['up is ok', file('up', 1000), 'ok'],
    ['stale is skipped, so it is ignored', file('down', 600_000), 'skipped'],
  ])('probe: %s', async (_name, input, outcome) => {
    const result = await externalReachabilityProbe.run(makeContext({ external: input, nowMs: () => NOW }));
    expect(result.outcome).toBe(outcome);
  });

  it('is an admin-tier input on the web app', () => {
    expect(externalReachabilityProbe).toMatchObject({ tier: 'admin', componentKey: 'web-app' });
  });
});
