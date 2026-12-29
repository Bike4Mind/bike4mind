import { describe, expect, it } from 'vitest';
import {
  detectionDirectAccounts,
  groupDetectionCases,
  isSameAccountGroup,
  type DetectionCaseInput,
} from './detectionCases';

const at = (minute: number) => new Date(Date.UTC(2026, 0, 1, 0, minute)).toISOString();

const named = (id: string, userIds: string[], minute = 0): DetectionCaseInput => ({
  id,
  userIds,
  detectedAt: at(minute),
  group: null,
});

const campaign = (
  id: string,
  direct: string[],
  transitive: string[],
  minute = 0,
  links: [string, string][] = []
): DetectionCaseInput => ({
  id,
  userIds: [...direct, ...transitive],
  detectedAt: at(minute),
  group: {
    members: [
      ...direct.map(userId => ({ userId, membership: 'direct' as const })),
      ...transitive.map(userId => ({ userId, membership: 'transitive' as const })),
    ],
    links: links.map(userIds => ({ userIds })),
  },
});

const shape = (detections: readonly DetectionCaseInput[]) =>
  groupDetectionCases(detections).map(entry => ({
    core: entry.accounts.map(account => account.userId).sort(),
    detections: entry.detections.map(detection => detection.id),
  }));

const permutations = <T>(items: readonly T[]): T[][] =>
  items.length < 2
    ? [[...items]]
    : items.flatMap((item, index) =>
        permutations([...items.slice(0, index), ...items.slice(index + 1)]).map(rest => [item, ...rest])
      );

describe('isSameAccountGroup', () => {
  it.each([
    [1, 2, 2, false],
    [2, 2, 9, true],
    [2, 4, 9, true],
    [2, 5, 5, false],
    [3, 5, 6, true],
  ])('shares %d of groups of %d and %d: %s', (shared, sizeA, sizeB, expected) => {
    expect(isSameAccountGroup(shared, sizeA, sizeB)).toBe(expected);
    expect(isSameAccountGroup(shared, sizeB, sizeA)).toBe(expected);
  });
});

describe('detectionDirectAccounts', () => {
  it('leaves out transitive members and repeated ids', () => {
    expect(detectionDirectAccounts(campaign('c', ['a', 'b'], ['t']))).toEqual(['a', 'b']);
    expect(detectionDirectAccounts(named('n', ['a', 'a', 'b']))).toEqual(['a', 'b']);
  });
});

