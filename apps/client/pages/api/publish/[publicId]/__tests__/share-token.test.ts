import { describe, it, expect, vi, beforeEach } from 'vitest';
import { createMocks } from 'node-mocks-http';
import { Types } from 'mongoose';
import { TooManyRequestsError } from '@bike4mind/common';

const { mockLoad, mockFindOneAndUpdate, mockCurrent, mockUpdateOne, mockSelect, mockOrg } = vi.hoisted(() => ({
  mockOrg: vi.fn(), // Organization.findById(...).select(...).lean() for org-tier pages
  mockSelect: vi.fn(), // the field list passed to the lost-race findOne(...).select(...)
  mockLoad: vi.fn(), // loadOwnedArtifact's findOne(...).lean()
  mockFindOneAndUpdate: vi.fn(), // the compare-and-set mint/rotate/add
  mockCurrent: vi.fn(), // lost-race findOne(...).select(...).lean()
  mockUpdateOne: vi.fn(), // DELETE revoke
}));

vi.mock('@server/auth/assertOutboundActionAllowed', () => ({
  outboundActionGate: () => (_req: unknown, _res: unknown, next: () => void) => next(),
  assertOutboundActionAllowed: async () => undefined,
}));

// baseApi mock: callable chain routed by req.method; supports .post()/.delete().
vi.mock('@server/middlewares/baseApi', () => ({
  baseApi: () => {
    const h: Record<string, (req: unknown, res: unknown) => unknown> = {};
    const chain = Object.assign(
      (req: unknown, res: unknown) => h[(req as { method?: string }).method ?? 'GET']?.(req, res),
      {
        use: () => chain,
        get: (...fns: ((req: unknown, res: unknown) => unknown)[]) => ((h.GET = fns[fns.length - 1]), chain),
        post: (...fns: ((req: unknown, res: unknown) => unknown)[]) => ((h.POST = fns[fns.length - 1]), chain),
        delete: (...fns: ((req: unknown, res: unknown) => unknown)[]) => ((h.DELETE = fns[fns.length - 1]), chain),
      }
    );
    return chain;
  },
}));

vi.mock('@bike4mind/database', () => ({
  // Opaque stand-in for the model's live-entry clauses, which PublishedArtifactModel.shareToken.test.ts
  // pins against real Mongo; here it only proves the handler routes its filters through the helper.
  liveShareTokenMatch: () => ({ revokedAt: null, __notExpired: true }),
  Organization: {
    findById: () => ({ select: () => ({ lean: () => Promise.resolve(mockOrg()) }) }),
  },
  PublishedArtifact: {
    // `.lean()` -> load (loadOwnedArtifact); `.select().lean()` -> lost-race current read.
    findOne: (...a: unknown[]) => ({
      select: (fields: string) => (mockSelect(fields), { lean: () => Promise.resolve(mockCurrent(...a)) }),
      lean: () => Promise.resolve(mockLoad(...a)),
    }),
    findOneAndUpdate: (...a: unknown[]) => ({ lean: () => Promise.resolve(mockFindOneAndUpdate(...a)) }),
    updateOne: (...a: unknown[]) => Promise.resolve(mockUpdateOne(...a)),
  },
  // Faithful copy of the model's helper - the real one's behavior is pinned by
  // PublishedArtifactModel.shareToken.test.ts. The legacy-scalar fold-in this used to carry went
  // with the scalar in #3523, so `shareToken` on a loaded row is now simply ignored, which is
  // what the two "leftover scalar" cases below assert the handler does.
  liveShareTokens: (artifact: {
    shareTokens?: { token?: string; revokedAt?: Date | null; expiresAt?: Date | null }[];
  }) =>
    (artifact.shareTokens ?? []).filter(
      entry => !!entry?.token && !entry.revokedAt && (!entry.expiresAt || entry.expiresAt > new Date())
    ),
}));

vi.mock('@server/services/publish', () => ({ generateShareToken: () => 'TESTTOKEN' }));

// The limiter itself (tiers, window, Retry-After) is pinned against real Mongo in
// publishRateLimit.e2e.test.ts; here only "charged or not, refunded or not" is asserted.
const { mockConsume, mockRefund } = vi.hoisted(() => ({ mockConsume: vi.fn(), mockRefund: vi.fn() }));
vi.mock('@server/services/publish/publishRateLimit', () => ({ consumePublishAction: mockConsume }));

import handler from '../share-token';

const LIVE_MATCH = { revokedAt: null, __notExpired: true };
const IS_LIVE_EXPR = {
  $and: [
    { $eq: [{ $type: '$$entry.token' }, 'string'] },
    { $ne: ['$$entry.token', ''] },
    { $eq: [{ $ifNull: ['$$entry.revokedAt', null] }, null] },
    {
      $or: [
        { $eq: [{ $ifNull: ['$$entry.expiresAt', null] }, null] },
        { $gt: ['$$entry.expiresAt', expect.any(Date)] },
      ],
    },
  ],
};

type RunOpts = {
  method?: 'GET' | 'POST' | 'DELETE';
  user?: unknown;
  publicId?: string;
  body?: unknown;
  query?: Record<string, string>;
};
const run = ({ method = 'POST', user = { id: 'owner1' }, publicId = 'pub1', body = {}, query = {} }: RunOpts = {}) => {
  const { req, res } = createMocks({
    method,
    query: { publicId, ...query },
    body: body as Record<string, unknown>,
  });
  (req as Record<string, unknown>).logger = { info: vi.fn(), warn: vi.fn() };
  if (user) (req as Record<string, unknown>).user = user;
  return { res, promise: (handler as unknown as (req: unknown, res: unknown) => Promise<void>)(req, res) };
};

/** A `shareTokens[]` entry as the array shape stores it. */
const entry = (token: string, over: Record<string, unknown> = {}) => ({
  _id: new Types.ObjectId(),
  token,
  createdAt: new Date('2026-09-20T00:00:00.000Z'),
  revokedAt: null,
  viewCount: 0,
  lastViewedAt: null,
  ...over,
});

