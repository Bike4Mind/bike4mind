import { describe, expect, it } from 'vitest';
import type { AccountCampaignLink } from '@bike4mind/common';
import { matchedSetupGroup } from './matchedSetupGroup';

const matched = (...pairs: [string, string][]): AccountCampaignLink[] =>
  pairs.map(userIds => ({ userIds, relationships: ['lifecycle', 'mailDomain'] }));

describe('matchedSetupGroup', () => {
  it('returns a group whose accounts all matched each other', () => {
    expect(matchedSetupGroup(matched(['a', 'b'], ['a', 'c'], ['b', 'c']))).toEqual(['a', 'b', 'c']);
  });

  it('never adds up separate pairs', () => {
    expect(matchedSetupGroup(matched(['a', 'b'], ['c', 'd']))).toEqual([]);
  });

  it('does not treat a chain as one group', () => {
    expect(matchedSetupGroup(matched(['a', 'b'], ['b', 'c'], ['c', 'd']))).toEqual([]);
  });

  it('returns the larger of two groups, not their sum', () => {
    const small = matched(['a', 'b'], ['a', 'c'], ['b', 'c']);
    const large = matched(['p', 'q'], ['p', 'r'], ['p', 's'], ['q', 'r'], ['q', 's'], ['r', 's']);
    expect(matchedSetupGroup([...small, ...large])).toEqual(['p', 'q', 'r', 's']);
  });

  it('ignores links that rest on other relationships', () => {
    const links = matched(['a', 'b'], ['a', 'c'], ['b', 'c']);
    links[2] = { ...links[2], relationships: ['fingerprint', 'mailDomain'] };
    expect(matchedSetupGroup(links)).toEqual([]);
  });

  it('counts only the given accounts', () => {
    const links = matched(['a', 'b'], ['a', 'c'], ['b', 'c']);
    expect(matchedSetupGroup(links, new Set(['a', 'b', 'x']))).toEqual([]);
  });

  it('is unknown, so empty, for a record without links', () => {
    expect(matchedSetupGroup(undefined)).toEqual([]);
  });

  it('stays fast on a fully linked group at the stored link cap', () => {
    const ids = Array.from({ length: 20 }, (_, index) => `u${String(index).padStart(2, '0')}`);
    const pairs = ids.flatMap((left, i) => ids.slice(i + 1).map((right): [string, string] => [left, right]));
    expect(matchedSetupGroup(matched(...pairs))).toEqual(ids);
  });
});