describe('groupDetectionCases', () => {
  it('groups a campaign, a sync detection and single-account detections about the same accounts', () => {
    const detections = [
      campaign('campaign', ['a', 'b', 'c', 'd'], [], 1),
      named('sync', ['a', 'b', 'x'], 3),
      named('single', ['d'], 2),
      named('elsewhere', ['z'], 9),
    ];
    expect(shape(detections)).toEqual([{ core: ['a', 'b', 'c', 'd'], detections: ['sync', 'single', 'campaign'] }]);
  });

  it('does not merge on one shared account, or on less than half of the smaller group', () => {
    expect(shape([named('one', ['a', 'b']), named('two', ['b', 'c'])])).toEqual([]);
    expect(shape([named('one', ['a', 'b', 'c', 'd', 'e']), named('two', ['a', 'b', 'x', 'y', 'z'])])).toEqual([]);
  });

  it('does not chain: A and C stay apart when only B matches both', () => {
    const a = named('A', ['a1', 'a2', 'a3', 'a4', 'a5', 's1', 's2'], 1);
    const b = named('B', ['s1', 's2', 't1', 't2'], 2);
    const c = named('C', ['t1', 't2', 'c1', 'c2', 'c3', 'c4'], 3);
    for (const order of permutations([a, b, c])) {
      const cases = shape(order);
      expect(cases).toHaveLength(1);
      expect(cases[0].detections).not.toEqual(expect.arrayContaining(['A', 'C']));
      expect(cases[0].detections).toContain('B');
    }
  });

  it('does not widen the core with the accounts a joining detection brings', () => {
    const [entry] = groupDetectionCases([
      named('core', ['a', 'b', 'c', 'd'], 1),
      named('drift', ['c', 'd', 'e', 'f'], 0),
      named('about e', ['e'], 3),
    ]);
    expect(entry.id).toBe('core');
    expect(entry.detections.map(detection => detection.id)).toEqual(['core', 'drift']);
    expect(entry.otherAccounts).toEqual([
      { userId: 'e', detectionCount: 1, linkedAccountCount: 2 },
      { userId: 'f', detectionCount: 1, linkedAccountCount: 2 },
    ]);
  });

  it('gives the same cases whatever the input order', () => {
    const detections = [
      campaign('campaign', ['a', 'b', 'c'], ['t'], 1),
      named('tie 1', ['c', 'd', 'e'], 4),
      named('tie 2', ['d', 'e', 'a'], 4),
      named('pair', ['a', 'b'], 4),
      named('single', ['a'], 2),
      named('shared', ['d'], 2),
    ];
    const expected = groupDetectionCases(detections);
    expect(expected.length).toBeGreaterThan(1);
    for (const order of permutations(detections)) expect(groupDetectionCases(order)).toEqual(expected);
  });

  it('puts a group that fits two cases in the one it shares the most accounts with', () => {
    const cases = shape([
      named('big', ['a', 'b', 'c', 'd', 'e', 'f'], 9),
      named('small', ['a', 'v', 'w', 'x', 'y'], 1),
      named('both', ['a', 'b', 'v', 'w'], 2),
      named('big again', ['a', 'b', 'c'], 0),
      named('small again', ['v', 'w', 'x'], 0),
    ]);
    expect(cases).toEqual([
      { core: ['a', 'b', 'c', 'd', 'e', 'f'], detections: ['big', 'big again'] },
      { core: ['a', 'v', 'w', 'x', 'y'], detections: ['both', 'small', 'small again'] },
    ]);
  });

  it('puts a single-account detection that fits two cases in the one with the newest detection', () => {
    const older = [named('older', ['a', 'b', 'c'], 1), named('older 2', ['b', 'c'], 2)];
    const newer = [named('newer', ['a', 'x', 'y'], 0), named('newer 2', ['x', 'y'], 5)];
    for (const order of permutations([...older, ...newer, named('single', ['a'], 9)])) {
      expect(shape(order)).toEqual([
        { core: ['a', 'x', 'y'], detections: ['single', 'newer 2', 'newer'] },
        { core: ['a', 'b', 'c'], detections: ['older 2', 'older'] },
      ]);
    }
  });

  it('never matches on, or counts as members, transitive campaign members', () => {
    const cases = groupDetectionCases([
      campaign('campaign', ['a', 'b', 'c'], ['t', 'u'], 1, [
        ['a', 'b'],
        ['a', 't'],
      ]),
      named('about t', ['t'], 2),
      named('about t and u', ['t', 'u'], 3),
      named('about a', ['a'], 4),
    ]);
    expect(cases.map(entry => entry.detections.map(detection => detection.id))).toEqual([
      ['about a', 'campaign'],
      ['about t and u', 'about t'],
    ]);
    expect(cases[0].accounts).toEqual([
      { userId: 'a', detectionCount: 2, linkedAccountCount: 2 },
      { userId: 'b', detectionCount: 1, linkedAccountCount: 2 },
      { userId: 'c', detectionCount: 1, linkedAccountCount: 2 },
    ]);
    // u has no stored link, so it counts every direct member of the campaign that names it.
    expect(cases[0].otherAccounts).toEqual([
      { userId: 'u', detectionCount: 1, linkedAccountCount: 3 },
      { userId: 't', detectionCount: 1, linkedAccountCount: 1 },
    ]);
  });

  it('leaves out a detection that ends up alone', () => {
    expect(groupDetectionCases([campaign('campaign', ['a', 'b', 'c'], []), named('none', [])])).toEqual([]);
    expect(groupDetectionCases([named('one', ['a']), named('two', ['a'])])).toEqual([]);
  });

  it('reads dates as Date or ISO string alike', () => {
    const detections = [named('one', ['a', 'b'], 1), named('two', ['a', 'b'], 2)];
    const withDates = detections.map(detection => ({ ...detection, detectedAt: new Date(detection.detectedAt) }));
    expect(shape(withDates)).toEqual(shape(detections));
  });
});
