import { describe, it, expect, vi, beforeEach } from 'vitest';
import { createMocks } from 'node-mocks-http';

const { mocks } = vi.hoisted(() => ({
  mocks: {
    findOne: vi.fn(),
    lean: vi.fn(),
    checkVisibility: vi.fn(),
    checkShareGrant: vi.fn(),
    hasGateProof: vi.fn(() => false),
    record: vi.fn(() => Promise.resolve()),
    recordView: vi.fn(() => Promise.resolve()),
  },
}));

vi.mock('@server/middlewares/baseApi', () => ({
  baseApi: () => {
    const h: Record<string, (req: unknown, res: unknown) => unknown> = {};
    const chain = Object.assign(
      (req: unknown, res: unknown) => h[(req as { method?: string }).method ?? 'GET']?.(req, res),
      {
        use: () => chain,
        post: (...fns: ((req: unknown, res: unknown) => unknown)[]) => ((h.POST = fns[fns.length - 1]), chain),
      }
    );
    return chain;
  },
}));
vi.mock('@bike4mind/server-utils/middlewares/rateLimit', () => ({
  rateLimit: () => (_r: unknown, _s: unknown, n: () => void) => n(),
}));
vi.mock('@server/middlewares/optionalJwtAuth', () => ({
  optionalJwtAuth: () => (_r: unknown, _s: unknown, n: () => void) => n(),
}));
vi.mock('@bike4mind/database/models/content/PublishedArtifactModel', () => ({
  PublishedArtifact: {
    findOne: (...a: unknown[]) => {
      mocks.findOne(...a);
      return { select: () => ({ lean: () => Promise.resolve(mocks.lean()) }) };
    },
  },
  shareTokenFilter: (token: string) => ({ __shareFilterFor: token }),
}));
vi.mock('@server/services/publish/checkVisibility', () => ({
  checkVisibility: (...a: unknown[]) => mocks.checkVisibility(...a),
}));
vi.mock('@server/services/publish/checkShareGrant', () => ({
  checkShareGrant: (...a: unknown[]) => mocks.checkShareGrant(...a),
}));
vi.mock('@bike4mind/server-utils/services/publish/publishGateToken', () => ({
  requestHasGateProof: (...a: unknown[]) => mocks.hasGateProof(...a),
}));
vi.mock('@server/services/publish/recordArtifactEvent', () => ({
  recordArtifactEvent: (...a: unknown[]) => mocks.record(...a),
  recordPageView: (...a: unknown[]) => mocks.recordView(...a),
}));

import handler from '../event';

type Principal = { id: string; mfaPending?: boolean; oauthGrant?: { scopes: string[]; clientId: string } } | undefined;

const BROWSER_UA = 'Mozilla/5.0 (Macintosh) Safari/605.1';

const run = async (body: unknown, opts: { user?: Principal; userAgent?: string } = {}) => {
  const { req, res } = createMocks({
    method: 'POST',
    body,
    headers: { 'user-agent': opts.userAgent ?? BROWSER_UA },
  });
  if (opts.user) (req as Record<string, unknown>).user = opts.user;
  await (handler as unknown as (req: unknown, res: unknown) => Promise<void>)(req, res);
  return res;
};

const published = (over: Record<string, unknown> = {}) =>
  mocks.lean.mockReturnValue({
    publicId: 'pub1',
    ownerId: 'owner1',
    tier: 'user',
    scopeId: 'scope',
    visibility: 'public',
    accessGate: null,
    ...over,
  });

const PATH = '/p/u/scope/slug';

beforeEach(() => {
  Object.values(mocks).forEach(m => m.mockReset());
  mocks.hasGateProof.mockReturnValue(false);
  mocks.checkVisibility.mockResolvedValue({ ok: true });
  mocks.checkShareGrant.mockResolvedValue({ ok: true });
  mocks.record.mockResolvedValue(undefined);
  mocks.recordView.mockResolvedValue(undefined);
  published();
});

