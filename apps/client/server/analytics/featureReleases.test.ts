import { describe, expect, it, vi } from 'vitest';
import type { AdoptionReleaseEntry, FeatureAdoption, FeatureAdoptionQuery } from '@client/app/utils/featureAdoption';
import { summarizeRelease } from './featureReleases';

vi.mock('@bike4mind/database', () => ({ FeatureRelease: {}, AnalyticsUserDay: {} }));

const window: FeatureAdoption['window'] = {
  from: '2026-06-08',
  to: '2026-06-14',
  previousFrom: '2026-06-01',
  previousTo: '2026-06-07',
};

let seq = 0;
const entry = (
  kind: AdoptionReleaseEntry['kind'],
  effectiveDay: string,
  clients: AdoptionReleaseEntry['clients'] = []
): AdoptionReleaseEntry => ({
  id: String(seq++),
  kind,
  effectiveDay,
  clients,
  plans: 'everyone',
  note: 'n',
  createdAt: '2026-01-01T00:00:00.000Z',
});
const summarize = (entries: AdoptionReleaseEntry[], client: FeatureAdoptionQuery['client'] = 'all') =>
  summarizeRelease(entries, window, { current: 10, previous: 10 }, { client });

describe('summarizeRelease boundaries', () => {
  it.each([
    ['2026-06-01', 'mature'],
    ['2026-06-02', 'immature'],
  ])('launch on %s is %s', (day, maturity) => {
    expect(summarize([entry('launch', day)]).maturity).toBe(maturity);
  });

  it.each([
    ['2026-06-01', 'mature', false],
    ['2026-06-02', 'eligibility_changed', false],
    ['2026-06-14', 'eligibility_changed', true],
    ['2026-06-15', 'mature', false],
  ])('change on %s is %s', (day, maturity, changedWithin) => {
    const result = summarize([entry('launch', '2026-05-01'), entry('change', day, ['web'])]);
    expect(result.maturity).toBe(maturity);
    expect(result.current.changedWithin).toBe(changedWithin);
    if (day === '2026-06-15') expect(result.latestEligibility?.clients).toEqual([]);
  });

  it('a change on window.from is outside both change spans but shapes current eligibility', () => {
    const result = summarize([entry('launch', '2026-05-01'), entry('change', '2026-06-08', ['web'])]);
    expect(result.current.changedWithin).toBe(false);
    expect(result.current.eligibility?.clients).toEqual(['web']);
    expect(result.previous.changedWithin).toBe(false);
  });

  it('applies same-day entries in array order', () => {
    const launch = entry('launch', '2026-06-02');
    const withdrawn = entry('withdrawn', '2026-06-02');
    expect(summarize([launch, withdrawn]).latestEligibility?.available).toBe(false);
    expect(summarize([withdrawn, launch]).latestEligibility?.available).toBe(true);
  });
});

describe('summarizeRelease client filter', () => {
  it('hides a desktop-only launch from web', () => {
    const result = summarize([entry('launch', '2026-05-01', ['desktop'])], 'web');
    expect(result.latestEligibility?.available).toBe(false);
    expect(result.launchedOn).toBeNull();
  });

  it('keeps a desktop-only launch for desktop and for all', () => {
    const entries = [entry('launch', '2026-05-01', ['desktop'])];
    const desktop = summarize(entries, 'desktop');
    expect(desktop.latestEligibility?.available).toBe(true);
    expect(desktop.maturity).toBe('mature');
    const all = summarize(entries, 'all');
    expect(all.latestEligibility?.available).toBe(true);
    expect(all.maturity).toBe('mature');
    expect(all.launchedOn).toBe('2026-05-01');
  });

  it('counts narrowing a client away as a change', () => {
    const result = summarize([entry('launch', '2026-05-01'), entry('rollout', '2026-06-10', ['desktop'])], 'web');
    expect(result.maturity).toBe('eligibility_changed');
    expect(result.latestEligibility?.available).toBe(false);
  });

  it('ignores changes that only concern other clients', () => {
    const result = summarize(
      [entry('launch', '2026-05-01', ['desktop']), entry('change', '2026-06-10', ['desktop', 'ios'])],
      'web'
    );
    expect(result.launchedOn).toBeNull();
    expect(result.maturity).toBe('unknown');
    expect(result.current.changedWithin).toBe(false);
  });

  it('launches for a client when the feature opens to everyone', () => {
    const result = summarize([entry('launch', '2026-05-01', ['desktop']), entry('rollout', '2026-05-20')], 'web');
    expect(result.launchedOn).toBe('2026-05-20');
    expect(result.maturity).toBe('mature');
  });

  it('keeps the full history under a client filter', () => {
    const entries = [entry('launch', '2026-05-01', ['desktop']), entry('rollout', '2026-05-20')];
    expect(summarize(entries, 'web').history).toBe(entries);
  });
});
