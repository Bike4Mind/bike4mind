import { describe, it, expect, vi, beforeEach } from 'vitest';

/**
 * The tag-count surface hands the counters every lake the caller can reach - and for an admin
 * that is every lake of every tenant. It needs each lake's document to anchor the membership
 * predicate's prefix arm to that lake's creator, and it used to fetch them one findOne per lake.
 * These pin the batched read: one call for the whole set, and the same per-lake scope built from
 * it, including a lake with no document at all.
 */

const h = vi.hoisted(() => ({
  findByDatalakeTags: vi.fn(),
  countDataLakeTagsByPrefix: vi.fn(),
  countDataLakeUniqueFilesByPrefix: vi.fn(),
  countDataLakeFilesByMembership: vi.fn(),
  countDataLakeFilesByMembershipArm: vi.fn(),
  countDistinctDataLakeFilesByMembership: vi.fn(),
}));

vi.mock('@bike4mind/services/fabFileService/search', () => ({ search: vi.fn() }));
vi.mock('@bike4mind/services/dataLakeService/listDataLakes', () => ({
  listDataLakes: vi.fn(),
  listAllDataLakes: vi.fn(),
}));
vi.mock('@bike4mind/services/dataLakeService/lakeMembershipScope', async orig => ({
  ...(await orig<Record<string, unknown>>()),
  // The real shape, not a stub: these tests assert the emitted scope, so a vi.fn() returning
  // undefined would let a broken classifier pass.
  registryMembershipScope: (config: { datalakeTag: string; fileTagPrefix?: string | null }) => ({
    kind: 'registry' as const,
    datalakeTag: config.datalakeTag,
    fileTagPrefix: config.fileTagPrefix,
  }),
}));
vi.mock('@bike4mind/services/dataLakeService/getDynamicDataLakeTags', async orig => ({
  ...(await orig<Record<string, unknown>>()),
  warnIfManyLakeMemberships: vi.fn(),
}));

vi.mock('@bike4mind/database/models/ai/DataLakeModel', async orig => ({
  ...(await orig<Record<string, unknown>>()),
  dataLakeRepository: { findByDatalakeTags: h.findByDatalakeTags },
}));
vi.mock('@bike4mind/database/models/content/FabFileModel', async orig => ({
  ...(await orig<Record<string, unknown>>()),
  fabFileRepository: {
    countDataLakeTagsByPrefix: h.countDataLakeTagsByPrefix,
    countDataLakeUniqueFilesByPrefix: h.countDataLakeUniqueFilesByPrefix,
    countDataLakeFilesByMembership: h.countDataLakeFilesByMembership,
    countDataLakeFilesByMembershipArm: h.countDataLakeFilesByMembershipArm,
    countDistinctDataLakeFilesByMembership: h.countDistinctDataLakeFilesByMembership,
  },
}));

vi.mock('@bike4mind/server-utils/utils/storage/index', () => ({ getFilesStorage: () => ({ getSignedUrl: vi.fn() }) }));

import { DATA_LAKES } from '@bike4mind/common';
import { queryDataLakeTagCounts, queryScopedDataLakeTagCounts } from '@bike4mind/server-utils/dataLakes/index';

const req = { user: { id: 'viewer-9', groups: ['group-a'], tags: ['Opti'] } } as any;

const lake = (i: number) => ({ id: `lake-${i}`, datalakeTag: `datalake:lake-${i}`, fileTagPrefix: `lake${i}:` }) as any;

const scopes = () => h.countDataLakeFilesByMembership.mock.calls[0][0];