beforeEach(() => {
  mockLoad.mockReset().mockResolvedValue({ publicId: 'pub1', ownerId: 'owner1', shareTokens: [] });
  mockFindOneAndUpdate.mockReset().mockResolvedValue({ shareTokens: [entry('TESTTOKEN')] }); // won the CAS
  mockCurrent.mockReset().mockResolvedValue({ shareTokens: [entry('TESTTOKEN')] });
  mockSelect.mockReset();
  mockUpdateOne.mockReset().mockResolvedValue({ matchedCount: 1 });
  mockRefund.mockReset().mockResolvedValue(undefined);
  mockConsume.mockReset().mockResolvedValue({ refund: mockRefund });
});

type ShareEntry = { _id?: unknown; token?: string; createdAt?: Date; revokedAt?: Date | null; viewCount?: number };

// The pipeline's shareTokens stage, shaped for assertion. The cap's outer $let binds the
// post-mint array as `next`, whose $concatArrays is [existing, [new]]:
// `existing` is a raw $map stage on a rotate and a plain $ifNull otherwise, and the appended
// entry is a plain object. #3523 removed the scalar-mirror `$set` keys and the middle
// `legacyMirror` slot, which existed only to rescue a pre-backfill scalar-only link.
interface SharePipelineStage {
  $set: {
    shareTokens: {
      $let: { vars: { next: { $concatArrays: [{ $map?: { in: { $cond: unknown[] } } }, ShareEntry[]] } } };
    };
  };
}

