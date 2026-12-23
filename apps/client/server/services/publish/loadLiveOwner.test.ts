import { describe, it, expect, vi, beforeEach } from 'vitest';
import { Types } from 'mongoose';

const { findByIdMock, findMock, distinctMock, distinctScopeMock, orgFindOneMock, orgFindMock } = vi.hoisted(() => ({
  distinctScopeMock: vi.fn(),
  orgFindOneMock: vi.fn(),
  orgFindMock: vi.fn(),
  findByIdMock: vi.fn(),
  findMock: vi.fn(),
  distinctMock: vi.fn(),
}));

vi.mock('@bike4mind/database/models/auth/UserModel', () => ({
  User: {
    findById: (id: string) => ({ select: () => ({ lean: () => Promise.resolve(findByIdMock(id)) }) }),
    find: (query: unknown) => ({ select: () => ({ lean: () => Promise.resolve(findMock(query)) }) }),
  },
}));
vi.mock('@bike4mind/database/models/content/PublishedArtifactModel', () => ({
  PublishedArtifact: {
    distinct: (field: string, query: unknown) =>
      Promise.resolve((field === 'scopeId' ? distinctScopeMock : distinctMock)(field, query)),
  },
}));
vi.mock('@bike4mind/database/models/infra/admin/OrganizationModel', () => ({
  Organization: {
    findOne: (query: unknown) => ({ select: () => ({ lean: () => Promise.resolve(orgFindOneMock(query)) }) }),
    find: (query: unknown) => ({ select: () => ({ lean: () => Promise.resolve(orgFindMock(query)) }) }),
  },
}));

import { excludeNonLiveOwners, loadLiveOwner, loadLivePublisher } from './loadLiveOwner';

beforeEach(() => {
  findByIdMock.mockReset();
  findMock.mockReset();
  distinctMock.mockReset();
  distinctScopeMock.mockReset().mockReturnValue([]);
  orgFindOneMock.mockReset();
  orgFindMock.mockReset().mockReturnValue([]);
});

describe('loadLiveOwner', () => {
  it('returns the name of a live owner', async () => {
    findByIdMock.mockReturnValue({ name: 'Ada', isBanned: false, moderation: { status: 'active' } });
    expect(await loadLiveOwner('u1')).toEqual({ name: 'Ada', referralCode: null, canRefer: false });
    expect(findByIdMock).toHaveBeenCalledWith('u1');
  });

  it("carries the owner's share-link code and whether they may be given one", async () => {
    findByIdMock.mockReturnValue({ name: 'Ada', referralCode: 'abcd2345', emailVerified: true });
    expect(await loadLiveOwner('u1')).toEqual({ name: 'Ada', referralCode: 'abcd2345', canRefer: true });
    findByIdMock.mockReturnValue({ name: 'Gh', emailVerified: false, authProviders: [{ strategy: 'github' }] });
    expect(await loadLiveOwner('u1')).toMatchObject({ referralCode: null, canRefer: true });
  });

  it('returns null when the owner no longer exists', async () => {
    findByIdMock.mockReturnValue(null);
    expect(await loadLiveOwner('gone')).toBeNull();
  });

  it('returns null for a banned or suspended owner', async () => {
    findByIdMock.mockReturnValue({ name: 'B', isBanned: true });
    expect(await loadLiveOwner('u1')).toBeNull();
    findByIdMock.mockReturnValue({ name: 'S', moderation: { status: 'suspended' } });
    expect(await loadLiveOwner('u1')).toBeNull();
  });

  it('keeps serving for an owner with only a pending dispute or pending suspension', async () => {
    findByIdMock.mockReturnValue({ name: 'D', disputePending: true, moderation: { status: 'suspend_pending' } });
    expect(await loadLiveOwner('u1')).toMatchObject({ name: 'D' });
  });

  it('fails closed by propagating a lookup error', async () => {
    findByIdMock.mockImplementation(() => {
      throw new Error('db down');
    });
    await expect(loadLiveOwner('u1')).rejects.toThrow('db down');
  });
});

describe('loadLivePublisher', () => {
  const ORG = '65000000000000000000000a';

  it('asks the owner for a personal page, even one published into an org', async () => {
    findByIdMock.mockReturnValue({ name: 'S', moderation: { status: 'suspended' } });
    expect(await loadLivePublisher({ ownerId: 'u1', scopeId: ORG, publishedAs: undefined })).toBeNull();
    expect(orgFindOneMock).not.toHaveBeenCalled();
  });

  it('asks only the organization for an official post, so the author can be gone', async () => {
    orgFindOneMock.mockReturnValue({ name: 'Acme' });
    expect(await loadLivePublisher({ ownerId: 'gone', scopeId: ORG, publishedAs: 'organization' })).toEqual({
      name: 'Acme',
      referralCode: null,
      canRefer: false,
    });
    expect(findByIdMock).not.toHaveBeenCalled();
    expect(orgFindOneMock).toHaveBeenCalledWith({
      _id: ORG,
      'officialPublishing.enabled': true,
      personal: { $ne: true },
    });
  });

  it('serves nothing when the org is off, gone, or the scope id is malformed', async () => {
    orgFindOneMock.mockReturnValue(null);
    expect(await loadLivePublisher({ ownerId: 'u1', scopeId: ORG, publishedAs: 'organization' })).toBeNull();
    expect(await loadLivePublisher({ ownerId: 'u1', scopeId: 'nope', publishedAs: 'organization' })).toBeNull();
    expect(orgFindOneMock).toHaveBeenCalledTimes(1);
  });
});

