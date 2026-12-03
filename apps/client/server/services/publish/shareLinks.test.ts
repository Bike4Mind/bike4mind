import { beforeEach, describe, expect, it, vi } from 'vitest';

const mockLoad = vi.fn();
const mockCurrent = vi.fn();
const mockFindOneAndUpdate = vi.fn();
const mockUpdateOne = vi.fn();
const mockRefund = vi.fn(async () => undefined);
const mockConsume = vi.fn(async (_actor: unknown) => ({ refund: mockRefund }));
const mockPolicy = vi.fn(async (_context: unknown) => undefined);

vi.mock('@bike4mind/database', () => ({
  liveShareTokenMatch: () => ({ revokedAt: null }),
  PublishedArtifact: {
    findOne: () => ({
      select: () => ({ lean: () => Promise.resolve(mockCurrent()) }),
      lean: () => Promise.resolve(mockLoad()),
    }),
    findOneAndUpdate: () => ({ lean: () => Promise.resolve(mockFindOneAndUpdate()) }),
    updateOne: (...a: unknown[]) => Promise.resolve(mockUpdateOne(...a)),
  },
  liveShareTokens: (artifact: { shareTokens?: { token?: string; revokedAt?: Date | null }[] }) =>
    (artifact.shareTokens ?? []).filter(entry => !!entry.token && !entry.revokedAt),
}));
vi.mock('@server/services/publish', () => ({ generateShareToken: () => 'TESTTOKEN' }));
vi.mock('./publishRateLimit', () => ({ consumePublishAction: (actor: unknown) => mockConsume(actor) }));
vi.mock('./organizationPolicy', () => ({ assertPublicationPublicLink: (context: unknown) => mockPolicy(context) }));

import {
  absoluteShareLinkUrl,
  createShareLink,
  listShareLinks,
  revokeShareLink,
  type ShareLinkView,
} from './shareLinks';
import { PublishServiceError } from './publishServiceError';

const owner = { id: 'owner1' };
const logger = { info: vi.fn() };
const base = { user: owner, logger, publicId: 'pub1' };
const entry = (id: string, token: string) => ({ _id: id, token, revokedAt: null, viewCount: 2 });
const artifact = (shareTokens: unknown[] = [], extra: Record<string, unknown> = {}) => ({
  publicId: 'pub1',
  ownerId: 'owner1',
  shareTokens,
  ...extra,
});

async function refusal(promise: Promise<unknown>): Promise<PublishServiceError> {
  const error = await promise.then(
    () => undefined,
    (e: unknown) => e
  );
  expect(error).toBeInstanceOf(PublishServiceError);
  return error as PublishServiceError;
}

beforeEach(() => {
  vi.clearAllMocks();
  mockLoad.mockResolvedValue(artifact());
});

describe('share link ownership', () => {
  it('maps missing, unknown and foreign artifacts to 400, 404 and 403', async () => {
    expect((await refusal(listShareLinks({ ...base, publicId: '' }))).statusCode).toBe(400);
    mockLoad.mockResolvedValue(null);
    expect((await refusal(listShareLinks(base))).statusCode).toBe(404);
    mockLoad.mockResolvedValue(artifact([], { ownerId: 'someone-else' }));
    expect((await refusal(listShareLinks(base))).statusCode).toBe(403);
    await expect(listShareLinks({ ...base, user: { id: 'admin', isAdmin: true } })).resolves.toEqual([]);
  });
});

describe('listShareLinks', () => {
  it('returns full tokens for the live links only', async () => {
    mockLoad.mockResolvedValue(artifact([entry('a', 'T1'), { ...entry('b', 'T2'), revokedAt: new Date() }]));
    const links: ShareLinkView[] = await listShareLinks(base);
    expect(links).toEqual([expect.objectContaining({ id: 'a', shareToken: 'T1', shareUrl: '/a/T1', viewCount: 2 })]);
  });
});