describe('POST /api/publish/[publicId]/share-token', () => {
  it('401s an unauthenticated caller', async () => {
    // null (not undefined) so the run() destructuring default does not re-add a user.
    const { res, promise } = run({ user: null });
    await promise;
    expect(res._getStatusCode()).toBe(401);
    expect(mockFindOneAndUpdate).not.toHaveBeenCalled();
  });

  it('403s a non-owner, non-admin', async () => {
    const { res, promise } = run({ user: { id: 'someone-else' } });
    await promise;
    expect(res._getStatusCode()).toBe(403);
    expect(mockFindOneAndUpdate).not.toHaveBeenCalled();
  });

  it('403s an owner who has left the org the page was published into', async () => {
    mockLoad.mockResolvedValue({
      publicId: 'pub1',
      ownerId: 'owner1',
      tier: 'organization',
      scopeId: 'b'.repeat(24),
      shareTokens: [],
    });
    mockOrg.mockResolvedValue({ userId: 'boss', users: [{ userId: 'mgr' }], adminUserIds: ['mgr'] });
    const { res, promise } = run();
    await promise;
    expect(res._getStatusCode()).toBe(403);
    expect(mockFindOneAndUpdate).not.toHaveBeenCalled();
  });

  it('404s when the artifact does not exist', async () => {
    mockLoad.mockResolvedValue(null);
    const { res, promise } = run();
    await promise;
    expect(res._getStatusCode()).toBe(404);
  });

  it('mints a link when none is live, via a compare-and-set on no-live-entry', async () => {
    const { res, promise } = run();
    await promise;
    expect(res._getStatusCode()).toBe(200);
    expect(res._getJSONData()).toMatchObject({ shareToken: 'TESTTOKEN', shareUrl: '/a/TESTTOKEN' });
    expect(mockFindOneAndUpdate).toHaveBeenCalledOnce();
    // The update is an aggregation PIPELINE (a one-stage array), not an update document: a
    // rotate revokes the outgoing entries and appends the new one in the same `shareTokens`
    // path, which a plain update rejects as a conflict. Hence [0].$set rather than .$set.
    const [filter, pipeline] = mockFindOneAndUpdate.mock.calls[0] as [
      Record<string, unknown>,
      { $set: Record<string, unknown> }[],
    ];
    // The ARRAY is the arbiter (#3255 step 3), and since #3523 it is the ONLY thing pinned -
    // the `shareToken: { $exists: false }` clause beside this existed to stop a pre-backfill
    // row getting a second live link, and no such row survives the migration.
    expect(filter.shareTokens).toEqual({ $not: { $elemMatch: LIVE_MATCH } });
    expect(filter.shareToken).toBeUndefined();
    // Nothing mirrors the fact any more: one representation, one write, nothing to keep in step.
    expect(pipeline[0].$set.shareToken).toBeUndefined();
    expect(pipeline[0].$set.shareTokenUpdatedAt).toBeUndefined();
  });

  it('appends the minted link to shareTokens[] in the SAME write', async () => {
    // One write: on a rotate, a crash between revoking the outgoing entries and appending the
    // new one would leave a rotated-away token still live - a revoked link that keeps working.
    const { promise } = run();
    await promise;
    const [, pipeline] = mockFindOneAndUpdate.mock.calls[0] as [unknown, SharePipelineStage[]];
    const appended = pipeline[0].$set.shareTokens.$let.vars.next.$concatArrays[1][0];
    expect(appended.token).toBe('TESTTOKEN');
    expect(appended.revokedAt).toBeNull();
    expect(appended.viewCount).toBe(0);
    // A pipeline update bypasses Mongoose casting, so the handler must supply the _id itself -
    // without it the entry has no handle for the owner UI to revoke by.
    expect(appended._id).toBeDefined();
  });

  it('returns the new entry id so the caller can revoke the link it just minted', async () => {
    const { res, promise } = run();
    await promise;
    const [, pipeline] = mockFindOneAndUpdate.mock.calls[0] as [unknown, SharePipelineStage[]];
    expect(res._getJSONData().id).toBe(String(pipeline[0].$set.shareTokens.$let.vars.next.$concatArrays[1][0]._id));
  });

  it('a rotate revokes EVERY live entry in the same write as the append', async () => {
    // `regenerate: true` has always meant "revoke every outstanding link", and the shipped Replace
    // button still means that - so with N links it revokes all N, not just the pinned one.
    const live = [entry('OUTGOING-A'), entry('OUTGOING-B')];
    mockLoad.mockResolvedValue({ publicId: 'pub1', ownerId: 'owner1', shareTokens: live });
    const { promise } = run({ body: { regenerate: true } });
    await promise;
    const [, pipeline] = mockFindOneAndUpdate.mock.calls[0] as [unknown, SharePipelineStage[]];
    const [kept, appended] = pipeline[0].$set.shareTokens.$let.vars.next.$concatArrays;
    // Matched on liveness, not on one token: splitting this into a second write would let a
    // crash leave a rotated-away link live.
    expect(kept.$map?.in.$cond[0]).toEqual(IS_LIVE_EXPR);
    expect(appended[0].token).toBe('TESTTOKEN');
  });

  it('is idempotent: returns the existing link without a write', async () => {
    mockLoad.mockResolvedValue({ publicId: 'pub1', ownerId: 'owner1', shareTokens: [entry('EXISTING')] });
    const { res, promise } = run();
    await promise;
    expect(res._getStatusCode()).toBe(200);
    expect(res._getJSONData()).toMatchObject({ shareToken: 'EXISTING', shareUrl: '/a/EXISTING' });
    expect(mockFindOneAndUpdate).not.toHaveBeenCalled();
  });

  it('rotates via a compare-and-set pinned to the outgoing ENTRY when regenerate:true', async () => {
    const outgoing = entry('EXISTING');
    mockLoad.mockResolvedValue({ publicId: 'pub1', ownerId: 'owner1', shareTokens: [outgoing] });
    const { res, promise } = run({ body: { regenerate: true } });
    await promise;
    expect(res._getStatusCode()).toBe(200);
    expect(res._getJSONData()).toMatchObject({ shareToken: 'TESTTOKEN', shareUrl: '/a/TESTTOKEN' });
    const [filter] = mockFindOneAndUpdate.mock.calls[0] as [Record<string, unknown>];
    // Only rotate if that entry is still live - the array, not the scalar, arbitrates.
    expect(filter.shareTokens).toEqual({ $elemMatch: { _id: outgoing._id, ...LIVE_MATCH } });
  });

  it('ignores a leftover scalar on the loaded row, which the handler no longer reads', async () => {
    // #3523 dropped the field, but a row written by a pre-migration build - or a caller passing
    // one - must not steer the handler. With no live ENTRY this is a plain mint, not a rotate of
    // the scalar, and nothing in the filter mentions it.
    mockLoad.mockResolvedValue({ publicId: 'pub1', ownerId: 'owner1', shareToken: 'LEGACY', shareTokens: [] });
    const { res, promise } = run({ body: { regenerate: true } });
    await promise;
    expect(res._getStatusCode()).toBe(200);
    const [filter] = mockFindOneAndUpdate.mock.calls[0] as [Record<string, unknown>];
    expect(filter.shareToken).toBeUndefined();
    expect(filter.shareTokens).toEqual({ $not: { $elemMatch: LIVE_MATCH } });
  });

  it('on a lost race (CAS matched nothing), returns the concurrently-persisted link', async () => {
    mockFindOneAndUpdate.mockResolvedValue(null); // someone else wrote first
    mockCurrent.mockResolvedValue({ shareTokens: [entry('WINNER-TOKEN')] });
    const { res, promise } = run({ body: { regenerate: true } });
    await promise;
    expect(res._getStatusCode()).toBe(200);
    expect(res._getJSONData()).toMatchObject({ shareToken: 'WINNER-TOKEN', shareUrl: '/a/WINNER-TOKEN' });
  });

  it('re-reads only shareTokens after a lost race, and reports the winner newest-live link', async () => {
    mockFindOneAndUpdate.mockResolvedValue(null);
    const winnerOlder = entry('WINNER-OLD');
    const winnerNewest = entry('WINNER-NEW');
    mockCurrent.mockResolvedValue({
      shareTokens: [winnerOlder, entry('GONE', { revokedAt: new Date() }), winnerNewest],
    });
    const { res, promise } = run();
    await promise;
    expect(mockSelect).toHaveBeenCalledOnce();
    expect(mockSelect).toHaveBeenCalledWith('shareTokens');
    expect(mockCurrent.mock.calls[0][0]).toEqual({ publicId: 'pub1', deletedAt: null });
    expect(res._getStatusCode()).toBe(200);
    const body = res._getJSONData();
    expect(body).toMatchObject({ id: String(winnerNewest._id), shareToken: 'WINNER-NEW' });
    expect(body.shareLinks.map((l: { shareToken: string }) => l.shareToken)).toEqual(['WINNER-OLD', 'WINNER-NEW']);
  });

  it('does not re-read after a won write', async () => {
    const { promise } = run();
    await promise;
    expect(mockSelect).not.toHaveBeenCalled();
  });

  it('rotates with only revoked entries by minting a first live link, guarded by no-live-entry', async () => {
    mockLoad.mockResolvedValue({
      publicId: 'pub1',
      ownerId: 'owner1',
      shareTokens: [entry('GONE', { revokedAt: new Date() })],
    });
    const { res, promise } = run({ body: { regenerate: true } });
    await promise;
    expect(res._getStatusCode()).toBe(200);
    expect(res._getJSONData()).toMatchObject({ shareToken: 'TESTTOKEN' });
    const [filter] = mockFindOneAndUpdate.mock.calls[0] as [Record<string, unknown>];
    expect(filter.shareTokens).toEqual({ $not: { $elemMatch: LIVE_MATCH } });
  });

  it('rotates pinned to the NEWEST live entry when several are live', async () => {
    const [older, newest] = [entry('OLDER'), entry('NEWEST')];
    mockLoad.mockResolvedValue({
      publicId: 'pub1',
      ownerId: 'owner1',
      shareTokens: [older, newest, entry('GONE', { revokedAt: new Date() })],
    });
    const { promise } = run({ body: { regenerate: true } });
    await promise;
    const [filter] = mockFindOneAndUpdate.mock.calls[0] as [Record<string, unknown>];
    expect(filter.shareTokens).toEqual({ $elemMatch: { _id: newest._id, ...LIVE_MATCH } });
  });

  it('on a regenerate lost race where a pre-rotate link is still live, returns 409', async () => {
    const outgoing = entry('OUTGOING');
    mockLoad.mockResolvedValue({ publicId: 'pub1', ownerId: 'owner1', shareTokens: [outgoing] });
    mockFindOneAndUpdate.mockResolvedValue(null);
    mockCurrent.mockResolvedValue({ shareTokens: [outgoing] });
    const { res, promise } = run({ body: { regenerate: true } });
    await promise;
    expect(res._getStatusCode()).toBe(409);
    expect(res._getJSONData().code).toBe('SHARE_LINK_RACED');
  });

  it('on a regenerate lost race with nothing live, returns 409', async () => {
    mockLoad.mockResolvedValue({ publicId: 'pub1', ownerId: 'owner1', shareTokens: [entry('OUTGOING')] });
    mockFindOneAndUpdate.mockResolvedValue(null);
    mockCurrent.mockResolvedValue({ shareTokens: [entry('GONE', { revokedAt: new Date() })] });
    const { res, promise } = run({ body: { regenerate: true } });
    await promise;
    expect(res._getStatusCode()).toBe(409);
    expect(res._getJSONData().code).toBe('SHARE_LINK_RACED');
  });

  it.each([
    ['regenerate', { regenerate: true }],
    ['mint', undefined],
  ])('on a %s lost race where the artifact is gone, returns 404', async (_name, body) => {
    mockFindOneAndUpdate.mockResolvedValue(null);
    mockCurrent.mockResolvedValue(null);
    const { res, promise } = run(body ? { body } : undefined);
    await promise;
    expect(res._getStatusCode()).toBe(404);
  });

  it('on a mint lost race with nothing live, returns 409 instead of an unwritten candidate', async () => {
    mockFindOneAndUpdate.mockResolvedValue(null);
    mockCurrent.mockResolvedValue({ shareTokens: [] });
    const { res, promise } = run();
    await promise;
    expect(res._getStatusCode()).toBe(409);
    expect(res._getJSONData().code).toBe('SHARE_LINK_RACED');
  });

  it('lets an admin manage a link they do not own', async () => {
    mockLoad.mockResolvedValue({ publicId: 'pub1', ownerId: 'someone-else', shareTokens: [] });
    const { res, promise } = run({ user: { id: 'admin1', isAdmin: true } });
    await promise;
    expect(res._getStatusCode()).toBe(200);
  });

  describe('additional: true', () => {
    it('mints a SECOND link alongside a live one, pinning only the live-link limit', async () => {
      const existing = entry('EXISTING');
      mockLoad.mockResolvedValue({ publicId: 'pub1', ownerId: 'owner1', shareTokens: [existing] });
      mockFindOneAndUpdate.mockResolvedValue({ shareTokens: [existing, entry('TESTTOKEN')] });
      const { res, promise } = run({ body: { additional: true } });
      await promise;
      expect(res._getStatusCode()).toBe(200);
      expect(res._getJSONData().shareToken).toBe('TESTTOKEN');
      const [filter, pipeline] = mockFindOneAndUpdate.mock.calls[0] as [Record<string, unknown>, SharePipelineStage[]];
      // Not idempotent by intent, so the only precondition is the live-link limit.
      expect(filter).toMatchObject({ publicId: 'pub1', deletedAt: null, ownerOnly: { $ne: true } });
      expect(Object.keys(filter).sort()).toEqual(['$expr', 'deletedAt', 'ownerOnly', 'publicId']);
      expect((filter.$expr as { $lt: unknown[] }).$lt[1]).toBe(20);
      // Existing entries are carried over untouched - nothing is revoked by adding.
      expect(pipeline[0].$set.shareTokens.$let.vars.next.$concatArrays[0]).toEqual({ $ifNull: ['$shareTokens', []] });
      expect(res._getJSONData().shareLinks.map((l: { shareToken: string }) => l.shareToken)).toEqual([
        'EXISTING',
        'TESTTOKEN',
      ]);
    });

    it('appends exactly one entry, with no legacy-rescue slot to fill (#3523)', async () => {
      // `additional` used to carry a third $concatArrays slot that folded a stranded
      // scalar-only link into the array before appending. The migration mirrored every such
      // link, so the slot is gone - and its absence is worth pinning, because reintroducing it
      // would mean reintroducing the scalar it read.
      mockLoad.mockResolvedValue({ publicId: 'pub1', ownerId: 'owner1', shareTokens: [entry('EXISTING')] });
      const { promise } = run({ body: { additional: true } });
      await promise;
      const [, pipeline] = mockFindOneAndUpdate.mock.calls[0] as [unknown, SharePipelineStage[]];
      const parts = pipeline[0].$set.shareTokens.$let.vars.next.$concatArrays as unknown as unknown[][];
      expect(parts).toHaveLength(2);
      expect((parts[1][0] as { token: string }).token).toBe('TESTTOKEN');
    });

    it('mints at one below the ceiling, counting only LIVE links (revoked ones do not count)', async () => {
      const links = [
        ...Array.from({ length: 19 }, (_, i) => entry(`T${i}`)),
        entry('GONE-A', { revokedAt: new Date() }),
        entry('GONE-B', { revokedAt: new Date() }),
      ];
      mockLoad.mockResolvedValue({ publicId: 'pub1', ownerId: 'owner1', shareTokens: links });
      const { res, promise } = run({ body: { additional: true } });
      await promise;
      expect(res._getStatusCode()).toBe(200);
      expect(mockFindOneAndUpdate).toHaveBeenCalledOnce();
      const [filter] = mockFindOneAndUpdate.mock.calls[0] as [Record<string, unknown>];
      expect(Object.keys(filter).sort()).toEqual(['$expr', 'deletedAt', 'ownerOnly', 'publicId']);
    });

    it.each([
      { name: 'the limit filled meanwhile', live: 20, status: 400, code: 'SHARE_LINK_LIMIT' },
      { name: 'other links changed meanwhile', live: 3, status: 409, code: 'SHARE_LINK_RACED' },
    ])('maps a lost add race to $status when $name', async ({ live, status, code }) => {
      mockFindOneAndUpdate.mockResolvedValue(null);
      mockCurrent.mockResolvedValue({ shareTokens: Array.from({ length: live }, (_, i) => entry(`T${i}`)) });
      const { res, promise } = run({ body: { additional: true } });
      await promise;
      expect(res._getStatusCode()).toBe(status);
      expect(res._getJSONData().code).toBe(code);
    });

    it('404s a lost add race when the artifact is gone', async () => {
      mockFindOneAndUpdate.mockResolvedValue(null);
      mockCurrent.mockResolvedValue(null);
      const { res, promise } = run({ body: { additional: true } });
      await promise;
      expect(res._getStatusCode()).toBe(404);
    });

    it('400s past the live-link ceiling rather than growing the array without bound', async () => {
      const links = Array.from({ length: 20 }, (_, i) => entry(`T${i}`));
      mockLoad.mockResolvedValue({ publicId: 'pub1', ownerId: 'owner1', shareTokens: links });
      const { res, promise } = run({ body: { additional: true } });
      await promise;
      expect(res._getStatusCode()).toBe(400);
      expect(res._getJSONData().code).toBe('SHARE_LINK_LIMIT');
      expect(mockFindOneAndUpdate).not.toHaveBeenCalled();
    });

    it('400s when combined with regenerate, which would revoke what it adds to', async () => {
      const { res, promise } = run({ body: { additional: true, regenerate: true } });
      await promise;
      expect(res._getStatusCode()).toBe(400);
      expect(res._getJSONData().code).toBe('CONFLICTING_MINT_MODE');
      expect(mockFindOneAndUpdate).not.toHaveBeenCalled();
    });
  });
});

