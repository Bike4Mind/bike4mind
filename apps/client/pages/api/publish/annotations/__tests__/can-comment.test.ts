import { describe, it, expect, vi, beforeEach } from 'vitest';

/**
 * GET /api/publish/annotations/[publicId]/can-comment - must answer the same plain 404 as the
 * serve route and the list when the artifact's owner is deleted, banned or suspended, so it
 * cannot confirm such a page exists or leak its comment policy.
 */

const mocks = vi.hoisted(() => ({
  artifactLean: vi.fn(),
  select: vi.fn(),
  checkVisibility: vi.fn(),
  loadLivePublisher: vi.fn(),
  annotationLean: vi.fn(),
  user: vi.fn(),
  find: vi.fn(),
}));

vi.mock('@server/middlewares/baseApi', () => ({
  baseApi: () => {
    const chain: Record<string, unknown> = {};
    Object.assign(chain, { use: () => chain, get: (fn: object) => fn });
    return chain;
  },
}));
vi.mock('@server/middlewares/optionalAuth', () => ({ optionalAuth: () => {} }));
vi.mock('@bike4mind/database', () => ({
  PublishedArtifact: {
    findOne: () => ({ select: (fields: string) => (mocks.select(fields), { lean: mocks.artifactLean }) }),
  },
  Annotation: { find: mocks.find },
}));
vi.mock('@server/services/publish', () => ({
  checkVisibility: mocks.checkVisibility,
  canAnnotate: () => false,
  toPublishUser: mocks.user,
  requestHasGateProof: () => false,
  loadLivePublisher: mocks.loadLivePublisher,
}));

import handler from '../[publicId]/can-comment';

type Res = {
  statusCode: number;
  body: unknown;
  setHeader: (k: string, v: string) => void;
  status: (c: number) => Res;
  json: (o: unknown) => Res;
};

function makeRes(): Res {
  const res = { statusCode: 0, body: undefined } as unknown as Res;
  res.setHeader = () => {};
  res.status = c => {
    res.statusCode = c;
    return res;
  };
  res.json = o => {
    res.body = o;
    return res;
  };
  return res;
}

const run = (): Promise<Res> => {
  const res = makeRes();
  const req = { query: { publicId: 'pub1' }, user: undefined, headers: {}, cookies: {} };
  return (handler as unknown as (q: unknown, s: unknown) => Promise<void>)(req, res).then(() => res);
};

describe('GET can-comment - owner check', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.checkVisibility.mockResolvedValue({ ok: true });
    mocks.artifactLean.mockResolvedValue({
      publicId: 'pub1',
      visibility: 'public',
      ownerId: 'o1',
      scopeId: 's1',
      commentPolicy: 'open',
      accessGate: null,
    });
    mocks.user.mockReturnValue(undefined);
    mocks.annotationLean.mockResolvedValue([]);
    mocks.find.mockReturnValue({ select: () => ({ lean: mocks.annotationLean }) });
  });

  it('answers for a live owner', async () => {
    mocks.loadLivePublisher.mockResolvedValue({ name: 'Owner' });

    const res = await run();

    expect(res.statusCode).toBe(200);
    expect(res.body).toEqual({ commentPolicy: 'open', canComment: false, mineIds: [] });
    expect(mocks.annotationLean).not.toHaveBeenCalled();
  });

  it("returns only the current viewer's annotation IDs without exposing author IDs", async () => {
    mocks.loadLivePublisher.mockResolvedValue({ name: 'Owner' });
    mocks.user.mockReturnValue({ id: 'u1' });
    mocks.annotationLean.mockResolvedValue([{ _id: 'a1' }]);

    const res = await run();

    expect(res.body).toEqual({ commentPolicy: 'open', canComment: false, mineIds: ['a1'] });
    expect(res.statusCode).toBe(200);
    expect(mocks.find).toHaveBeenCalledWith({ publicId: 'pub1', authorId: 'u1', deletedAt: null });
  });

  it('404s when the owner account is gone, banned or suspended', async () => {
    mocks.loadLivePublisher.mockResolvedValue(null);

    const res = await run();

    expect(res.statusCode).toBe(404);
    expect(mocks.loadLivePublisher).toHaveBeenCalledWith(expect.objectContaining({ ownerId: 'o1' }));
    expect(res.body).toEqual({ error: 'Not found' });
  });

  it('checks the owner-only marker of the page and returns a refusal', async () => {
    mocks.loadLivePublisher.mockResolvedValue({ name: 'Owner' });
    mocks.artifactLean.mockResolvedValue({ publicId: 'pub1', ownerOnly: true, commentPolicy: 'open' });
    mocks.checkVisibility.mockResolvedValue({ ok: false, status: 401, error: 'Authentication required' });

    const res = await run();

    expect(mocks.select.mock.calls[0][0].split(' ')).toContain('ownerOnly');
    expect(mocks.checkVisibility).toHaveBeenCalledWith(
      expect.objectContaining({ ownerOnly: true }),
      undefined,
      expect.anything()
    );
    expect(res.statusCode).toBe(401);
    expect(res.body).toEqual({ error: 'Authentication required' });
  });
});