describe('queryDataLakeTagCounts lake-document lookup', () => {
  beforeEach(() => {
    h.findByDatalakeTags.mockReset().mockResolvedValue([]);
    h.countDataLakeTagsByPrefix.mockReset().mockResolvedValue([]);
    h.countDataLakeUniqueFilesByPrefix.mockReset().mockResolvedValue({ total: 0, byPrefix: {} });
    h.countDataLakeFilesByMembership.mockReset().mockResolvedValue({});
    h.countDataLakeFilesByMembershipArm.mockReset().mockResolvedValue({});
    h.countDistinctDataLakeFilesByMembership.mockReset().mockResolvedValue(0);
  });

  it('reads the lake documents in ONE call whatever the lake count', async () => {
    const lakes = Array.from({ length: 50 }, (_, i) => lake(i));

    await queryDataLakeTagCounts(req, lakes);

    expect(h.findByDatalakeTags).toHaveBeenCalledTimes(1);
    expect(h.findByDatalakeTags).toHaveBeenCalledWith(lakes.map(l => l.datalakeTag));
  });

  it('anchors each lake to its own document, whatever order they come back in', async () => {
    // `$in` gives no ordering guarantee, so the scopes are keyed by tag rather than by position -
    // getting that wrong would count one lake's files against another's creator.
    h.findByDatalakeTags.mockResolvedValue([
      { datalakeTag: 'datalake:lake-1', fileTagPrefix: 'stored1:', createdByUserId: 'creator-1' },
      { datalakeTag: 'datalake:lake-0', fileTagPrefix: 'stored0:', createdByUserId: 'creator-0' },
    ]);

    await queryDataLakeTagCounts(req, [lake(0), lake(1)]);

    expect(scopes()).toEqual([
      { kind: 'owned', datalakeTag: 'datalake:lake-0', fileTagPrefix: 'stored0:', creatorUserId: 'creator-0' },
      { kind: 'owned', datalakeTag: 'datalake:lake-1', fileTagPrefix: 'stored1:', creatorUserId: 'creator-1' },
    ]);
  });

  it('scopes a lake IN THE REGISTRY as a registry lake, keeping its open prefix arm', async () => {
    // Registry-ness is positive evidence (STATIC_LAKE_IDS), never the absence of a document. The
    // registry scope is what stops this count from being meta-tag-only while the lake's own browse
    // matches the open prefix arm - the disagreement this whole change exists to remove.
    const registryLake = DATA_LAKES[0];
    h.findByDatalakeTags.mockResolvedValue([]);

    await queryDataLakeTagCounts(req, [registryLake as never]);

    expect(scopes()).toEqual([
      {
        kind: 'registry',
        datalakeTag: registryLake.datalakeTag,
        fileTagPrefix: registryLake.fileTagPrefix,
      },
    ]);
  });

  it('FAILS CLOSED for a doc-less lake that is not in the registry, rather than opening its prefix', async () => {
    // The guard that matters. `lake-0` is not a registry id, so it must not reach the registry arm
    // just because its document lookup came back empty - that arm drops the ownership conjunct,
    // and this lake's prefix is user-chosen. Meta-tag-only is what this branch produced before the
    // discriminated scope existed, so it is a no-op for real traffic and keeps the fail-closed
    // property. Emitting a scope at all (rather than skipping) keeps the lake's key in
    // lakeFileCounts, since the UI renders an absent count the same as zero.
    h.findByDatalakeTags.mockResolvedValue([]);

    await queryDataLakeTagCounts(req, [lake(0)]);

    expect(scopes()).toEqual([{ kind: 'owned', datalakeTag: 'datalake:lake-0' }]);
  });

  it('skips the lookup entirely when the caller can reach no lakes', async () => {
    await expect(queryDataLakeTagCounts(req, [])).resolves.toEqual({
      tagCounts: [],
      uniqueArticleCounts: { total: 0, byPrefix: {} },
      lakeFileCounts: {},
      lakeArmCounts: {},
      uncategorizedFileCounts: {},
      totalLakeFileCount: 0,
    });
    expect(h.findByDatalakeTags).not.toHaveBeenCalled();
  });

  it('splits the membership breakdown into the picker count and the tree bucket, per lake', async () => {
    // One aggregate answers both, and this is the split the UI reads: `lakeFileCounts` is the
    // number the picker shows, `uncategorizedFileCounts` the slice of it the prefix-keyed tree
    // has no branch for and renders as an Uncategorized bucket instead (#2031).
    h.countDataLakeFilesByMembership.mockResolvedValue({
      'datalake:lake-0': { total: 13, uncategorized: 1 },
      'datalake:lake-1': { total: 2, uncategorized: 0 },
    });

    const result = await queryDataLakeTagCounts(req, [lake(0), lake(1)]);

    expect(result.lakeFileCounts).toEqual({ 'datalake:lake-0': 13, 'datalake:lake-1': 2 });
    expect(result.uncategorizedFileCounts).toEqual({ 'datalake:lake-0': 1, 'datalake:lake-1': 0 });
  });

  it('passes the arm counts through untouched, keyed by datalakeTag', async () => {
    // The early-return case (no lakes) pins `lakeArmCounts: {}` above, which holds whether or not
    // the field is actually wired to the repository call. This pins the field to a non-empty,
    // non-symmetric result so a dropped wire-up (or a `{}` fallback swallowing the real value)
    // fails here instead of shipping a badge/chip that always renders zero.
    h.countDataLakeFilesByMembershipArm.mockResolvedValue({
      'datalake:lake-0': { metaCount: 5, prefixOnlyCount: 2 },
      'datalake:lake-1': { metaCount: 0, prefixOnlyCount: 3 },
    });

    const result = await queryDataLakeTagCounts(req, [lake(0), lake(1)]);

    expect(result.lakeArmCounts).toEqual({
      'datalake:lake-0': { metaCount: 5, prefixOnlyCount: 2 },
      'datalake:lake-1': { metaCount: 0, prefixOnlyCount: 3 },
    });
    expect(h.countDataLakeFilesByMembershipArm.mock.calls[0][0]).toEqual(scopes());
  });

  it('sources the all-lakes total from membership, NOT the prefix-based unique count', async () => {
    // The bug this fixes: a lake whose files carry only the meta-tag contributes 0 to the
    // prefix-keyed unique count, so the all-lakes row could read LOWER than a single per-lake row
    // sitting beneath it. Both mocked here, and the membership one has to win.
    h.countDataLakeUniqueFilesByPrefix.mockResolvedValue({ total: 0, byPrefix: {} });
    h.countDistinctDataLakeFilesByMembership.mockResolvedValue(13);
    h.countDataLakeFilesByMembership.mockResolvedValue({ 'datalake:lake-0': { total: 13, uncategorized: 13 } });

    const result = await queryDataLakeTagCounts(req, [lake(0)]);

    expect(result.totalLakeFileCount).toBe(13);
    // Still served, still prefix-based: it sizes the tag TREE, which is prefix-keyed.
    expect(result.uniqueArticleCounts.total).toBe(0);
  });

  it('passes the SAME scopes to the distinct total as to the per-lake counts', async () => {
    // The two numbers sit above and below each other in the picker; resolving them from different
    // scope sets is exactly how they would start describing different populations again.
    await queryDataLakeTagCounts(req, [lake(0), lake(1)]);

    expect(h.countDistinctDataLakeFilesByMembership.mock.calls[0][0]).toEqual(scopes());
  });

  it('hands both tree counters the creator-anchored scopes only, never the registry scope', async () => {
    // Without them a prefix-only member (no lake meta-tag, owned by the creator) is listed on open
    // but missing from the tree counts for a non-creator viewer. The registry scope is unanchored,
    // so it must stay out of these shared-`$or` counters (it keeps matching via the open prefix arm).
    const registryLake = DATA_LAKES[0];
    h.findByDatalakeTags.mockResolvedValue([
      { datalakeTag: 'datalake:lake-0', fileTagPrefix: 'stored0:', createdByUserId: 'creator-0' },
    ]);

    await queryDataLakeTagCounts(req, [lake(0), registryLake as never]);

    const owned = [
      { kind: 'owned', datalakeTag: 'datalake:lake-0', fileTagPrefix: 'stored0:', creatorUserId: 'creator-0' },
    ];
    expect(h.countDataLakeTagsByPrefix.mock.calls[0][2].lakeMemberships).toEqual(owned);
    expect(h.countDataLakeUniqueFilesByPrefix.mock.calls[0][2].lakeMemberships).toEqual(owned);
    expect(scopes().some((s: { kind: string }) => s.kind === 'registry')).toBe(true);
  });
});