describe('DELETE /api/publish/[publicId]/share-token', () => {
  /** The revoke pipeline's first stage, which stamps revokedAt on the matched entries. */
  type RevokeStage = { $set: { shareTokens: { $map: { in: { $cond: unknown[] } } } } };

  it('revokes every live link when no id is given', async () => {
    mockLoad.mockResolvedValue({
      publicId: 'pub1',
      ownerId: 'owner1',
      shareTokens: [entry('A'), entry('B')],
    });
    const { res, promise } = run({ method: 'DELETE' });
    await promise;
    expect(res._getStatusCode()).toBe(200);
    expect(res._getJSONData()).toEqual({ revoked: true, remaining: 0 });
    const [, pipeline] = mockUpdateOne.mock.calls[0] as [unknown, RevokeStage[]];
    // Stamped, never pulled: the retained entry keeps its token claimed in the unique index and
    // its view count until the cap prunes it.
    expect(pipeline[0].$set.shareTokens.$map.in.$cond[0]).toEqual({
      $and: [IS_LIVE_EXPR, { $literal: true }],
    });
  });

  it('revokes ONE link by id and leaves its siblings live', async () => {
    const [a, b] = [entry('A'), entry('B')];
    mockLoad.mockResolvedValue({ publicId: 'pub1', ownerId: 'owner1', shareTokens: [a, b] });
    const { res, promise } = run({ method: 'DELETE', query: { id: String(a._id) } });
    await promise;
    expect(res._getStatusCode()).toBe(200);
    expect(res._getJSONData()).toEqual({ revoked: true, remaining: 1 });
    const [, pipeline] = mockUpdateOne.mock.calls[0] as [unknown, RevokeStage[]];
    expect(pipeline[0].$set.shareTokens.$map.in.$cond[0]).toEqual({
      $and: [IS_LIVE_EXPR, { $eq: ['$$entry._id', a._id] }],
    });
  });

  it('revokes in ONE stage, with no mirror to re-derive (#3523)', async () => {
    // This pipeline used to be four stages: the $map, a $filter into a `__live` scratch field, a
    // $set re-deriving the mirrored scalar from the survivors, and an $unset to clean up. All
    // three extra stages existed only to stop the scalar pointing at a link the write had just
    // revoked. Pinned at one stage because the scratch field is the tell: if `__live` comes back,
    // so has the second representation.
    const [a, b] = [entry('A'), entry('B')];
    mockLoad.mockResolvedValue({ publicId: 'pub1', ownerId: 'owner1', shareTokens: [a, b] });
    const { promise } = run({ method: 'DELETE', query: { id: String(a._id) } });
    await promise;
    const [, pipeline] = mockUpdateOne.mock.calls[0] as [unknown, Record<string, unknown>[]];
    expect(pipeline).toHaveLength(1);
    expect(JSON.stringify(pipeline)).not.toContain('__live');
    expect(Object.keys(pipeline[0].$set as object)).toEqual(['shareTokens']);
  });

  it('pins a surviving sibling in the WRITE filter when a gate depends on one', async () => {
    // The in-memory survivor count reads a snapshot, so two concurrent revoke-by-id calls on
    // the last two links would each see one survivor, both pass, and together orphan the gate.
    const [a, b] = [entry('A'), entry('B')];
    mockLoad.mockResolvedValue({
      publicId: 'pub1',
      ownerId: 'owner1',
      shareTokens: [a, b],
      visibility: 'private',
      accessGate: { kind: 'passphrase', passphraseHash: 'x' },
    });
    const { promise } = run({ method: 'DELETE', query: { id: String(a._id) } });
    await promise;
    const [filter] = mockUpdateOne.mock.calls[0] as [Record<string, unknown>];
    expect(filter.shareTokens).toEqual({ $elemMatch: { _id: { $ne: a._id }, ...LIVE_MATCH } });
  });

  it('400s the racer whose sibling vanished before its write landed', async () => {
    const [a, b] = [entry('A'), entry('B')];
    mockLoad.mockResolvedValue({
      publicId: 'pub1',
      ownerId: 'owner1',
      shareTokens: [a, b],
      visibility: 'private',
      accessGate: { kind: 'passphrase', passphraseHash: 'x' },
    });
    mockUpdateOne.mockResolvedValue({ matchedCount: 0 }); // the survivor pin matched nothing
    const { res, promise } = run({ method: 'DELETE', query: { id: String(a._id) } });
    await promise;
    expect(res._getStatusCode()).toBe(400);
    expect(res._getJSONData().code).toBe('REVOKE_WOULD_ORPHAN_GATE');
  });

  it('leaves the filter unpinned when no gate depends on a surviving link', async () => {
    // An ungated artifact has nothing to orphan, so it keeps the cheap unconditional filter.
    const [a, b] = [entry('A'), entry('B')];
    mockLoad.mockResolvedValue({ publicId: 'pub1', ownerId: 'owner1', shareTokens: [a, b] });
    const { promise } = run({ method: 'DELETE', query: { id: String(a._id) } });
    await promise;
    const [filter] = mockUpdateOne.mock.calls[0] as [Record<string, unknown>];
    expect(filter).toEqual({ publicId: 'pub1', deletedAt: null });
  });

  it('404s an id that names no live link, WITHOUT writing', async () => {
    // A pipeline that matched nothing would still rebuild the mirror and, on a pre-backfill
    // row, unset the scalar - an unknown id would revoke the link it did not name.
    mockLoad.mockResolvedValue({ publicId: 'pub1', ownerId: 'owner1', shareTokens: [entry('A')] });
    const { res, promise } = run({ method: 'DELETE', query: { id: String(new Types.ObjectId()) } });
    await promise;
    expect(res._getStatusCode()).toBe(404);
    expect(mockUpdateOne).not.toHaveBeenCalled();
  });

  it('400s a malformed id', async () => {
    const { res, promise } = run({ method: 'DELETE', query: { id: 'not-an-objectid' } });
    await promise;
    expect(res._getStatusCode()).toBe(400);
    expect(mockUpdateOne).not.toHaveBeenCalled();
  });

  it('is a no-op (still 200) when there is no link to revoke', async () => {
    mockLoad.mockResolvedValue({ publicId: 'pub1', ownerId: 'owner1', shareTokens: [] });
    const { res, promise } = run({ method: 'DELETE' });
    await promise;
    expect(res._getStatusCode()).toBe(200);
    expect(mockUpdateOne).not.toHaveBeenCalled();
  });

  it('403s a non-owner', async () => {
    mockLoad.mockResolvedValue({ publicId: 'pub1', ownerId: 'owner1', shareTokens: [] });
    const { res, promise } = run({ method: 'DELETE', user: { id: 'intruder' } });
    await promise;
    expect(res._getStatusCode()).toBe(403);
  });

  // On a NON-public artifact the links are the gate's only enforcing surface: revoking the LAST
  // one would strand a gate nothing honors - the same state PATCH refuses to create.
  it('refuses to revoke the LAST link while a gate on a private artifact needs it', async () => {
    mockLoad.mockResolvedValue({
      publicId: 'pub1',
      ownerId: 'owner1',
      shareTokens: [entry('EXISTING')],
      visibility: 'private',
      accessGate: { kind: 'passphrase', passphraseHash: 'x' },
    });
    const { res, promise } = run({ method: 'DELETE' });
    await promise;
    expect(res._getStatusCode()).toBe(400);
    expect(res._getJSONData().code).toBe('REVOKE_WOULD_ORPHAN_GATE');
    expect(mockUpdateOne).not.toHaveBeenCalled();
  });

  it('allows revoking ONE of several gated links - the survivors still enforce the gate', async () => {
    const [a, b] = [entry('A'), entry('B')];
    mockLoad.mockResolvedValue({
      publicId: 'pub1',
      ownerId: 'owner1',
      shareTokens: [a, b],
      visibility: 'private',
      accessGate: { kind: 'passphrase', passphraseHash: 'x' },
    });
    const { res, promise } = run({ method: 'DELETE', query: { id: String(a._id) } });
    await promise;
    expect(res._getStatusCode()).toBe(200);
    expect(mockUpdateOne).toHaveBeenCalled();
  });

  it('still refuses the id-less revoke-all on a gated private artifact with several links', async () => {
    mockLoad.mockResolvedValue({
      publicId: 'pub1',
      ownerId: 'owner1',
      shareTokens: [entry('A'), entry('B')],
      visibility: 'private',
      accessGate: { kind: 'passphrase', passphraseHash: 'x' },
    });
    const { res, promise } = run({ method: 'DELETE' });
    await promise;
    expect(res._getStatusCode()).toBe(400);
    expect(res._getJSONData().code).toBe('REVOKE_WOULD_ORPHAN_GATE');
  });

  it('allows the revoke when the artifact is public - visibility still enforces the gate', async () => {
    mockLoad.mockResolvedValue({
      publicId: 'pub1',
      ownerId: 'owner1',
      shareTokens: [entry('EXISTING')],
      visibility: 'public',
      accessGate: { kind: 'passphrase', passphraseHash: 'x' },
    });
    const { res, promise } = run({ method: 'DELETE' });
    await promise;
    expect(res._getStatusCode()).toBe(200);
    expect(mockUpdateOne).toHaveBeenCalled();
  });

  it('allows the revoke on an ungated private artifact', async () => {
    mockLoad.mockResolvedValue({
      publicId: 'pub1',
      ownerId: 'owner1',
      shareTokens: [entry('EXISTING')],
      visibility: 'private',
      accessGate: null,
    });
    const { res, promise } = run({ method: 'DELETE' });
    await promise;
    expect(res._getStatusCode()).toBe(200);
    expect(mockUpdateOne).toHaveBeenCalled();
  });
});

