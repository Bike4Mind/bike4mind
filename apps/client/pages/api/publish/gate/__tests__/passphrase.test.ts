import { createHash } from 'node:crypto';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { createMocks } from 'node-mocks-http';

const { mocks } = vi.hoisted(() => ({
  mocks: {
    findOne: vi.fn(),
    select: vi.fn(),
    lean: vi.fn(),
    stamp: vi.fn(() => Promise.resolve()),
    parse: vi.fn(),
    loadLivePublisher: vi.fn(),
  },
}));

const { lockout } = vi.hoisted(() => ({
  lockout: {
    checkLock: vi.fn(),
    recordFailure: vi.fn(),
    clear: vi.fn(() => Promise.resolve()),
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
vi.mock('@server/middlewares/asyncHandler', () => ({ asyncHandler: (fn: unknown) => fn }));

// PublishedArtifact.findOne(...).select(...).lean() - capture the select string.
vi.mock('@bike4mind/database', () => ({
  PublishedArtifact: {
    findOne: (...a: unknown[]) => {
      mocks.findOne(...a);
      return {
        select: (s: string) => {
          mocks.select(s);
          return { lean: () => Promise.resolve(mocks.lean()) };
        },
      };
    },
  },
  gearStampRepository: { stamp: (...a: unknown[]) => mocks.stamp(...a) },
  shareTokenFilter: (token: string) => ({ __shareFilterFor: token }),
}));
vi.mock('@server/services/publish/parsePublishPath', () => ({
  segmentsFromViewerPathname: () => ['u', 'scope', 'slug'],
  parsePublishPath: (...a: unknown[]) =>
    mocks.parse(...a) ?? { kind: 'bundle', tier: 'user', scopeId: 'scope', slug: 'slug', assetPath: null },
}));
vi.mock('@bike4mind/server-utils/services/publish/publishGateToken', () => ({ setGateProofCookie: () => true }));
vi.mock('@server/services/publish/passphraseLockout', () => lockout);
vi.mock('@server/services/publish/loadLiveOwner', () => ({ loadLivePublisher: mocks.loadLivePublisher }));
vi.mock('bcryptjs', () => ({ default: { compare: () => Promise.resolve(true) } }));

import handler from '../passphrase';

const viewerIp = '203.0.113.10';
const viewerId = createHash('sha256').update(viewerIp).digest('hex');

const run = (body: unknown, ip = viewerIp) => {
  const { req, res } = createMocks({
    method: 'POST',
    body,
    headers: { 'cloudfront-viewer-address': `${ip}:12345`, 'x-forwarded-for': 'spoofed' },
  });
  (req as Record<string, unknown>).user = { id: 'u1' };
  return { res, promise: (handler as unknown as (req: unknown, res: unknown) => Promise<void>)(req, res) };
};

const gated = () =>
  mocks.lean.mockResolvedValue({
    publicId: 'pub1',
    ownerId: 'o1',
    accessGate: { kind: 'passphrase', passphraseHash: 'h' },
  });

beforeEach(() => {
  vi.restoreAllMocks(); // reset bcrypt.compare spy history between tests
  Object.values(mocks).forEach(m => (m as { mockReset?: () => void }).mockReset?.());
  mocks.stamp.mockResolvedValue(undefined);
  mocks.loadLivePublisher.mockResolvedValue({ name: 'Owner' });
  lockout.checkLock.mockReset().mockResolvedValue({ locked: false, retryAfterMs: 0 });
  lockout.recordFailure.mockReset().mockResolvedValue({ locked: false, retryAfterMs: 0 });
  lockout.clear.mockReset().mockResolvedValue(undefined);
});

describe('POST /api/publish/gate/passphrase - projection safety (regression: MongoDB path collision)', () => {
  it('never projects a parent path together with its child sub-path', async () => {
    gated();

    const { res, promise } = run({ path: '/p/u/scope/slug', passphrase: 'hunter2secret' });
    await promise;

    expect(res._getStatusCode()).toBe(204);
    const sel = mocks.select.mock.calls[0][0] as string;
    // A parent field AND a dotted child of it in the same projection is the exact
    // shape MongoDB rejects at runtime ("Path collision at accessGate.passphraseHash").
    const fields = sel.split(/\s+/).filter(Boolean);
    const bare = new Set(fields.map(f => f.replace(/^[+-]/, '')));
    for (const f of bare) {
      const parent = f.split('.')[0];
      if (f !== parent) {
        expect(bare.has(parent)).toBe(false); // parent must NOT also be projected
      }
    }
  });

  it('rejects a wrong passphrase with 403', async () => {
    const bcrypt = (await import('bcryptjs')).default as { compare: () => Promise<boolean> };
    vi.spyOn(bcrypt, 'compare').mockResolvedValueOnce(false);
    gated();

    const { res, promise } = run({ path: '/p/u/scope/slug', passphrase: 'wrongpassword' });
    await promise;
    expect(res._getStatusCode()).toBe(403);
  });

  it('names the offending field on a 400 so a wrong field name is diagnosable', async () => {
    const { res, promise } = run({ pathname: '/p/u/scope/slug', passphrase: 'hunter2secret' });
    await promise;

    expect(res._getStatusCode()).toBe(400);
    const body = res._getJSONData() as { error: string; details: { path: (string | number)[] }[] };
    expect(body.error).toBe('Invalid request');
    expect(body.details.map(d => d.path)).toEqual([['path']]);
    expect(mocks.findOne).not.toHaveBeenCalled();
  });

  it('never echoes the submitted passphrase in a 400', async () => {
    const secret = 'sup3r-secret-passphrase';
    const { res, promise } = run({ path: 1, passphrase: secret });
    await promise;

    expect(res._getStatusCode()).toBe(400);
    expect(res._getData()).not.toContain(secret);
  });

  it('never echoes an over-long passphrase when its own field fails validation', async () => {
    const secret = 'x'.repeat(129);
    const { res, promise } = run({ path: '/p/u/scope/slug', passphrase: secret });
    await promise;

    expect(res._getStatusCode()).toBe(400);
    const body = res._getJSONData() as { details: { path: (string | number)[] }[] };
    expect(body.details.map(d => d.path)).toEqual([['passphrase']]);
    expect(res._getData()).not.toContain(secret);
  });

  it('resolves a share link through the shared shareTokenFilter', async () => {
    mocks.parse.mockReturnValue({ kind: 'share', shareToken: 'tok123', assetPath: null });
    gated();

    const { res, promise } = run({ path: '/a/tok123', passphrase: 'hunter2secret' });
    await promise;

    expect(res._getStatusCode()).toBe(204);
    expect(mocks.findOne).toHaveBeenCalledWith({
      __shareFilterFor: 'tok123',
      deletedAt: null,
      ownerOnly: { $ne: true },
    });
  });
});

describe('POST /api/publish/gate/passphrase - expired share link', () => {
  // shareTokenFilter excludes revoked and expired entries (pinned against real Mongo in
  // PublishedArtifactModel.shareToken.test.ts), so an expired link resolves no row.
  it('404s before checking the passphrase', async () => {
    mocks.parse.mockReturnValue({ kind: 'share', shareToken: 'tok123', assetPath: null });
    mocks.lean.mockResolvedValue(null);

    const { res, promise } = run({ path: '/a/tok123', passphrase: 'hunter2secret' });
    await promise;

    expect(mocks.findOne).toHaveBeenCalledWith({
      __shareFilterFor: 'tok123',
      deletedAt: null,
      ownerOnly: { $ne: true },
    });
    expect(res._getStatusCode()).toBe(404);
  });
});

describe('POST /api/publish/gate/passphrase - owner check', () => {
  it('404s like the serve route when the owner account is gone, banned or suspended', async () => {
    gated();
    mocks.loadLivePublisher.mockResolvedValue(null);

    const { res, promise } = run({ path: '/p/u/scope/slug', passphrase: 'hunter2secret' });
    await promise;

    expect(res._getStatusCode()).toBe(404);
    expect(mocks.loadLivePublisher).toHaveBeenCalledWith(expect.objectContaining({ ownerId: 'o1' }));
    expect(lockout.checkLock).not.toHaveBeenCalled();
  });
});

describe('POST /api/publish/gate/passphrase - per-artifact lockout', () => {
  it('returns 423 with Retry-After when the gate is already locked, before checking bcrypt', async () => {
    const bcrypt = (await import('bcryptjs')).default as { compare: () => Promise<boolean> };
    const compareSpy = vi.spyOn(bcrypt, 'compare');
    lockout.checkLock.mockResolvedValue({ locked: true, retryAfterMs: 90_000 });
    gated();

    const { res, promise } = run({ path: '/p/u/scope/slug', passphrase: 'anything123' });
    await promise;

    expect(res._getStatusCode()).toBe(423);
    expect(res.getHeader('Retry-After')).toBe(90);
    expect(compareSpy).not.toHaveBeenCalled();
    expect(lockout.recordFailure).not.toHaveBeenCalled();
  });

  it('returns 423 when a wrong attempt trips the lock', async () => {
    const bcrypt = (await import('bcryptjs')).default as { compare: () => Promise<boolean> };
    vi.spyOn(bcrypt, 'compare').mockResolvedValueOnce(false);
    lockout.recordFailure.mockResolvedValue({ locked: true, retryAfterMs: 120_000 });
    gated();

    const { res, promise } = run({ path: '/p/u/scope/slug', passphrase: 'wrongpassword' });
    await promise;

    expect(res._getStatusCode()).toBe(423);
    expect(res.getHeader('Retry-After')).toBe(120);
    expect(lockout.recordFailure).toHaveBeenCalledWith('pub1', viewerId);
  });

  it('records a failure but stays 403 while under the cap', async () => {
    const bcrypt = (await import('bcryptjs')).default as { compare: () => Promise<boolean> };
    vi.spyOn(bcrypt, 'compare').mockResolvedValueOnce(false);
    lockout.recordFailure.mockResolvedValue({ locked: false, retryAfterMs: 0 });
    gated();

    const { res, promise } = run({ path: '/p/u/scope/slug', passphrase: 'wrongpassword' });
    await promise;

    expect(res._getStatusCode()).toBe(403);
    expect(lockout.recordFailure).toHaveBeenCalledWith('pub1', viewerId);
  });

  it('clears the lock on a correct passphrase', async () => {
    gated();

    const { res, promise } = run({ path: '/p/u/scope/slug', passphrase: 'hunter2secret' });
    await promise;

    expect(res._getStatusCode()).toBe(204);
    expect(lockout.clear).toHaveBeenCalledWith('pub1', viewerId);
    expect(lockout.recordFailure).not.toHaveBeenCalled();
  });
});

it('keys every lock operation by the trusted viewer IP, ignoring spoofed forwarding headers', async () => {
  gated();
  const first = run({ path: '/p/u/scope/slug', passphrase: 'correct' });
  await first.promise;
  expect(lockout.checkLock).toHaveBeenLastCalledWith('pub1', viewerId);
  expect(lockout.clear).toHaveBeenLastCalledWith('pub1', viewerId);
  const secondIp = '203.0.113.20';
  const second = run({ path: '/p/u/scope/slug', passphrase: 'correct' }, secondIp);
  await second.promise;
  const secondId = createHash('sha256').update(secondIp).digest('hex');
  expect(lockout.checkLock).toHaveBeenLastCalledWith('pub1', secondId);
  expect(lockout.clear).toHaveBeenLastCalledWith('pub1', secondId);
});