describe('excludeNonLiveOwners', () => {
  const LIVE = '650000000000000000000001';
  const SUSPENDED = '650000000000000000000002';
  const GONE = '650000000000000000000003';
  const FILTER = { deletedAt: null };
  const gate = (hiddenOwners: unknown[], hiddenScopes: string[] = []) => ({
    $or: [
      { publishedAs: { $ne: 'organization' }, ownerId: { $nin: hiddenOwners } },
      { publishedAs: 'organization', scopeId: { $nin: hiddenScopes } },
    ],
  });

  it('excludes owners the live-owner query does not return, the caller aside', async () => {
    distinctMock.mockReturnValue([LIVE, SUSPENDED, GONE]);
    findMock.mockReturnValue([{ _id: LIVE }]);

    expect(await excludeNonLiveOwners(FILTER, 'caller')).toEqual(gate([SUSPENDED, GONE]));
    expect(distinctMock).toHaveBeenCalledWith('ownerId', {
      $and: [FILTER, { ownerId: { $ne: 'caller' }, publishedAs: { $ne: 'organization' } }],
    });
    expect(findMock).toHaveBeenCalledWith({
      _id: { $in: [LIVE, SUSPENDED, GONE] },
      isBanned: { $ne: true },
      'moderation.status': { $ne: 'suspended' },
    });
  });

  it('checks every owner for a signed-out caller', async () => {
    distinctMock.mockReturnValue([LIVE, SUSPENDED]);
    findMock.mockReturnValue([{ _id: LIVE }]);

    expect(await excludeNonLiveOwners(FILTER, null)).toEqual(gate([SUSPENDED]));
    expect(distinctMock).toHaveBeenCalledWith('ownerId', {
      $and: [FILTER, { publishedAs: { $ne: 'organization' } }],
    });
  });

  it('hides official posts of an org that is off or gone, and keeps the live ones', async () => {
    const ON = '65000000000000000000000a';
    const OFF = '65000000000000000000000b';
    distinctMock.mockReturnValue([]);
    distinctScopeMock.mockReturnValue([ON, OFF, 'bad-scope']);
    orgFindMock.mockReturnValue([{ _id: ON }]);

    expect(await excludeNonLiveOwners(FILTER, 'caller')).toEqual(gate([], [OFF, 'bad-scope']));
    expect(distinctScopeMock).toHaveBeenCalledWith('scopeId', { $and: [FILTER, { publishedAs: 'organization' }] });
    expect(orgFindMock.mock.calls[0][0]._id).toEqual({ $in: [ON, OFF] });
  });

  it('returns null when every owner is live', async () => {
    distinctMock.mockReturnValue([LIVE]);
    findMock.mockReturnValue([{ _id: LIVE }]);
    expect(await excludeNonLiveOwners(FILTER, 'caller')).toBeNull();
  });

  it('skips the user lookup when no other owner has a row', async () => {
    distinctMock.mockReturnValue([]);
    expect(await excludeNonLiveOwners(FILTER, 'caller')).toBeNull();
    expect(findMock).not.toHaveBeenCalled();
  });

  it('excludes a malformed owner id without passing it to the user query', async () => {
    distinctMock.mockReturnValue([LIVE, 'not-an-id']);
    findMock.mockReturnValue([{ _id: LIVE }]);

    expect(await excludeNonLiveOwners(FILTER, 'caller')).toEqual(gate(['not-an-id']));
    expect(findMock.mock.calls[0][0]._id).toEqual({ $in: [LIVE] });
  });

  it('keeps a live owner whose stored id differs only in casing', async () => {
    distinctMock.mockReturnValue(['ABCDEF000000000000000001']);
    findMock.mockReturnValue([{ _id: 'abcdef000000000000000001' }]);
    expect(await excludeNonLiveOwners(FILTER, 'caller')).toBeNull();
  });
  it('compares BSON owners canonically but preserves their stored values in the exclusion', async () => {
    const live = new Types.ObjectId(LIVE);
    const suspended = new Types.ObjectId(SUSPENDED);
    distinctMock.mockReturnValue([live, suspended, null, 42]);
    findMock.mockReturnValue([{ _id: LIVE }]);

    const result = await excludeNonLiveOwners(FILTER, 'caller');
    expect(result).toEqual(gate([suspended, null, 42]));
    const [personal] = result?.$or as Array<{ ownerId: { $nin: unknown[] } }>;
    expect(personal.ownerId.$nin[0]).toBe(suspended);
    expect(findMock.mock.calls[0][0]._id).toEqual({ $in: [LIVE, SUSPENDED] });
  });

  it('keeps the caller own legacy casing or BSON ID without consulting its live state', async () => {
    const caller = 'abcdef000000000000000001';
    distinctMock.mockReturnValue([caller.toUpperCase(), new Types.ObjectId(caller)]);
    expect(await excludeNonLiveOwners(FILTER, caller)).toBeNull();
    expect(findMock).not.toHaveBeenCalled();
  });
});