describe('GET /api/publish/[publicId]/share-token', () => {
  it('lists every live link with its own view count', async () => {
    const [a, b] = [
      entry('A', { viewCount: 7, lastViewedAt: new Date('2026-09-27T00:00:00.000Z') }),
      entry('B', { viewCount: 0 }),
    ];
    mockLoad.mockResolvedValue({
      publicId: 'pub1',
      ownerId: 'owner1',
      shareTokens: [a, b, entry('GONE', { revokedAt: new Date() })],
      shareTokenUpdatedAt: new Date('2026-09-14T00:00:00.000Z'),
    });
    const { res, promise } = run({ method: 'GET' });
    await promise;
    expect(res._getStatusCode()).toBe(200);
    const body = res._getJSONData();
    // Revoked entries are not links the owner can use, so the list carries only live ones.
    expect(body.shareLinks).toEqual([
      {
        id: String(a._id),
        shareToken: 'A',
        shareUrl: '/a/A',
        createdAt: '2026-09-20T00:00:00.000Z',
        expiresAt: null,
        viewCount: 7,
        lastViewedAt: '2026-09-27T00:00:00.000Z',
      },
      {
        id: String(b._id),
        shareToken: 'B',
        shareUrl: '/a/B',
        createdAt: '2026-09-20T00:00:00.000Z',
        expiresAt: null,
        viewCount: 0,
        lastViewedAt: null,
      },
    ]);
    // The single-link fields the shipped owner UI reads describe the NEWEST live link, so that UI
    // keeps working unchanged on deploy.
    expect(body).toMatchObject({ hasShareToken: true, shareToken: 'B', shareUrl: '/a/B' });
    // Soft-deleted artifacts must stay invisible to the read, same as POST/DELETE.
    expect(mockLoad.mock.calls[0][0]).toEqual({ publicId: 'pub1', deletedAt: null });
    // The whole point of the route: looking must never create a link.
    expect(mockFindOneAndUpdate).not.toHaveBeenCalled();
    expect(mockUpdateOne).not.toHaveBeenCalled();
  });

  it('derives shareTokenUpdatedAt from the newest LIVE entry, ignoring the scalar and revoked entries', async () => {
    mockLoad.mockResolvedValue({
      publicId: 'pub1',
      ownerId: 'owner1',
      shareTokens: [
        entry('OLD', { createdAt: new Date('2026-09-16T00:00:00.000Z') }),
        entry('NEW', { createdAt: new Date('2026-09-22T00:00:00.000Z') }),
        entry('GONE', {
          createdAt: new Date('2026-09-29T00:00:00.000Z'),
          revokedAt: new Date('2026-09-30T00:00:00.000Z'),
        }),
      ],
      shareTokenUpdatedAt: new Date('2026-09-14T00:00:00.000Z'),
    });
    const { res, promise } = run({ method: 'GET' });
    await promise;
    expect(res._getJSONData().shareTokenUpdatedAt).toBe('2026-09-22T00:00:00.000Z');
  });

  it('does not list a leftover scalar-only link, which cannot exist post-migration', async () => {
    // Through #3488 this listed as `{ id: null, ... }` so it would at least render. #3523's
    // migration mirrored every such link into the array, which is what lets `ShareLinkView.id`
    // be a plain string - so a row still holding only a scalar reports nothing shared rather
    // than a link with no handle to revoke by.
    mockLoad.mockResolvedValue({ publicId: 'pub1', ownerId: 'owner1', shareToken: 'LEGACY', shareTokens: [] });
    const { res, promise } = run({ method: 'GET' });
    await promise;
    expect(res._getJSONData()).toMatchObject({ hasShareToken: false, shareToken: null, shareLinks: [] });
  });

  it('reports no link when none has been minted', async () => {
    mockLoad.mockResolvedValue({ publicId: 'pub1', ownerId: 'owner1', shareTokens: [] });
    const { res, promise } = run({ method: 'GET' });
    await promise;
    expect(res._getStatusCode()).toBe(200);
    expect(res._getJSONData()).toEqual({
      hasShareToken: false,
      shareToken: null,
      shareUrl: null,
      shareTokenUpdatedAt: null,
      shareLinks: [],
    });
    expect(mockFindOneAndUpdate).not.toHaveBeenCalled();
  });

  it('401s an unauthenticated caller', async () => {
    const { res, promise } = run({ method: 'GET', user: null });
    await promise;
    expect(res._getStatusCode()).toBe(401);
  });

  it('403s a non-owner, non-admin - no token is ever disclosed', async () => {
    mockLoad.mockResolvedValue({ publicId: 'pub1', ownerId: 'owner1', shareTokens: [entry('EXISTING')] });
    const { res, promise } = run({ method: 'GET', user: { id: 'intruder' } });
    await promise;
    expect(res._getStatusCode()).toBe(403);
    expect(JSON.stringify(res._getJSONData())).not.toContain('EXISTING');
  });

  it('404s when the artifact does not exist', async () => {
    mockLoad.mockResolvedValue(null);
    const { res, promise } = run({ method: 'GET' });
    await promise;
    expect(res._getStatusCode()).toBe(404);
  });

  it('400s a missing publicId without touching the database', async () => {
    const { res, promise } = run({ method: 'GET', publicId: '' });
    await promise;
    expect(res._getStatusCode()).toBe(400);
    expect(mockLoad).not.toHaveBeenCalled();
  });

  // The body carries the capability tokens, so a shared cache must never hold it. The
  // header is set before the gate, so it covers the error bodies too.
  it.each([
    ['a live link', { publicId: 'pub1', ownerId: 'owner1', shareTokens: [entry('EXISTING')] }, { id: 'owner1' }, 200],
    ['a 403', { publicId: 'pub1', ownerId: 'owner1', shareTokens: [] }, { id: 'intruder' }, 403],
  ])('sends private, no-store on %s', async (_label, artifact, user, status) => {
    mockLoad.mockResolvedValue(artifact);
    const { res, promise } = run({ method: 'GET', user });
    await promise;
    expect(res._getStatusCode()).toBe(status);
    expect(res.getHeader('Cache-Control')).toBe('private, no-store');
  });
});