describe('createShareLink', () => {
  it('returns the newest live link without writing', async () => {
    mockLoad.mockResolvedValue(artifact([entry('a', 'T1'), entry('b', 'T2')]));
    const created = await createShareLink(base);
    expect(created).toMatchObject({ id: 'b', shareToken: 'T2', shareUrl: '/a/T2', expiresAt: null });
    expect(mockFindOneAndUpdate).not.toHaveBeenCalled();
  });

  it('mints a link and reports its expiry', async () => {
    const expiresAt = new Date(Date.now() + 2 * 24 * 3600 * 1000).toISOString();
    mockFindOneAndUpdate.mockResolvedValue(artifact([entry('x', 'TESTTOKEN')]));
    const created = await createShareLink({ ...base, expiresAt });
    expect(created).toMatchObject({ shareToken: 'TESTTOKEN', shareUrl: '/a/TESTTOKEN' });
    expect(created.expiresAt?.toISOString()).toBe(expiresAt);
    expect(created.shareLinks).toHaveLength(1);
    expect(mockConsume).toHaveBeenCalledWith(base.user);
    expect(mockRefund).not.toHaveBeenCalled();
  });

  it.each([
    ['user-bound', { tier: 'user', scopeId: 'owner1' }],
    ['tier-bound', { tier: 'project', scopeId: 'project1' }],
    ['source-bound', { tier: 'user', scopeId: 'owner1', source: { sessionId: 'session1' } }],
  ])('checks a %s page against the owner and the credential on a key mint', async (_, binding) => {
    mockLoad.mockResolvedValue(artifact([], binding));
    mockFindOneAndUpdate.mockResolvedValue(artifact([entry('a', 'TESTTOKEN')]));
    const credential = { billingOrganizationId: 'key-org' };
    await createShareLink({ ...base, credential });
    expect(mockPolicy).toHaveBeenCalledWith({
      tier: binding.tier,
      scopeId: binding.scopeId,
      source: (binding as { source?: unknown }).source,
      ownerId: 'owner1',
      credential,
    });
  });

  it('mints nothing when the policy refuses', async () => {
    mockPolicy.mockRejectedValueOnce(new Error('blocked'));
    await expect(createShareLink({ ...base, credential: { billingOrganizationId: null } })).rejects.toThrow('blocked');
    expect(mockConsume).not.toHaveBeenCalled();
    expect(mockFindOneAndUpdate).not.toHaveBeenCalled();
  });

  it('hands the allowance back when the write throws', async () => {
    mockFindOneAndUpdate.mockRejectedValue(new Error('db down'));
    await expect(createShareLink(base)).rejects.toThrow('db down');
    expect(mockRefund).toHaveBeenCalledOnce();
  });

  it('rejects a bad expiry and conflicting modes with their codes', async () => {
    expect((await refusal(createShareLink({ ...base, expiresAt: 'tomorrow' }))).errorCode).toBe(
      'INVALID_SHARE_LINK_EXPIRY'
    );
    const conflict = await refusal(createShareLink({ ...base, regenerate: true, additional: true }));
    expect(conflict).toMatchObject({ statusCode: 400, errorCode: 'CONFLICTING_MINT_MODE' });
  });

  it('parses a raw body only after the owner check', async () => {
    mockLoad.mockResolvedValue(artifact([], { ownerId: 'someone-else' }));
    expect((await refusal(createShareLink({ ...base, body: { regenerate: 'yes' } }))).statusCode).toBe(403);
  });

  it('refuses an additional link at the live cap', async () => {
    mockLoad.mockResolvedValue(artifact(Array.from({ length: 20 }, (_, i) => entry(`e${i}`, `T${i}`))));
    expect(await refusal(createShareLink({ ...base, additional: true }))).toMatchObject({
      statusCode: 400,
      errorCode: 'SHARE_LINK_LIMIT',
    });
  });

  it('raises SHARE_LINK_RACED when an additional mint loses the write race', async () => {
    mockFindOneAndUpdate.mockResolvedValue(null);
    mockCurrent.mockResolvedValue(artifact([entry('a', 'T1')]));
    expect(await refusal(createShareLink({ ...base, additional: true }))).toMatchObject({
      statusCode: 409,
      errorCode: 'SHARE_LINK_RACED',
    });
  });

  it('raises SHARE_LINK_RACED when a plain mint loses and the link is gone again', async () => {
    mockFindOneAndUpdate.mockResolvedValue(null);
    mockCurrent.mockResolvedValue(artifact());
    expect((await refusal(createShareLink(base))).errorCode).toBe('SHARE_LINK_RACED');
  });
});

describe('revokeShareLink', () => {
  it('revokes everything without an id', async () => {
    mockLoad.mockResolvedValue(artifact([entry('a', 'T1'), entry('b', 'T2')]));
    await expect(revokeShareLink(base)).resolves.toEqual({ revoked: true, remaining: 0 });
    expect(mockUpdateOne).toHaveBeenCalledTimes(1);
  });

  it('rejects an invalid or unknown id', async () => {
    expect((await refusal(revokeShareLink({ ...base, id: 'nope' }))).statusCode).toBe(400);
    const unknown = await refusal(revokeShareLink({ ...base, id: '507f1f77bcf86cd799439011' }));
    expect(unknown.statusCode).toBe(404);
  });

  it('never revokes all for a blank id', async () => {
    mockLoad.mockResolvedValue(artifact([entry('a', 'T1'), entry('b', 'T2')]));
    for (const id of ['', ' ', '\t']) {
      expect((await refusal(revokeShareLink({ ...base, id }))).statusCode).toBe(400);
    }
    expect(mockUpdateOne).not.toHaveBeenCalled();
  });

  it('refuses to revoke the last link behind a gate', async () => {
    mockLoad.mockResolvedValue(
      artifact([entry('a', 'T1')], { accessGate: { kind: 'passphrase' }, visibility: 'link' })
    );
    expect(await refusal(revokeShareLink(base))).toMatchObject({
      statusCode: 400,
      errorCode: 'REVOKE_WOULD_ORPHAN_GATE',
    });
    expect(mockUpdateOne).not.toHaveBeenCalled();
  });
});

describe('absoluteShareLinkUrl', () => {
  it('joins the app origin without a doubled slash', () => {
    vi.stubEnv('APP_URL', 'https://app.example.test/');
    expect(absoluteShareLinkUrl('/a/T1')).toBe('https://app.example.test/a/T1');
    vi.unstubAllEnvs();
  });
});
