import { describe, expect, it } from 'vitest';
import { campaignFacts, randomUsernameSeries, sharedUsernamePattern, type CampaignAccount } from './campaignFacts';

const named = (...usernames: (string | null)[]) =>
  usernames.map((username, index) => ({ userId: `u${index}`, username }));
const patternSize = (...usernames: (string | null)[]) => sharedUsernamePattern(named(...usernames)).size;

describe('sharedUsernamePattern', () => {
  it.each([
    ['numeric suffixes', ['drift41', 'drift7750', 'drift3']],
    ['separated suffixes', ['drift_41', 'drift-7750', 'drift.3']],
    ['hex suffixes, some starting with a letter', ['drift7f3a91', 'driftc04b77', 'drift91be20']],
    ['random suffixes', ['driftk3x9qz7w2m', 'driftp8d2mv5t1x', 'driftz4r7tn2q9b']],
    ['mixed case', ['Drift41', 'DRIFT42', 'drift43']],
  ])('groups one prefix with %s', (_, usernames) => {
    expect(patternSize(...usernames)).toBe(3);
  });

  it.each([
    ['ordinary names', ['ada', 'ben.marsh', 'cleo_park']],
    ['names that share a start', ['markus', 'marketa', 'markham']],
    ['a shared first name with surnames', ['anna.stone', 'anna.marsh', 'anna_park']],
    ['a prefix under three letters', ['ab12', 'ab34', 'ab56']],
    ['different prefixes', ['drift12', 'stone34', 'marsh56']],
    ['missing usernames', [null, null, null]],
  ])('ignores %s', (_, usernames) => {
    expect(patternSize(...usernames)).toBe(0);
  });

  it.each([
    ['fallback usernames', ['user-0a1b2c3d', 'user-4e5f6071', 'user-8293a4b5']],
    ['name collisions', ['ada-0a1b2c', 'ada-4e5f60', 'ada-8293a4']],
    ['counted collisions', ['ada 2', 'ada 3', 'ada 4']],
    ['personas', ['persona-analyst-1', 'persona-analyst-2', 'persona-analyst-3']],
    ['service accounts', ['org-service-account-0a1b2c3d4e5f6071', 'org-service-account-1a1b2c3d4e5f6071']],
  ])('never counts a format the product generates: %s', (_, usernames) => {
    expect(patternSize(...usernames)).toBe(0);
  });

  it('returns the largest set only', () => {
    expect([...sharedUsernamePattern(named('stone1', 'drift1', 'stone2', 'drift2', 'drift3'))]).toEqual([
      'u1',
      'u3',
      'u4',
    ]);
  });
});

describe('randomUsernameSeries', () => {
  const sizes = (...usernames: (string | null)[]) => randomUsernameSeries(named(...usernames)).map(ids => ids.size);
  const SERIES = ['maple7f3a9c1e', 'maple1b2d84e6', 'maple91c5f0a7'];

  it('finds one prefix with random suffixes of 8 or more', () => {
    expect(sizes(...SERIES, 'ada.stone', null)).toEqual([3]);
    expect(sizes('maple7f3a9c', 'maple1b2d84', 'maple91c5f0')).toEqual([]);
  });

  it.each([
    ['student ids', ['bsc2021a001', 'bsc2021a002', 'bsc2021a003']],
    ['cohort ids', ['mtech2023cs01', 'mtech2023cs02', 'mtech2023cs03']],
    ['staff ids', ['emp2024b0001', 'emp2024b0002', 'emp2024b0003']],
    ['counted hex ids', ['dev00000a01', 'dev00000a02', 'dev00000a03']],
    ['ids counted up behind a shuffled code', ['eng1a2b3c01', 'eng1a2b3c02', 'eng1a2b3c03']],
    ['ids with a short year and a branch', ['dtu2k21co045', 'dtu2k19ee312', 'dtu2k22me178']],
    [
      'ids of one layout with one odd one out',
      ['dtu2k21co045', 'dtu2k19ee312', 'dtu2k22me178', 'dtu2k20ce561', 'dtu7f3a9c1e2'],
    ],
    ['a year and a word', ['chris1990abcd', 'chris1985cafe', 'chris2001beef']],
    ['numbers', ['student20260001', 'student20260002', 'student20260003']],
  ])('%s are not a series', (_label, usernames) => {
    expect(sizes(...usernames)).toEqual([]);
  });

  it('leaves a plain ending out of a small series, since a stranger could have it', () => {
    expect(sizes(...SERIES, 'maple40718263', 'mapleab407182')).toEqual([3]);
  });

  it('adds a plain ending to a large series, but never a date or a year', () => {
    const large = [
      '7f3a9c1e',
      '1b2d84e6',
      '91c5f0a7',
      '3e8b6d2c',
      'a45c71f9',
      '5d1e7a3b',
      'c8f24b6d',
      '6a9d3c5e',
      '2f7b8e1a',
      'e4a69f3c',
    ].map(suffix => `maple${suffix}`);
    expect(sizes(...large, 'maple40718263', 'mapleab407182')).toEqual([12]);
    expect(sizes(...large, 'maple19850412', 'maple12041985', 'maplebeef2001', 'maple1990abcd')).toEqual([10]);
  });

  it('needs three shuffled suffixes', () => {
    expect(sizes(SERIES[0], SERIES[1], 'maple40718263', 'mapleab407182')).toEqual([]);
  });

  it('leaves out a suffix of another length, a word and a year', () => {
    expect(sizes(...SERIES, 'maple7f3a9c1e2b', 'mapleleaf', 'mapletree1990')).toEqual([3]);
  });

  it('returns each series, largest first', () => {
    const other = ['birch2c4e6a8d', 'birchd97b5f3a', 'birch46ac8e1f', 'birch5b7d92fc'];
    expect(sizes(...SERIES, ...other)).toEqual([4, 3]);
  });
});

describe('campaignFacts', () => {
  const account = (userId: string, overrides: Partial<CampaignAccount> = {}): CampaignAccount => ({
    userId,
    username: null,
    mailDomain: null,
    throwawayDomain: false,
    suspendedForAbuse: false,
    ...overrides,
  });

  it('groups domains largest first and keeps company domains out of the throwaway ones', () => {
    const facts = campaignFacts([
      account('a', { mailDomain: 'held.example', throwawayDomain: true }),
      account('b', { mailDomain: 'company.example' }),
      account('c', { mailDomain: 'company.example', suspendedForAbuse: true }),
      account('d'),
    ]);
    expect(facts.nonPublicDomains.map(group => [group.domain, group.userIds.size])).toEqual([
      ['company.example', 2],
      ['held.example', 1],
    ]);
    expect(facts.throwawayDomains.map(group => group.domain)).toEqual(['held.example']);
    expect([...facts.suspendedForAbuse]).toEqual(['c']);
  });
});