describe('POST /api/publish/event', () => {
  it('counts an anonymous image save', async () => {
    const res = await run({ path: PATH, name: 'save_image' });
    expect(res._getStatusCode()).toBe(204);
    expect(mocks.findOne).toHaveBeenCalledWith({ tier: 'user', scopeId: 'scope', slug: 'slug', deletedAt: null });
    expect(mocks.record).toHaveBeenCalledWith('pub1', 'save_image', null);
  });

  it('records a search under its normalized term', async () => {
    const res = await run({ path: PATH, name: 'search', term: '  Oakland,   CA ' });
    expect(res._getStatusCode()).toBe(204);
    expect(mocks.record).toHaveBeenCalledWith('pub1', 'search', 'oakland, ca');
  });

  it.each([
    ['an unknown event name', { path: PATH, name: 'click' }],
    ['a search with no term', { path: PATH, name: 'search' }],
    ['a search with a blank term', { path: PATH, name: 'search', term: '   ' }],
    ['a search term with control characters', { path: PATH, name: 'search', term: 'a\u0007b' }],
    ['a missing path', { name: 'save_image' }],
  ])('rejects %s without counting', async (_label, body) => {
    const res = await run(body);
    expect(res._getStatusCode()).toBe(400);
    expect(mocks.record).not.toHaveBeenCalled();
  });

  it('404s an unknown page', async () => {
    mocks.lean.mockReturnValue(null);
    const res = await run({ path: PATH, name: 'save_image' });
    expect(res._getStatusCode()).toBe(404);
    expect(mocks.record).not.toHaveBeenCalled();
  });

  it('404s an unparseable path before any lookup', async () => {
    const res = await run({ path: '/nope/x', name: 'save_image' });
    expect(res._getStatusCode()).toBe(404);
    expect(mocks.findOne).not.toHaveBeenCalled();
  });

  it('404s a viewer the page would not admit', async () => {
    mocks.checkVisibility.mockResolvedValue({ ok: false, status: 403, error: 'Forbidden' });
    const res = await run({ path: PATH, name: 'save_image' });
    expect(res._getStatusCode()).toBe(404);
    expect(mocks.record).not.toHaveBeenCalled();
  });

  it('admits a share link through its grant check', async () => {
    const res = await run({ path: '/a/tok123', name: 'save_image' });
    expect(res._getStatusCode()).toBe(204);
    expect(mocks.findOne).toHaveBeenCalledWith({ __shareFilterFor: 'tok123', deletedAt: null });
    expect(mocks.checkShareGrant).toHaveBeenCalled();
    expect(mocks.record).toHaveBeenCalled();
  });

  it('passes a passphrase proof through to admission', async () => {
    published({ accessGate: { kind: 'passphrase' } });
    mocks.hasGateProof.mockReturnValue(true);
    await run({ path: PATH, name: 'save_image' });
    expect(mocks.checkVisibility).toHaveBeenCalledWith(expect.anything(), undefined, { passphraseVerified: true });
  });

  it('does not count the signed-in owner, but still answers 204', async () => {
    const res = await run({ path: PATH, name: 'save_image' }, { user: { id: 'owner1' } });
    expect(res._getStatusCode()).toBe(204);
    expect(mocks.record).not.toHaveBeenCalled();
  });

  it('does not count a crawler, but still answers 204', async () => {
    const res = await run({ path: PATH, name: 'save_image' }, { userAgent: 'Slackbot-LinkExpanding 1.0' });
    expect(res._getStatusCode()).toBe(204);
    expect(mocks.record).not.toHaveBeenCalled();
  });

  it('counts a signed-in non-owner', async () => {
    const res = await run({ path: PATH, name: 'save_image' }, { user: { id: 'friend' } });
    expect(res._getStatusCode()).toBe(204);
    expect(mocks.record).toHaveBeenCalled();
  });

  it('treats an MFA-pending or OAuth-granted principal as anonymous', async () => {
    await run({ path: PATH, name: 'save_image' }, { user: { id: 'owner1', mfaPending: true } });
    expect(mocks.checkVisibility).toHaveBeenLastCalledWith(expect.anything(), undefined, expect.anything());
    expect(mocks.record).toHaveBeenCalledTimes(1);
  });

  describe('the page view the widget reports', () => {
    it('counts an anonymous view as a view and nothing else', async () => {
      const res = await run({ path: PATH, name: 'view' });
      expect(res._getStatusCode()).toBe(204);
      expect(mocks.recordView).toHaveBeenCalledWith('pub1');
      expect(mocks.record).not.toHaveBeenCalled();
    });

    it('counts a signed-in non-owner', async () => {
      await run({ path: PATH, name: 'view' }, { user: { id: 'friend' } });
      expect(mocks.recordView).toHaveBeenCalledTimes(1);
    });

    it('skips the signed-in owner', async () => {
      const res = await run({ path: PATH, name: 'view' }, { user: { id: 'owner1' } });
      expect(res._getStatusCode()).toBe(204);
      expect(mocks.recordView).not.toHaveBeenCalled();
    });

    it('skips a crawler', async () => {
      const res = await run({ path: PATH, name: 'view' }, { userAgent: 'Slackbot-LinkExpanding 1.0' });
      expect(res._getStatusCode()).toBe(204);
      expect(mocks.recordView).not.toHaveBeenCalled();
    });

    it('404s a viewer the page would not admit', async () => {
      mocks.checkVisibility.mockResolvedValue({ ok: false, status: 403, error: 'Forbidden' });
      const res = await run({ path: PATH, name: 'view' });
      expect(res._getStatusCode()).toBe(404);
      expect(mocks.recordView).not.toHaveBeenCalled();
    });
  });
});