describe('queryScopedDataLakeTagCounts', () => {
  beforeEach(() => {
    h.findByDatalakeTags.mockReset().mockResolvedValue([
      { datalakeTag: 'datalake:lake-0', fileTagPrefix: 'docs:', createdByUserId: 'creator-0' },
      { datalakeTag: 'datalake:lake-1', fileTagPrefix: 'docs:', createdByUserId: 'creator-1' },
    ]);
    h.countDataLakeTagsByPrefix.mockReset().mockResolvedValue([{ tag: 'docs:alpha', count: 1 }]);
    h.countDataLakeUniqueFilesByPrefix.mockReset();
    h.countDataLakeFilesByMembership.mockReset();
    h.countDataLakeFilesByMembershipArm.mockReset();
    h.countDistinctDataLakeFilesByMembership.mockReset();
  });

  // Two creators' lakes may share a prefix (unique per creator only). With lake-0 selected, the
  // counter must see only lake-0's arms and drop the base-access arms, or lake-1's same-prefix tags
  // and the viewer's own prefixed files land in lake-0's tree.
  const sharedPrefixLake = (i: number) => ({ ...lake(i), fileTagPrefix: 'docs:' });

  it("hands the counter only the selected lake's arms, restricted to its membership", async () => {
    const result = await queryScopedDataLakeTagCounts(req, [sharedPrefixLake(0)]);

    expect(result).toEqual({ tagCounts: [{ tag: 'docs:alpha', count: 1 }] });
    expect(h.findByDatalakeTags).toHaveBeenCalledWith(['datalake:lake-0']);
    expect(h.countDataLakeTagsByPrefix).toHaveBeenCalledTimes(1);
    const [userId, prefixes, options] = h.countDataLakeTagsByPrefix.mock.calls[0];
    expect(userId).toBe('viewer-9');
    expect(prefixes).toEqual(['docs:']);
    expect(options).toEqual({
      userGroups: ['group-a'],
      dataLakeTags: ['datalake:lake-0'],
      dataLakeTagPrefixes: [],
      lakeMemberships: [
        { kind: 'owned', datalakeTag: 'datalake:lake-0', fileTagPrefix: 'docs:', creatorUserId: 'creator-0' },
      ],
      restrictToDataLake: true,
    });
  });

  it('runs none of the per-lake membership aggregates', async () => {
    await queryScopedDataLakeTagCounts(req, [sharedPrefixLake(0)]);

    expect(h.countDataLakeUniqueFilesByPrefix).not.toHaveBeenCalled();
    expect(h.countDataLakeFilesByMembership).not.toHaveBeenCalled();
    expect(h.countDataLakeFilesByMembershipArm).not.toHaveBeenCalled();
    expect(h.countDistinctDataLakeFilesByMembership).not.toHaveBeenCalled();
  });

  it('returns an empty tree for an empty selection, never widening to every lake', async () => {
    const result = await queryScopedDataLakeTagCounts(req, []);

    expect(result).toEqual({ tagCounts: [] });
    expect(h.findByDatalakeTags).not.toHaveBeenCalled();
    expect(h.countDataLakeTagsByPrefix).not.toHaveBeenCalled();
  });

  it('keeps a selected registry lake on its open prefix arm, out of the shared membership $or', async () => {
    const registryLake = DATA_LAKES[0];
    h.findByDatalakeTags.mockResolvedValue([]);

    await queryScopedDataLakeTagCounts(req, [registryLake as never]);

    const options = h.countDataLakeTagsByPrefix.mock.calls[0][2];
    expect(options.dataLakeTags).toEqual([registryLake.datalakeTag]);
    expect(options.dataLakeTagPrefixes).toEqual([registryLake.fileTagPrefix]);
    expect(options.lakeMemberships).toEqual([]);
    expect(options.restrictToDataLake).toBe(true);
  });
});