describe('share-link expiry', () => {
  const DAY_MS = 24 * 60 * 60 * 1000;
  type AppendedEntry = ShareEntry & { expiresAt?: Date | null };
  const appended = () =>
    (mockFindOneAndUpdate.mock.calls[0] as [unknown, SharePipelineStage[]])[1][0].$set.shareTokens.$let.vars.next
      .$concatArrays[1][0] as AppendedEntry;

  it.each([
    ['in the past', new Date(Date.now() - 60_000).toISOString()],
    ['less than an hour away', new Date(Date.now() + 59 * 60_000).toISOString()],
    ['more than 365 days away', new Date(Date.now() + 366 * DAY_MS).toISOString()],
    ['an empty string', ''],
    ['a number', Date.now() + DAY_MS],
    ['a date with no time zone', '2099-01-01T00:00:00'],
  ])('400s an expiresAt %s', async (_label, expiresAt) => {
    const { res, promise } = run({ body: { additional: true, expiresAt } });
    await promise;
    expect(res._getStatusCode()).toBe(400);
    expect(res._getJSONData().code).toBe('INVALID_SHARE_LINK_EXPIRY');
    expect(mockFindOneAndUpdate).not.toHaveBeenCalled();
  });

  it.each([{}, { regenerate: true }, { additional: true }])(
    'stores a valid expiresAt on the new entry (%o)',
    async mode => {
      const expiresAt = new Date(Date.now() + DAY_MS);
      if ('regenerate' in mode)
        mockLoad.mockResolvedValue({ publicId: 'pub1', ownerId: 'owner1', shareTokens: [entry('OLD')] });
      mockFindOneAndUpdate.mockResolvedValue({ shareTokens: [entry('TESTTOKEN', { expiresAt })] });
      const { res, promise } = run({ body: { ...mode, expiresAt: expiresAt.toISOString() } });
      await promise;
      expect(res._getStatusCode()).toBe(200);
      expect(appended().expiresAt).toEqual(expiresAt);
      expect(res._getJSONData().shareLinks[0].expiresAt).toBe(expiresAt.toISOString());
    }
  );

  it('stores a null expiresAt when none is requested', async () => {
    const { promise } = run();
    await promise;
    expect(appended().expiresAt).toBeNull();
  });

  it('GET hides an expired link and reports the expiry of a live one', async () => {
    const expiresAt = new Date(Date.now() + DAY_MS);
    mockLoad.mockResolvedValue({
      publicId: 'pub1',
      ownerId: 'owner1',
      shareTokens: [entry('GONE', { expiresAt: new Date(Date.now() - 60_000) }), entry('KEPT', { expiresAt })],
    });
    const { res, promise } = run({ method: 'GET' });
    await promise;
    const body = res._getJSONData();
    expect(body.shareLinks.map((l: { shareToken: string }) => l.shareToken)).toEqual(['KEPT']);
    expect(body.shareLinks[0].expiresAt).toBe(expiresAt.toISOString());
  });
});

