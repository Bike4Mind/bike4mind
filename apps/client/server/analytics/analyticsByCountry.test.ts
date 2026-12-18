import { describe, expect, it } from 'vitest';
import { buildByCountry, type ByCountryDailyRow } from './analyticsByCountry';
import { resolveOverviewWindow } from './analyticsOverview';

const NOW = new Date('2026-06-15T12:00:00.000Z');
const window = (compare: 'prev' | 'off' = 'prev') =>
  resolveOverviewWindow({ range: '7d', compare, signups: 'legit', accounts: 'external' }, NOW);

const row = (day: string, byCountry?: ByCountryDailyRow['byCountry']): ByCountryDailyRow => ({
  day,
  byCountry,
  computedAt: new Date(`${day}T04:10:00Z`),
});
const signup = (legit: number, suspected = 0) => ({ legit, suspected });

describe('buildByCountry, active users', () => {
  it('splits the MAU of the last complete day and compares the same position in the previous period', () => {
    // 7d ending 2026-06-15: complete days 06-09..06-14; previous period 06-03..06-08.
    const result = buildByCountry({
      window: window(),
      measure: 'active',
      signupsMode: 'legit',
      rows: [
        row('2026-06-08', { mau: { JP: 4, unknown: 1 }, signups: {} }),
        row('2026-06-13', { mau: { JP: 1 }, signups: {} }),
        row('2026-06-14', { mau: { JP: 6, US: 2, unknown: 2 }, signups: {} }),
      ],
    });
    expect(result.asOfDay).toBe('2026-06-14');
    expect(result.total).toBe(10);
    expect(result.previousTotal).toBe(5);
    expect(result.countries).toEqual([
      { country: 'JP', value: 6, previous: 4, share: 60 },
      { country: 'US', value: 2, previous: 0, share: 20 },
    ]);
    expect(result.unknown).toEqual({ country: 'unknown', value: 2, previous: 1, share: 20 });
    expect(result.knownShare).toBe(0.8);
  });

  it('shows the unknown row at zero and leaves the previous period out when compare is off', () => {
    const result = buildByCountry({
      window: window('off'),
      measure: 'active',
      signupsMode: 'legit',
      rows: [row('2026-06-14', { mau: { JP: 3 }, signups: {} })],
    });
    expect(result.unknown).toEqual({ country: 'unknown', value: 0, previous: null, share: 0 });
    expect(result.countries[0]?.previous).toBeNull();
    expect(result.knownShare).toBe(1);
  });

  it('is missing, not zero, when the MAU tile day predates country counts', () => {
    const result = buildByCountry({
      window: window(),
      measure: 'active',
      signupsMode: 'legit',
      rows: [row('2026-06-13', { mau: { JP: 1 }, signups: {} }), row('2026-06-14')],
    });
    expect(result.asOfDay).toBe('2026-06-14');
    expect(result.total).toBeNull();
    expect(result.countries).toEqual([]);
    expect(result.knownShare).toBeNull();
    expect(result.missingDays).toEqual(['2026-06-14']);
  });
});

describe('buildByCountry, new signups', () => {
  const rows = [
    row('2026-06-05', { mau: {}, signups: { JP: signup(1) } }),
    row('2026-06-10', { mau: {}, signups: { JP: signup(2, 1), unknown: signup(0, 3) } }),
    row('2026-06-12', { mau: {}, signups: { BR: signup(1, 1) } }),
    // Today is partial and outside every total, like the New signups tile.
    row('2026-06-15', { mau: {}, signups: { US: signup(9) } }),
  ];

  it('sums the complete days in the selected signups mode', () => {
    const legit = buildByCountry({ window: window(), measure: 'signups', signupsMode: 'legit', rows });
    expect(legit.total).toBe(3);
    expect(legit.previousTotal).toBe(1);
    expect(legit.countries.map(c => [c.country, c.value, c.previous])).toEqual([
      ['JP', 2, 1],
      ['BR', 1, 0],
    ]);
    const all = buildByCountry({ window: window(), measure: 'signups', signupsMode: 'all', rows });
    expect(all.total).toBe(8);
    expect(all.unknown.value).toBe(3);
  });

  it('refuses a partial sum when a rolled-up day has no country counts', () => {
    const result = buildByCountry({
      window: window(),
      measure: 'signups',
      signupsMode: 'legit',
      rows: [...rows, row('2026-06-11')],
    });
    expect(result.total).toBeNull();
    expect(result.missingDays).toEqual(['2026-06-11']);
  });
});

describe('buildByCountry, paying customers', () => {
  it('reads the latest paying snapshot even when a later day has none, and compares one range earlier', () => {
    const result = buildByCountry({
      window: window(),
      measure: 'paying',
      signupsMode: 'legit',
      rows: [
        row('2026-06-07', { mau: {}, signups: {}, paying: { DE: 2 } }),
        row('2026-06-13', { mau: {}, signups: {}, paying: { DE: 3, unknown: 1 } }),
        row('2026-06-14', { mau: {}, signups: {} }),
      ],
    });
    expect(result.asOfDay).toBe('2026-06-13');
    expect(result.total).toBe(4);
    expect(result.previousTotal).toBe(2);
    expect(result.countries).toEqual([{ country: 'DE', value: 3, previous: 2, share: 75 }]);
    expect(result.unknown).toMatchObject({ value: 1, previous: 0 });
    expect(result.missingDays).toEqual([]);
  });

  it('is missing, not zero, when the range has no paying snapshot', () => {
    const result = buildByCountry({
      window: window(),
      measure: 'paying',
      signupsMode: 'legit',
      rows: [row('2026-06-14', { mau: { JP: 1 }, signups: {} })],
    });
    expect(result.total).toBeNull();
    expect(result.asOfDay).toBeNull();
    expect(result.countries).toEqual([]);
  });
});