describe('publish allowance on share-link mints', () => {
  const live = () => ({ publicId: 'pub1', ownerId: 'owner1', shareTokens: [entry('LIVE')] });

  it.each([
    ['a first mint', {}, () => ({ publicId: 'pub1', ownerId: 'owner1', shareTokens: [] })],
    ['a rotate', { regenerate: true }, live],
    ['an additional link', { additional: true }, live],
  ])('charges %s once, for the caller, and keeps the charge', async (_label, body, loaded) => {
    mockLoad.mockResolvedValue(loaded());
    const user = { id: 'owner1', isAdmin: false, createdAt: new Date('2026-01-01T00:00:00.000Z') };
    const { res, promise } = run({ body, user });
    await promise;
    expect(res._getStatusCode()).toBe(200);
    expect(mockConsume).toHaveBeenCalledOnce();
    expect(mockConsume).toHaveBeenCalledWith(user);
    expect(mockRefund).not.toHaveBeenCalled();
  });

  it('does not charge the idempotent return of a live link', async () => {
    mockLoad.mockResolvedValue(live());
    const { res, promise } = run();
    await promise;
    expect(res._getStatusCode()).toBe(200);
    expect(mockConsume).not.toHaveBeenCalled();
  });

  it.each([
    ['an invalid expiry', { expiresAt: 'tomorrow' }],
    ['a conflicting mint mode', { regenerate: true, additional: true }],
  ])('does not charge a request refused for %s', async (_label, body) => {
    const { res, promise } = run({ body });
    await promise;
    expect(res._getStatusCode()).toBe(400);
    expect(mockConsume).not.toHaveBeenCalled();
  });

  it('does not charge an additional mint refused at the live-link ceiling', async () => {
    mockLoad.mockResolvedValue({
      publicId: 'pub1',
      ownerId: 'owner1',
      shareTokens: Array.from({ length: 20 }, (_, n) => entry(`L${n}`)),
    });
    const { res, promise } = run({ body: { additional: true } });
    await promise;
    expect(res._getJSONData().code).toBe('SHARE_LINK_LIMIT');
    expect(mockConsume).not.toHaveBeenCalled();
  });

  it('does not charge a caller who may not manage the link', async () => {
    const { res, promise } = run({ user: { id: 'someone-else' } });
    await promise;
    expect(res._getStatusCode()).toBe(403);
    expect(mockConsume).not.toHaveBeenCalled();
  });

  it('propagates the 429 and writes nothing when the allowance is used up', async () => {
    const limited = new TooManyRequestsError('limited', { code: 'publish_rate_limited', retryAfter: 60 });
    mockConsume.mockRejectedValue(limited);
    const { promise } = run();
    await expect(promise).rejects.toBe(limited);
    expect(mockFindOneAndUpdate).not.toHaveBeenCalled();
  });

  it('refunds a mint that lost the compare-and-set', async () => {
    mockFindOneAndUpdate.mockResolvedValue(null);
    const { res, promise } = run();
    await promise;
    expect(res._getStatusCode()).toBe(200);
    expect(mockRefund).toHaveBeenCalledOnce();
  });

  it('refunds a mint whose write failed, and rethrows', async () => {
    const dbDown = new Error('db down');
    mockFindOneAndUpdate.mockRejectedValue(dbDown);
    const { promise } = run();
    await expect(promise).rejects.toBe(dbDown);
    expect(mockRefund).toHaveBeenCalledOnce();
  });

  it('never charges GET or DELETE', async () => {
    mockLoad.mockResolvedValue(live());
    for (const method of ['GET', 'DELETE'] as const) {
      const { promise } = run({ method });
      await promise;
    }
    expect(mockConsume).not.toHaveBeenCalled();
  });
});
