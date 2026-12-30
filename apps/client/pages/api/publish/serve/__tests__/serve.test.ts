import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createMocks } from 'node-mocks-http';
import { JSDOM } from 'jsdom';
import { ANNOTATION_ANCHOR_TEXT_MAX } from '@bike4mind/common';
import { ANY_URL_CONNECTION_ALLOWLIST } from '@server/artifacts/connectionAllowlist';
import { VIEWER_SANDBOX } from '@bike4mind/server-utils/services/publish/viewerSecurity';

const {
  mockArtifactFindOne,
  mockProjectFindOne,
  mockDownload,
  mockUpdateOne,
  mockRecordView,
  mockUserFindById,
  mockUserExists,
  mockUserFind,
  mockStarterCredits,
  mockGetSignedUrl,
  mockBrowserSigningOrigin,
  mockQualifies,
  signing,
} = vi.hoisted(() => ({
  mockArtifactFindOne: vi.fn(),
  mockProjectFindOne: vi.fn(),
  mockDownload: vi.fn(),
  mockUpdateOne: vi.fn(() => Promise.resolve()),
  mockRecordView: vi.fn(() => Promise.resolve()),
  // Domain access gates look the viewer's verified email up through User (checkVisibility).
  mockUserFindById: vi.fn(),
  mockUserExists: vi.fn().mockResolvedValue(null),
  mockUserFind: vi.fn(),
  mockStarterCredits: vi.fn(() => Promise.resolve(0)),
  mockGetSignedUrl: vi.fn(),
  mockBrowserSigningOrigin: vi.fn(),
  mockQualifies: vi.fn(() => Promise.resolve(true)),
  // Signing is off unless a suite turns it on, so the buffered path stays the default here.
  signing: { enabled: false },
}));

// baseApi mock: callable chain routed by req.method; .use() no-op; last fn per verb is handler.
vi.mock('@server/middlewares/baseApi', () => ({
  baseApi: () => {
    const h: Record<string, (req: unknown, res: unknown) => unknown> = {};
    const chain = Object.assign(
      (req: unknown, res: unknown) => h[(req as { method?: string }).method ?? 'GET']?.(req, res),
      {
        use: () => chain,
        get: (...fns: ((req: unknown, res: unknown) => unknown)[]) => ((h.GET = fns[fns.length - 1]), chain),
      }
    );
    return chain;
  },
}));

// Optional-auth shims: pass through (anonymous). Tests set req.user directly when needed.
vi.mock('@server/middlewares/apiKeyAuth', () => ({
  apiKeyAuth: () => (_req: unknown, _res: unknown, next: () => void) => next(),
}));
vi.mock('@server/middlewares/optionalJwtAuth', () => ({
  optionalJwtAuth: () => (_req: unknown, _res: unknown, next: () => void) => next(),
}));
// Rate limiter: pass-through so share-branch requests proceed. rateLimit itself is unit-tested.
vi.mock('@bike4mind/server-utils/middlewares/rateLimit', () => ({
  rateLimit: () => (_req: unknown, _res: unknown, next: () => void) => next(),
}));

vi.mock('@server/utils/starterCredits', () => ({
  getOpenSignupStarterCredits: () => mockStarterCredits(),
}));

vi.mock('@server/services/gears/socialParty', () => ({
  hasQualifyingSocialParty: (...a: unknown[]) => mockQualifies(...a),
}));

vi.mock('@bike4mind/server-utils/utils/storage/index', () => ({
  getPublishedArtifactsStorage: () => ({
    download: mockDownload,
    ...(signing.enabled ? { getSignedUrl: mockGetSignedUrl, browserSigningOrigin: mockBrowserSigningOrigin } : {}),
  }),
}));

// The share-token helpers are stubbed rather than re-exported from the real module (importing it
// for real drags in the whole model graph and breaks unrelated suites). shareTokenFilter returns a
// SENTINEL, so the tests below assert the route delegates to it instead of hand-rolling a filter;
// the filter's actual semantics are owned by PublishedArtifactModel.shareToken.test.ts, against
// real Mongo. liveShareTokens mirrors the real fold (legacy scalar first, revoked entries out).
vi.mock('@bike4mind/database', () => ({
  shareTokenFilter: (token: string) => ({ __shareFilterFor: token }),
  liveShareTokens: (a: {
    shareToken?: string | null;
    shareTokens?: { token?: string; revokedAt?: Date | null; expiresAt?: Date | null }[];
  }) => {
    const live = (a.shareTokens ?? []).filter(
      e => !!e?.token && !e.revokedAt && (!e.expiresAt || e.expiresAt > new Date())
    );
    const legacy = a.shareToken;
    return legacy && !live.some(e => e.token === legacy) ? [{ token: legacy, revokedAt: null }, ...live] : live;
  },
  PublishedArtifact: {
    findOne: (...a: unknown[]) => ({ lean: () => Promise.resolve(mockArtifactFindOne(...a)) }),
    updateOne: (...a: unknown[]) => mockUpdateOne(...a),
  },
  Project: {
    findOne: (...a: unknown[]) => ({ select: () => ({ lean: () => Promise.resolve(mockProjectFindOne(...a)) }) }),
  },
  User: {
    findById: (...a: unknown[]) => ({ select: () => ({ lean: () => Promise.resolve(mockUserFindById(...a)) }) }),
  },
}));
vi.mock('@bike4mind/database/models/content/recordPublishedArtifactView', () => ({
  recordPublishedArtifactView: (...a: unknown[]) => mockRecordView(...a),
}));
vi.mock('@bike4mind/database/models/content/PublishedArtifactViewAuditModel', () => ({
  publishedArtifactViewAuditRepository: { createLog: vi.fn() },
}));
vi.mock('@bike4mind/database/models/auth/UserModel', () => ({
  User: {
    findById: (...a: unknown[]) => ({ select: () => ({ lean: () => Promise.resolve(mockUserFindById(...a)) }) }),
    exists: (...a: unknown[]) => mockUserExists(...a),
    find: (...a: unknown[]) => ({ lean: () => mockUserFind(...a) }),
  },
}));

const former = vi.hoisted(() => ({ find: vi.fn() }));
vi.mock('@server/services/publish/formerAddress', async importOriginal => ({
  ...(await importOriginal<typeof import('@server/services/publish/formerAddress')>()),
  findPostByFormerAddress: former.find,
}));

const mockOrgFindOne = vi.hoisted(() => vi.fn());
vi.mock('@bike4mind/database/models/infra/admin/OrganizationModel', () => ({
  Organization: { findOne: (...a: unknown[]) => ({ select: () => ({ lean: async () => mockOrgFindOne(...a) }) }) },
}));

const officialPage = vi.hoisted(() => ({ byline: null as OfficialByline | null, load: vi.fn() }));
vi.mock('@server/services/publish/officialByline', async importOriginal => ({
  ...(await importOriginal<typeof import('@server/services/publish/officialByline')>()),
  loadOfficialByline: (artifact: unknown) => {
    officialPage.load(artifact);
    return Promise.resolve(officialPage.byline);
  },
}));

import type { OfficialByline } from '@server/services/publish/officialByline';
import handler from '../[...path]';

// SERVER_DOMAIN is set in the test env, so Approach B is ON: an app-host bundle
// request returns a WRAPPER embedding a cross-origin iframe to {publicId}.usercontent.app.<domain>;
// the bundle CONTENT is served in isolated mode (`uc`), reached via the /uc rewrite (__uc=1) on
// that usercontent host. `uc` = the publicId whose isolated origin we're simulating.
type RunOpts = {
  user?: unknown;
  host?: string;
  raw?: boolean;
  v?: string;
  uc?: string;
  format?: string;
  cookie?: string;
  userAgent?: string;
  embed?: boolean;
  a?: string;
  exportAs?: unknown;
  download?: boolean;
  sign?: boolean;
  fetchDest?: string;
  fetchMode?: string;
  accept?: string;
};
const run = (
  segments: string[],
  {
    user,
    host = 'app.bike4mind.com',
    raw,
    v,
    uc,
    format,
    cookie,
    userAgent,
    embed,
    a,
    exportAs,
    download,
    sign,
    fetchDest,
    fetchMode,
    accept,
  }: RunOpts = {}
) => {
  const query: Record<string, unknown> = { path: segments };
  if (download) query.download = '1';
  if (sign) query.sign = '1';
  if (raw) query.raw = '1';
  if (v) query.v = v;
  if (format) query.format = format;
  if (embed) query.embed = '1';
  if (a !== undefined) query.a = a;
  if (exportAs !== undefined) query.export = exportAs;
  const effectiveHost = uc ? `${uc}.usercontent.app.bike4mind.com` : host;
  if (uc) query.__uc = '1';
  const headers: Record<string, string> = { host: effectiveHost };
  if (cookie) headers.cookie = cookie;
  if (userAgent) headers['user-agent'] = userAgent;
  if (fetchDest) headers['sec-fetch-dest'] = fetchDest;
  if (fetchMode) headers['sec-fetch-mode'] = fetchMode;
  if (accept) headers.accept = accept;
  const { req, res } = createMocks({ method: 'GET', query, headers });
  if (user) (req as Record<string, unknown>).user = user;
  (req as Record<string, unknown>).logger = { error: vi.fn(), warn: vi.fn(), info: vi.fn() };
  return { res, promise: (handler as unknown as (req: unknown, res: unknown) => Promise<void>)(req, res) };
};

const bundle = (over: Record<string, unknown> = {}) => ({
  publicId: 'pub1',
  tier: 'user',
  scopeId: 'scope123',
  slug: 'my-slug',
  title: 'My Artifact',
  visibility: 'public',
  ownerId: 'owner1',
  storageKeyPrefix: 'user/scope123/my-slug/',
  manifest: [{ path: 'index.html', mimeType: 'text/html' }],
  source: { kind: 'bundle' },
  ...over,
});

beforeEach(() => {
  mockArtifactFindOne.mockReset();
  mockProjectFindOne.mockReset().mockResolvedValue(null);
  mockDownload.mockReset();
  mockUpdateOne.mockReset().mockResolvedValue(undefined);
  mockRecordView.mockReset().mockResolvedValue(undefined);
  // Every artifact's owner exists by default; the owner-check tests override this per id.
  mockUserFindById.mockReset().mockResolvedValue({});
  mockQualifies.mockReset().mockResolvedValue(true);
  mockUserExists.mockReset().mockResolvedValue(null);
  mockUserFind.mockReset();
  officialPage.byline = null;
  former.find.mockReset().mockResolvedValue(null);
  mockOrgFindOne.mockReset().mockReturnValue({ name: 'Acme' });
});

describe('GET /api/publish/serve - former address of an official post', () => {
  const ORG_ID = '65000000000000000000000a';
  const post = {
    publicId: 'pub1',
    tier: 'organization',
    scopeId: ORG_ID,
    slug: 'launch',
    ownerId: 'owner1',
    publishedAs: 'organization',
  };
  const open = async (path: string[], query: Record<string, unknown> = {}, headers: Record<string, string> = {}) => {
    const { req, res } = createMocks({
      method: 'GET',
      query: { path, ...query },
      headers: { host: 'app.bike4mind.com', ...headers },
    });
    (req as Record<string, unknown>).logger = { error: vi.fn(), warn: vi.fn(), info: vi.fn() };
    await (handler as unknown as (req: unknown, res: unknown) => Promise<void>)(req, res);
    return res;
  };

  it('redirects for good, keeping the asset path and every query value', async () => {
    former.find.mockResolvedValue(post);
    const res = await open(['u', 'scope123', 'my-slug', 'css', 'a b.css'], { v: 'x&y', tag: ['1', '2'] });
    expect(res._getStatusCode()).toBe(301);
    expect(res._getRedirectUrl()).toBe(`/p/o/${ORG_ID}/launch/css/a%20b.css?v=x%26y&tag=1&tag=2`);
    expect(res.getHeader('Cache-Control')).toBe('no-store');
    expect(former.find).toHaveBeenCalledWith(
      expect.objectContaining({ tier: 'user', scopeId: 'scope123', slug: 'my-slug' })
    );
  });

  it('never redirects on the isolated content origin', async () => {
    former.find.mockResolvedValue(post);
    const res = await open(['u', 'scope123', 'my-slug'], { __uc: '1' }, { host: 'pub1.usercontent.app.bike4mind.com' });
    expect(res._getStatusCode()).toBe(404);
    expect(res._getRedirectUrl()).toBe('');
  });

  it('adds no query of its own', async () => {
    former.find.mockResolvedValue(post);
    expect((await open(['u', 'scope123', 'my-slug']))._getRedirectUrl()).toBe(`/p/o/${ORG_ID}/launch`);
  });

  it('serves a live page at the address before looking for a former one', async () => {
    mockArtifactFindOne.mockReturnValue(bundle());
    mockDownload.mockResolvedValue(Buffer.from('<html></html>'));
    expect((await open(['u', 'scope123', 'my-slug']))._getStatusCode()).toBe(200);
    expect(former.find).not.toHaveBeenCalled();
  });

  it.each([
    ['is unpublished or taken down', { deletedAt: new Date() }, true],
    ['belongs to an organization with official publishing off', {}, false],
  ])('answers the plain 404 when the post %s', async (_label, over, orgLive) => {
    const unknown = await open(['u', 'scope123', 'my-slug']);
    former.find.mockResolvedValue({ ...post, ...over });
    if (!orgLive) mockOrgFindOne.mockReturnValue(null);
    const res = await open(['u', 'scope123', 'my-slug']);
    expect(res._getStatusCode()).toBe(404);
    expect(res._getData()).toBe(unknown._getData());
    expect(res._getRedirectUrl()).toBe('');
  });
});

describe('GET /api/publish/serve - owner check', () => {
  const ownerIs = (doc: unknown) =>
    mockUserFindById.mockImplementation((id: string) => (id === 'owner1' ? doc : { email: 'v@x.com' }));

  it('serves an artifact whose owner exists', async () => {
    mockArtifactFindOne.mockReturnValue(bundle({ source: { kind: 'reply' }, renderedBody: 'Hello' }));
    ownerIs({ name: 'Ada' });

    const { res, promise } = run(['r', 'pub1']);
    await promise;

    expect(res._getStatusCode()).toBe(200);
    expect(mockUserFindById).toHaveBeenCalledWith('owner1');
  });

  it('serves an org page handed to its last publisher after the original owner was deleted', async () => {
    mockArtifactFindOne.mockReturnValue(
      bundle({
        tier: 'organization',
        storageKeyPrefix: 'organization/scope123/my-slug/',
        ownerId: 'teammate1',
        lastPublishedBy: 'teammate1',
        source: { kind: 'reply' },
        renderedBody: 'Hello',
      })
    );
    mockUserFindById.mockImplementation((id: string) => (id === 'owner1' ? null : { name: 'Grace' }));

    const { res, promise } = run(['o', 'scope123', 'my-slug']);
    await promise;

    expect(res._getStatusCode()).toBe(200);
    expect(mockUserFindById).toHaveBeenCalledWith('teammate1');
    expect(mockUserFindById).not.toHaveBeenCalledWith('owner1');
  });

  it.each([
    ['deleted', null],
    ['banned', { isBanned: true }],
    ['suspended', { moderation: { status: 'suspended' } }],
  ])('returns 404 for every surface when the owner is %s', async (_label, ownerDoc) => {
    ownerIs(ownerDoc);

    mockArtifactFindOne.mockReturnValue(bundle({ source: { kind: 'reply' }, renderedBody: 'Hello' }));
    const reply = run(['r', 'pub1']);
    await reply.promise;
    expect(reply.res._getStatusCode()).toBe(404);

    mockArtifactFindOne.mockReturnValue(bundle());
    const page = run(['u', 'scope123', 'my-slug']);
    await page.promise;
    expect(page.res._getStatusCode()).toBe(404);

    mockArtifactFindOne.mockReturnValue(bundle({ shareToken: 'tok' }));
    const share = run(['a', 'tok']);
    await share.promise;
    expect(share.res._getStatusCode()).toBe(404);

    expect(mockDownload).not.toHaveBeenCalled();
  });
});

describe('GET /api/publish/serve - owner-only pages', () => {
  const path = ['u', 'scope123', 'my-slug'];

  it('refuses a non-owner admin before downloading the bundle', async () => {
    mockArtifactFindOne.mockReturnValue(bundle({ ownerOnly: true, visibility: 'private' }));
    const { res, promise } = run(path, { raw: true, user: { id: 'admin1', isAdmin: true } });
    await promise;

    expect(res._getStatusCode()).toBe(403);
    expect(mockDownload).not.toHaveBeenCalled();
  });

  it('serves the owner with private response headers', async () => {
    mockArtifactFindOne.mockReturnValue(bundle({ ownerOnly: true, discoverable: true }));
    mockDownload.mockResolvedValue(Buffer.from('<p>Sample owner report</p>'));
    const { res, promise } = run(path, { user: { id: 'owner1' } });
    await promise;

    expect(res._getStatusCode()).toBe(200);
    expect(res._getData()).toContain('Sample owner report');
    expect(res.getHeader('Cache-Control')).toContain('no-store');
    expect(res.getHeader('X-Robots-Tag')).toBe('noindex, nofollow');
  });

  it.each([
    ['its page address', path],
    ['a stored share link', ['a', 'tok123']],
  ])('inlines the assets when the owner opens %s', async (_label, segments) => {
    mockArtifactFindOne.mockReturnValue(
      bundle({
        ownerOnly: true,
        manifest: [
          { path: 'index.html', mimeType: 'text/html' },
          { path: 'style.css', mimeType: 'text/css' },
        ],
      })
    );
    mockDownload.mockImplementation(async (key: string) =>
      Buffer.from(
        key.endsWith('.css')
          ? 'h1 { color: teal }'
          : '<html><head><link rel="stylesheet" href="style.css"></head><body><h1>Report</h1></body></html>'
      )
    );
    const { res, promise } = run(segments, { raw: true, user: { id: 'owner1' } });
    await promise;

    expect(res._getStatusCode()).toBe(200);
    expect(res._getData()).toContain('h1 { color: teal }');
    expect(res._getData()).not.toContain('<base');
  });

  it.each([
    ['the raw page', path, { raw: true }, 401],
    ['an asset', [...path, 'style.css'], {}, 401],
    ['an export', path, { exportAs: 'html' }, 401],
    ['the isolated origin', path, { uc: 'pub1' }, 404],
    ['the raw page of a stored share link', ['a', 'tok123'], { raw: true }, 401],
  ])('answers an anonymous request for %s without content', async (_label, segments, opts, status) => {
    mockArtifactFindOne.mockReturnValue(bundle({ ownerOnly: true }));
    const { res, promise } = run(segments, opts);
    await promise;

    expect(res._getStatusCode()).toBe(status);
    expect(res.getHeader('Cache-Control')).toBe('private, no-store, must-revalidate');
    expect(mockDownload).not.toHaveBeenCalled();
  });

  it('requires the owner whatever gate the page stores', async () => {
    const { signGateToken } = await import('@bike4mind/server-utils/services/publish/publishGateToken');
    const cookie = `b4m_pg_pub1=${signGateToken({ publicId: 'pub1' })}`;
    mockArtifactFindOne.mockReturnValue(bundle({ ownerOnly: true, accessGate: { kind: 'passphrase' } }));
    const { res, promise } = run(path, { raw: true, cookie });
    await promise;

    expect(res._getStatusCode()).toBe(401);
    expect(mockDownload).not.toHaveBeenCalled();
  });

  it('offers the owner no link or frame that a page navigation cannot authorize', async () => {
    const renderedBody =
      'Sample reply <artifact identifier="tip" type="text/html" title="Tip"><script>go()</script></artifact>';
    const ownerOnlyReply = bundle({ ownerOnly: true, source: { kind: 'reply' }, renderedBody });
    const owner = { id: 'owner1' };
    mockArtifactFindOne.mockReturnValue(ownerOnlyReply);
    const text = run(['r', 'pub1'], { format: 'raw', user: owner });
    await text.promise;
    expect(text.res._getStatusCode()).toBe(404);

    const page = run(['a', 'tok123'], { user: owner });
    await page.promise;
    expect(page.res._getData()).toContain('Sample reply');
    expect(page.res._getData()).not.toContain('export=');
    expect(page.res._getData()).not.toContain('?a=');
  });
});

describe('GET /api/publish/serve - sandboxed bundle', () => {
  it('app host returns a wrapper embedding the CROSS-ORIGIN isolated iframe (Approach B)', async () => {
    mockArtifactFindOne.mockReturnValue(bundle());
    mockDownload.mockResolvedValue(
      Buffer.from(`<html><head></head><body><h1>Hi</h1><script>console.log(42)</script></body></html>`)
    );

    const { res, promise } = run(['u', 'scope123', 'my-slug']);
    await promise;

    expect(res._getStatusCode()).toBe(200);
    const data = res._getData() as string;
    // Bundle is embedded from its own isolated origin, NOT inlined into the app origin.
    expect(data).toContain('src="https://pub1.usercontent.app.bike4mind.com/uc/u/scope123/my-slug"');
    expect(data).not.toContain('srcdoc=');
    expect(data).not.toContain('console.log(42)'); // author JS lives on the isolated origin
    // The shared viewer sandbox plus allow-same-origin (safe here: it resolves to the
    // isolated usercontent origin). Popups are how off-origin links open; forms stay out.
    expect(data).toContain(`sandbox="${VIEWER_SANDBOX} allow-same-origin"`);
    expect(data).not.toContain('allow-forms');
    const csp = res.getHeader('Content-Security-Policy') as string;
    expect(res.getHeader('Connection-Allowlist')).toBe(ANY_URL_CONNECTION_ALLOWLIST);
    expect(csp).toContain("frame-src 'self' https://pub1.usercontent.app.bike4mind.com"); // can embed it
    // Wrapper has no inline scripts / bundle libs in Approach B -> tightened script-src.
    expect(csp).not.toContain("script-src 'unsafe-inline'");
    expect(csp).toContain('/api/publish/widget'); // only the external overlay widget
    expect(data).not.toContain("b4m:'hash'"); // no inline hash bridge - the CSP would block it
  });

  it('falls back to the same-origin srcdoc when the wrapper is NOT served from an app host', async () => {
    // shared-dev serves the app at files.dev.<domain> with no *.usercontent.app alias, so the
    // cross-origin embed would 403 - self-gate to Approach A srcdoc instead.
    mockArtifactFindOne.mockReturnValue(bundle());
    mockDownload.mockResolvedValue(
      Buffer.from('<html><head></head><body><script>console.log(42)</script></body></html>')
    );

    const { res, promise } = run(['u', 'scope123', 'my-slug'], { host: 'files.dev.bike4mind.com' });
    await promise;

    expect(res._getStatusCode()).toBe(200);
    const data = res._getData() as string;
    expect(data).toContain('srcdoc='); // Approach A fallback
    expect(data).toContain('console.log(42)'); // bundle inlined into the srcdoc
    expect(data).not.toContain('usercontent.app.bike4mind.com'); // no cross-origin embed attempted
    const csp = res.getHeader('Content-Security-Policy') as string;
    expect(res.getHeader('Connection-Allowlist')).toBe(ANY_URL_CONNECTION_ALLOWLIST);
    expect(csp).toContain("script-src 'unsafe-inline'"); // srcdoc inherits -> must permit bundle inline JS
    expect(data).toContain("b4m:'hash'"); // srcdoc mode carries the wrapper hash bridge
    expect(data).toContain("b4m:'fragment'"); // and the srcdoc carries the fragment-nav helper
  });

  it('retargets an off-origin link to a new tab on the isolated origin', async () => {
    // An in-frame off-origin link is refused by the wrapper's frame-src and replaces the
    // artifact with the browser's "content is blocked" page; a popup is what the sandbox allows.
    mockArtifactFindOne.mockReturnValue(bundle());
    mockDownload.mockResolvedValue(
      Buffer.from('<html><body><a href="https://github.com/o/r/issues/1">issue</a></body></html>')
    );

    const { res, promise } = run(['u', 'scope123', 'my-slug'], { uc: 'pub1' });
    await promise;

    expect(res._getStatusCode()).toBe(200);
    const data = res._getData() as string;
    expect(data).toContain('target="_blank"');
    expect(data).toContain('rel="noopener"');
    expect(data).not.toContain('noreferrer'); // outbound referral attribution is kept
  });

  it('isolated origin serves the bundle AS the page with inline JS + unsafe-inline CSP', async () => {
    mockArtifactFindOne.mockReturnValue(bundle());
    mockDownload.mockResolvedValue(
      Buffer.from(`<html><head></head><body><h1>Hi</h1><script>console.log(42)</script></body></html>`)
    );

    const { res, promise } = run(['u', 'scope123', 'my-slug'], { uc: 'pub1' });
    await promise;

    expect(res._getStatusCode()).toBe(200);
    const data = res._getData() as string;
    expect(data).toContain('console.log(42)'); // author inline JS runs on the isolated origin
    expect(data).toContain('<base href='); // public tier <base> -> assets stay on the isolated origin
    expect(data).not.toContain('<iframe'); // it IS the page, not a wrapper
    // Fragment-nav helper knows BOTH the /uc alias it is served at and the canonical /p path.
    expect(data).toContain('"paths":["/uc/u/scope123/my-slug","/p/u/scope123/my-slug"]');
    const csp = res.getHeader('Content-Security-Policy') as string;
    expect(res.getHeader('Connection-Allowlist')).toBe(ANY_URL_CONNECTION_ALLOWLIST);
    expect(csp).toContain("script-src 'unsafe-inline'"); // inline allowed - isolation is the origin, not stripping
    // frame-ancestors is the EXACT app wrapper host, no wildcard. Since usercontent
    // origins are nested under `.app.<domain>`, a `*.app.<domain>` source would suffix-match
    // them and re-permit bundle-on-bundle framing - so assert the wildcard is absent and that
    // a concrete usercontent host is not an allowed ancestor.
    const frameAncestors = csp
      .split(';')
      .find(d => d.trim().startsWith('frame-ancestors'))!
      .trim();
    expect(frameAncestors).toBe('frame-ancestors https://app.bike4mind.com');
    expect(frameAncestors).not.toContain('*'); // no wildcard -> cannot match any *.app subdomain
    expect(frameAncestors).not.toContain('usercontent'); // one bundle can't frame another
  });

  it('isolated request 404s when the host publicId does not match the artifact', async () => {
    mockArtifactFindOne.mockReturnValue(bundle()); // publicId pub1
    mockDownload.mockResolvedValue(Buffer.from('<html><body>x</body></html>'));
    const { res, promise } = run(['u', 'scope123', 'my-slug'], { uc: 'someoneelse' });
    await promise;
    expect(res._getStatusCode()).toBe(404);
  });

  it('inlines assets for a gated bundle (no credentialed request from the opaque origin)', async () => {
    mockArtifactFindOne.mockReturnValue(
      bundle({
        visibility: 'private',
        ownerId: 'owner1',
        manifest: [
          { path: 'index.html', mimeType: 'text/html' },
          { path: 'logo.png', mimeType: 'image/png' },
        ],
      })
    );
    mockDownload.mockImplementation((key: string) =>
      Promise.resolve(
        key.endsWith('index.html')
          ? Buffer.from(`<html><body><img src="logo.png"></body></html>`)
          : Buffer.from('PNGBYTES')
      )
    );

    const { res, promise } = run(['u', 'scope123', 'my-slug'], { user: { id: 'owner1' } });
    await promise;

    expect(res._getStatusCode()).toBe(200);
    const data = res._getData() as string;
    expect(data).toContain(`data:image/png;base64,${Buffer.from('PNGBYTES').toString('base64')}`);
    expect(data).not.toContain('<base'); // gated tier does NOT inject <base>
    expect(data).not.toContain('allow-same-origin');
    // Negative case: nothing dropped -> no dropped-asset headers at all.
    expect(res.getHeader('X-Publish-Dropped-Assets')).toBeUndefined();
    expect(res.getHeader('X-Publish-Dropped-Asset-Names')).toBeUndefined();
  });

  it('returns the loader shell (not 401) for an anonymous viewer of a gated bundle index', async () => {
    // Previously this was a hard 401; a gated bundle INDEX with no credential now returns the
    // public client-side loader shell (the gate still short-circuits before storage). The
    // hard-401/403 paths (assets, ?raw=1, authed-non-member) are covered below.
    mockArtifactFindOne.mockReturnValue(bundle({ visibility: 'private', ownerId: 'owner1' }));

    const { res, promise } = run(['u', 'scope123', 'my-slug']);
    await promise;

    expect(res._getStatusCode()).toBe(200);
    expect(res._getData() as string).toContain('<iframe id="b4m-frame"');
    expect(mockDownload).not.toHaveBeenCalled(); // shell carries no secret, no storage read
  });

  it('drops an oversized gated non-media asset and reports it via header (no silent truncation)', async () => {
    mockArtifactFindOne.mockReturnValue(
      bundle({
        visibility: 'private',
        ownerId: 'owner1',
        manifest: [
          { path: 'index.html', mimeType: 'text/html' },
          { path: 'huge.css', mimeType: 'text/css' },
        ],
      })
    );
    const huge = Buffer.alloc(3 * 1024 * 1024 + 1); // > PER_ASSET_MAX_BYTES
    mockDownload.mockImplementation((key: string) =>
      Promise.resolve(
        key.endsWith('index.html')
          ? Buffer.from(`<html><head><link rel="stylesheet" href="huge.css"></head><body></body></html>`)
          : huge
      )
    );

    const { res, promise } = run(['u', 'scope123', 'my-slug'], { user: { id: 'owner1' } });
    await promise;

    expect(res._getStatusCode()).toBe(200);
    expect(res.getHeader('X-Publish-Dropped-Assets')).toBe('1');
    expect(res.getHeader('X-Publish-Dropped-Asset-Names')).toContain('huge.css');
    const data = res._getData() as string;
    expect(data).not.toContain('href=&quot;huge.css&quot;'); // link removed, not left to 404
  });

  it('admin views any gated bundle', async () => {
    mockArtifactFindOne.mockReturnValue(bundle({ visibility: 'private', ownerId: 'someone-else' }));
    mockDownload.mockResolvedValue(Buffer.from(`<html><body>ok</body></html>`));

    const { res, promise } = run(['u', 'scope123', 'my-slug'], { user: { id: 'admin1', isAdmin: true } });
    await promise;

    expect(res._getStatusCode()).toBe(200);
  });

  it('returns 403 for a project-tier bundle when the viewer is not a project member', async () => {
    mockArtifactFindOne.mockReturnValue(bundle({ visibility: 'project', scopeId: 'proj1', ownerId: 'someone-else' }));
    mockProjectFindOne.mockResolvedValue(null); // not a member

    const { res, promise } = run(['pj', 'proj1', 'my-slug'], { user: { id: 'outsider' } });
    await promise;

    expect(res._getStatusCode()).toBe(403);
    expect(mockDownload).not.toHaveBeenCalled();
  });

  it('HTML-escapes the bundle title in the wrapper page (no breakout)', async () => {
    mockArtifactFindOne.mockReturnValue(bundle({ title: 'Tom & Jerry "<script>alert(1)</script>"' }));
    mockDownload.mockResolvedValue(Buffer.from(`<html><body>ok</body></html>`));

    const { res, promise } = run(['u', 'scope123', 'my-slug']);
    await promise;

    const data = res._getData() as string;
    // escapeHtml neutralizes the title in both <title> and the iframe title attribute.
    expect(data).toContain('&lt;script&gt;');
    expect(data).toContain('Tom &amp; Jerry');
    expect(data).not.toContain('<title>Tom & Jerry "<script>');
  });

  it('falls back to the app host when the Host header is not allowlisted', async () => {
    mockArtifactFindOne.mockReturnValue(bundle());
    mockDownload.mockResolvedValue(Buffer.from(`<html><body>ok</body></html>`));

    const { res, promise } = run(['u', 'scope123', 'my-slug'], { host: 'attacker.com' });
    await promise;

    const csp = res.getHeader('Content-Security-Policy') as string;
    expect(csp).not.toContain('attacker.com'); // crafted Host never reaches the CSP
    expect(csp).toContain('https://app.bike4mind.com'); // pinned to the app host
  });
});

describe('GET /api/publish/serve - gated-bundle loader shell', () => {
  it('returns a public loader shell (not 401) for a gated bundle index with no credential', async () => {
    mockArtifactFindOne.mockReturnValue(bundle({ visibility: 'private', ownerId: 'owner1' }));

    const { res, promise } = run(['u', 'scope123', 'my-slug']);
    await promise;

    expect(res._getStatusCode()).toBe(200);
    expect(res.getHeader('Content-Type')).toBe('text/html; charset=utf-8');
    const data = res._getData() as string;
    expect(data).toContain(`<iframe id="b4m-frame" sandbox="${VIEWER_SANDBOX}"`);
    expect(data).not.toContain('allow-same-origin');
    expect(data).toContain("fetch('/api/auth/refreshToken'");
    expect(data).toContain("'raw=1'");
    // CSP permits the shell's inline bootstrap + the same-origin refresh/?raw=1 fetches.
    const csp = res.getHeader('Content-Security-Policy') as string;
    expect(res.getHeader('Connection-Allowlist')).toBe(ANY_URL_CONNECTION_ALLOWLIST);
    expect(csp).toContain("script-src 'unsafe-inline'");
    expect(csp).toContain('connect-src https://app.bike4mind.com');
    expect(data).toContain("b4m:'hash'"); // hash bridge feeds deep links into the injected srcdoc
    // Shell carries no secret - no index download happens.
    expect(mockDownload).not.toHaveBeenCalled();
  });

  it('does NOT return the shell for a gated ASSET request with no credential (stays 401)', async () => {
    mockArtifactFindOne.mockReturnValue(
      bundle({
        visibility: 'private',
        ownerId: 'owner1',
        manifest: [
          { path: 'index.html', mimeType: 'text/html' },
          { path: 'logo.png', mimeType: 'image/png' },
        ],
      })
    );

    const { res, promise } = run(['u', 'scope123', 'my-slug', 'logo.png']);
    await promise;

    expect(res._getStatusCode()).toBe(401);
    const data = res._getData() as string;
    expect(data).not.toContain('<iframe');
    expect(mockDownload).not.toHaveBeenCalled();
  });

  it('does NOT return the shell for a 403 (authed but not authorized)', async () => {
    mockArtifactFindOne.mockReturnValue(bundle({ visibility: 'project', scopeId: 'proj1', ownerId: 'someone-else' }));
    mockProjectFindOne.mockResolvedValue(null);

    const { res, promise } = run(['pj', 'proj1', 'my-slug'], { user: { id: 'outsider' } });
    await promise;

    expect(res._getStatusCode()).toBe(403);
    expect(res._getData() as string).not.toContain('<iframe id="b4m-frame"');
  });

  it('still serves a public bundle directly (shell gate does not fire for public)', async () => {
    mockArtifactFindOne.mockReturnValue(bundle());
    mockDownload.mockResolvedValue(Buffer.from(`<html><body>ok</body></html>`));

    const { res, promise } = run(['u', 'scope123', 'my-slug']);
    await promise;

    expect(res._getStatusCode()).toBe(200);
    const data = res._getData() as string;
    expect(data).toContain('src="https://pub1.usercontent.app.bike4mind.com/uc/'); // the real wrapper (Approach B)
    expect(data).not.toContain('b4m-frame'); // loader-shell marker absent
  });
});

describe('GET /api/publish/serve - ?raw=1 authenticated render mode', () => {
  it('returns the inner srcdoc as inert text/plain for an authorized gated bundle', async () => {
    mockArtifactFindOne.mockReturnValue(
      bundle({
        visibility: 'private',
        ownerId: 'owner1',
        manifest: [
          { path: 'index.html', mimeType: 'text/html' },
          { path: 'logo.png', mimeType: 'image/png' },
        ],
      })
    );
    mockDownload.mockImplementation((key: string) =>
      Promise.resolve(
        key.endsWith('index.html')
          ? Buffer.from(`<html><body><img src="logo.png"><script>console.log(7)</script></body></html>`)
          : Buffer.from('PNGBYTES')
      )
    );

    const { res, promise } = run(['u', 'scope123', 'my-slug'], { user: { id: 'owner1' }, raw: true });
    await promise;

    expect(res._getStatusCode()).toBe(200);
    expect(res.getHeader('Content-Type')).toBe('text/plain; charset=utf-8');
    expect(res.getHeader('X-Content-Type-Options')).toBe('nosniff');
    expect(res.getHeader('Cache-Control')).toBe('private, no-store');
    expect(res.getHeader('Content-Security-Policy')).toContain('sandbox');
    const data = res._getData() as string;
    expect(data).not.toContain('<iframe'); // raw is the INNER srcdoc, not the wrapper
    expect(data).toContain('console.log(7)'); // author inline JS preserved
    expect(data).toContain(`data:image/png;base64,${Buffer.from('PNGBYTES').toString('base64')}`);
  });

  it('returns 401 (never a shell) for ?raw=1 on a gated bundle with no credential', async () => {
    mockArtifactFindOne.mockReturnValue(bundle({ visibility: 'private', ownerId: 'owner1' }));

    const { res, promise } = run(['u', 'scope123', 'my-slug'], { raw: true });
    await promise;

    expect(res._getStatusCode()).toBe(401);
    const data = res._getData() as string;
    expect(data).not.toContain('<iframe'); // loop-breaker: no shell on raw
    expect(mockDownload).not.toHaveBeenCalled();
  });

  it('returns 403 (never a shell) for ?raw=1 when authed but not a project member', async () => {
    mockArtifactFindOne.mockReturnValue(bundle({ visibility: 'project', scopeId: 'proj1', ownerId: 'someone-else' }));
    mockProjectFindOne.mockResolvedValue(null);

    const { res, promise } = run(['pj', 'proj1', 'my-slug'], { user: { id: 'outsider' }, raw: true });
    await promise;

    expect(res._getStatusCode()).toBe(403);
    expect(mockDownload).not.toHaveBeenCalled();
  });

  it('serves a public bundle in raw mode with the public-tier <base>', async () => {
    mockArtifactFindOne.mockReturnValue(bundle());
    mockDownload.mockResolvedValue(Buffer.from(`<html><head></head><body>ok</body></html>`));

    const { res, promise } = run(['u', 'scope123', 'my-slug'], { raw: true });
    await promise;

    expect(res._getStatusCode()).toBe(200);
    expect(res.getHeader('Content-Type')).toBe('text/plain; charset=utf-8');
    const data = res._getData() as string;
    expect(data).toContain('<base href=');
    expect(data).not.toContain('<iframe');
  });
});

describe('GET /api/publish/serve - reply/fabfile path is unchanged', () => {
  it('renders a public reply with script-src none (not the iframe path)', async () => {
    mockArtifactFindOne.mockReturnValue({
      publicId: 'r1',
      title: 'A reply',
      visibility: 'public',
      ownerId: 'owner1',
      source: { kind: 'reply' },
      renderedBody: '# Hello world',
      storageKeyPrefix: '',
      manifest: [],
      tier: 'user',
      scopeId: 's',
      slug: 'x',
    });

    const { res, promise } = run(['r', 'r1']);
    await promise;

    expect(res._getStatusCode()).toBe(200);
    const data = res._getData() as string;
    expect(data).toContain('Hello world');
    expect(data).not.toContain('<iframe'); // reply path does not use the sandbox iframe
    const csp = res.getHeader('Content-Security-Policy') as string;
    expect(csp).toContain("script-src 'none'");
  });
});

// b4m-bob#318: the sign-up prompt must never pretend to gate content that's already
// delivered on the page - it's an invitation, offered only to an anonymous visitor at a
// plain public link, never to a share-link holder or a signed-in viewer (both already have
// full access to everything on the page).
describe('GET /api/publish/serve - sign-up prompt honesty (#318)', () => {
  const publicReplyFixture = (over: Record<string, unknown> = {}) => ({
    publicId: 'r1',
    title: 'A reply',
    visibility: 'public',
    ownerId: 'owner1',
    source: { kind: 'reply' },
    renderedBody: '# Hello world',
    storageKeyPrefix: '',
    manifest: [],
    tier: 'user',
    scopeId: 's',
    slug: 'x',
    ...over,
  });

  it('shows no prompt and no header sign-up link to a share-link holder', async () => {
    mockArtifactFindOne.mockReturnValue(publicReplyFixture());
    const { res, promise } = run(['a', 'tokreply']);
    await promise;

    expect(res._getStatusCode()).toBe(200);
    const data = res._getData() as string;
    expect(data).not.toContain('id="b4m-gate-panel"');
    expect(data).not.toContain('>Sign up<');
  });

  it('shows no prompt and no header sign-up link to a signed-in viewer', async () => {
    mockArtifactFindOne.mockReturnValue(publicReplyFixture());
    const { res, promise } = run(['r', 'r1'], { user: { id: 'u1' } });
    await promise;

    expect(res._getStatusCode()).toBe(200);
    const data = res._getData() as string;
    expect(data).not.toContain('id="b4m-gate-panel"');
    expect(data).not.toContain('>Sign up<');
  });

  it('shows an honest, non-modal prompt to an anonymous viewer of a plain public link', async () => {
    mockArtifactFindOne.mockReturnValue(publicReplyFixture());
    const { res, promise } = run(['r', 'r1']);
    await promise;

    expect(res._getStatusCode()).toBe(200);
    const data = res._getData() as string;
    expect(data).toContain('id="b4m-gate-panel"');
    // One CTA only: the gate card, no header Sign up link and no brand footer card.
    expect(data).not.toContain('>Sign up<');
    // Honest and non-modal: no scroll lock, no blur/gradient overlay, not a dialog.
    expect(data).not.toContain('overflow:hidden');
    expect(data).not.toContain('b4m-gate-ol');
    expect(data).not.toContain('role="dialog"');
  });

  it('advertises the starter-credit amount from the setting, and no number when none is granted', async () => {
    mockArtifactFindOne.mockReturnValue(publicReplyFixture());
    mockStarterCredits.mockResolvedValueOnce(12000);
    const withCredits = run(['r', 'r1']);
    await withCredits.promise;
    const data = withCredits.res._getData() as string;
    expect(data).toContain('<span class="b4m-credits-num">12,000</span>');

    const noCredits = run(['r', 'r1']);
    await noCredits.promise;
    expect(noCredits.res._getData() as string).not.toContain('class="b4m-credits-num"');
  });
});

describe('GET /api/publish/serve - reply embedded HTML artifact (#708)', () => {
  const HTML_ARTIFACT =
    '<artifact identifier="tip" type="text/html" title="Tip Calculator">' +
    '<!DOCTYPE html><html><head><title>Tip</title></head>' +
    '<body><label>Bill</label><input><script>window.ok=1</script></body></html>' +
    '</artifact>';

  const htmlReply = (over: Record<string, unknown> = {}) => ({
    publicId: 'rhtml',
    // Simulates the #708 title bug on an EXISTING row: the reply led with the artifact, so
    // deriveTitle snapshotted the raw wrapper tag as the title.
    title: '<artifact identifier="tip" type="text/html" title="Tip Calculator">',
    visibility: 'public',
    ownerId: 'owner1',
    source: { kind: 'reply' },
    renderedBody: HTML_ARTIFACT,
    storageKeyPrefix: '',
    manifest: [],
    tier: 'user',
    scopeId: 's',
    slug: 'rhtml',
    ...over,
  });

  it('renders the reply page with a sandboxed iframe pointing at the ?a= sub-document, not raw markup', async () => {
    mockArtifactFindOne.mockReturnValue(htmlReply());
    const { res, promise } = run(['r', 'rhtml']);
    await promise;

    expect(res._getStatusCode()).toBe(200);
    const data = res._getData() as string;
    expect(data).toContain(`sandbox="${VIEWER_SANDBOX}"`);
    expect(data).toContain('src="/p/r/rhtml?a=0"');
    // The artifact's inner markup must NOT leak into the reply page as text.
    expect(data).not.toContain('<label>Bill</label>');
    // Page itself stays script-free; the frame is permitted via frame-src.
    const csp = res.getHeader('Content-Security-Policy') as string;
    expect(csp).toContain("script-src 'none'");
    expect(csp).toContain("frame-src 'self'");
  });

  it('recovers a sensible <title> when the stored title is the raw <artifact> tag', async () => {
    mockArtifactFindOne.mockReturnValue(htmlReply());
    const { res, promise } = run(['r', 'rhtml']);
    await promise;

    const data = res._getData() as string;
    expect(data).toContain('<title>Tip Calculator</title>');
    expect(data).not.toContain('<title>&lt;artifact');
  });

  it('strips markdown markers from a reply title derived before the write path stripped them', async () => {
    mockArtifactFindOne.mockReturnValue(
      htmlReply({
        title: 'Session 1 Recap: *Tides of the Drowned Crown*',
        renderedBody: '## Session 1 Recap: *Tides of the Drowned Crown*\n\nRecap body',
      })
    );
    const { res, promise } = run(['r', 'rhtml']);
    await promise;

    const data = res._getData() as string;
    expect(data).toContain('<title>Session 1 Recap: Tides of the Drowned Crown</title>');
    expect(data).not.toContain('*Tides');
  });

  it('keeps a caller-supplied reply title verbatim', async () => {
    mockArtifactFindOne.mockReturnValue(
      htmlReply({ title: '*Draft* v2', renderedBody: 'Recap body', description: undefined })
    );
    const { res, promise } = run(['r', 'rhtml']);
    await promise;

    const data = res._getData() as string;
    expect(data).toContain('<title>*Draft* v2</title>');
  });

  it('keeps an embedded artifact name verbatim when the viewer falls back to it', async () => {
    const named = HTML_ARTIFACT.replace('title="Tip Calculator"', 'title="tip_calc_v2 *beta*"');
    mockArtifactFindOne.mockReturnValue(htmlReply({ title: '', renderedBody: named }));
    const { res, promise } = run(['r', 'rhtml']);
    await promise;

    const data = res._getData() as string;
    expect(data).toContain('<title>tip_calc_v2 *beta*</title>');
  });

  it('serves the ?a= sub-document as a sandboxed HTML doc that runs the artifact JS in isolation', async () => {
    mockArtifactFindOne.mockReturnValue(htmlReply());
    const { res, promise } = run(['r', 'rhtml'], { a: '0' });
    await promise;

    expect(res._getStatusCode()).toBe(200);
    expect(res.getHeader('Content-Type')).toContain('text/html');
    const data = res._getData() as string;
    expect(data).toContain('window.ok=1'); // author script preserved (runs in the sandbox)
    expect(data).toContain('Bill');
    const csp = res.getHeader('Content-Security-Policy') as string;
    expect(res.getHeader('Connection-Allowlist')).toBe(ANY_URL_CONNECTION_ALLOWLIST);
    // Opaque origin even on direct nav; author inline JS allowed only inside the sandbox.
    expect(csp).toContain(`sandbox ${VIEWER_SANDBOX}`);
    expect(csp).toContain("script-src 'unsafe-inline'");
    expect(csp).not.toContain("script-src 'none'");
  });

  it('404s an out-of-range ?a= index', async () => {
    mockArtifactFindOne.mockReturnValue(htmlReply());
    const { res, promise } = run(['r', 'rhtml'], { a: '7' });
    await promise;
    expect(res._getStatusCode()).toBe(404);
  });

  it('renders a placeholder card (no iframe) for a non-embeddable artifact type, and 404s its ?a=', async () => {
    const reactReply = htmlReply({
      publicId: 'rreact',
      slug: 'rreact',
      title: 'React demo',
      renderedBody:
        '<artifact identifier="c" type="application/vnd.ant.react" title="Counter">export default function C(){return null}</artifact>',
    });
    mockArtifactFindOne.mockReturnValue(reactReply);

    const { res: pageRes, promise: pagePromise } = run(['r', 'rreact']);
    await pagePromise;
    const page = pageRes._getData() as string;
    expect(page).toContain('b4m-artifact-card');
    expect(page).not.toContain('<iframe');

    const { res: subRes, promise: subPromise } = run(['r', 'rreact'], { a: '0' });
    await subPromise;
    expect(subRes._getStatusCode()).toBe(404);
  });

  it('renders a placeholder card (not a frame) for a Bearer-gated org reply, since the iframe could not authorize', async () => {
    // An org-visibility reply authorizes off req.user (Bearer). An artifact iframe navigation
    // cannot send that header, so framing would dead-end at a nested loader shell - render the
    // card instead. (Public + share + passphrase-cookie cases still frame; covered elsewhere.)
    const gated = htmlReply({
      publicId: 'r-org-html',
      slug: 'r-org-html',
      visibility: 'organization',
      tier: 'organization',
      scopeId: 'org_42',
    });
    mockArtifactFindOne.mockReturnValue(gated);
    const { res, promise } = run(['r', 'r-org-html'], { user: { id: 'member', organizationId: 'org_42' } });
    await promise;

    expect(res._getStatusCode()).toBe(200);
    const data = res._getData() as string;
    expect(data).toContain('b4m-artifact-card');
    expect(data).not.toContain('<iframe');
  });

  it('frames the artifact on a /a/{token} share, pointing the iframe back at the token path', async () => {
    mockArtifactFindOne.mockReturnValue(htmlReply({ publicId: 'r-shared', slug: 'r-shared' }));

    const { res: pageRes, promise: pagePromise } = run(['a', 'tokshare']);
    await pagePromise;
    expect(pageRes._getStatusCode()).toBe(200);
    const page = pageRes._getData() as string;
    expect(page).toContain('src="/a/tokshare?a=0"');

    const { res: subRes, promise: subPromise } = run(['a', 'tokshare'], { a: '0' });
    await subPromise;
    expect(subRes._getStatusCode()).toBe(200);
    expect(subRes._getData() as string).toContain('window.ok=1');
  });

  it('serves an embedded SVG artifact sub-document with its markup (viewBox case preserved)', async () => {
    const svgReply = htmlReply({
      publicId: 'rsvg',
      slug: 'rsvg',
      title: 'A drawing',
      renderedBody:
        '<artifact identifier="s" type="image/svg+xml" title="Circle">' +
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><circle cx="50" cy="50" r="40"/></svg>' +
        '</artifact>',
    });
    mockArtifactFindOne.mockReturnValue(svgReply);

    const { res: pageRes, promise: pagePromise } = run(['r', 'rsvg']);
    await pagePromise;
    expect(pageRes._getData() as string).toContain('src="/p/r/rsvg?a=0"');

    const { res: subRes, promise: subPromise } = run(['r', 'rsvg'], { a: '0' });
    await subPromise;
    expect(subRes._getStatusCode()).toBe(200);
    const svg = subRes._getData() as string;
    expect(svg).toContain('<circle');
    // camelCase SVG attributes must survive the cheerio round-trip, or the SVG renders broken.
    expect(svg).toContain('viewBox');
  });

  it('maps ?a=0 and ?a=1 to the correct artifact when a reply embeds two HTML artifacts', async () => {
    const twoReply = htmlReply({
      publicId: 'r2',
      slug: 'r2',
      title: 'Two artifacts',
      renderedBody:
        '<artifact type="text/html" title="First"><body><h1>FIRST_ARTIFACT</h1></body></artifact>\n' +
        '<artifact type="text/html" title="Second"><body><h1>SECOND_ARTIFACT</h1></body></artifact>',
    });
    mockArtifactFindOne.mockReturnValue(twoReply);

    const { res: pageRes, promise: pagePromise } = run(['r', 'r2']);
    await pagePromise;
    const page = pageRes._getData() as string;
    expect(page).toContain('src="/p/r/r2?a=0"');
    expect(page).toContain('src="/p/r/r2?a=1"');

    // Artifacts render in DOCUMENT order (extractViewerArtifacts sorts by startIndex), and the
    // viewer + handler share that ordering, so ?a=0 is the first artifact and ?a=1 the second.
    const { res: a0, promise: p0 } = run(['r', 'r2'], { a: '0' });
    await p0;
    const doc0 = a0._getData() as string;
    expect(doc0).toContain('FIRST_ARTIFACT');
    expect(doc0).not.toContain('SECOND_ARTIFACT');

    const { res: a1, promise: p1 } = run(['r', 'r2'], { a: '1' });
    await p1;
    const doc1 = a1._getData() as string;
    expect(doc1).toContain('SECOND_ARTIFACT');
    expect(doc1).not.toContain('FIRST_ARTIFACT');
  });

  const fencedDoc = (marker: string) =>
    `<!DOCTYPE html>\n<html><head><title>${marker}</title></head><body><h1>${marker}</h1></body></html>`;
  const fetchDoc = async (publicId: string, a: string) => {
    const { res, promise } = run(['r', publicId], { a });
    await promise;
    return res;
  };

  it('keeps ?a= indexes for a reply body holding two fenced html documents', async () => {
    mockArtifactFindOne.mockReturnValue(
      htmlReply({
        publicId: 'rf2',
        slug: 'rf2',
        title: 'Two fences',
        renderedBody:
          '```html\n' + fencedDoc('FIRST_FENCE') + '\n```\n\n```html\n' + fencedDoc('SECOND_FENCE') + '\n```',
      })
    );

    const doc0 = (await fetchDoc('rf2', '0'))._getData() as string;
    expect(doc0).toContain('FIRST_FENCE');
    expect(doc0).not.toContain('SECOND_FENCE');
    const doc1 = (await fetchDoc('rf2', '1'))._getData() as string;
    expect(doc1).toContain('SECOND_FENCE');
  });

  it('gives a marked tool-output region no ?a= index, so the authored fence after it is ?a=0', async () => {
    mockArtifactFindOne.mockReturnValue(
      htmlReply({
        publicId: 'rmark',
        slug: 'rmark',
        title: 'Marked then authored',
        renderedBody:
          '~~~html b4m-tool-output\n' +
          fencedDoc('QUOTED_TOOL_OUTPUT') +
          '\n~~~\n\n```html\n' +
          fencedDoc('AUTHORED_PAGE') +
          '\n```',
      })
    );

    const doc0 = (await fetchDoc('rmark', '0'))._getData() as string;
    expect(doc0).toContain('AUTHORED_PAGE');
    expect(doc0).not.toContain('QUOTED_TOOL_OUTPUT');
    expect((await fetchDoc('rmark', '1'))._getStatusCode()).toBe(404);
  });

  it('treats an empty ?a= as the normal page render, not artifact index 0', async () => {
    mockArtifactFindOne.mockReturnValue(htmlReply());
    const { res, promise } = run(['r', 'rhtml'], { a: '' });
    await promise;
    expect(res._getStatusCode()).toBe(200);
    // Fell through to the page (which frames artifact 0), rather than serving artifact 0's srcdoc.
    expect(res._getData() as string).toContain('src="/p/r/rhtml?a=0"');
  });
});

describe('GET /api/publish/serve - inline artifact fallback and lead-artifact hero', () => {
  // A script-free document renders identically whether it is fetched as a `?a=` sub-document or
  // inlined as a srcdoc, so a Bearer-gated reply (no header on a sub-request) inlines instead of
  // showing a card. HERO_CLASS is the frame marker; the class name also appears in the page CSS,
  // so assertions match the attribute, never the bare token.
  const HERO_CLASS = 'class="b4m-artifact b4m-hero"';
  const CARD_ELEMENT = '<div class="b4m-artifact-card"';
  const SCRIPT_FREE_HTML =
    '<artifact identifier="rep" type="text/html" title="Report">' +
    '<!DOCTYPE html><html><head><style>h1{color:red}</style></head>' +
    '<body><h1>QUARTERLY_REPORT</h1></body></html>' +
    '</artifact>';
  const SCRIPTED_HTML =
    '<artifact identifier="tip" type="text/html" title="Tip">' +
    '<body><h1>SCRIPTED_BODY</h1><script>window.ok=1</script></body>' +
    '</artifact>';

  const reply = (over: Record<string, unknown> = {}) => ({
    publicId: 'rinline',
    title: 'Report reply',
    visibility: 'public',
    ownerId: 'owner1',
    source: { kind: 'reply' },
    renderedBody: SCRIPT_FREE_HTML,
    storageKeyPrefix: '',
    manifest: [],
    tier: 'user',
    scopeId: 's',
    slug: 'rinline',
    ...over,
  });

  const gatedReply = (over: Record<string, unknown> = {}) =>
    reply({
      publicId: 'r-gated-inline',
      slug: 'r-gated-inline',
      visibility: 'organization',
      tier: 'organization',
      scopeId: 'org_42',
      ...over,
    });

  const member = { id: 'member', organizationId: 'org_42' };

  it('inlines a script-free artifact as srcdoc on a Bearer-gated reply (the shell ?raw=1 re-fetch)', async () => {
    mockArtifactFindOne.mockReturnValue(gatedReply());
    const { res, promise } = run(['r', 'r-gated-inline'], { raw: true, user: member });
    await promise;

    expect(res._getStatusCode()).toBe(200);
    const data = res._getData() as string;
    // An iframe navigation cannot send the Authorization header, so the document travels
    // WITH the page instead of being fetched from `?a=` - same opaque-origin sandbox.
    expect(data).toContain('class="b4m-artifact');
    expect(data).toContain('srcdoc="');
    expect(data).toContain(`sandbox="${VIEWER_SANDBOX}"`);
    expect(data).toContain('QUARTERLY_REPORT');
    expect(data).not.toContain(CARD_ELEMENT);
    expect(data).not.toContain('?a=0');
  });

  it('renders a scripted artifact as a code view on a Bearer-gated reply', async () => {
    // A scripted document cannot be inlined as srcdoc: the page inherits `script-src 'none'`,
    // which would kill the script while leaving markup and CSS alive -- a half-broken render.
    // Instead the source is shown as a syntax-highlighted code block (CSP-safe; no <script>
    // element is emitted, so the JS never executes even though the text is visible).
    mockArtifactFindOne.mockReturnValue(gatedReply({ renderedBody: SCRIPTED_HTML }));
    const { res, promise } = run(['r', 'r-gated-inline'], { raw: true, user: member });
    await promise;

    expect(res._getStatusCode()).toBe(200);
    const data = res._getData() as string;
    // Code view shown, not an srcdoc frame.
    expect(data).toContain('b4m-code');
    expect(data).not.toContain('srcdoc=');
    // The raw script element must not appear -- the content is escaped inside <pre>.
    expect(data).not.toContain('<script>window.ok=1</script>');
  });

  it('leads with a full-bleed hero frame when the reply OPENS with an artifact, prose after it', async () => {
    mockArtifactFindOne.mockReturnValue(
      reply({
        publicId: 'rhero',
        slug: 'rhero',
        renderedBody: `${SCRIPT_FREE_HTML}\n\nSome *fallback* prose.\n\n<artifact type="text/html" title="Appendix"><body><h1>APPENDIX</h1></body></artifact>`,
      })
    );
    const { res, promise } = run(['r', 'rhero']);
    await promise;

    expect(res._getStatusCode()).toBe(200);
    const data = res._getData() as string;
    const hero = data.indexOf(HERO_CLASS);
    const prose = data.indexOf('<em>fallback</em>');
    const appendix = data.indexOf('src="/p/r/rhero?a=1"');
    expect(hero).toBeGreaterThan(-1);
    expect(prose).toBeGreaterThan(hero);
    expect(appendix).toBeGreaterThan(prose);
    // Hoisting reorders blocks, it never renumbers them: the lead artifact keeps index 0.
    expect(data).toContain('src="/p/r/rhero?a=0"');
    expect(data.split(HERO_CLASS).length - 1).toBe(1); // only the lead block is a hero
  });

  it('keeps prose-then-artifact order (no hero) when the reply does not open with an artifact', async () => {
    mockArtifactFindOne.mockReturnValue(
      reply({ publicId: 'rprose', slug: 'rprose', renderedBody: `Intro *prose* first.\n\n${SCRIPT_FREE_HTML}` })
    );
    const { res, promise } = run(['r', 'rprose']);
    await promise;

    expect(res._getStatusCode()).toBe(200);
    const data = res._getData() as string;
    expect(data).not.toContain(HERO_CLASS);
    expect(data.indexOf('<em>prose</em>')).toBeLessThan(data.indexOf('src="/p/r/rprose?a=0"'));
  });

  it('inlines AND heroes a leading artifact in a standalone ?export=html download', async () => {
    mockArtifactFindOne.mockReturnValue(
      reply({ publicId: 'rexport', slug: 'rexport', renderedBody: `${SCRIPT_FREE_HTML}\n\nFallback prose.` })
    );
    const { res, promise } = run(['r', 'rexport'], { exportAs: 'html' });
    await promise;

    expect(res._getStatusCode()).toBe(200);
    const data = res._getData() as string;
    expect(data).toContain(HERO_CLASS);
    expect(data).toContain('srcdoc="');
    expect(data).toContain('QUARTERLY_REPORT');
    expect(data).not.toContain('?a=0');
  });
});

describe('GET /api/publish/serve - fabfile embedded HTML artifact (#722)', () => {
  // A fabfile is literal file text (kept as escaped <pre>), but an embedded <artifact> block frames
  // via the same sandboxed ?a= path as the reply viewer. The leading text uses markdown syntax to
  // prove the fabfile branch does NOT marked-render it.
  const FAB_BODY =
    '# My File\n' +
    '<artifact identifier="w" type="text/html" title="Widget">' +
    '<!DOCTYPE html><html><body><h1>FAB_WIDGET</h1><script>window.fab=1</script></body></html>' +
    '</artifact>';

  const htmlFab = (over: Record<string, unknown> = {}) => ({
    publicId: 'fhtml',
    title: 'notes.md',
    visibility: 'public',
    ownerId: 'owner1',
    source: { kind: 'fabfile' },
    renderedBody: FAB_BODY,
    storageKeyPrefix: '',
    manifest: [],
    tier: 'user',
    scopeId: 's',
    slug: 'fhtml',
    ...over,
  });

  it('frames the embedded artifact and keeps the remaining fabfile text as literal escaped <pre> (not markdown)', async () => {
    mockArtifactFindOne.mockReturnValue(htmlFab());
    const { res, promise } = run(['f', 'fhtml']);
    await promise;

    expect(res._getStatusCode()).toBe(200);
    const data = res._getData() as string;
    expect(data).toContain(`sandbox="${VIEWER_SANDBOX}"`);
    expect(data).toContain('src="/p/f/fhtml?a=0"');
    // Non-artifact text stays literal in a <pre>: the markdown heading is NOT rendered to <h1>.
    expect(data).toContain('<pre class="b4m-pre">');
    expect(data).toContain('# My File');
    expect(data).not.toContain('<h1>My File</h1>');
    // The artifact's inner markup must NOT leak into the page (it lives in the iframe sub-doc).
    expect(data).not.toContain('FAB_WIDGET');
    const csp = res.getHeader('Content-Security-Policy') as string;
    expect(csp).toContain("script-src 'none'");
    expect(csp).toContain("frame-src 'self'");
  });

  it('serves the fabfile ?a= sub-document as a sandboxed HTML doc that runs the artifact JS in isolation', async () => {
    mockArtifactFindOne.mockReturnValue(htmlFab());
    const { res, promise } = run(['f', 'fhtml'], { a: '0' });
    await promise;

    expect(res._getStatusCode()).toBe(200);
    expect(res.getHeader('Content-Type')).toContain('text/html');
    expect(res._getData() as string).toContain('window.fab=1');
    const csp = res.getHeader('Content-Security-Policy') as string;
    expect(csp).toContain(`sandbox ${VIEWER_SANDBOX}`);
    expect(csp).not.toContain("script-src 'none'");
  });

  it('404s an out-of-range fabfile ?a= index', async () => {
    mockArtifactFindOne.mockReturnValue(htmlFab());
    const { res, promise } = run(['f', 'fhtml'], { a: '7' });
    await promise;
    expect(res._getStatusCode()).toBe(404);
  });

  it('renders a placeholder card (no iframe) for a non-embeddable fabfile artifact type, and 404s its ?a=', async () => {
    const reactFab = htmlFab({
      publicId: 'freact',
      slug: 'freact',
      renderedBody:
        '<artifact identifier="c" type="application/vnd.ant.react" title="Counter">export default function C(){return null}</artifact>',
    });
    mockArtifactFindOne.mockReturnValue(reactFab);

    const { res: pageRes, promise: pagePromise } = run(['f', 'freact']);
    await pagePromise;
    const page = pageRes._getData() as string;
    expect(page).toContain('b4m-artifact-card');
    expect(page).not.toContain('<iframe');

    const { res: subRes, promise: subPromise } = run(['f', 'freact'], { a: '0' });
    await subPromise;
    expect(subRes._getStatusCode()).toBe(404);
  });

  it('renders a placeholder card (not a frame) for a Bearer-gated org fabfile', async () => {
    const gated = htmlFab({
      publicId: 'f-org-html',
      slug: 'f-org-html',
      visibility: 'organization',
      tier: 'organization',
      scopeId: 'org_42',
    });
    mockArtifactFindOne.mockReturnValue(gated);
    const { res, promise } = run(['f', 'f-org-html'], { user: { id: 'member', organizationId: 'org_42' } });
    await promise;

    expect(res._getStatusCode()).toBe(200);
    const data = res._getData() as string;
    expect(data).toContain('b4m-artifact-card');
    expect(data).not.toContain('<iframe');
  });

  it('frames the fabfile artifact on a /a/{token} share, pointing the iframe back at the token path', async () => {
    mockArtifactFindOne.mockReturnValue(htmlFab({ publicId: 'f-shared', slug: 'f-shared' }));

    const { res: pageRes, promise: pagePromise } = run(['a', 'ftok']);
    await pagePromise;
    expect(pageRes._getStatusCode()).toBe(200);
    expect(pageRes._getData() as string).toContain('src="/a/ftok?a=0"');

    const { res: subRes, promise: subPromise } = run(['a', 'ftok'], { a: '0' });
    await subPromise;
    expect(subRes._getStatusCode()).toBe(200);
    expect(subRes._getData() as string).toContain('window.fab=1');
  });

  it('renders a plain-text fabfile (no artifact) as an escaped <pre>, unchanged - no iframe', async () => {
    const plain = htmlFab({
      publicId: 'fplain',
      slug: 'fplain',
      renderedBody: 'line one\nif (a < b && c) {}\nline three',
    });
    mockArtifactFindOne.mockReturnValue(plain);
    const { res, promise } = run(['f', 'fplain']);
    await promise;

    expect(res._getStatusCode()).toBe(200);
    const data = res._getData() as string;
    expect(data).toContain('<pre class="b4m-pre">');
    expect(data).not.toContain('<iframe');
    // Special chars are HTML-escaped, so the literal text is safe and preserved.
    expect(data).toContain('a &lt; b &amp;&amp; c');
  });

  it('keeps a ```-fenced code block in a fabfile VERBATIM in the <pre> (no fence promotion to a card)', async () => {
    // A fabfile is literal file text: a code fence in an uploaded markdown file is content, not an
    // artifact. Fabfiles parse with parseArtifacts (explicit <artifact> only), so - unlike a reply -
    // the fence is NOT hoisted into an "open in the app" card and must stay in the escaped <pre>.
    const fenced = htmlFab({
      publicId: 'ffence',
      slug: 'ffence',
      renderedBody: '# Cheatsheet\n\n```python\nimport numpy as np\ndef go():\n    print("hi")\n```\n',
    });
    mockArtifactFindOne.mockReturnValue(fenced);
    const { res, promise } = run(['f', 'ffence']);
    await promise;

    expect(res._getStatusCode()).toBe(200);
    const data = res._getData() as string;
    expect(data).toContain('<pre class="b4m-pre">');
    expect(data).not.toContain('<iframe');
    // The card CLASS is always in the page CSS; assert no card ELEMENT was emitted.
    expect(data).not.toContain('<div class="b4m-artifact-card"');
    // The fenced code stays literal in the <pre> (escaped), not extracted into an artifact.
    expect(data).toContain('import numpy as np');
    expect(data).toContain('```python');
  });
});

describe('GET /api/publish/serve - reply/fabfile organization visibility', () => {
  // Org-tier reply/fabfile records store the org id as scopeId; the gate authorizes a viewer
  // whose organizationId matches. This is the path #174 re-enables for reply/fabfile shares.
  const orgReply = (over: Record<string, unknown> = {}) => ({
    publicId: 'r-org',
    title: 'Org reply',
    visibility: 'organization',
    ownerId: 'owner1',
    source: { kind: 'reply' },
    renderedBody: '# Org only',
    storageKeyPrefix: '',
    manifest: [],
    tier: 'organization',
    scopeId: 'org_42',
    slug: 'r-org',
    ...over,
  });

  it('serves an org reply to a same-org member (200)', async () => {
    mockArtifactFindOne.mockReturnValue(orgReply());
    const { res, promise } = run(['r', 'r-org'], { user: { id: 'someone-else', organizationId: 'org_42' } });
    await promise;
    expect(res._getStatusCode()).toBe(200);
    expect(res._getData() as string).toContain('Org only');
  });

  it('403s an org reply for a viewer in a different org', async () => {
    mockArtifactFindOne.mockReturnValue(orgReply());
    const { res, promise } = run(['r', 'r-org'], { user: { id: 'someone-else', organizationId: 'org_99' } });
    await promise;
    expect(res._getStatusCode()).toBe(403);
  });

  it('serves the loader shell (not 401) for an anonymous nav to a gated org reply', async () => {
    // A top-level nav carries no Authorization header; the shell recovers the localStorage
    // JWT and re-fetches ?raw=1 - same path bundles use. See the loader-shell describe below.
    mockArtifactFindOne.mockReturnValue(orgReply());
    const { res, promise } = run(['r', 'r-org']);
    await promise;
    expect(res._getStatusCode()).toBe(200);
    expect(res._getData() as string).toContain(`<iframe id="b4m-frame" sandbox="${VIEWER_SANDBOX}"`);
  });

  it('serves an org fabfile to a same-org member (200)', async () => {
    mockArtifactFindOne.mockReturnValue(
      orgReply({ publicId: 'f-org', source: { kind: 'fabfile' }, renderedBody: 'org file body', slug: 'f-org' })
    );
    const { res, promise } = run(['f', 'f-org'], { user: { id: 'someone-else', organizationId: 'org_42' } });
    await promise;
    expect(res._getStatusCode()).toBe(200);
    expect(res._getData() as string).toContain('org file body');
  });

  it('403s an org fabfile for a viewer in a different org', async () => {
    mockArtifactFindOne.mockReturnValue(
      orgReply({ publicId: 'f-org', source: { kind: 'fabfile' }, renderedBody: 'org file body', slug: 'f-org' })
    );
    const { res, promise } = run(['f', 'f-org'], { user: { id: 'someone-else', organizationId: 'org_99' } });
    await promise;
    expect(res._getStatusCode()).toBe(403);
  });
});

describe('GET /api/publish/serve - gated reply/fabfile loader shell', () => {
  // Gated reply/fabfile pages are top-level navigations that carry no Authorization header, so
  // (like bundles) they get the public loader shell, whose script re-fetches ?raw=1 with the
  // localStorage JWT. This is what makes an org-shared reply/fabfile actually viewable in a
  // browser after being authorized by the gate.
  const gatedReply = (over = {}) => ({
    publicId: 'r-gated',
    title: 'Gated reply',
    visibility: 'organization',
    ownerId: 'owner1',
    source: { kind: 'reply' },
    renderedBody: '# Secret org reply',
    storageKeyPrefix: '',
    manifest: [],
    tier: 'organization',
    scopeId: 'org_42',
    slug: 'r-gated',
    ...over,
  });

  it('returns the loader shell (not 401) for an anonymous nav to a gated reply', async () => {
    mockArtifactFindOne.mockReturnValue(gatedReply());
    const { res, promise } = run(['r', 'r-gated']);
    await promise;
    expect(res._getStatusCode()).toBe(200);
    const data = res._getData() as string;
    expect(data).toContain(`<iframe id="b4m-frame" sandbox="${VIEWER_SANDBOX}"`);
    expect(data).not.toContain('allow-same-origin');
    expect(data).toContain("fetch('/api/auth/refreshToken'");
    expect(data).toContain("'raw=1'");
    // Shell must NOT leak the gated reply's content or title.
    expect(data).not.toContain('Secret org reply');
  });

  it('returns the loader shell for an anonymous nav to a gated fabfile', async () => {
    mockArtifactFindOne.mockReturnValue(
      gatedReply({ publicId: 'f-gated', source: { kind: 'fabfile' }, slug: 'f-gated' })
    );
    const { res, promise } = run(['f', 'f-gated']);
    await promise;
    expect(res._getStatusCode()).toBe(200);
    expect(res._getData() as string).toContain(`<iframe id="b4m-frame" sandbox="${VIEWER_SANDBOX}"`);
  });

  it('does NOT return the shell for a gated reply ?raw=1 with no credential (stays 401, no loop)', async () => {
    mockArtifactFindOne.mockReturnValue(gatedReply());
    const { res, promise } = run(['r', 'r-gated'], { raw: true });
    await promise;
    expect(res._getStatusCode()).toBe(401);
    expect(res._getData() as string).not.toContain('b4m-frame');
  });

  it('renders the reply for a gated ?raw=1 fetch from a same-org member (the shell re-fetch)', async () => {
    mockArtifactFindOne.mockReturnValue(gatedReply());
    const { res, promise } = run(['r', 'r-gated'], { raw: true, user: { id: 'member', organizationId: 'org_42' } });
    await promise;
    expect(res._getStatusCode()).toBe(200);
    const data = res._getData() as string;
    expect(data).toContain('Secret org reply');
    // The srcdoc-injected page keeps script-src 'none' via its own CSP meta (the shell's iframe
    // is allow-scripts, so this backstop must ride along in the HTML, not just the HTTP header).
    expect(data).toContain("script-src 'none'");
  });

  it('does NOT return the shell for a gated reply when authed-but-outside-org (stays 403)', async () => {
    mockArtifactFindOne.mockReturnValue(gatedReply());
    const { res, promise } = run(['r', 'r-gated'], { user: { id: 'outsider', organizationId: 'org_99' } });
    await promise;
    expect(res._getStatusCode()).toBe(403);
    expect(res._getData() as string).not.toContain('b4m-frame');
  });
});

describe('GET /api/publish/serve - version history (?v)', () => {
  const versioned = (over: Record<string, unknown> = {}) =>
    bundle({ sha256Index: 'curSHA', versions: [{ sha256Index: 'oldSHA' }, { sha256Index: 'curSHA' }], ...over });
  const dl = (key: string) =>
    Promise.resolve(
      Buffer.from(
        key.includes('versions/oldSHA.html') ? '<html><body>OLD</body></html>' : '<html><body>CURRENT</body></html>'
      )
    );

  it('app wrapper shows the switcher + points the iframe at the isolated origin for a known ?v', async () => {
    mockArtifactFindOne.mockReturnValue(versioned());
    mockDownload.mockImplementation(dl);
    const { res, promise } = run(['u', 'scope123', 'my-slug'], { v: 'oldSHA' });
    await promise;
    expect(res._getStatusCode()).toBe(200);
    const data = res._getData() as string;
    expect(data).toContain('src="https://pub1.usercontent.app.bike4mind.com/uc/u/scope123/my-slug?v=oldSHA"'); // ?v forwarded to the isolated origin
    expect(data).toContain('class="b4m-ver"'); // version switcher rendered
    expect(data).toContain('of 2'); // "v1 of 2"
    // Cold-path historical view is no-store so it can't poison the canonical
    // cache entry on a CDN policy that doesn't key on ?v.
    expect(res.getHeader('Cache-Control')).toContain('no-store');
  });

  it('isolated origin serves the archived index for a known ?v', async () => {
    mockArtifactFindOne.mockReturnValue(versioned());
    mockDownload.mockImplementation(dl);
    const { res, promise } = run(['u', 'scope123', 'my-slug'], { v: 'oldSHA', uc: 'pub1' });
    await promise;
    expect(res._getStatusCode()).toBe(200);
    expect(res._getData() as string).toContain('OLD'); // historical index served from versions/oldSHA.html
    expect(res.getHeader('Cache-Control')).toContain('no-store');
  });

  it('ignores an UNKNOWN ?v and serves current (no arbitrary archive read)', async () => {
    mockArtifactFindOne.mockReturnValue(versioned());
    mockDownload.mockImplementation(dl);
    const { res, promise } = run(['u', 'scope123', 'my-slug'], { v: 'evilSHA', uc: 'pub1' });
    await promise;
    const data = res._getData() as string;
    expect(data).toContain('CURRENT'); // fell back to index.html, not versions/evilSHA.html
    // ensure we never tried to read the attacker-supplied archive key
    expect(mockDownload.mock.calls.some((c: unknown[]) => String(c[0]).includes('versions/evilSHA'))).toBe(false);
  });

  it('shows no switcher for a single-version artifact', async () => {
    mockArtifactFindOne.mockReturnValue(bundle({ sha256Index: 'curSHA', versions: [{ sha256Index: 'curSHA' }] }));
    mockDownload.mockResolvedValue(Buffer.from('<html><body>only</body></html>'));
    const { res, promise } = run(['u', 'scope123', 'my-slug']);
    await promise;
    expect(res._getData() as string).not.toContain('class="b4m-ver"');
  });
});

describe('GET /api/publish/serve - public share agent readability', () => {
  it('injects og:*, twitter:*, description, canonical, and a link rel="alternate" on the public wrapper', async () => {
    mockArtifactFindOne.mockReturnValue(bundle({ description: 'A concise summary.' }));
    mockDownload.mockResolvedValue(
      Buffer.from('<html><head></head><body><p>Article body text for the noscript excerpt.</p></body></html>')
    );

    const { res, promise } = run(['u', 'scope123', 'my-slug']);
    await promise;

    expect(res._getStatusCode()).toBe(200);
    const data = res._getData() as string;
    expect(data).toContain('<meta name="description" content="A concise summary.">');
    expect(data).toContain('<meta property="og:title" content="My Artifact">');
    expect(data).toContain('<meta property="og:description" content="A concise summary.">');
    expect(data).toContain('<meta property="og:type" content="article">');
    expect(data).toContain('<meta property="og:url" content="https://app.bike4mind.com/p/u/scope123/my-slug">');
    expect(data).toContain('<meta name="twitter:card" content="summary">');
    expect(data).toContain('<link rel="canonical" href="https://app.bike4mind.com/p/u/scope123/my-slug">');
    expect(data).toContain(
      '<link rel="alternate" type="text/plain" href="https://app.bike4mind.com/p/u/scope123/my-slug?format=raw"'
    );
    // noscript body carries a title + the extracted body text (no author HTML) for non-JS clients.
    expect(data).toContain('<noscript>');
    expect(data).toContain('Article body text for the noscript excerpt.');
  });

  it('falls back to a body-derived description when the artifact has no description', async () => {
    mockArtifactFindOne.mockReturnValue(bundle()); // no description
    mockDownload.mockResolvedValue(Buffer.from('<html><body><p>Body-derived summary text.</p></body></html>'));

    const { res, promise } = run(['u', 'scope123', 'my-slug']);
    await promise;

    const data = res._getData() as string;
    expect(data).toContain('<meta property="og:description" content="Body-derived summary text.">');
  });

  it('does NOT emit agent-readable meta or noscript for a gated share (loader shell must stay blank)', async () => {
    // No credential -> gated bundle returns the loader shell. The shell must not leak the
    // artifact title/description; a request that DID have a credential goes through the
    // wrapper path but is still non-public, so we also assert no og:description leaks there.
    mockArtifactFindOne.mockReturnValue(
      bundle({ visibility: 'private', ownerId: 'owner1', description: 'secret summary' })
    );
    mockDownload.mockResolvedValue(Buffer.from('<html><body>ok</body></html>'));

    // Anonymous -> loader shell.
    const anon = run(['u', 'scope123', 'my-slug']);
    await anon.promise;
    const anonBody = anon.res._getData() as string;
    expect(anonBody).not.toContain('secret summary');
    expect(anonBody).not.toContain('og:description');
    expect(anonBody).not.toContain('link rel="alternate"');

    // Authorized owner -> wrapper. Still no agent-readable meta (gated shares aren't
    // an agent surface); the loader shell path is the only public disclosure surface.
    const owner = run(['u', 'scope123', 'my-slug'], { user: { id: 'owner1' } });
    await owner.promise;
    const ownerBody = owner.res._getData() as string;
    expect(ownerBody).not.toContain('og:description');
    expect(ownerBody).not.toContain('link rel="alternate"');
  });
});

describe('GET /api/publish/serve - link-card image and share-token card', () => {
  const IMAGE = 'https://cdn.example.com/share-card.png';
  const BODY = '<html><head></head><body><p>Private body text that must not unfurl.</p></body></html>';
  const reply = (over: Record<string, unknown> = {}) => ({
    publicId: 'r1',
    title: 'A reply',
    visibility: 'public',
    ownerId: 'owner1',
    source: { kind: 'reply' },
    renderedBody: 'Reply body text that must not unfurl on a token link.',
    storageKeyPrefix: '',
    manifest: [],
    tier: 'user',
    scopeId: 's',
    slug: 'x',
    ...over,
  });
  const headOf = (res: ReturnType<typeof run>['res']) => String(res._getData()).split('</head>')[0];

  beforeEach(() => {
    vi.stubEnv('PUBLISH_SHARE_IMAGE_URL', IMAGE);
    vi.stubEnv('APP_NAME', 'ExampleApp');
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('puts the default image on an open-public bundle as a large card', async () => {
    mockArtifactFindOne.mockReturnValue(bundle({ description: 'A concise summary.' }));
    mockDownload.mockResolvedValue(Buffer.from(BODY));

    const { res, promise } = run(['u', 'scope123', 'my-slug']);
    await promise;

    const head = headOf(res);
    expect(head).toContain(`<meta property="og:image" content="${IMAGE}">`);
    expect(head).toContain('<meta property="og:image:alt" content="ExampleApp">');
    expect(head).toContain('<meta name="twitter:card" content="summary_large_image">');
    expect(head).toContain(`<meta name="twitter:image" content="${IMAGE}">`);
  });

  it('emits no image and a small card when the deploy sets no image', async () => {
    vi.stubEnv('PUBLISH_SHARE_IMAGE_URL', '');
    mockArtifactFindOne.mockReturnValue(bundle());
    mockDownload.mockResolvedValue(Buffer.from(BODY));

    const { res, promise } = run(['u', 'scope123', 'my-slug']);
    await promise;

    const head = headOf(res);
    expect(head).not.toMatch(/og:image|twitter:image/);
    expect(head).toContain('<meta name="twitter:card" content="summary">');
  });

  it.each([
    ['public', {}],
    ['private', { visibility: 'private' }],
  ])('gives a %s bundle reached by token the author card, never body text or the token', async (_label, over) => {
    mockArtifactFindOne.mockReturnValue(bundle({ description: 'Author summary.', ...over }));
    mockDownload.mockResolvedValue(Buffer.from(BODY));

    const { res, promise } = run(['a', 'tok123']);
    await promise;

    expect(res._getStatusCode()).toBe(200);
    const head = headOf(res);
    expect(head).toContain('<meta property="og:title" content="My Artifact">');
    expect(head).toContain(
      '<meta property="og:description" content="Author summary. - Build and share with ExampleApp.">'
    );
    expect(head).toContain('<meta property="og:type" content="article">');
    expect(head).toContain('<meta property="og:site_name" content="ExampleApp">');
    expect(head).toContain(`<meta property="og:image" content="${IMAGE}">`);
    expect(head).toContain('<meta name="twitter:card" content="summary_large_image">');
    expect(head).not.toContain('Private body text');
    expect(head).not.toContain('tok123');
    expect(head).not.toMatch(/og:url|rel="canonical"|rel="alternate"/);
    expect(String(res._getData())).not.toContain('<noscript>');
  });

  it('falls back to the brand line, not body text, when a token-linked bundle has no description', async () => {
    mockArtifactFindOne.mockReturnValue(bundle());
    mockDownload.mockResolvedValue(Buffer.from(BODY));

    const { res, promise } = run(['a', 'tok123']);
    await promise;

    const head = headOf(res);
    expect(head).toContain('<meta property="og:description" content="Build and share with ExampleApp.">');
    expect(head).not.toContain('<meta name="description"');
    expect(head).not.toContain('Private body text');
  });

  it('gives a gated token link no card, even once the passphrase is proven', async () => {
    const { signGateToken } = await import('@bike4mind/server-utils/services/publish/publishGateToken');
    mockArtifactFindOne.mockReturnValue(bundle({ accessGate: { kind: 'passphrase' }, description: 'Gated summary.' }));
    mockDownload.mockResolvedValue(Buffer.from(BODY));

    const { res, promise } = run(['a', 'tok123'], { cookie: `b4m_pg_pub1=${signGateToken({ publicId: 'pub1' })}` });
    await promise;

    expect(res._getStatusCode()).toBe(200);
    const head = headOf(res);
    expect(head).not.toMatch(/og:|twitter:/);
    expect(head).not.toContain('Gated summary.');
  });

  it('gives an open-public reply the full card, with a canonical and plain-text alternate', async () => {
    mockArtifactFindOne.mockReturnValue(reply({ description: 'Reply summary.' }));

    const { res, promise } = run(['r', 'r1']);
    await promise;

    const head = headOf(res);
    expect(head).toContain('<meta name="description" content="Reply summary.">');
    expect(head).toContain('<meta property="og:url" content="https://app.bike4mind.com/p/r/r1">');
    expect(head).toContain('<link rel="canonical" href="https://app.bike4mind.com/p/r/r1">');
    expect(head).toContain('href="https://app.bike4mind.com/p/r/r1?format=raw"');
    expect(head).toContain(`<meta property="og:image" content="${IMAGE}">`);
    expect(head).not.toContain('Shared from');
  });

  it('describes an open-public reply with no description from its body', async () => {
    mockArtifactFindOne.mockReturnValue(reply());

    const { res, promise } = run(['r', 'r1']);
    await promise;

    expect(headOf(res)).toContain(
      '<meta name="description" content="Reply body text that must not unfurl on a token link.">'
    );
  });

  it.each([
    ['public', {}],
    ['private', { visibility: 'private' }],
  ])('gives a %s reply reached by token the author card only', async (_label, over) => {
    mockArtifactFindOne.mockReturnValue(reply(over));

    const { res, promise } = run(['a', 'tok123']);
    await promise;

    expect(res._getStatusCode()).toBe(200);
    const head = headOf(res);
    expect(head).toContain(`<meta property="og:image" content="${IMAGE}">`);
    expect(head).toContain('<meta property="og:description" content="Build and share with ExampleApp.">');
    expect(head).not.toContain('Reply body text');
    expect(head).not.toMatch(/og:url|rel="canonical"|rel="alternate"/);
  });

  it.each(['reply', 'fabfile'] as const)(
    'uses the recovered %s viewer title on both public and token cards',
    async kind => {
      for (const title of ['<artifact identifier="named" title="Recovered name">', '']) {
        for (const token of [false, true]) {
          mockArtifactFindOne.mockReturnValue(
            reply({
              source: { kind },
              title,
              renderedBody:
                '<artifact identifier="named" type="text/html" title="Recovered name"><p>Inner artifact</p></artifact>',
            })
          );
          const { res, promise } = run(token ? ['a', 'tok123'] : [kind === 'reply' ? 'r' : 'f', 'r1']);
          await promise;
          const head = headOf(res);
          expect(res._getStatusCode()).toBe(200);
          expect(head).toContain('<title>Recovered name</title>');
          expect(head).toContain('<meta property="og:title" content="Recovered name">');
          expect(head).toContain('<meta name="twitter:title" content="Recovered name">');
          expect(head).not.toContain('&lt;artifact');
          if (token) {
            expect(head).not.toContain('Inner artifact');
            expect(head).not.toMatch(/og:url|rel="canonical"|rel="alternate"/);
          }
        }
      }
    }
  );

  it.each(['reply', 'fabfile'] as const)(
    'retains explicit custom %s titles and literal recovered artifact names',
    async kind => {
      for (const token of [false, true]) {
        for (const [title, expected] of [
          ['*Draft* v2', '*Draft* v2'],
          ['', '*Report*'],
        ] as const) {
          mockArtifactFindOne.mockReturnValue(
            reply({
              source: { kind },
              title,
              renderedBody:
                '<artifact identifier="named" type="text/html" title="*Report*"><p>Inner</p></artifact>\n\n*Report*',
            })
          );
          const { res, promise } = run(token ? ['a', 'tok123'] : [kind === 'reply' ? 'r' : 'f', 'r1']);
          await promise;
          const head = headOf(res);
          expect(head).toContain(`<title>${expected}</title>`);
          expect(head).toContain(`<meta property="og:title" content="${expected}">`);
          expect(head).toContain(`<meta name="twitter:title" content="${expected}">`);
        }
      }
    }
  );

  it.each([
    ['if (a < b && c > d) return;', 'if (a &lt; b &amp;&amp; c &gt; d) return;'],
    ['&lt; &#39; &amp;', '&amp;lt; &amp;#39; &amp;amp;'],
    ['<script>literal file text</script>', '&lt;script&gt;literal file text&lt;/script&gt;'],
    ['"quoted" & comparison', '&quot;quoted&quot; &amp; comparison'],
  ])('keeps literal fabfile text in the public description: %s', async (body, escaped) => {
    mockArtifactFindOne.mockReturnValue(reply({ source: { kind: 'fabfile' }, title: 'check.ts', renderedBody: body }));
    const { res, promise } = run(['f', 'r1']);
    await promise;
    expect(headOf(res)).toContain(`<meta name="description" content="${escaped}">`);
    expect(headOf(res)).toContain(
      `<meta property="og:description" content="${escaped} - Build and share with ExampleApp.">`
    );
    expect(String(res._getData())).toContain(`<pre class="b4m-pre">${escaped}</pre>`);
  });

  it('keeps an author description ahead of a literal fabfile fallback and excludes embedded artifact content', async () => {
    mockArtifactFindOne.mockReturnValue(
      reply({ source: { kind: 'fabfile' }, description: 'Author text.', renderedBody: 'if (a < b && c > d) return;' })
    );
    const author = run(['f', 'r1']);
    await author.promise;
    expect(headOf(author.res)).toContain('<meta name="description" content="Author text.">');
    mockArtifactFindOne.mockReturnValue(
      reply({
        source: { kind: 'fabfile' },
        renderedBody:
          'Outside text\n<artifact identifier="x" type="text/html" title="X"><p>Inner secret</p></artifact>',
      })
    );
    const publicFile = run(['f', 'r1']);
    await publicFile.promise;
    expect(headOf(publicFile.res)).toContain('<meta name="description" content="Outside text">');
    expect(headOf(publicFile.res)).not.toContain('Inner secret');
    const tokenFile = run(['a', 'tok123']);
    await tokenFile.promise;
    expect(headOf(tokenFile.res)).not.toContain('Outside text');
    expect(headOf(tokenFile.res)).not.toContain('Inner secret');
  });
});

describe('GET /api/publish/serve - ?format=raw plain-text alternate', () => {
  it('serves a public bundle as text/plain with title + description + body excerpt', async () => {
    mockArtifactFindOne.mockReturnValue(bundle({ description: 'A summary.' }));
    mockDownload.mockResolvedValue(
      Buffer.from(
        '<html><head><style>.a{}</style></head><body><script>evil()</script><h1>Ignore</h1><p>The article body.</p></body></html>'
      )
    );

    const { res, promise } = run(['u', 'scope123', 'my-slug'], { format: 'raw' });
    await promise;

    expect(res._getStatusCode()).toBe(200);
    expect(res.getHeader('Content-Type')).toBe('text/plain; charset=utf-8');
    expect(res.getHeader('X-Content-Type-Options')).toBe('nosniff');
    const csp = res.getHeader('Content-Security-Policy') as string;
    expect(csp).toContain("default-src 'none'");
    expect(csp).toContain('sandbox');
    const body = res._getData() as string;
    expect(body).toContain('# My Artifact');
    expect(body).toContain('A summary.');
    expect(body).toContain('The article body.');
    // Script/style contents were stripped, not surfaced as text.
    expect(body).not.toContain('evil()');
    expect(body).not.toContain('.a{}');
  });

  it('serves a public reply as text/plain with renderedBody', async () => {
    mockArtifactFindOne.mockReturnValue({
      publicId: 'r1',
      title: 'A reply',
      visibility: 'public',
      ownerId: 'owner1',
      source: { kind: 'reply' },
      renderedBody: '# Hello world\n\nBody markdown.',
      storageKeyPrefix: '',
      manifest: [],
      tier: 'user',
      scopeId: 's',
      slug: 'x',
    });

    const { res, promise } = run(['r', 'r1'], { format: 'raw' });
    await promise;

    expect(res._getStatusCode()).toBe(200);
    expect(res.getHeader('Content-Type')).toBe('text/plain; charset=utf-8');
    const body = res._getData() as string;
    expect(body).toContain('# A reply');
    expect(body).toContain('# Hello world');
    expect(body).toContain('Body markdown.');
  });

  // The map fence refers to places by id only - the served artifact must carry its own
  // citables snapshot to resolve them, since the source Quest may since have changed or
  // been deleted (#3250 follow-up).
  it('resolves a b4m_map fence using the artifact citables snapshot, dropping an unresolved id', async () => {
    mockArtifactFindOne.mockReturnValue({
      publicId: 'r2',
      title: 'A map reply',
      visibility: 'public',
      ownerId: 'owner1',
      source: { kind: 'reply' },
      renderedBody:
        'Here are some options.\n\n```b4m_map\n{"places":[{"id":"place-1","name":"Barr"},{"id":"invented","name":"Fake"}]}\n```\n',
      citables: [
        {
          id: 'place:place-1',
          type: 'web_url',
          title: 'Barr',
          metadata: { place: { id: 'place-1', name: 'Barr', lat: 55.67, lng: 12.57 } },
        },
      ],
      storageKeyPrefix: '',
      manifest: [],
      tier: 'user',
      scopeId: 's',
      slug: 'y',
    });

    const { res, promise } = run(['r', 'r2'], { format: 'raw' });
    await promise;

    const body = res._getData() as string;
    expect(body).toContain('Barr');
    expect(body).toContain('Open in Google Maps');
    expect(body).not.toContain('Fake');
    expect(body).not.toContain('invented');
    expect(body).not.toContain('b4m_map');
  });

  it('returns 404 for ?format=raw on a private bundle (never a raw leak of gated content)', async () => {
    mockArtifactFindOne.mockReturnValue(bundle({ visibility: 'private', ownerId: 'owner1' }));

    // Even the owner (who could otherwise view it) gets 404 - format=raw is a public surface only.
    const { res, promise } = run(['u', 'scope123', 'my-slug'], { format: 'raw', user: { id: 'owner1' } });
    await promise;
    expect(res._getStatusCode()).toBe(404);
    expect(mockDownload).not.toHaveBeenCalled();
  });

  it('does NOT return the loader shell for anonymous ?format=raw on a private bundle', async () => {
    // The loader shell is a UI surface; ?format=raw is a text/plain API surface. An anonymous
    // caller asking for the raw variant of a private artifact should get the visibility gate's
    // hard status (401), not an HTML shell that violates the Accept contract. Also ensures we
    // never accidentally set up a code path where the shell could carry artifact bytes.
    mockArtifactFindOne.mockReturnValue(bundle({ visibility: 'private', ownerId: 'owner1' }));
    const { res, promise } = run(['u', 'scope123', 'my-slug'], { format: 'raw' });
    await promise;
    expect(res._getStatusCode()).toBe(401);
    const body = res._getData() as string;
    expect(body).not.toContain('<iframe');
    expect(body).not.toContain('<html');
  });

  it('returns 404 for ?format=raw on a private reply', async () => {
    mockArtifactFindOne.mockReturnValue({
      publicId: 'r1',
      title: 'private reply',
      visibility: 'private',
      ownerId: 'owner1',
      source: { kind: 'reply' },
      renderedBody: 'secret',
      storageKeyPrefix: '',
      manifest: [],
      tier: 'user',
      scopeId: 's',
      slug: 'x',
    });

    const { res, promise } = run(['r', 'r1'], { format: 'raw', user: { id: 'owner1' } });
    await promise;
    expect(res._getStatusCode()).toBe(404);
    const body = res._getData() as string;
    expect(body).not.toContain('secret');
  });
});

describe('GET /api/publish/serve - comment pin bridge', () => {
  const BRIDGE_MARKER = 'pin-dropped'; // distinctive to the injected pin-bridge script
  const WIDGET_MOUNT = 'b4m-annotate-root'; // the wrapper comment-overlay mount node

  it('app wrapper carries the trusted overlay; the bridge lives on the isolated origin', async () => {
    mockArtifactFindOne.mockReturnValue(bundle({ commentPolicy: 'open' }));
    mockDownload.mockResolvedValue(Buffer.from('<html><head></head><body><h1>Hi</h1></body></html>'));

    const { res, promise } = run(['u', 'scope123', 'my-slug']);
    await promise;

    const data = res._getData() as string;
    expect(data).toContain(WIDGET_MOUNT); // trusted overlay injected into the wrapper (app origin)
    expect(data).toContain('/api/publish/widget');
    // The bridge rides INSIDE the bundle, which now lives on the isolated origin - not the wrapper.
    expect(data).not.toContain(BRIDGE_MARKER);
  });

  it('injects the pin bridge into the isolated-origin bundle when comments are enabled', async () => {
    mockArtifactFindOne.mockReturnValue(bundle({ commentPolicy: 'open' }));
    mockDownload.mockResolvedValue(Buffer.from('<html><head></head><body><h1>Hi</h1></body></html>'));

    const { res, promise } = run(['u', 'scope123', 'my-slug'], { uc: 'pub1' });
    await promise;

    const data = res._getData() as string;
    expect(data).toContain(BRIDGE_MARKER); // bridge injected into the isolated bundle document
    expect(data).not.toContain(WIDGET_MOUNT); // the trusted overlay never crosses into the isolated origin
  });

  describe('pin bridge click capture (executed in jsdom)', () => {
    const BODY = '<h1 id="h">  Hello \n  world </h1><p id="blank">   </p><p id="p">para</p><div id="long"></div>';

    /** Serve a bundle, run the injected bridge in a jsdom window, drop a pin on `targetId` (or body/html). */
    const dropPin = async (target: string, tweak?: (doc: Document) => void) => {
      mockArtifactFindOne.mockReturnValue(bundle({ commentPolicy: 'open' }));
      mockDownload.mockResolvedValue(Buffer.from(`<html><body>${BODY}</body></html>`));
      const { res, promise } = run(['u', 'scope123', 'my-slug'], { uc: 'pub1' });
      await promise;
      const html = res._getData() as string;
      const script = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)]
        .map(m => m[1])
        .find(c => c.includes('pin-dropped'));
      expect(script).toBeTruthy();

      const dom = new JSDOM(html.replace(/<script>[\s\S]*?<\/script>/g, ''), { runScripts: 'outside-only' });
      const { window } = dom;
      const posted: Record<string, unknown>[] = [];
      // Top-level jsdom has parent === window, so the bridge's parent.postMessage lands here.
      window.postMessage = ((m: Record<string, unknown>) => void posted.push(m)) as typeof window.postMessage;
      tweak?.(window.document);
      window.eval(script as string);
      window.dispatchEvent(new window.MessageEvent('message', { data: { b4m: 'pinmode', on: true }, source: window }));
      const el =
        target === 'body'
          ? window.document.body
          : target === 'html'
            ? window.document.documentElement
            : window.document.getElementById(target)!;
      el.dispatchEvent(new window.MouseEvent('click', { bubbles: true, cancelable: true }));
      return posted.filter(m => m.b4m === 'pin-dropped');
    };

    it('posts the target text, whitespace-collapsed and trimmed', async () => {
      const [m] = await dropPin('h');
      expect(m).toMatchObject({ b4m: 'pin-dropped', text: 'Hello world' });
    });

    it('caps the text at ANNOTATION_ANCHOR_TEXT_MAX', async () => {
      const [m] = await dropPin('long', doc => {
        doc.getElementById('long')!.textContent = 'a'.repeat(ANNOTATION_ANCHOR_TEXT_MAX + 300);
      });
      expect(m.text).toBe('a'.repeat(ANNOTATION_ANCHOR_TEXT_MAX));
    });

    it('omits text for an empty or whitespace-only target but still posts the pin', async () => {
      const msgs = await dropPin('blank');
      expect(msgs).toHaveLength(1);
      expect(msgs[0]).not.toHaveProperty('text');
      expect(msgs[0]).toMatchObject({ x: expect.any(Number), y: expect.any(Number) });
    });

    it('omits text when the click lands on body or html (empty page space)', async () => {
      for (const t of ['body', 'html']) {
        const msgs = await dropPin(t);
        expect(msgs).toHaveLength(1);
        expect(msgs[0]).not.toHaveProperty('text');
      }
    });

    it('still posts the pin when reading the target text throws', async () => {
      const msgs = await dropPin('p', doc => {
        Object.defineProperty(doc.getElementById('p')!, 'textContent', {
          get() {
            throw new Error('author getter');
          },
        });
      });
      expect(msgs).toHaveLength(1);
      expect(msgs[0]).toMatchObject({ b4m: 'pin-dropped' });
      expect(msgs[0]).not.toHaveProperty('text');
    });
  });

  it('injects NO bridge or overlay when comments are disabled (default)', async () => {
    mockArtifactFindOne.mockReturnValue(bundle()); // no commentPolicy -> 'none'
    mockDownload.mockResolvedValue(Buffer.from('<html><head></head><body><h1>Hi</h1></body></html>'));

    const { res, promise } = run(['u', 'scope123', 'my-slug']);
    await promise;

    const data = res._getData() as string;
    expect(data).not.toContain(BRIDGE_MARKER);
    expect(data).not.toContain(WIDGET_MOUNT);
  });

  it('injects the bridge into the ?raw=1 srcdoc too (loader-shell path)', async () => {
    mockArtifactFindOne.mockReturnValue(bundle({ commentPolicy: 'open' }));
    mockDownload.mockResolvedValue(Buffer.from('<html><head></head><body><h1>Hi</h1></body></html>'));

    const { res, promise } = run(['u', 'scope123', 'my-slug'], { raw: true });
    await promise;

    expect(res._getData() as string).toContain(BRIDGE_MARKER);
  });
});

describe('GET /api/publish/serve - /a/<shareToken> no-sign-in links', () => {
  it.each([':path*', 'x'.repeat(65)])('404s the malformed token %j without a database lookup', async token => {
    mockArtifactFindOne.mockClear();
    const { res, promise } = run(['a', token]);
    await promise;
    expect(res._getStatusCode()).toBe(404);
    expect(mockArtifactFindOne).not.toHaveBeenCalled();
  });

  it('serves a public bundle via token: same-origin srcdoc + <base> at /a, noindex + no-store', async () => {
    mockArtifactFindOne.mockReturnValue(bundle());
    mockDownload.mockResolvedValue(Buffer.from('<html><head></head><body><h1>Hi</h1></body></html>'));

    const { res, promise } = run(['a', 'tok123']);
    await promise;

    expect(res._getStatusCode()).toBe(200);
    const data = res._getData() as string;
    // Same-origin sandbox model - never the cross-origin usercontent embed.
    expect(data).toContain('srcdoc=');
    expect(data).not.toContain('usercontent.app.bike4mind.com');
    // <base> points assets back through the token path so they self-authorize. It lives
    // inside the srcdoc attribute, so its quotes are HTML-escaped in the wrapper.
    expect(data).toContain('<base href=&quot;https://app.bike4mind.com/a/tok123/&quot;>');
    // Always noindex; never the public SEO/raw surface.
    expect(data).toContain('<meta name="robots" content="noindex,nofollow">');
    expect(data).not.toContain('link rel="alternate"');
    expect(res.getHeader('X-Robots-Tag')).toBe('noindex, nofollow');
    expect(res.getHeader('Referrer-Policy')).toBe('no-referrer');
    expect(res.getHeader('Cache-Control')).toContain('no-store');
  });

  it('grants read to a PRIVATE bundle via token (possession is the capability), using <base> not inlining', async () => {
    mockArtifactFindOne.mockReturnValue(
      bundle({
        visibility: 'private',
        ownerId: 'owner1',
        manifest: [
          { path: 'index.html', mimeType: 'text/html' },
          { path: 'logo.png', mimeType: 'image/png' },
        ],
      })
    );
    mockDownload.mockResolvedValue(Buffer.from('<html><head></head><body><img src="logo.png"></body></html>'));

    // No credential at all - the token alone authorizes the read.
    const { res, promise } = run(['a', 'tok123']);
    await promise;

    expect(res._getStatusCode()).toBe(200);
    const data = res._getData() as string;
    expect(data).toContain('<base href=&quot;https://app.bike4mind.com/a/tok123/&quot;>');
    expect(data).not.toContain('data:image/png;base64,'); // share never inlines - assets self-authorize via the token
    expect(data).not.toContain('b4m-frame'); // no loader shell on the share path
  });

  describe('link expiry', () => {
    const HOUR_MS = 60 * 60 * 1000;
    const entryId = 'entry-tok123';
    // Stands in for shareTokenFilter's Mongo semantics (pinned against real Mongo in
    // PublishedArtifactModel.shareToken.test.ts): the row resolves only while the entry is live.
    function serveIfLive(expiresAt: Date | null | undefined) {
      const artifact = bundle({
        shareTokens: [{ _id: entryId, token: 'tok123', createdAt: new Date(), revokedAt: null, expiresAt }],
      });
      mockArtifactFindOne.mockImplementation(() => {
        const entry = artifact.shareTokens[0];
        return !entry.expiresAt || entry.expiresAt > new Date() ? artifact : null;
      });
      mockDownload.mockResolvedValue(Buffer.from('<html><head></head><body><h1>Hi</h1></body></html>'));
    }

    it('404s an expired link', async () => {
      serveIfLive(new Date(Date.now() - HOUR_MS));
      const { res, promise } = run(['a', 'tok123']);
      await promise;
      expect(res._getStatusCode()).toBe(404);
    });

    it.each([
      ['an unexpired', new Date(Date.now() + HOUR_MS)],
      ['a no-expiry', null],
    ])('serves %s link and counts the view against its entry', async (_label, expiresAt) => {
      serveIfLive(expiresAt);
      const { res, promise } = run(['a', 'tok123']);
      await promise;
      expect(res._getStatusCode()).toBe(200);
      expect(mockRecordView).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ arrayFilters: [{ 'entry._id': entryId }] }),
        expect.any(Date)
      );
    });
  });

  it('404s an unknown/revoked token (never 401/403, no enumeration signal)', async () => {
    mockArtifactFindOne.mockReturnValue(null);

    const { res, promise } = run(['a', 'gone']);
    await promise;

    expect(res._getStatusCode()).toBe(404);
    expect(mockDownload).not.toHaveBeenCalled();
  });

  describe('not-found page for a browser', () => {
    const BROWSER_ACCEPT = 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8';
    const notFoundBody = async (segments: string[], accept?: string) => {
      const { res, promise } = run(segments, { accept });
      await promise;
      return res;
    };

    it('renders the same HTML 404 for an unknown or revoked token, a malformed token and a removed owner', async () => {
      mockArtifactFindOne.mockReturnValue(null);
      const unknown = await notFoundBody(['a', 'gone'], BROWSER_ACCEPT);
      const malformed = await notFoundBody(['a', ':path*'], BROWSER_ACCEPT);
      mockArtifactFindOne.mockReturnValue(bundle({ shareToken: 'tok' }));
      mockUserFindById.mockReturnValueOnce(null);
      const ownerGone = await notFoundBody(['a', 'tok'], BROWSER_ACCEPT);

      for (const res of [unknown, malformed, ownerGone]) {
        expect(res._getStatusCode()).toBe(404);
        expect(res.getHeader('Content-Type')).toBe('text/html; charset=utf-8');
        expect(res.getHeader('Cache-Control')).toBe('no-store');
        expect(res.getHeader('Referrer-Policy')).toBe('no-referrer');
        expect(res.getHeader('X-Robots-Tag')).toBe('noindex, nofollow');
        expect(res.getHeader('Vary')).toBe('Accept');
        expect(res._getData()).toContain('This link is no longer available');
      }
      // Byte-identical, so the page never hints which case it was.
      expect(malformed._getData()).toBe(unknown._getData());
      expect(ownerGone._getData()).toBe(unknown._getData());
      expect(unknown._getData()).not.toMatch(/revoked|expired|gone/i);
    });

    it.each([undefined, '*/*', 'application/json'])('keeps the JSON body for Accept %j', async accept => {
      mockArtifactFindOne.mockReturnValue(null);
      const res = await notFoundBody(['a', 'gone'], accept);
      expect(res._getStatusCode()).toBe(404);
      expect(res._getJSONData()).toEqual({ error: 'Not found' });
      expect(res.getHeader('Vary')).toBe('Accept');
      expect(res.getHeader('Cache-Control')).toBe('no-store');
    });
  });

  it('serves a bundle asset through the token path with no-store + noindex', async () => {
    mockArtifactFindOne.mockReturnValue(
      bundle({
        manifest: [
          { path: 'index.html', mimeType: 'text/html' },
          { path: 'logo.png', mimeType: 'image/png' },
        ],
      })
    );
    mockDownload.mockResolvedValue(Buffer.from('PNGBYTES'));

    const { res, promise } = run(['a', 'tok123', 'logo.png']);
    await promise;

    expect(res._getStatusCode()).toBe(200);
    expect(res.getHeader('Content-Type')).toBe('image/png');
    expect(res.getHeader('Cache-Control')).toContain('no-store');
    expect(res.getHeader('X-Robots-Tag')).toBe('noindex, nofollow');
  });

  it('disables ?format=raw on a share link (no plain-text surface)', async () => {
    mockArtifactFindOne.mockReturnValue(bundle());
    mockDownload.mockResolvedValue(Buffer.from('<html><head></head><body>ok</body></html>'));

    const { res, promise } = run(['a', 'tok123'], { format: 'raw' });
    await promise;

    expect(res._getStatusCode()).toBe(200);
    // Not honored: returns the HTML wrapper, not the text/plain alternate.
    expect(res.getHeader('Content-Type')).toBe('text/html; charset=utf-8');
  });

  it('renders a reply via token with the viewer page + noindex meta', async () => {
    mockArtifactFindOne.mockReturnValue({
      publicId: 'r1',
      title: 'A reply',
      visibility: 'public',
      ownerId: 'owner1',
      source: { kind: 'reply' },
      renderedBody: '# Hello world',
      storageKeyPrefix: '',
      manifest: [],
      tier: 'user',
      scopeId: 's',
      slug: 'x',
    });

    const { res, promise } = run(['a', 'tokreply']);
    await promise;

    expect(res._getStatusCode()).toBe(200);
    const data = res._getData() as string;
    expect(data).toContain('Hello world');
    expect(data).toContain('<meta name="robots" content="noindex,nofollow">');
    expect(res.getHeader('Cache-Control')).toContain('no-store');
  });
});

describe('GET /api/publish/serve - access gates (issue #383)', () => {
  const passphraseGated = () => bundle({ accessGate: { kind: 'passphrase' } });

  it('passphrase-gated navigation with no proof returns the PUBLIC prompt shell, uncached', async () => {
    mockArtifactFindOne.mockReturnValue(passphraseGated());

    const { res, promise } = run(['u', 'scope123', 'my-slug']);
    await promise;

    expect(res._getStatusCode()).toBe(200);
    const data = res._getData() as string;
    expect(data).toContain('passphrase-protected');
    expect(data).toContain('/api/publish/gate/passphrase');
    // Static shell: no artifact data leaks to an anonymous viewer.
    expect(data).not.toContain('My Artifact');
    expect(data).not.toContain('pub1');
    expect(res.getHeader('Cache-Control')).toBe('no-store');
    expect(res.getHeader('X-Robots-Tag')).toBe('noindex, nofollow');
    // The credential-input page must not be frame-able (clickjacking).
    const csp = res.getHeader('Content-Security-Policy') as string;
    expect(csp).toContain("frame-ancestors 'self'");
    expect(csp).toContain("form-action 'self'");
    // Framed fallback: inside a sandboxed iframe the form cannot submit, so the
    // shell script swaps it for open-in-own-tab guidance instead of a dead end.
    expect(data).toContain('window.top !== window.self');
    expect(data).toContain('cannot be unlocked inside an embedded view');
  });

  it('a valid per-artifact proof cookie unlocks the gated bundle - served like a gated (non-public) page', async () => {
    const { signGateToken } = await import('@bike4mind/server-utils/services/publish/publishGateToken');
    mockArtifactFindOne.mockReturnValue(passphraseGated());
    mockDownload.mockResolvedValue(Buffer.from('<html><head></head><body><h1>Secret page</h1></body></html>'));

    const token = signGateToken({ publicId: 'pub1' });
    const { res, promise } = run(['u', 'scope123', 'my-slug'], { cookie: `b4m_pg_pub1=${token}` });
    await promise;

    expect(res._getStatusCode()).toBe(200);
    // Gated-public must NOT serve like open-public: no CDN caching, no isolated
    // public origin (srcdoc wrapper instead of the usercontent iframe).
    expect(res.getHeader('Cache-Control')).toBe('private, no-store, must-revalidate');
    const data = res._getData() as string;
    expect(data).not.toContain('usercontent.app.bike4mind.com');
    // Same-page # links must scroll in place: an iframe re-navigation would drop the
    // SameSite proof cookie and dead-end at the prompt shell inside the sandbox.
    expect(data).toContain("b4m:'fragment'"); // helper inside the srcdoc
    expect(data).toContain("b4m:'hash'"); // bridge in the wrapper
    expect(data).toContain('&quot;paths&quot;:[&quot;/p/u/scope123/my-slug&quot;]'); // config, srcdoc-attr escaped
  });

  it('a proof for a DIFFERENT artifact does not unlock (re-prompts instead)', async () => {
    const { signGateToken } = await import('@bike4mind/server-utils/services/publish/publishGateToken');
    mockArtifactFindOne.mockReturnValue(passphraseGated());

    const token = signGateToken({ publicId: 'someOtherArtifact' });
    const { res, promise } = run(['u', 'scope123', 'my-slug'], { cookie: `b4m_pg_pub1=${token}` });
    await promise;

    expect(res._getStatusCode()).toBe(200);
    expect(res._getData() as string).toContain('passphrase-protected');
  });

  it('?raw=1 and asset requests hard-fail the passphrase gate (no shell, no loop)', async () => {
    mockArtifactFindOne.mockReturnValue(passphraseGated());

    const raw = run(['u', 'scope123', 'my-slug'], { raw: true });
    await raw.promise;
    expect(raw.res._getStatusCode()).toBe(401);

    mockArtifactFindOne.mockReturnValue(passphraseGated());
    const asset = run(['u', 'scope123', 'my-slug', 'style.css']);
    await asset.promise;
    expect(asset.res._getStatusCode()).toBe(401);
  });

  it('owner bypasses their own passphrase gate without a proof', async () => {
    mockArtifactFindOne.mockReturnValue(passphraseGated());
    mockDownload.mockResolvedValue(Buffer.from('<html><head></head><body><h1>Mine</h1></body></html>'));

    const { res, promise } = run(['u', 'scope123', 'my-slug'], { user: { id: 'owner1' } });
    await promise;
    expect(res._getStatusCode()).toBe(200);
    expect(res._getData() as string).not.toContain('passphrase-protected');
  });

  it('domain-gated anonymous navigation gets the JWT loader shell (sign-in path), not the passphrase prompt', async () => {
    mockArtifactFindOne.mockReturnValue(bundle({ accessGate: { kind: 'domain', allowedDomains: ['acme.com'] } }));

    const { res, promise } = run(['u', 'scope123', 'my-slug']);
    await promise;

    expect(res._getStatusCode()).toBe(200);
    const data = res._getData() as string;
    expect(data).not.toContain('passphrase-protected');
    // The standard gated-bundle loader shell re-fetches ?raw=1 with the viewer's JWT.
    expect(data).toContain('raw=1');
  });
});

describe('GET /api/publish/serve - isolated /uc origin is open-public-only', () => {
  it('404s a __uc request for an artifact that GAINED a gate (stale embed must not render the passphrase shell on *.usercontent)', async () => {
    mockArtifactFindOne.mockReturnValue(bundle({ accessGate: { kind: 'passphrase' } }));
    mockDownload.mockResolvedValue(Buffer.from('<html><head></head><body>ok</body></html>'));

    const { res, promise } = run(['u', 'scope123', 'my-slug'], { uc: 'pub1' });
    await promise;

    expect(res._getStatusCode()).toBe(404);
    expect(res._getData() as string).not.toContain('passphrase-protected');
  });

  it('still serves an OPEN-public artifact on the isolated origin', async () => {
    mockArtifactFindOne.mockReturnValue(bundle());
    mockDownload.mockResolvedValue(Buffer.from('<html><head></head><body><h1>ok</h1></body></html>'));

    const { res, promise } = run(['u', 'scope123', 'my-slug'], { uc: 'pub1' });
    await promise;
    expect(res._getStatusCode()).toBe(200);
  });
});

describe('GET /api/publish/serve - domain-gated share link recovery (no dead-end)', () => {
  it('a domain-gated /a/<token> navigation with no credential serves the loader shell, not a bare 401', async () => {
    mockArtifactFindOne.mockReturnValue(bundle({ accessGate: { kind: 'domain', allowedDomains: ['acme.com'] } }));

    const { res, promise } = run(['a', 'tok123']);
    await promise;

    expect(res._getStatusCode()).toBe(200);
    const data = res._getData() as string;
    // The loader shell re-fetches ?raw=1 with the viewer's Bearer - the domain-gate recovery.
    expect(data).toContain('raw=1');
    expect(res.getHeader('Content-Type')).toBe('text/html; charset=utf-8');
  });

  it('honors ?raw=1 on a share link (loader re-fetch returns srcdoc, not the wrapper)', async () => {
    // Open (ungated, Tier-1) share link: checkShareGrant grants, ?raw=1 returns the
    // inner srcdoc as inert text/plain - previously ?raw=1 was ignored for share and
    // returned the HTML wrapper, which is why the loader shell could never recover.
    mockArtifactFindOne.mockReturnValue(bundle());
    mockDownload.mockResolvedValue(Buffer.from('<html><head></head><body><h1>ok</h1></body></html>'));

    const { res, promise } = run(['a', 'tok123'], { raw: true });
    await promise;

    expect(res._getStatusCode()).toBe(200);
    expect(res.getHeader('Content-Type')).toBe('text/plain; charset=utf-8');
  });
});

describe('GET /api/publish/serve - access gates on /a/<shareToken> links', () => {
  it('passphrase-gated share link with no proof returns the prompt shell (token alone is not enough)', async () => {
    mockArtifactFindOne.mockReturnValue(bundle({ accessGate: { kind: 'passphrase' } }));

    const { res, promise } = run(['a', 'tok123']);
    await promise;

    expect(res._getStatusCode()).toBe(200);
    const data = res._getData() as string;
    expect(data).toContain('passphrase-protected');
    expect(res.getHeader('Cache-Control')).toBe('no-store');
    expect(res.getHeader('Referrer-Policy')).toBe('no-referrer');
  });

  it('passphrase-gated share link WITH proof serves, inlining assets (proof cookie cannot ride opaque-origin fetches)', async () => {
    const { signGateToken } = await import('@bike4mind/server-utils/services/publish/publishGateToken');
    mockArtifactFindOne.mockReturnValue(
      bundle({
        accessGate: { kind: 'passphrase' },
        manifest: [
          { path: 'index.html', mimeType: 'text/html' },
          { path: 'logo.png', mimeType: 'image/png' },
        ],
      })
    );
    mockDownload.mockResolvedValue(Buffer.from('<html><head></head><body><img src="logo.png"></body></html>'));

    const token = signGateToken({ publicId: 'pub1' });
    const { res, promise } = run(['a', 'tok123'], { cookie: `b4m_pg_pub1=${token}` });
    await promise;

    expect(res._getStatusCode()).toBe(200);
    const data = res._getData() as string;
    // Gated share: inline asset model, NOT the <base> self-authorizing model.
    expect(data).not.toContain('<base href=&quot;https://app.bike4mind.com/a/tok123/&quot;>');
    expect(res.getHeader('Cache-Control')).toBe('private, no-store, must-revalidate');
  });

  it('share asset requests hard-fail the passphrase gate (no prompt shell on assets)', async () => {
    mockArtifactFindOne.mockReturnValue(bundle({ accessGate: { kind: 'passphrase' } }));

    const { res, promise } = run(['a', 'tok123', 'style.css']);
    await promise;
    expect(res._getStatusCode()).toBe(401);
  });

  /**
   * The end state the PATCH surface check now allows (b4m-bob#275): visibility PRIVATE,
   * reachable only by share token, carrying a passphrase gate. The cases above all run on
   * the default PUBLIC fixture, so they prove the gate fires on /a but not that it fires
   * at a visibility the /p ladder would refuse outright. checkShareGrant does not branch
   * on visibility, which is exactly the claim these pin down end to end.
   */
  describe('on a PRIVATE artifact reachable only by its share token', () => {
    const privateShared = (over: Record<string, unknown> = {}) =>
      bundle({ visibility: 'private', accessGate: { kind: 'passphrase' }, ...over });

    it('prompts for the passphrase - token possession alone does not unlock a private artifact', async () => {
      mockArtifactFindOne.mockReturnValue(privateShared());

      const { res, promise } = run(['a', 'tok123']);
      await promise;

      expect(res._getStatusCode()).toBe(200);
      const data = res._getData() as string;
      expect(data).toContain('passphrase-protected');
      expect(data).toContain('/api/publish/gate/passphrase');
      expect(res.getHeader('Cache-Control')).toBe('no-store');
    });

    it('serves it once the proof cookie is presented', async () => {
      const { signGateToken } = await import('@bike4mind/server-utils/services/publish/publishGateToken');
      mockArtifactFindOne.mockReturnValue(privateShared());
      mockDownload.mockResolvedValue(Buffer.from('<html><head></head><body><h1>Private</h1></body></html>'));

      const token = signGateToken({ publicId: 'pub1' });
      const { res, promise } = run(['a', 'tok123'], { cookie: `b4m_pg_pub1=${token}` });
      await promise;

      expect(res._getStatusCode()).toBe(200);
      const data = res._getData() as string;
      expect(data).not.toContain('passphrase-protected');
      expect(res.getHeader('Cache-Control')).toBe('private, no-store, must-revalidate');
    });

    it('hard-fails an asset request rather than answering with the prompt shell', async () => {
      mockArtifactFindOne.mockReturnValue(privateShared());

      const { res, promise } = run(['a', 'tok123', 'style.css']);
      await promise;
      expect(res._getStatusCode()).toBe(401);
    });

    it('lets the owner through their own gate with no proof', async () => {
      mockArtifactFindOne.mockReturnValue(privateShared());
      mockDownload.mockResolvedValue(Buffer.from('<html><head></head><body><h1>Private</h1></body></html>'));

      const { res, promise } = run(['a', 'tok123'], { user: { id: 'owner1' } });
      await promise;

      expect(res._getStatusCode()).toBe(200);
      expect(res._getData() as string).not.toContain('passphrase-protected');
    });

    // The gate only ever SUBTRACTS from token possession. The /p path still runs the
    // untouched visibility ladder, which refuses a private artifact before any gate logic -
    // a passphrase must never read as a grant on the public URL. An anonymous nav lands on
    // the sign-in loader shell (the shape every non-public nav gets), NOT the passphrase
    // prompt and NOT the bundle.
    it('does not make the artifact reachable on its /p URL for an anonymous viewer', async () => {
      mockArtifactFindOne.mockReturnValue(privateShared());
      mockDownload.mockResolvedValue(Buffer.from('<html><head></head><body><h1>Private</h1></body></html>'));

      const { res, promise } = run(['u', 'scope123', 'my-slug']);
      await promise;

      const data = res._getData() as string;
      expect(data).toContain(`<iframe id="b4m-frame" sandbox="${VIEWER_SANDBOX}"`);
      expect(data).not.toContain('Private');
      expect(data).not.toContain('passphrase-protected');
    });

    it('401s an anonymous ?raw=1 fetch of its /p URL (the shell recovers nothing without a JWT)', async () => {
      mockArtifactFindOne.mockReturnValue(privateShared());
      mockDownload.mockResolvedValue(Buffer.from('<html><head></head><body><h1>Private</h1></body></html>'));

      const { res, promise } = run(['u', 'scope123', 'my-slug'], { raw: true });
      await promise;

      expect(res._getStatusCode()).toBe(401);
    });
  });
});

describe('GET /api/publish/serve - external view counting (Published gear feed)', () => {
  const renderedReply = () => bundle({ source: { kind: 'reply' }, renderedBody: 'hi there' });

  it('an AUTHENTICATED non-owner view increments externalViewCount', async () => {
    mockArtifactFindOne.mockReturnValue(renderedReply());
    const { promise } = run(['r', 'pub1'], { user: { id: 'someone-else' } });
    await promise;
    await vi.waitFor(() =>
      expect(mockRecordView).toHaveBeenCalledWith(
        { publicId: 'pub1' },
        { inc: { viewCount: 1, externalViewCount: 1 } },
        expect.any(Date)
      )
    );
    expect(mockQualifies).toHaveBeenCalledWith('owner1', ['someone-else']);
  });

  it('a signed-in viewer that is not a qualifying distinct account counts only as a view', async () => {
    mockArtifactFindOne.mockReturnValue(renderedReply());
    mockQualifies.mockResolvedValue(false);
    const { promise } = run(['r', 'pub1'], { user: { id: 'alt' } });
    await promise;
    await vi.waitFor(() =>
      expect(mockRecordView).toHaveBeenCalledWith({ publicId: 'pub1' }, { inc: { viewCount: 1 } }, expect.any(Date))
    );
  });

  it('records reward evidence for a qualifying non-owner without a second account lookup', async () => {
    mockArtifactFindOne.mockReturnValue(renderedReply());
    const { promise } = run(['r', 'pub1'], { user: { id: 'someone-else' } });
    await promise;
    await vi.waitFor(() =>
      expect(mockUpdateOne).toHaveBeenCalledWith(
        { publicId: 'pub1', ownerId: 'owner1', deletedAt: null },
        { $inc: { verifiedExternalViewCount: 1 } },
        { runValidators: true }
      )
    );
    expect(mockQualifies).toHaveBeenCalledTimes(1);
    expect(mockUserExists).not.toHaveBeenCalled();
  });

  describe('against the real qualifying-party rule', () => {
    const OWNER = 'a'.repeat(24);
    const VIEWER = 'b'.repeat(24);
    const owner = { _id: OWNER, emailVerified: true, signupMeta: { ip: '203.0.113.1' } };
    const viewer = { _id: VIEWER, emailVerified: true, signupMeta: { ip: '198.51.100.7' } };

    beforeEach(async () => {
      const actual = await vi.importActual<typeof import('@server/services/gears/socialParty')>(
        '@server/services/gears/socialParty'
      );
      mockQualifies.mockImplementation(actual.hasQualifyingSocialParty);
      mockArtifactFindOne.mockReturnValue({ ...renderedReply(), ownerId: OWNER });
    });

    it('records reward evidence for a verified viewer from another signup IP', async () => {
      mockUserFind.mockResolvedValue([owner, viewer]);
      const { promise } = run(['r', 'pub1'], { user: { id: VIEWER } });
      await promise;
      await vi.waitFor(() =>
        expect(mockUpdateOne).toHaveBeenCalledWith(
          { publicId: 'pub1', ownerId: OWNER, deletedAt: null },
          { $inc: { verifiedExternalViewCount: 1 } },
          { runValidators: true }
        )
      );
    });

    it.each([
      ['shares the owner signup IP', { signupMeta: { ip: '203.0.113.1' } }],
      ['is blocked from rewards', { isBanned: true }],
    ])('keeps the plain view but records no reward evidence for a verified viewer that %s', async (_label, over) => {
      mockUserFind.mockResolvedValue([owner, { ...viewer, ...over }]);
      const { promise } = run(['r', 'pub1'], { user: { id: VIEWER } });
      await promise;
      await vi.waitFor(() =>
        expect(mockRecordView).toHaveBeenCalledWith({ publicId: 'pub1' }, { inc: { viewCount: 1 } }, expect.any(Date))
      );
      expect(mockUserFind).toHaveBeenCalledTimes(1);
      expect(mockRecordView).toHaveBeenCalledTimes(1);
      expect(mockUpdateOne).not.toHaveBeenCalled();
    });
  });

  it('a failed qualifying check still records the plain view', async () => {
    mockArtifactFindOne.mockReturnValue(renderedReply());
    mockQualifies.mockRejectedValue(new Error('db down'));
    const { promise } = run(['r', 'pub1'], { user: { id: 'someone-else' } });
    await promise;
    await vi.waitFor(() =>
      expect(mockRecordView).toHaveBeenCalledWith({ publicId: 'pub1' }, { inc: { viewCount: 1 } }, expect.any(Date))
    );
  });

  it('an ANONYMOUS view does NOT count as external - the serve route cannot tell the owner from a stranger without a credential (self-grant bypass)', async () => {
    mockArtifactFindOne.mockReturnValue(renderedReply());
    const { promise } = run(['r', 'pub1'], { userAgent: 'Mozilla/5.0 (Macintosh) Safari/605.1' });
    await promise;
    expect(mockRecordView).toHaveBeenCalledWith({ publicId: 'pub1' }, { inc: { viewCount: 1 } }, expect.any(Date));
  });

  it('still serves the page when recording the view fails', async () => {
    mockArtifactFindOne.mockReturnValue(renderedReply());
    mockRecordView.mockRejectedValue(new Error('write failed'));
    const { promise, res } = run(['r', 'pub1'], { userAgent: 'Mozilla/5.0 (Macintosh) Safari/605.1' });
    await promise;
    await vi.waitFor(() => expect(mockRecordView).toHaveBeenCalled());
    expect(res._getStatusCode()).toBe(200);
    expect(res._getData()).not.toBe('');
  });

  it('a link-preview crawler does NOT count as a view at all', async () => {
    mockArtifactFindOne.mockReturnValue(renderedReply());
    const { promise } = run(['r', 'pub1'], {
      user: { id: 'someone-else' },
      userAgent: 'Slackbot-LinkExpanding 1.0 (+https://api.slack.com/robots)',
    });
    await promise;
    await new Promise(r => setTimeout(r, 0));
    expect(mockRecordView).not.toHaveBeenCalled();
    expect(mockUpdateOne).not.toHaveBeenCalled();
    expect(mockQualifies).not.toHaveBeenCalled();
  });

  it('the signed-in OWNER does not count as a view at all', async () => {
    mockArtifactFindOne.mockReturnValue(renderedReply());
    const { promise } = run(['r', 'pub1'], { user: { id: 'owner1' } });
    await promise;
    await new Promise(r => setTimeout(r, 0));
    expect(mockRecordView).not.toHaveBeenCalled();
    expect(mockUpdateOne).not.toHaveBeenCalled();
  });

  // An anonymous navigation can't identify a signed-in viewer, so the wrapper asks the widget to
  // report one through /api/publish/view - but only while the gear still waits on a first view.
  describe('the widget view-report marker', () => {
    const bundleHtml = Buffer.from('<html><head></head><body><h1>Hi</h1></body></html>');
    const WIDGET_TAG = /<script src="\/api\/publish\/widget"([^>]*) defer><\/script>/;

    it('marks the widget on a bundle with no external view yet', async () => {
      mockArtifactFindOne.mockReturnValue(bundle());
      mockDownload.mockResolvedValue(bundleHtml);
      const { res, promise } = run(['u', 'scope123', 'my-slug']);
      await promise;
      expect((res._getData() as string).match(WIDGET_TAG)?.[1]).toBe(' data-b4m-count-view data-b4m-report-view');
    });

    it('marks it on a share-link view too', async () => {
      mockArtifactFindOne.mockReturnValue(bundle({ visibility: 'private', externalViewCount: 0 }));
      mockDownload.mockResolvedValue(bundleHtml);
      const { res, promise } = run(['a', 'tok123']);
      await promise;
      expect((res._getData() as string).match(WIDGET_TAG)?.[1]).toBe(' data-b4m-count-view');
    });

    it('continues requesting verified evidence on a page with historical external views', async () => {
      mockArtifactFindOne.mockReturnValue(bundle({ externalViewCount: 5 }));
      mockDownload.mockResolvedValue(bundleHtml);
      const { res, promise } = run(['u', 'scope123', 'my-slug']);
      await promise;
      expect((res._getData() as string).match(WIDGET_TAG)?.[1]).toBe(' data-b4m-count-view data-b4m-report-view');
    });

    it('drops the marker once a verified view has landed, so readers stop exchanging tokens', async () => {
      mockArtifactFindOne.mockReturnValue(bundle({ verifiedExternalViewCount: 1 }));
      mockDownload.mockResolvedValue(bundleHtml);
      const { res, promise } = run(['u', 'scope123', 'my-slug']);
      await promise;
      expect((res._getData() as string).match(WIDGET_TAG)?.[1]).toBe(' data-b4m-report-view');
    });
  });

  // A cacheable wrapper is the same for every viewer, so it cannot count a view or leave out the
  // owner; the page reports its own view through the widget instead.
  describe('page-reported views', () => {
    const bundleHtml = Buffer.from('<html><head></head><body><h1>Hi</h1></body></html>');
    const WIDGET_TAG = /<script src="\/api\/publish\/widget"([^>]*) defer><\/script>/;
    const viewIncs = () => mockRecordView.mock.calls;
    const settle = () => new Promise(r => setTimeout(r, 0));

    it('marks the cacheable open-public wrapper and does not count it server-side', async () => {
      mockArtifactFindOne.mockReturnValue(bundle());
      mockDownload.mockResolvedValue(bundleHtml);
      const { res, promise } = run(['u', 'scope123', 'my-slug']);
      await promise;
      await settle();
      expect(res.getHeader('Cache-Control')).toMatch(/^public/);
      expect((res._getData() as string).match(WIDGET_TAG)?.[1]).toContain(' data-b4m-report-view');
      expect(viewIncs()).toHaveLength(0);
    });

    it('keeps counting a no-store wrapper for a signed-in viewer, with no marker', async () => {
      mockArtifactFindOne.mockReturnValue(bundle());
      mockDownload.mockResolvedValue(bundleHtml);
      const { res, promise } = run(['u', 'scope123', 'my-slug'], { user: { id: 'someone-else' } });
      await promise;
      expect(res.getHeader('Cache-Control')).toContain('no-store');
      expect(res._getData() as string).not.toContain('data-b4m-report-view');
      await vi.waitFor(() => expect(viewIncs()).toHaveLength(1));
    });

    it('keeps counting a share-link wrapper, with no marker', async () => {
      mockArtifactFindOne.mockReturnValue(bundle({ visibility: 'private' }));
      mockDownload.mockResolvedValue(bundleHtml);
      const { res, promise } = run(['a', 'tok123']);
      await promise;
      expect(res.getHeader('Cache-Control')).toContain('no-store');
      expect(res._getData() as string).not.toContain('data-b4m-report-view');
      await vi.waitFor(() => expect(viewIncs()).toHaveLength(1));
    });

    it('keeps counting a no-store historical version, with no marker', async () => {
      mockArtifactFindOne.mockReturnValue(
        bundle({ sha256Index: 'curSHA', versions: [{ sha256Index: 'oldSHA' }, { sha256Index: 'curSHA' }] })
      );
      mockDownload.mockResolvedValue(bundleHtml);
      const { res, promise } = run(['u', 'scope123', 'my-slug'], { v: 'oldSHA' });
      await promise;
      expect(res.getHeader('Cache-Control')).toContain('no-store');
      expect(res._getData() as string).not.toContain('data-b4m-report-view');
      await vi.waitFor(() => expect(viewIncs()).toHaveLength(1));
    });

    it('keeps counting an embed, which carries no widget', async () => {
      mockArtifactFindOne.mockReturnValue(bundle());
      mockDownload.mockResolvedValue(bundleHtml);
      const { res, promise } = run(['u', 'scope123', 'my-slug'], { embed: true });
      await promise;
      expect(res._getData() as string).not.toContain('/api/publish/widget');
      await vi.waitFor(() => expect(viewIncs()).toHaveLength(1));
    });
  });
});

describe('GET /api/publish/serve - embed allowlist', () => {
  const frameAncestorsOf = (res: { getHeader: (n: string) => unknown }) =>
    (res.getHeader('Content-Security-Policy') as string)
      .split(';')
      .find(d => d.trim().startsWith('frame-ancestors'))!
      .trim();

  it('appends an allowlisted origin to the WRAPPER frame-ancestors (open-public)', async () => {
    mockArtifactFindOne.mockReturnValue(bundle({ embedOrigins: ['https://erikbethke.com'] }));
    mockDownload.mockResolvedValue(Buffer.from('<html><head></head><body><h1>Hi</h1></body></html>'));

    const { res, promise } = run(['u', 'scope123', 'my-slug']);
    await promise;

    expect(res._getStatusCode()).toBe(200);
    expect(frameAncestorsOf(res)).toBe("frame-ancestors 'self' https://app.bike4mind.com https://erikbethke.com");
  });

  it('appends the origin to the ISOLATED bundle frame-ancestors too (ancestor-chain rule)', async () => {
    mockArtifactFindOne.mockReturnValue(bundle({ embedOrigins: ['https://erikbethke.com'] }));
    mockDownload.mockResolvedValue(Buffer.from('<html><head></head><body><h1>Hi</h1></body></html>'));

    const { res, promise } = run(['u', 'scope123', 'my-slug'], { uc: 'pub1' });
    await promise;

    expect(res._getStatusCode()).toBe(200);
    const fa = frameAncestorsOf(res);
    // The external embedder is an ancestor of the nested bundle, so it must be listed
    // here as well as on the wrapper - but the app host stays and no wildcard appears.
    expect(fa).toBe('frame-ancestors https://app.bike4mind.com https://erikbethke.com');
    expect(fa).not.toContain('*');
  });

  it('adds nothing to frame-ancestors when there is no allowlist (regression)', async () => {
    mockArtifactFindOne.mockReturnValue(bundle());
    mockDownload.mockResolvedValue(Buffer.from('<html><head></head><body><h1>Hi</h1></body></html>'));

    const { res, promise } = run(['u', 'scope123', 'my-slug']);
    await promise;

    expect(frameAncestorsOf(res)).toBe("frame-ancestors 'self' https://app.bike4mind.com");
  });

  it('does NOT honor an allowlist on a gated artifact (loader shell CSP omits the origin)', async () => {
    // A domain gate serves the anonymous loader shell; its CSP must never carry the
    // embed grant (defense in depth - a gated page is no-store and must not be framed).
    mockArtifactFindOne.mockReturnValue(
      bundle({
        accessGate: { kind: 'domain', allowedDomains: ['milliononmars.com'] },
        embedOrigins: ['https://erikbethke.com'],
      })
    );
    mockDownload.mockResolvedValue(Buffer.from('<html><head></head><body><h1>Hi</h1></body></html>'));

    const { res, promise } = run(['u', 'scope123', 'my-slug']);
    await promise;

    const csp = res.getHeader('Content-Security-Policy') as string;
    expect(csp).not.toContain('erikbethke.com');
  });

  it('?embed=1 renders chrome-less (no version bar) but keeps exactly one canonical link', async () => {
    mockArtifactFindOne.mockReturnValue(
      bundle({
        embedOrigins: ['https://erikbethke.com'],
        sha256Index: 'newSHA',
        versions: [{ sha256Index: 'oldSHA' }, { sha256Index: 'newSHA' }],
      })
    );
    mockDownload.mockResolvedValue(Buffer.from('<html><head></head><body><h1>Hi</h1></body></html>'));

    const { res, promise } = run(['u', 'scope123', 'my-slug'], { embed: true });
    await promise;

    expect(res._getStatusCode()).toBe(200);
    const data = res._getData() as string;
    // The version-switcher ELEMENT is dropped (its CSS class always lives in <style>).
    expect(data).not.toContain('<div class="b4m-ver">');
    // Canonical is emitted once by shareMeta (not duplicated by the embed path).
    expect(data.match(/rel="canonical"/g)?.length).toBe(1);
    expect(data).toContain('href="https://app.bike4mind.com/p/u/scope123/my-slug"');
    // Lead-gen livery: the embed carries a "Built with ..." brand pill linking out,
    // and NOT the persistent bottom bar (that's the own-tab treatment).
    expect(data).toContain('<a class="b4m-brand"');
    expect(data).toContain('Built with');
    expect(data).not.toContain('<div class="b4m-bar">');
  });

  it('own-tab (non-embed) open-public render shows the persistent lead-gen bar with an in-bar Report', async () => {
    mockArtifactFindOne.mockReturnValue(
      bundle({ sha256Index: 'newSHA', versions: [{ sha256Index: 'oldSHA' }, { sha256Index: 'newSHA' }] })
    );
    mockDownload.mockResolvedValue(Buffer.from('<html><head></head><body><h1>Hi</h1></body></html>'));

    const { res, promise } = run(['u', 'scope123', 'my-slug']);
    await promise;
    const data = res._getData() as string;
    // The persistent bar (Anthropic-style) with a Try CTA; the floating pill is embed-only.
    expect(data).toContain('<div class="b4m-bar">');
    expect(data).toContain('class="b4m-bar-cta"');
    expect(data).toContain('Try');
    expect(data).not.toContain('<a class="b4m-brand"');
    // Report moves INTO the bar, so the floating Report anchor is gone.
    expect(data).toContain('class="b4m-bar-report"');
    expect(data).not.toContain('<a class="b4m-report"');
    // Phones fold Report/Save actions into a no-JS checkbox menu.
    expect(data).toContain('<input type="checkbox" id="b4m-more"');
    expect(data).toContain('<label for="b4m-more" class="b4m-bar-more" aria-label="More actions">');
    const menu = data.match(/<span class="b4m-bar-menu">[\s\S]*?<\/span>/)?.[0] ?? '';
    expect(menu).toContain('class="b4m-bar-print"');
    expect(menu).toContain('class="b4m-bar-report"');
    expect(menu).not.toContain('b4m-bar-cta');
    // Page theme ships hidden (the widget reveals it once the frame reports light + dark rules),
    // outside the phones-only menu so it stays one tap away.
    expect(data).toContain('<span class="b4m-theme" hidden>');
    expect(data).toContain('aria-label="Page theme"');
    expect(menu).not.toContain('b4m-bar-theme');
    // Chrome still present (version switcher), lifted above the bar.
    expect(data).toContain('<div class="b4m-ver">');
    // Fork default (no NEXT_PUBLIC_SHARE_BUILTIN_LOGO): text wordmark, no logo, no (R).
    // Assert on the ELEMENTS - the CSS rules for these classes always ship in <style>.
    expect(data).toContain('Built with </span><strong>');
    expect(data).not.toContain('<span class="b4m-bar-logo">');
    expect(data).not.toContain('<span class="b4m-reg">');
  });

  describe("the author's share link", () => {
    const withOwner = (owner: Record<string, unknown>) =>
      mockUserFindById.mockImplementation((id: string) => (id === 'owner1' ? owner : {}));

    beforeEach(() => {
      vi.stubEnv('APP_URL', 'https://app.bike4mind.com');
      mockDownload.mockResolvedValue(Buffer.from('<html><head></head><body><h1>Hi</h1></body></html>'));
    });
    afterEach(() => {
      vi.unstubAllEnvs();
    });

    it('points the own-tab bar CTA at it, so a signup from the page credits the author', async () => {
      withOwner({ referralCode: 'abcd2345' });
      mockArtifactFindOne.mockReturnValue(bundle());
      const { res, promise } = run(['u', 'scope123', 'my-slug']);
      await promise;
      expect(res._getData()).toMatch(
        /<a class="b4m-bar-cta" href="https:\/\/app\.bike4mind\.com\/r\/abcd2345\?via=share-bar"/
      );
    });

    it('points the embed pill at it', async () => {
      withOwner({ referralCode: 'abcd2345' });
      mockArtifactFindOne.mockReturnValue(bundle({ embedOrigins: ['https://erikbethke.com'] }));
      const { res, promise } = run(['u', 'scope123', 'my-slug'], { embed: true });
      await promise;
      expect(res._getData()).toContain(
        '<a class="b4m-brand" href="https://app.bike4mind.com/r/abcd2345?via=embed-badge"'
      );
    });

    it('leaves the links as they were for an author with no code who may not have one', async () => {
      withOwner({ emailVerified: false });
      mockArtifactFindOne.mockReturnValue(bundle());
      const { res, promise } = run(['u', 'scope123', 'my-slug']);
      await promise;
      const data = res._getData() as string;
      expect(data).toContain('class="b4m-bar-cta"');
      expect(data).not.toContain('/r/');
    });
  });

  it('own-tab bar ships the built-in spoke logo + registered mark when opted in', async () => {
    // The logo/(R) are gated on NEXT_PUBLIC_SHARE_BUILTIN_LOGO (read at module load),
    // so import a fresh copy of the handler with the flag set. The vi.mock factories
    // + hoisted mocks re-apply on re-import, so the same DB/storage stubs drive it.
    const prev = process.env.NEXT_PUBLIC_SHARE_BUILTIN_LOGO;
    process.env.NEXT_PUBLIC_SHARE_BUILTIN_LOGO = 'true';
    vi.resetModules();
    try {
      const freshHandler = (await import('../[...path]')).default as unknown as (
        req: unknown,
        res: unknown
      ) => Promise<void>;
      mockArtifactFindOne.mockReturnValue(bundle());
      mockDownload.mockResolvedValue(Buffer.from('<html><head></head><body><h1>Hi</h1></body></html>'));
      const { req, res } = createMocks({
        method: 'GET',
        query: { path: ['u', 'scope123', 'my-slug'] },
        headers: { host: 'app.bike4mind.com' },
      });
      await freshHandler(req, res);
      const data = res._getData() as string;
      // Spoke-wheel logo (inlined SVG) instead of the text wordmark, plus the (R) on bar + CTA.
      expect(data).toContain('<span class="b4m-bar-logo">');
      expect(data).toContain('<svg');
      expect(data).not.toContain('Built with <strong>');
      expect((data.match(/<span class="b4m-reg">&reg;<\/span>/g) ?? []).length).toBe(2);
    } finally {
      if (prev === undefined) delete process.env.NEXT_PUBLIC_SHARE_BUILTIN_LOGO;
      else process.env.NEXT_PUBLIC_SHARE_BUILTIN_LOGO = prev;
      vi.resetModules();
    }
  });
});

describe('GET /api/publish/serve - search-engine discoverability is opt-in', () => {
  const ROBOTS_META = '<meta name="robots" content="noindex,nofollow">';

  it('a public bundle is NOT indexable by default (no `discoverable` on the record)', async () => {
    mockArtifactFindOne.mockReturnValue(bundle());
    mockDownload.mockResolvedValue(Buffer.from('<html><body><h1>Hi</h1></body></html>'));

    const { res, promise } = run(['u', 'scope123', 'my-slug']);
    await promise;

    expect(res._getStatusCode()).toBe(200);
    expect(res.getHeader('X-Robots-Tag')).toBe('noindex, nofollow');
    expect(res._getData() as string).toContain(ROBOTS_META);
  });

  it('an explicitly non-discoverable public bundle is noindexed', async () => {
    mockArtifactFindOne.mockReturnValue(bundle({ discoverable: false }));
    mockDownload.mockResolvedValue(Buffer.from('<html><body><h1>Hi</h1></body></html>'));

    const { res, promise } = run(['u', 'scope123', 'my-slug']);
    await promise;

    expect(res.getHeader('X-Robots-Tag')).toBe('noindex, nofollow');
    expect(res._getData() as string).toContain(ROBOTS_META);
  });

  it('opting in drops BOTH the robots header and the meta - the only indexable case', async () => {
    mockArtifactFindOne.mockReturnValue(bundle({ discoverable: true }));
    mockDownload.mockResolvedValue(Buffer.from('<html><body><h1>Hi</h1></body></html>'));

    const { res, promise } = run(['u', 'scope123', 'my-slug']);
    await promise;

    expect(res._getStatusCode()).toBe(200);
    expect(res.getHeader('X-Robots-Tag')).toBeUndefined();
    expect(res._getData() as string).not.toContain('name="robots"');
  });

  it('opting in does NOT survive a gate: discoverable + accessGate is still noindexed', async () => {
    // The serve route ANDs `discoverable` with isOpenPublic, so a stale opt-in left on a
    // newly-gated artifact can never re-expose it to crawlers.
    mockArtifactFindOne.mockReturnValue(bundle({ discoverable: true, accessGate: { kind: 'passphrase' } }));

    const { res, promise } = run(['u', 'scope123', 'my-slug']);
    await promise;

    expect(res.getHeader('X-Robots-Tag')).toBe('noindex, nofollow');
  });

  it('opting in does NOT survive a visibility downgrade: discoverable + private is noindexed', async () => {
    mockArtifactFindOne.mockReturnValue(bundle({ discoverable: true, visibility: 'private' }));

    const { res, promise } = run(['u', 'scope123', 'my-slug'], { user: { id: 'owner1' } });
    await promise;

    expect(res.getHeader('X-Robots-Tag')).toBe('noindex, nofollow');
  });

  it('a share-token link is noindexed even when the artifact opted in', async () => {
    // Possession of the token is the capability; an unlisted link must never be
    // reachable from a search result regardless of the owner's discovery choice.
    mockArtifactFindOne.mockReturnValue(bundle({ discoverable: true }));
    mockDownload.mockResolvedValue(Buffer.from('<html><body><h1>Hi</h1></body></html>'));

    const { res, promise } = run(['a', 'tok123']);
    await promise;

    expect(res.getHeader('X-Robots-Tag')).toBe('noindex, nofollow');
    expect(res._getData() as string).toContain(ROBOTS_META);
  });

  it('keeps OG/unfurl meta on a non-discoverable public page - previews are not indexing', async () => {
    mockArtifactFindOne.mockReturnValue(bundle({ description: 'A thing' }));
    mockDownload.mockResolvedValue(Buffer.from('<html><body><h1>Hi</h1></body></html>'));

    const { res, promise } = run(['u', 'scope123', 'my-slug']);
    await promise;

    const data = res._getData() as string;
    expect(data).toContain(ROBOTS_META);
    // Unfurlers read OG tags and ignore robots directives, so a link pasted into a chat
    // app still renders a card while the page stays out of the search index.
    expect(data).toContain('og:title');
  });

  // The reply/fabfile viewer page is a SEPARATE render path from the bundle wrapper
  // (renderViewerPage vs renderBundleWrapper), and it is where most published LLM output
  // lands. Reverting just that call site to `isShare` must not pass.
  const publicReply = (over: Record<string, unknown> = {}) => ({
    publicId: 'rep1',
    title: 'My Reply',
    visibility: 'public',
    ownerId: 'owner1',
    source: { kind: 'reply' },
    renderedBody: '# Hello',
    storageKeyPrefix: '',
    manifest: [],
    tier: 'user',
    scopeId: 'scope123',
    slug: 'r-pub',
    ...over,
  });

  it('noindexes a public REPLY viewer page by default', async () => {
    mockArtifactFindOne.mockReturnValue(publicReply());

    const { res, promise } = run(['r', 'rep1']);
    await promise;

    expect(res._getStatusCode()).toBe(200);
    expect(res.getHeader('X-Robots-Tag')).toBe('noindex, nofollow');
    expect(res._getData() as string).toContain(ROBOTS_META);
  });

  it('drops the robots meta from a REPLY viewer page once opted in', async () => {
    mockArtifactFindOne.mockReturnValue(publicReply({ discoverable: true }));

    const { res, promise } = run(['r', 'rep1']);
    await promise;

    expect(res._getStatusCode()).toBe(200);
    expect(res.getHeader('X-Robots-Tag')).toBeUndefined();
    expect(res._getData() as string).not.toContain('name="robots"');
  });

  it('noindexes a public FABFILE viewer page by default', async () => {
    mockArtifactFindOne.mockReturnValue(publicReply({ source: { kind: 'fabfile' }, publicId: 'fab1' }));

    const { res, promise } = run(['f', 'fab1']);
    await promise;

    expect(res._getStatusCode()).toBe(200);
    expect(res._getData() as string).toContain(ROBOTS_META);
  });

  it('noindexes a superseded ?v=<sha> render even when opted in', async () => {
    // The version switcher emits real crawlable anchors, so a replaced v1 stays
    // reachable; rel=canonical is a hint, not a guarantee.
    mockArtifactFindOne.mockReturnValue(
      bundle({ discoverable: true, sha256Index: 'shaCURRENT', versions: [{ sha256Index: 'shaOLD' }] })
    );
    mockDownload.mockResolvedValue(Buffer.from('<html><body><h1>Old</h1></body></html>'));

    const { res, promise } = run(['u', 'scope123', 'my-slug'], { v: 'shaOLD' });
    await promise;

    expect(res._getStatusCode()).toBe(200);
    expect(res.getHeader('X-Robots-Tag')).toBe('noindex, nofollow');
  });

  it('noindexes ?format=raw even when opted in - text/plain cannot carry a meta tag', async () => {
    mockArtifactFindOne.mockReturnValue(bundle({ discoverable: true }));
    mockDownload.mockResolvedValue(Buffer.from('<html><body><h1>Hi</h1></body></html>'));

    const { res, promise } = run(['u', 'scope123', 'my-slug'], { format: 'raw' });
    await promise;

    expect(res._getStatusCode()).toBe(200);
    expect(res.getHeader('X-Robots-Tag')).toBe('noindex, nofollow');
  });

  it('noindexes an individual bundle ASSET even when opted in', async () => {
    mockArtifactFindOne.mockReturnValue(
      bundle({
        discoverable: true,
        manifest: [
          { path: 'index.html', mimeType: 'text/html' },
          { path: 'page2.html', mimeType: 'text/html' },
        ],
      })
    );
    mockDownload.mockResolvedValue(Buffer.from('<html><body>two</body></html>'));

    const { res, promise } = run(['u', 'scope123', 'my-slug', 'page2.html']);
    await promise;

    expect(res.getHeader('X-Robots-Tag')).toBe('noindex, nofollow');
  });

  it('keeps no-referrer scoped to share links, not every noindexed public page', async () => {
    // no-referrer exists to stop a share TOKEN leaking via Referer. Riding it along with
    // the robots meta would make it the default for every public page - killing outbound
    // referral attribution and blanking document.referrer inside the isolated bundle.
    mockArtifactFindOne.mockReturnValue(bundle());
    mockDownload.mockResolvedValue(Buffer.from('<html><body><h1>Hi</h1></body></html>'));

    const { res, promise } = run(['u', 'scope123', 'my-slug']);
    await promise;

    const data = res._getData() as string;
    expect(data).toContain(ROBOTS_META);
    expect(data).not.toContain('name="referrer"');
    expect(res.getHeader('Referrer-Policy')).toBeUndefined();
  });

  it('still emits BOTH robots and referrer meta on a share link', async () => {
    mockArtifactFindOne.mockReturnValue(bundle());
    mockDownload.mockResolvedValue(Buffer.from('<html><body><h1>Hi</h1></body></html>'));

    const { res, promise } = run(['a', 'tok123']);
    await promise;

    const data = res._getData() as string;
    expect(data).toContain(ROBOTS_META);
    expect(data).toContain('<meta name="referrer" content="no-referrer">');
    expect(res.getHeader('Referrer-Policy')).toBe('no-referrer');
  });

  it('does NOT index the isolated usercontent origin, even when opted in', async () => {
    // The /uc origin serves the bare bundle with no wrapper, branding, or canonical
    // link. Opting in must make exactly one URL indexable: the canonical /p page.
    mockArtifactFindOne.mockReturnValue(bundle({ discoverable: true }));
    mockDownload.mockResolvedValue(Buffer.from('<html><body><h1>Hi</h1></body></html>'));

    const { res, promise } = run(['u', 'scope123', 'my-slug'], { uc: 'pub1' });
    await promise;

    expect(res._getStatusCode()).toBe(200);
    expect(res.getHeader('X-Robots-Tag')).toBe('noindex, nofollow');
  });

  it('does NOT index the embed render, even when opted in', async () => {
    // An embed is meant to be framed inside someone else's page, not to stand alone
    // as a search result competing with the canonical page.
    mockArtifactFindOne.mockReturnValue(bundle({ discoverable: true }));
    mockDownload.mockResolvedValue(Buffer.from('<html><body><h1>Hi</h1></body></html>'));

    const { res, promise } = run(['u', 'scope123', 'my-slug'], { embed: true });
    await promise;

    expect(res._getStatusCode()).toBe(200);
    expect(res.getHeader('X-Robots-Tag')).toBe('noindex, nofollow');
  });

  it('the ?format=raw plain-text surface is noindexed unless opted in', async () => {
    mockArtifactFindOne.mockReturnValue(bundle());
    mockDownload.mockResolvedValue(Buffer.from('<html><body><h1>Hi</h1></body></html>'));

    const { res, promise } = run(['u', 'scope123', 'my-slug'], { format: 'raw' });
    await promise;

    expect(res._getStatusCode()).toBe(200);
    expect(res.getHeader('X-Robots-Tag')).toBe('noindex, nofollow');
  });
});

describe('GET /api/publish/serve - ?export= content export (issue #1142)', () => {
  const publicReply = (over: Record<string, unknown> = {}) => ({
    publicId: 'rexp',
    title: 'My Reply',
    description: 'A short blurb',
    visibility: 'public',
    ownerId: 'owner1',
    source: { kind: 'reply' },
    renderedBody: '## Heading\n\nSome *markdown* body.',
    storageKeyPrefix: '',
    manifest: [],
    tier: 'user',
    scopeId: 's',
    slug: 'rexp',
    ...over,
  });

  it('exports a reply as Markdown: attachment, title heading, body verbatim', async () => {
    mockArtifactFindOne.mockReturnValue(publicReply());
    const { res, promise } = run(['r', 'rexp'], { exportAs: 'md' });
    await promise;

    expect(res._getStatusCode()).toBe(200);
    expect(res.getHeader('Content-Type')).toBe('text/markdown; charset=utf-8');
    expect(res.getHeader('Content-Disposition')).toBe('attachment; filename="my-reply.md"');
    expect(res.getHeader('X-Content-Type-Options')).toBe('nosniff');
    // Author bytes never render on the app origin: attachment + nosniff + a sandbox CSP.
    expect(res.getHeader('Content-Security-Policy')).toBe("default-src 'none'; sandbox");
    const data = res._getData() as string;
    expect(data).toBe('# My Reply\n\nA short blurb\n\n## Heading\n\nSome *markdown* body.\n');
  });

  it('exports a reply as a STANDALONE html file - no CSP meta, no root-relative report link', async () => {
    mockArtifactFindOne.mockReturnValue(publicReply());
    const { res, promise } = run(['r', 'rexp'], { exportAs: 'html' });
    await promise;

    expect(res._getStatusCode()).toBe(200);
    expect(res.getHeader('Content-Type')).toBe('text/html; charset=utf-8');
    expect(res.getHeader('Content-Disposition')).toBe('attachment; filename="my-reply.html"');
    const data = res._getData() as string;
    expect(data).toContain('<h2>Heading</h2>');
    // A downloaded file resolves nothing against the app origin, so the served-page-only
    // chrome is dropped (the CSP meta would also kill inlined artifacts' JS).
    expect(data).not.toContain('http-equiv="Content-Security-Policy"');
    expect(data).not.toContain('/report/rexp');
    expect(data).not.toContain('?export=');
  });

  it('inlines an embedded html artifact as srcdoc in a standalone export (not a ?a= URL)', async () => {
    mockArtifactFindOne.mockReturnValue(
      publicReply({
        renderedBody:
          '<artifact identifier="t" type="text/html" title="Tip"><html><body><script>window.ok=1</script></body></html></artifact>',
      })
    );
    const { res, promise } = run(['r', 'rexp'], { exportAs: 'html' });
    await promise;

    const data = res._getData() as string;
    expect(data).toContain('srcdoc=');
    expect(data).not.toContain('?a=0');
    // Same opaque-origin posture as the served page; the artifact's own JS travels with it.
    expect(data).toContain(`sandbox="${VIEWER_SANDBOX}"`);
    expect(data).toContain('window.ok=1');
  });

  it('exports a fabfile as html but 404s a Markdown request (no faithful conversion)', async () => {
    const fab = publicReply({ publicId: 'fexp', source: { kind: 'fabfile' }, renderedBody: 'col_a,col_b\n1,2\n' });
    mockArtifactFindOne.mockReturnValue(fab);
    const { res, promise } = run(['f', 'fexp'], { exportAs: 'html' });
    await promise;
    expect(res._getStatusCode()).toBe(200);
    expect(res._getData() as string).toContain('col_a,col_b');

    mockArtifactFindOne.mockReturnValue(fab);
    const md = run(['f', 'fexp'], { exportAs: 'md' });
    await md.promise;
    expect(md.res._getStatusCode()).toBe(404);
  });

  it('exports a bundle as a self-contained html file with its assets inlined', async () => {
    mockArtifactFindOne.mockReturnValue(
      bundle({
        manifest: [
          { path: 'index.html', mimeType: 'text/html' },
          { path: 'logo.png', mimeType: 'image/png' },
        ],
      })
    );
    mockDownload.mockImplementation((key: string) =>
      Promise.resolve(
        key.endsWith('index.html')
          ? Buffer.from('<html><body><img src="logo.png"><h1>Hi</h1></body></html>')
          : Buffer.from([1, 2, 3])
      )
    );

    const { res, promise } = run(['u', 'scope123', 'my-slug'], { exportAs: 'html' });
    await promise;

    expect(res._getStatusCode()).toBe(200);
    expect(res.getHeader('Content-Disposition')).toBe('attachment; filename="my-artifact.html"');
    const data = res._getData() as string;
    // Assets inline even though the artifact is PUBLIC (the served view would use <base>):
    // a downloaded file has no route to fetch them back through.
    expect(data).toContain('data:image/png;base64,');
    expect(data).not.toContain('<base href=');
  });

  it('404s a Markdown export of a bundle', async () => {
    mockArtifactFindOne.mockReturnValue(bundle());
    const { res, promise } = run(['u', 'scope123', 'my-slug'], { exportAs: 'md' });
    await promise;
    expect(res._getStatusCode()).toBe(404);
    expect(mockDownload).not.toHaveBeenCalled(); // rejected before touching storage
  });

  it('404s an unknown export format, and ignores an empty one', async () => {
    mockArtifactFindOne.mockReturnValue(publicReply());
    const pdf = run(['r', 'rexp'], { exportAs: 'pdf' });
    await pdf.promise;
    expect(pdf.res._getStatusCode()).toBe(404);

    // `?export=` with no value falls through to the normal page render.
    mockArtifactFindOne.mockReturnValue(publicReply());
    const empty = run(['r', 'rexp'], { exportAs: '' });
    await empty.promise;
    expect(empty.res._getStatusCode()).toBe(200);
    expect(empty.res.getHeader('Content-Type')).toBe('text/html; charset=utf-8');
    expect(empty.res.getHeader('Content-Disposition')).toBeUndefined();
  });

  it('is never search-indexable, even for a discoverable open-public artifact', async () => {
    mockArtifactFindOne.mockReturnValue(publicReply({ discoverable: true }));
    const { res, promise } = run(['r', 'rexp'], { exportAs: 'md' });
    await promise;
    expect(res.getHeader('X-Robots-Tag')).toBe('noindex, nofollow');
  });

  it('hard-fails an anonymous export of a gated reply instead of returning the loader shell', async () => {
    // The shell recovers a NAVIGATION by re-fetching ?raw=1, which yields the page - so a
    // shell delivered as a download would dead-end. 401, and never the body.
    mockArtifactFindOne.mockReturnValue(
      publicReply({ visibility: 'organization', tier: 'organization', scopeId: 'org_1' })
    );
    const { res, promise } = run(['r', 'rexp'], { exportAs: 'md' });
    await promise;
    expect(res._getStatusCode()).toBe(401);
    const data = res._getData() as string;
    expect(data).not.toContain('Some *markdown* body.');
    expect(data).not.toContain('b4m-frame'); // not the loader shell either
    expect(res.getHeader('Content-Disposition')).toBeUndefined();
  });

  it('403s an export for an authenticated viewer the gate rejects', async () => {
    mockArtifactFindOne.mockReturnValue(
      publicReply({ visibility: 'organization', tier: 'organization', scopeId: 'org_1' })
    );
    const { res, promise } = run(['r', 'rexp'], { exportAs: 'md', user: { id: 'other', organizationId: 'org_9' } });
    await promise;
    expect(res._getStatusCode()).toBe(403);
  });

  it('exports for an authorized org member', async () => {
    mockArtifactFindOne.mockReturnValue(
      publicReply({ visibility: 'organization', tier: 'organization', scopeId: 'org_1' })
    );
    const { res, promise } = run(['r', 'rexp'], { exportAs: 'md', user: { id: 'other', organizationId: 'org_1' } });
    await promise;
    expect(res._getStatusCode()).toBe(200);
    expect(res._getData() as string).toContain('Some *markdown* body.');
  });

  it('exports through a /a/<shareToken> link, no-store and no-referrer', async () => {
    mockArtifactFindOne.mockReturnValue(publicReply({ visibility: 'private', shareToken: 'tok123' }));
    const { res, promise } = run(['a', 'tok123'], { exportAs: 'md' });
    await promise;

    expect(res._getStatusCode()).toBe(200);
    expect(res._getData() as string).toContain('Some *markdown* body.');
    expect(res.getHeader('Cache-Control')).toContain('no-store');
    expect(res.getHeader('Referrer-Policy')).toBe('no-referrer');
    expect(res.getHeader('X-Robots-Tag')).toBe('noindex, nofollow');
  });

  it('404s an export on the isolated usercontent origin (bare bundle, no app affordances)', async () => {
    mockArtifactFindOne.mockReturnValue(bundle());
    const { res, promise } = run(['u', 'scope123', 'my-slug'], { uc: 'pub1', exportAs: 'html' });
    await promise;
    expect(res._getStatusCode()).toBe(404);
  });

  it('never shared-caches an export, not even an open-public one', async () => {
    // A cached `?export=` would be an ATTACHMENT served in place of the page on any shared
    // cache that does not key on the query string. Same reasoning as the `?v=` cold path.
    mockArtifactFindOne.mockReturnValue(publicReply());
    const { res, promise } = run(['r', 'rexp'], { exportAs: 'md' });
    await promise;
    expect(res.getHeader('Cache-Control')).toBe('private, no-store, must-revalidate');

    mockArtifactFindOne.mockReturnValue(
      publicReply({ visibility: 'organization', tier: 'organization', scopeId: 'org_1' })
    );
    const gated = run(['r', 'rexp'], { exportAs: 'md', user: { id: 'other', organizationId: 'org_1' } });
    await gated.promise;
    expect(gated.res.getHeader('Cache-Control')).toContain('no-store');
  });
});

describe('GET /api/publish/serve - export affordances on the viewer surfaces (issue #1142)', () => {
  const publicReply = (over: Record<string, unknown> = {}) => ({
    publicId: 'rexp',
    title: 'My Reply',
    visibility: 'public',
    ownerId: 'owner1',
    source: { kind: 'reply' },
    renderedBody: 'body text',
    storageKeyPrefix: '',
    manifest: [],
    tier: 'user',
    scopeId: 's',
    slug: 'rexp',
    ...over,
  });

  it('offers Markdown + HTML downloads on an open-public reply page, with no script', async () => {
    mockArtifactFindOne.mockReturnValue(publicReply());
    const { res, promise } = run(['r', 'rexp']);
    await promise;

    const data = res._getData() as string;
    expect(data).toContain('href="/p/r/rexp?export=md" download');
    expect(data).toContain('href="/p/r/rexp?export=html" download');
    // The page is served script-src 'none' - the affordance must be pure markup.
    expect(data).not.toContain('<script');
  });

  it('offers only HTML on a fabfile page (no faithful Markdown form)', async () => {
    mockArtifactFindOne.mockReturnValue(publicReply({ publicId: 'fexp', source: { kind: 'fabfile' }, slug: 'fexp' }));
    const { res, promise } = run(['f', 'fexp']);
    await promise;

    const data = res._getData() as string;
    expect(data).toContain('href="/p/f/fexp?export=html" download');
    expect(data).not.toContain('?export=md');
  });

  it('points the links at the token path on a /a/<shareToken> view', async () => {
    mockArtifactFindOne.mockReturnValue(publicReply({ visibility: 'private', shareToken: 'tok123' }));
    const { res, promise } = run(['a', 'tok123']);
    await promise;

    const data = res._getData() as string;
    expect(data).toContain('href="/a/tok123?export=md" download');
    expect(data).not.toContain('/p/r/rexp?export=');
  });

  it('omits the links on a Bearer-gated reply, which would answer the click with the loader shell', async () => {
    mockArtifactFindOne.mockReturnValue(
      publicReply({ visibility: 'organization', tier: 'organization', scopeId: 'org_1' })
    );
    const { res, promise } = run(['r', 'rexp'], { user: { id: 'other', organizationId: 'org_1' } });
    await promise;

    expect(res._getStatusCode()).toBe(200);
    const data = res._getData() as string;
    expect(data).toContain('body text'); // authorized, page rendered
    expect(data).not.toContain('?export=');
  });

  it('puts "Save as HTML" in the lead-gen bar on an own-tab open-public bundle', async () => {
    mockArtifactFindOne.mockReturnValue(bundle());
    mockDownload.mockResolvedValue(Buffer.from('<html><body><h1>Hi</h1></body></html>'));
    const { res, promise } = run(['u', 'scope123', 'my-slug']);
    await promise;

    const data = res._getData() as string;
    expect(data).toContain('class="b4m-bar-export"');
    expect(data).toMatch(/<span class="b4m-bar-menu">[\s\S]*class="b4m-bar-export"[\s\S]*<\/span>/);
    expect(data).toContain('href="/p/u/scope123/my-slug?export=html" download');
  });

  it('drops the bundle export affordance in chrome-less embed mode', async () => {
    mockArtifactFindOne.mockReturnValue(bundle());
    mockDownload.mockResolvedValue(Buffer.from('<html><body><h1>Hi</h1></body></html>'));
    const { res, promise } = run(['u', 'scope123', 'my-slug'], { embed: true });
    await promise;

    expect(res._getData() as string).not.toContain('?export=');
  });

  it('offers the bundle export as a floating chip on a share-token view', async () => {
    mockArtifactFindOne.mockReturnValue(bundle({ visibility: 'private' }));
    mockDownload.mockResolvedValue(Buffer.from('<html><body><h1>Hi</h1></body></html>'));
    const { res, promise } = run(['a', 'tok123']);
    await promise;

    const data = res._getData() as string;
    expect(data).toContain('<div class="b4m-actions">');
    expect(data).toContain('class="b4m-export"');
    expect(data).toContain('href="/a/tok123?export=html" download');
  });

  it('omits the links on a DOMAIN-gated share link, whose gate reads req.user', async () => {
    // Possession of the token is not enough for a domain gate, and a `?export=` navigation
    // carries no Bearer - so the link would 401. Stricter than canFrameArtifacts on purpose.
    mockArtifactFindOne.mockReturnValue(
      publicReply({ shareToken: 'tok123', accessGate: { kind: 'domain', allowedDomains: ['acme.com'] } })
    );
    mockUserFindById.mockResolvedValue({ email: 'a@acme.com', emailVerified: true });
    const { res, promise } = run(['a', 'tok123'], { user: { id: 'u1' } });
    await promise;

    expect(res._getStatusCode()).toBe(200);
    expect(res._getData() as string).not.toContain('?export=');
  });

  it('offers the links on a passphrase-verified page - the proof cookie rides the navigation', async () => {
    const { signGateToken } = await import('@bike4mind/server-utils/services/publish/publishGateToken');
    mockArtifactFindOne.mockReturnValue(publicReply({ accessGate: { kind: 'passphrase' } }));
    const { res, promise } = run(['r', 'rexp'], { cookie: `b4m_pg_rexp=${signGateToken({ publicId: 'rexp' })}` });
    await promise;

    expect(res._getStatusCode()).toBe(200);
    expect(res._getData() as string).toContain('?export=md');
  });

  it('omits the bundle export affordance for a Bearer-gated bundle', async () => {
    mockArtifactFindOne.mockReturnValue(bundle({ visibility: 'organization', tier: 'organization', scopeId: 'org_1' }));
    mockDownload.mockResolvedValue(Buffer.from('<html><body><h1>Hi</h1></body></html>'));
    const { res, promise } = run(['u', 'org_1', 'my-slug'], { user: { id: 'other', organizationId: 'org_1' } });
    await promise;

    expect(res._getStatusCode()).toBe(200);
    expect(res._getData() as string).not.toContain('?export=');
  });
});

describe('GET /api/publish/serve - Save as PDF', () => {
  const bundleHtml = Buffer.from('<html><head></head><body><h1>Hi</h1></body></html>');

  it('offers the bar button and ships the widget even with comments disabled', async () => {
    // The button prints the LIVE frame, so it needs no re-authorization and is offered
    // regardless of `?export=` eligibility. The widget is the only script the wrapper CSP
    // admits, so it must ship for every non-embed wrapper, not just commented artifacts.
    mockArtifactFindOne.mockReturnValue(bundle()); // no commentPolicy -> 'none'
    mockDownload.mockResolvedValue(bundleHtml);

    const { res, promise } = run(['u', 'scope123', 'my-slug']);
    await promise;

    const data = res._getData() as string;
    expect(data).toContain('class="b4m-bar-print"');
    expect(data).toMatch(/<script src="\/api\/publish\/widget"[^>]* defer><\/script>/);
    expect(data).not.toContain('b4m-annotate-root'); // the comment mount stays opt-in
    // Shipped hidden: the widget reveals it, so no-JS viewers never see a dead button.
    expect(data).toContain('<button class="b4m-bar-print" type="button" hidden>');
    expect(res.getHeader('Content-Security-Policy')).toContain('/api/publish/widget');
  });

  it('offers the floating variant on a share-token view, which has no lead-gen bar', async () => {
    mockArtifactFindOne.mockReturnValue(bundle({ visibility: 'private' }));
    mockDownload.mockResolvedValue(bundleHtml);

    const { res, promise } = run(['a', 'tok123']);
    await promise;

    const data = res._getData() as string;
    expect(data).toContain('<div class="b4m-actions">');
    expect(data).toContain('class="b4m-print"');
    expect(data).not.toContain('class="b4m-bar-print"');
  });

  it('drops the button AND the widget in chrome-less embed mode', async () => {
    mockArtifactFindOne.mockReturnValue(bundle());
    mockDownload.mockResolvedValue(bundleHtml);

    const { res, promise } = run(['u', 'scope123', 'my-slug'], { embed: true });
    await promise;

    const data = res._getData() as string;
    // Assert on the ELEMENTS - the CSS rules for these classes always ship in <style>.
    expect(data).not.toContain('<button class="b4m-bar-print"');
    expect(data).not.toContain('<button class="b4m-print"');
    expect(data).not.toContain('<input type="checkbox" id="b4m-more"');
    expect(data).not.toContain('<span class="b4m-bar-menu">');
    expect(data).not.toContain('/api/publish/widget');
  });

  it('puts the in-frame print trigger in the bundle document, not the wrapper', async () => {
    mockArtifactFindOne.mockReturnValue(bundle());
    mockDownload.mockResolvedValue(bundleHtml);

    const wrapper = run(['u', 'scope123', 'my-slug']);
    await wrapper.promise;
    const isolated = run(['u', 'scope123', 'my-slug'], { uc: 'pub1' });
    await isolated.promise;

    // The wrapper cannot call print() on the frame, so the trigger rides inside it.
    expect(isolated.res._getData() as string).toContain('window.print');
    expect(wrapper.res._getData() as string).not.toContain('window.print');
  });
});

describe('GET /api/publish/serve - sign-up gate is for anonymous viewers of open-public pages', () => {
  const GATE = 'id="b4m-gate-dismiss"';
  const reply = (over: Record<string, unknown> = {}) => ({
    publicId: 'r-gate',
    title: 'A reply',
    visibility: 'public',
    ownerId: 'owner1',
    source: { kind: 'reply' },
    renderedBody: '# Hello',
    storageKeyPrefix: '',
    manifest: [],
    tier: 'user',
    scopeId: 's',
    slug: 'x',
    ...over,
  });
  // Stored bytes as renderArtifactIndexHtml bakes them at publish time.
  const bakedBundleBytes = async () => {
    const { renderArtifactIndexHtml } = await import('@server/services/publish/renderArtifactHtml');
    return Buffer.from(renderArtifactIndexHtml('html', '<p>baked body</p>', 'Baked'));
  };

  it('renders the gate for an anonymous viewer of a public reply', async () => {
    mockArtifactFindOne.mockReturnValue(reply());
    const { res, promise } = run(['r', 'r-gate']);
    await promise;
    expect(res._getStatusCode()).toBe(200);
    expect(res._getData() as string).toContain(GATE);
  });

  it('omits the gate for the owner of a private reply', async () => {
    mockArtifactFindOne.mockReturnValue(reply({ visibility: 'private' }));
    const { res, promise } = run(['r', 'r-gate'], { user: { id: 'owner1' }, raw: true });
    await promise;
    expect(res._getStatusCode()).toBe(200);
    expect(res._getData() as string).not.toContain(GATE);
  });

  it('omits the gate for a same-org colleague on an organization reply', async () => {
    mockArtifactFindOne.mockReturnValue(reply({ visibility: 'organization', tier: 'organization', scopeId: 'org_42' }));
    const { res, promise } = run(['r', 'r-gate'], { user: { id: 'colleague', organizationId: 'org_42' }, raw: true });
    await promise;
    expect(res._getStatusCode()).toBe(200);
    expect(res._getData() as string).toContain('Hello');
    expect(res._getData() as string).not.toContain(GATE);
  });

  it('omits the gate for a signed-in viewer of a public reply and keeps that page out of the shared cache', async () => {
    mockArtifactFindOne.mockReturnValue(reply());
    const { res, promise } = run(['r', 'r-gate'], { user: { id: 'owner1' } });
    await promise;
    expect(res._getStatusCode()).toBe(200);
    expect(res._getData() as string).not.toContain(GATE);
    expect(res.getHeader('Cache-Control')).toBe('private, no-store');
  });

  it('keeps the gate baked into a public bundle for an anonymous viewer', async () => {
    mockArtifactFindOne.mockReturnValue(bundle());
    mockDownload.mockResolvedValue(await bakedBundleBytes());
    const { res, promise } = run(['u', 'scope123', 'my-slug'], { uc: 'pub1' });
    await promise;
    expect(res._getStatusCode()).toBe(200);
    expect(res._getData() as string).toContain(GATE);
  });

  it('strips the baked gate from the ?format=raw text of a public bundle', async () => {
    mockArtifactFindOne.mockReturnValue(bundle());
    mockDownload.mockResolvedValue(await bakedBundleBytes());
    const { res, promise } = run(['u', 'scope123', 'my-slug'], { format: 'raw' });
    await promise;
    expect(res._getStatusCode()).toBe(200);
    const data = res._getData() as string;
    expect(data).toContain('baked body');
    expect(data).not.toContain('Create free account');
  });

  it('strips the baked gate from a public bundle for a signed-in viewer, and does not cache it', async () => {
    mockArtifactFindOne.mockReturnValue(bundle());
    mockDownload.mockResolvedValue(await bakedBundleBytes());
    const { res, promise } = run(['u', 'scope123', 'my-slug'], { user: { id: 'owner1' }, raw: true });
    await promise;
    expect(res._getStatusCode()).toBe(200);
    const data = res._getData() as string;
    expect(data).toContain('baked body');
    expect(data).not.toContain(GATE);

    const { res: appRes, promise: appPromise } = run(['u', 'scope123', 'my-slug'], { user: { id: 'owner1' } });
    await appPromise;
    expect(appRes.getHeader('Cache-Control')).toBe('private, no-store');
  });

  it('strips the baked gate from a private bundle for its owner', async () => {
    mockArtifactFindOne.mockReturnValue(bundle({ visibility: 'private' }));
    mockDownload.mockResolvedValue(await bakedBundleBytes());
    const { res, promise } = run(['u', 'scope123', 'my-slug'], { user: { id: 'owner1' }, raw: true });
    await promise;
    expect(res._getStatusCode()).toBe(200);
    const data = res._getData() as string;
    expect(data).toContain('baked body');
    expect(data).not.toContain(GATE);
  });

  it('strips the baked gate from an organization bundle for a same-org colleague', async () => {
    mockArtifactFindOne.mockReturnValue(
      bundle({ visibility: 'organization', tier: 'organization', scopeId: 'org_42', ownerId: 'owner1' })
    );
    mockDownload.mockResolvedValue(await bakedBundleBytes());
    const { res, promise } = run(['u', 'org_42', 'my-slug'], {
      user: { id: 'colleague', organizationId: 'org_42' },
      raw: true,
    });
    await promise;
    expect(res._getStatusCode()).toBe(200);
    expect(res._getData() as string).not.toContain(GATE);
  });

  describe('one sign-up CTA per page', () => {
    // Bytes as already-published artifacts carry them: the brand footer card baked directly in
    // front of the gate (the test env has no marketing URL, so the renderer omits the card).
    const FOOTER_CARD =
      '<div style="margin-top:3rem;display:flex;justify-content:center;font-family:ui-sans-serif,system-ui,-apple-system,sans-serif">\n' +
      '  <a href="https://acme.example/?utm_source=shared-artifact&utm_medium=share-footer&utm_campaign=publish&utm_content=artifact" target="_blank" rel="noopener noreferrer">\n' +
      '    <span>Try Acme</span>\n' +
      '  </a>\n' +
      '</div>';
    const footerAndGateBytes = async () => {
      const baked = (await bakedBundleBytes()).toString('utf-8');
      const gateAt = baked.lastIndexOf('<input type="checkbox" id="b4m-gate-dismiss"');
      return Buffer.from(baked.slice(0, gateAt) + FOOTER_CARD + baked.slice(gateAt));
    };
    const FOOTER_CTA = 'utm_medium=share-footer';
    const BAR_CTA = '<a class="b4m-bar-cta"';
    const HIDDEN_BAR_CTA = /<a class="b4m-bar-cta"[^>]*\shidden>/;
    const HELD_FOOTER = '<div id="b4m-footer-held" style="display:none"><div style="margin-top:3rem';
    const GATE_BRIDGE = "b4m:'gate-ready'";

    it('keeps only the gate visible in the bundle an anonymous viewer is served', async () => {
      mockArtifactFindOne.mockReturnValue(bundle());
      mockDownload.mockResolvedValue(await footerAndGateBytes());
      const { res, promise } = run(['u', 'scope123', 'my-slug'], { uc: 'pub1' });
      await promise;
      expect(res._getStatusCode()).toBe(200);
      const data = res._getData() as string;
      expect(data).toContain(GATE);
      expect(data).toContain('baked body');
      // The card is held hidden (not removed) so the gate bridge can restore it for a member.
      expect(data.match(/utm_medium=share-footer/g)).toHaveLength(1);
      expect(data).toContain(HELD_FOOTER);
      expect(data).toContain(GATE_BRIDGE);
    });

    it('hides the bar CTA on the wrapper around that bundle, keeping the bar', async () => {
      mockArtifactFindOne.mockReturnValue(bundle());
      mockDownload.mockResolvedValue(await footerAndGateBytes());
      const { res, promise } = run(['u', 'scope123', 'my-slug']);
      await promise;
      expect(res._getStatusCode()).toBe(200);
      const data = res._getData() as string;
      expect(data).toMatch(HIDDEN_BAR_CTA);
      expect(data).toContain('<div class="b4m-bar">');
      expect(data).toContain('class="b4m-bar-report"');
      // Marks the frame for the widget, which drops the gate for a signed-in viewer.
      expect(data).toMatch(/<iframe [^>]* data-b4m-gate /);
    });

    it('leaves a signed-in viewer the footer card and the bar CTA, with no gate', async () => {
      mockArtifactFindOne.mockReturnValue(bundle());
      mockDownload.mockResolvedValue(await footerAndGateBytes());
      const raw = run(['u', 'scope123', 'my-slug'], { user: { id: 'owner1' }, raw: true });
      await raw.promise;
      const rawData = raw.res._getData() as string;
      expect(rawData).not.toContain(GATE);
      expect(rawData).toContain(FOOTER_CTA);
      expect(rawData).not.toContain(HELD_FOOTER);
      expect(rawData).not.toContain(GATE_BRIDGE);

      const page = run(['u', 'scope123', 'my-slug'], { user: { id: 'owner1' } });
      await page.promise;
      const wrapper = page.res._getData() as string;
      expect(wrapper).toContain(BAR_CTA);
      expect(wrapper).not.toMatch(HIDDEN_BAR_CTA);
      expect(wrapper).not.toContain('data-b4m-gate');
    });

    it('keeps only the footer card for an anonymous viewer of a gate-less page that carries one', async () => {
      mockArtifactFindOne.mockReturnValue(bundle());
      mockDownload.mockResolvedValue(Buffer.from(`<html><body><h1>Hi</h1>${FOOTER_CARD}</body></html>`));
      const page = run(['u', 'scope123', 'my-slug']);
      await page.promise;
      const wrapper = page.res._getData() as string;
      expect(wrapper).toMatch(HIDDEN_BAR_CTA);
      expect(wrapper).toContain('class="b4m-bar-report"');
      // No gate in the frame, so no bridge to talk to.
      expect(wrapper).not.toContain('data-b4m-gate');

      const isolated = run(['u', 'scope123', 'my-slug'], { uc: 'pub1' });
      await isolated.promise;
      const data = isolated.res._getData() as string;
      expect(data).not.toContain(GATE);
      expect(data).toContain(FOOTER_CTA);
    });

    it('keeps the bar CTA for an externally built bundle with neither gate nor footer card', async () => {
      mockArtifactFindOne.mockReturnValue(bundle());
      mockDownload.mockResolvedValue(Buffer.from('<html><body><h1>Hi</h1></body></html>'));
      const page = run(['u', 'scope123', 'my-slug']);
      await page.promise;
      const wrapper = page.res._getData() as string;
      expect(wrapper).toContain(BAR_CTA);
      expect(wrapper).not.toMatch(HIDDEN_BAR_CTA);
    });
  });

  it('strips the baked gate from a public bundle behind an access gate', async () => {
    mockArtifactFindOne.mockReturnValue(bundle({ accessGate: { kind: 'domain', allowedDomains: ['acme.com'] } }));
    mockDownload.mockResolvedValue(await bakedBundleBytes());
    const { res, promise } = run(['u', 'scope123', 'my-slug'], { user: { id: 'owner1' }, raw: true });
    await promise;
    expect(res._getStatusCode()).toBe(200);
    expect(res._getData() as string).not.toContain(GATE);
  });
});

describe('GET /api/publish/serve - per-entry share-link view counts (#3255)', () => {
  const withEntry = (over: Record<string, unknown> = {}) =>
    bundle({
      visibility: 'private',
      shareTokens: [{ _id: 'entry1', token: 'tok123', revokedAt: null }],
      ...over,
    });
  // The per-link write is the updateOne carrying arrayFilters; the artifact-level bump has none.
  const perLinkCall = () =>
    mockRecordView.mock.calls.find(call => !!(call[1] as { arrayFilters?: unknown })?.arrayFilters);

  it('resolves through the shared shareTokenFilter, not a hand-rolled query', async () => {
    mockArtifactFindOne.mockReturnValue(withEntry());
    mockDownload.mockResolvedValue(Buffer.from('<html><body>Hi</body></html>'));

    const { promise } = run(['a', 'tok123']);
    await promise;

    // Delegation, not a hand-rolled filter: the route must build its query from the shared
    // helper, so the serve path and the gate handlers cannot drift apart on revocation semantics.
    expect(mockArtifactFindOne.mock.calls[0][0]).toEqual({ deletedAt: null, __shareFilterFor: 'tok123' });
  });

  it('counts the matched entry: +1 viewCount and a lastViewedAt stamp, for an ANONYMOUS viewer', async () => {
    mockArtifactFindOne.mockReturnValue(withEntry());
    mockDownload.mockResolvedValue(Buffer.from('<html><body>Hi</body></html>'));

    const { promise } = run(['a', 'tok123']);
    await promise;

    const call = perLinkCall();
    expect(call).toBeDefined();
    const bump = call![1] as {
      inc: Record<string, number>;
      set: Record<string, Date>;
      arrayFilters: unknown[];
    };
    expect(call![0]).toEqual({ publicId: 'pub1' });
    expect(bump.inc['shareTokens.$[entry].viewCount']).toBe(1);
    expect(bump.inc.viewCount).toBe(1);
    expect(bump.set['shareTokens.$[entry].lastViewedAt']).toBeInstanceOf(Date);
    expect(bump.arrayFilters).toEqual([{ 'entry._id': 'entry1' }]);
  });

  it('does not count the owner or a crawler', async () => {
    mockArtifactFindOne.mockReturnValue(withEntry());
    mockDownload.mockResolvedValue(Buffer.from('<html><body>Hi</body></html>'));

    const owner = run(['a', 'tok123'], { user: { id: 'owner1' } });
    await owner.promise;
    expect(perLinkCall()).toBeUndefined();
    expect(mockRecordView).not.toHaveBeenCalled();

    mockRecordView.mockClear();
    const crawler = run(['a', 'tok123'], { userAgent: 'Slackbot-LinkExpanding 1.0' });
    await crawler.promise;
    expect(perLinkCall()).toBeUndefined();
    expect(mockRecordView).not.toHaveBeenCalled();
  });

  it('still serves a pre-backfill row (scalar only) without a per-link count', async () => {
    mockArtifactFindOne.mockReturnValue(bundle({ visibility: 'private', shareToken: 'tok123', shareTokens: [] }));
    mockDownload.mockResolvedValue(Buffer.from('<html><body>Hi</body></html>'));

    const { res, promise } = run(['a', 'tok123']);
    await promise;

    expect(res._getStatusCode()).toBe(200);
    expect(perLinkCall()).toBeUndefined();
    // The artifact-level counters still bump.
    expect(mockRecordView).toHaveBeenCalledWith({ publicId: 'pub1' }, { inc: { viewCount: 1 } }, expect.any(Date));
  });

  it('does not count a /p/* view', async () => {
    mockArtifactFindOne.mockReturnValue(bundle({ shareTokens: [{ _id: 'entry1', token: 'tok123' }] }));
    mockDownload.mockResolvedValue(Buffer.from('<html><body>Hi</body></html>'));

    const { promise } = run(['u', 'scope123', 'my-slug']);
    await promise;
    expect(perLinkCall()).toBeUndefined();
  });

  // The share page frames its artifact as `/a/<token>?a=0`. That sub-request is a sub-resource of
  // the page the viewer already counted, so counting it too would double every framed view.
  it('does not count the framed sub-document of a share link, only the page', async () => {
    const reply = {
      publicId: 'r-shared',
      title: 'Shared reply',
      visibility: 'public',
      ownerId: 'owner1',
      source: { kind: 'reply' },
      renderedBody:
        '<artifact identifier="tip" type="text/html" title="Tip">' +
        '<!DOCTYPE html><html><body><script>window.ok=1</script></body></html>' +
        '</artifact>',
      storageKeyPrefix: '',
      manifest: [],
      tier: 'user',
      scopeId: 's',
      slug: 'r-shared',
      shareTokens: [{ _id: 'entry1', token: 'tokshare', revokedAt: null }],
    };
    mockArtifactFindOne.mockReturnValue(reply);

    const page = run(['a', 'tokshare']);
    await page.promise;
    expect(perLinkCall()).toBeDefined(); // the page itself counts, exactly once

    mockRecordView.mockClear();
    const sub = run(['a', 'tokshare'], { a: '0' });
    await sub.promise;
    expect(sub.res._getStatusCode()).toBe(200);
    expect(perLinkCall()).toBeUndefined();
  });
});

describe('isolated origin and secondary document boundaries', () => {
  it('keeps the public plain-text alternate on the app origin only', async () => {
    const { res, promise } = run(['u', 'scope123', 'my-slug'], { uc: 'pub1', format: 'raw' });
    await promise;
    expect(res._getStatusCode()).toBe(404);
    expect(res.getHeader('Cache-Control')).toBe('private, no-store');
    expect(mockDownload).not.toHaveBeenCalled();
  });
  it('refuses app viewer mode on a usercontent host', async () => {
    const { res, promise } = run(['u', 'scope123', 'my-slug'], { host: 'pub1.usercontent.app.bike4mind.com' });
    await promise;
    expect(res._getStatusCode()).toBe(404);
    expect(res.getHeader('Cache-Control')).toBe('private, no-store');
    expect(mockDownload).not.toHaveBeenCalled();
  });
  it('checks the artifact host before serving any bundle asset', async () => {
    mockArtifactFindOne.mockReturnValue(bundle({ manifest: [{ path: 'image.png', mimeType: 'image/png' }] }));
    const { res, promise } = run(['u', 'scope123', 'my-slug', 'image.png'], { uc: 'another-artifact' });
    await promise;
    expect(res._getStatusCode()).toBe(404);
    expect(res.getHeader('Cache-Control')).toBe('private, no-store');
    expect(mockDownload).not.toHaveBeenCalled();
  });
  // A secondary page is decided by its extension, never by the publisher-supplied MIME type,
  // and is never handed to the browser as its own document: the wrapper frames it instead.
  it.each(['text/html', 'application/xhtml+xml', 'image/svg+xml', ' text/html ; charset=utf-8', ''])(
    'renders a secondary .html page declared as %s through the sandboxed wrapper',
    async mimeType => {
      mockArtifactFindOne.mockReturnValue(bundle({ manifest: [{ path: 'secondary.html', mimeType }] }));
      mockDownload.mockResolvedValue(
        Buffer.from('<meta http-equiv="refresh" content="0;url=https://attacker.example"><p>Second</p>')
      );
      const { res, promise } = run(['u', 'scope123', 'my-slug', 'secondary.html']);
      await promise;
      expect(res._getStatusCode()).toBe(200);
      expect(res.getHeader('Content-Disposition')).toBeUndefined();
      const data = res._getData() as string;
      expect(data).toContain('src="https://pub1.usercontent.app.bike4mind.com/uc/u/scope123/my-slug/secondary.html"');
      // Author bytes ride only inside the isolated frame, never in the app-origin wrapper.
      expect(data).not.toContain('attacker.example');
      expect(mockDownload).toHaveBeenCalledWith('user/scope123/my-slug/secondary.html');
    }
  );
  it('serves the secondary page itself on the isolated origin, with the redirect stripped', async () => {
    mockArtifactFindOne.mockReturnValue(bundle({ manifest: [{ path: 'secondary.html', mimeType: 'text/html' }] }));
    mockDownload.mockResolvedValue(
      Buffer.from('<meta http-equiv="refresh" content="0;url=https://attacker.example"><p>Second</p>')
    );
    const { res, promise } = run(['u', 'scope123', 'my-slug', 'secondary.html'], { uc: 'pub1' });
    await promise;
    expect(res._getStatusCode()).toBe(200);
    const data = res._getData() as string;
    expect(data).toContain('<p>Second</p>');
    expect(data).not.toContain('attacker.example');
    expect(res.getHeader('Cache-Control')).toBe('private, no-store');
  });
  it.each([
    ['secondary.svg', 'image/svg+xml'],
    ['secondary.xhtml', 'application/xhtml+xml'],
    ['secondary.bin', 'text/html'],
    ['secondary.html.txt', 'text/html'],
  ])('keeps non-page %s (declared %s) an inert attachment', async (path, mimeType) => {
    mockArtifactFindOne.mockReturnValue(bundle({ manifest: [{ path, mimeType }] }));
    mockDownload.mockResolvedValue(Buffer.from('<meta http-equiv="refresh" content="0;url=https://attacker.example">'));
    const { res, promise } = run(['u', 'scope123', 'my-slug', path]);
    await promise;
    expect(res._getStatusCode()).toBe(200);
    expect(res.getHeader('Content-Disposition')).toBe('attachment');
    expect(res.getHeader('Content-Security-Policy')).toMatch(/(?:^|; )sandbox(?:;|$)/);
  });
  it('downloads a page as an inert attachment when asked to (?download=1)', async () => {
    mockArtifactFindOne.mockReturnValue(bundle({ manifest: [{ path: 'secondary.html', mimeType: 'text/html' }] }));
    mockDownload.mockResolvedValue(Buffer.from('<p>Second</p>'));
    const { res, promise } = run(['u', 'scope123', 'my-slug', 'secondary.html'], { download: true });
    await promise;
    expect(res._getStatusCode()).toBe(200);
    expect(res.getHeader('Content-Disposition')).toBe('attachment');
    expect(res.getHeader('Content-Security-Policy')).toMatch(/(?:^|; )sandbox(?:;|$)/);
    expect(res._getData().toString()).toBe('<p>Second</p>');
    expect(res.getHeader('Cache-Control')).toBe('private, no-store, must-revalidate');
  });
  it('loads blessed scripts from the app and never caches isolated responses across hosts', async () => {
    mockArtifactFindOne.mockReturnValue(bundle());
    mockDownload.mockResolvedValue(Buffer.from('<script src="/static/lib/chart.js@4.x.js"></script>'));
    const { res, promise } = run(['u', 'scope123', 'my-slug'], { uc: 'pub1' });
    await promise;
    expect(res._getStatusCode()).toBe(200);
    expect(res._getData()).toContain('src="https://app.bike4mind.com/static/lib/chart.js@4.x.js"');
    expect(res.getHeader('Cache-Control')).toBe('private, no-store');
  });
});

describe('GET /api/publish/serve - multi-page bundles', () => {
  const PAGES = [
    { path: 'index.html', mimeType: 'text/html' },
    { path: 'guide/intro.html', mimeType: 'text/html' },
    { path: 'guide/figure.png', mimeType: 'image/png' },
    { path: 'files/report.pdf', mimeType: 'application/octet-stream' },
  ];
  const gated = (over: Record<string, unknown> = {}) =>
    bundle({ accessGate: { kind: 'passphrase' }, manifest: PAGES, commentPolicy: 'open', ...over });
  const proofCookie = async () => {
    const { signGateToken } = await import('@bike4mind/server-utils/services/publish/publishGateToken');
    return `b4m_pg_pub1=${signGateToken({ publicId: 'pub1' })}`;
  };
  const storage: Record<string, string> = {
    'user/scope123/my-slug/index.html': '<html><body><a href="guide/intro.html">Guide</a></body></html>',
    'user/scope123/my-slug/guide/intro.html':
      '<html><head></head><body><h1>Lorem ipsum</h1><img src="figure.png">' +
      '<a href="../index.html">Home</a> <a href="../files/report.pdf">Report</a>' +
      '<iframe src="/login"></iframe><script src="https://cdn.example/x.js"></script></body></html>',
    'user/scope123/my-slug/guide/figure.png': 'PNGDATA',
    'user/scope123/my-slug/files/report.pdf': '%PDF-1.4',
  };
  beforeEach(() => {
    mockDownload.mockImplementation((key: string) =>
      key in storage ? Promise.resolve(Buffer.from(storage[key])) : Promise.reject(new Error('missing'))
    );
  });

  it('renders a gated sub-page in the sandboxed wrapper once the bundle is unlocked', async () => {
    mockArtifactFindOne.mockReturnValue(gated());
    const { res, promise } = run(['u', 'scope123', 'my-slug', 'guide', 'intro.html'], { cookie: await proofCookie() });
    await promise;

    expect(res._getStatusCode()).toBe(200);
    expect(res.getHeader('Content-Disposition')).toBeUndefined();
    expect(res.getHeader('Cache-Control')).toBe('private, no-store, must-revalidate');
    const data = res._getData() as string;
    expect(data).toContain(`<iframe sandbox="${VIEWER_SANDBOX}"`);
    expect(data).toContain('Lorem ipsum');
    // Page-relative asset inlined from the pre-fetched (credentialed) bytes.
    expect(data).toContain(`data:image/png;base64,${Buffer.from('PNGDATA').toString('base64')}`);
    // Page-relative links resolve against the page's directory, not the wrapper URL.
    expect(data).toContain('href=&quot;https://app.bike4mind.com/p/u/scope123/my-slug&quot;');
    expect(data).toContain('href=&quot;https://app.bike4mind.com/p/u/scope123/my-slug/files/report.pdf&quot;');
    // Bundle links are routed to the parent bridge, which the wrapper carries.
    expect(data).toContain("b4m:'navigate'");
    expect(data).toContain('&quot;bases&quot;:[&quot;/p/u/scope123/my-slug&quot;]');
    // What validation rejects on the index is stripped from a secondary page.
    expect(data).not.toContain('/login');
    expect(data).not.toContain('cdn.example');
    // Pins belong to the index.
    expect(data).not.toContain('b4m-annotate-root');
    // Other pages are navigated to, never inlined.
    expect(mockDownload).not.toHaveBeenCalledWith('user/scope123/my-slug/index.html');
  });

  it('routes the index page links into sub-pages the same way', async () => {
    mockArtifactFindOne.mockReturnValue(gated());
    const { res, promise } = run(['u', 'scope123', 'my-slug'], { cookie: await proofCookie() });
    await promise;
    const data = res._getData() as string;
    expect(data).toContain('href=&quot;https://app.bike4mind.com/p/u/scope123/my-slug/guide/intro.html&quot;');
    expect(data).toContain('b4m-annotate-root');
  });

  it('prompts for the passphrase on a sub-page navigated without a proof (one unlock covers the bundle)', async () => {
    mockArtifactFindOne.mockReturnValue(gated());
    const { res, promise } = run(['u', 'scope123', 'my-slug', 'guide', 'intro.html']);
    await promise;
    expect(res._getStatusCode()).toBe(200);
    expect(res._getData() as string).toContain('passphrase-protected');
    expect(mockDownload).not.toHaveBeenCalled();
  });

  it('still hard-fails a gated file request without a proof', async () => {
    mockArtifactFindOne.mockReturnValue(gated());
    const { res, promise } = run(['u', 'scope123', 'my-slug', 'files', 'report.pdf']);
    await promise;
    expect(res._getStatusCode()).toBe(401);
    expect(mockDownload).not.toHaveBeenCalled();
  });

  it('downloads a gated file as an attachment with the proof cookie', async () => {
    mockArtifactFindOne.mockReturnValue(gated());
    const { res, promise } = run(['u', 'scope123', 'my-slug', 'files', 'report.pdf'], {
      cookie: await proofCookie(),
    });
    await promise;
    expect(res._getStatusCode()).toBe(200);
    expect(res.getHeader('Content-Disposition')).toBe('attachment');
    expect(res._getData().toString()).toBe('%PDF-1.4');
  });

  it('404s an unlocked sub-page that is not in the manifest', async () => {
    mockArtifactFindOne.mockReturnValue(gated());
    const { res, promise } = run(['u', 'scope123', 'my-slug', 'guide', 'missing.html'], {
      cookie: await proofCookie(),
    });
    await promise;
    expect(res._getStatusCode()).toBe(404);
    expect(mockDownload).not.toHaveBeenCalled();
  });

  it('recovers a Bearer-gated sub-page through the loader shell, then renders it for ?raw=1', async () => {
    mockArtifactFindOne.mockReturnValue(bundle({ visibility: 'private', manifest: PAGES }));
    const shell = run(['u', 'scope123', 'my-slug', 'guide', 'intro.html']);
    await shell.promise;
    expect(shell.res._getStatusCode()).toBe(200);
    const shellHtml = shell.res._getData() as string;
    expect(shellHtml).toContain("'raw=1'");
    expect(shellHtml).toContain('__b4mFetchDownload');

    mockArtifactFindOne.mockReturnValue(bundle({ visibility: 'private', manifest: PAGES }));
    const raw = run(['u', 'scope123', 'my-slug', 'guide', 'intro.html'], { raw: true, user: { id: 'owner1' } });
    await raw.promise;
    expect(raw.res._getStatusCode()).toBe(200);
    expect(raw.res.getHeader('Content-Type')).toBe('text/plain; charset=utf-8');
    expect(raw.res._getData() as string).toContain('Lorem ipsum');
  });

  it('renders a sub-page of a share link through the same wrapper', async () => {
    mockArtifactFindOne.mockReturnValue(bundle({ manifest: PAGES, shareToken: 'tok' }));
    const { res, promise } = run(['a', 'tok', 'guide', 'intro.html']);
    await promise;
    expect(res._getStatusCode()).toBe(200);
    const data = res._getData() as string;
    expect(data).toContain(`<iframe sandbox="${VIEWER_SANDBOX}"`);
    expect(data).toContain('Lorem ipsum');
    expect(data).toContain('<base href=&quot;https://app.bike4mind.com/a/tok/guide/&quot;>');
    expect(res.getHeader('Referrer-Policy')).toBe('no-referrer');
  });
});

describe('GET /api/publish/serve - signed file delivery', () => {
  const BUCKET = 'https://bundles-bucket.s3.us-east-2.amazonaws.com';
  const FILES = [
    { path: 'index.html', mimeType: 'text/html' },
    { path: 'player.html', mimeType: 'text/html' },
    { path: 'media/clip.mp4', mimeType: 'video/mp4' },
    { path: 'media/sound.mp3', mimeType: 'audio/mpeg' },
    { path: 'media/captions.vtt', mimeType: 'text/vtt' },
    { path: 'media/still.jpg', mimeType: 'image/jpeg' },
    { path: 'files/deck.pdf', mimeType: 'application/pdf' },
    { path: 'files/evil.pdf', mimeType: 'text/html' },
    { path: 'files/drawing.svg', mimeType: 'image/svg+xml' },
    { path: 'style.css', mimeType: 'text/css' },
  ];
  const storage: Record<string, string> = {
    'user/scope123/my-slug/index.html':
      '<html><body><h1>Index</h1><a href="player.html">Watch</a><a href="files/deck.pdf">Deck</a>' +
      '<a href="files/deck.pdf?download=1">Download deck</a></body></html>',
    'user/scope123/my-slug/player.html':
      '<html><body><video controls src="media/clip.mp4" poster="media/still.jpg"></video>' +
      '<a href="index.html">Back</a></body></html>',
    'user/scope123/my-slug/media/still.jpg': 'JPEG',
    'user/scope123/my-slug/media/clip.mp4': 'MP4',
    'user/scope123/my-slug/media/sound.mp3': 'MP3',
    'user/scope123/my-slug/media/captions.vtt': 'WEBVTT',
    'user/scope123/my-slug/files/deck.pdf': '%PDF',
    'user/scope123/my-slug/files/evil.pdf': '<script>1</script>',
    'user/scope123/my-slug/style.css': 'body{}',
    'user/scope123/my-slug/files/drawing.svg': '<svg/>',
  };
  const gated = (over: Record<string, unknown> = {}) =>
    bundle({ accessGate: { kind: 'passphrase' }, manifest: FILES, ...over });
  const proofCookie = async () => {
    const { signGateToken } = await import('@bike4mind/server-utils/services/publish/publishGateToken');
    return `b4m_pg_pub1=${signGateToken({ publicId: 'pub1' })}`;
  };
  const signedKey = (url: string) => new URL(url).pathname.slice(1);

  beforeEach(() => {
    signing.enabled = true;
    mockBrowserSigningOrigin.mockReset().mockResolvedValue(BUCKET);
    mockGetSignedUrl
      .mockReset()
      .mockImplementation((key: string) => Promise.resolve(`${BUCKET}/${key}?X-Amz-Signature=sig`));
    mockDownload.mockImplementation((key: string) =>
      key in storage ? Promise.resolve(Buffer.from(storage[key])) : Promise.reject(new Error('missing'))
    );
  });
  afterEach(() => {
    signing.enabled = false;
  });

  it('pins the signed Content-Type from the extension: a renamed page opens as a PDF, never as HTML', async () => {
    mockArtifactFindOne.mockReturnValue(gated());
    const { res, promise } = run(['u', 'scope123', 'my-slug', 'files', 'evil.pdf'], {
      cookie: await proofCookie(),
      fetchDest: 'document',
    });
    await promise;

    expect(res._getStatusCode()).toBe(302);
    const location = res.getHeader('Location') as string;
    expect(new URL(location).origin).toBe(BUCKET);
    expect(res.getHeader('Cache-Control')).toBe('private, no-store');
    expect(mockGetSignedUrl).toHaveBeenCalledWith('user/scope123/my-slug/files/evil.pdf', 'get', {
      audience: 'browser',
      // Opened at once: a short-lived link, not the media-element lifetime.
      expiresIn: 900,
      ResponseContentType: 'application/pdf',
      ResponseContentDisposition: `inline; filename="evil.pdf"; filename*=UTF-8''evil.pdf`,
    });
    // No bytes went through this route.
    expect(mockDownload).not.toHaveBeenCalled();
  });

  it('signs ?download=1 as an opaque attachment', async () => {
    mockArtifactFindOne.mockReturnValue(gated());
    const { res, promise } = run(['u', 'scope123', 'my-slug', 'files', 'deck.pdf'], {
      cookie: await proofCookie(),
      download: true,
    });
    await promise;
    expect(res._getStatusCode()).toBe(302);
    expect(mockGetSignedUrl).toHaveBeenCalledWith(
      'user/scope123/my-slug/files/deck.pdf',
      'get',
      expect.objectContaining({
        ResponseContentType: 'application/octet-stream',
        ResponseContentDisposition: `attachment; filename="deck.pdf"; filename*=UTF-8''deck.pdf`,
      })
    );
  });

  it('never signs an off-allowlist type inline, even on a top-level navigation', async () => {
    mockArtifactFindOne.mockReturnValue(gated());
    const { res, promise } = run(['u', 'scope123', 'my-slug', 'files', 'drawing.svg'], {
      cookie: await proofCookie(),
      fetchDest: 'document',
    });
    await promise;
    expect(res._getStatusCode()).toBe(302);
    expect(mockGetSignedUrl).toHaveBeenCalledWith(
      'user/scope123/my-slug/files/drawing.svg',
      'get',
      expect.objectContaining({ ResponseContentType: 'application/octet-stream' })
    );
  });

  it('redirects video for a public bundle element request, but keeps subresources like CSS buffered', async () => {
    mockArtifactFindOne.mockReturnValue(bundle({ manifest: FILES }));
    const video = run(['u', 'scope123', 'my-slug', 'media', 'clip.mp4'], { fetchDest: 'video' });
    await video.promise;
    expect(video.res._getStatusCode()).toBe(302);
    expect(signedKey(video.res.getHeader('Location') as string)).toBe('user/scope123/my-slug/media/clip.mp4');

    mockArtifactFindOne.mockReturnValue(bundle({ manifest: FILES }));
    const css = run(['u', 'scope123', 'my-slug', 'style.css'], { fetchDest: 'style' });
    await css.promise;
    expect(css.res._getStatusCode()).toBe(200);
    expect(css.res._getData().toString()).toBe('body{}');
  });

  it.each([
    ['media/clip.mp4', 'video', undefined],
    ['media/sound.mp3', 'audio', undefined],
    ['media/sound.mp3', 'audio', 'no-cors'],
    ['files/deck.pdf', 'document', 'navigate'],
    ['files/deck.pdf', 'iframe', 'navigate'],
    ['files/deck.pdf', 'embed', 'no-cors'],
    ['files/deck.pdf', 'object', 'no-cors'],
    ['media/still.jpg', 'document', 'navigate'],
  ])('redirects %s loaded as a %s (mode %s) to signed storage', async (file, fetchDest, fetchMode) => {
    mockArtifactFindOne.mockReturnValue(bundle({ manifest: FILES }));
    const { res, promise } = run(['u', 'scope123', 'my-slug', ...file.split('/')], { fetchDest, fetchMode });
    await promise;
    expect(res._getStatusCode()).toBe(302);
    expect(signedKey(res.getHeader('Location') as string)).toBe(`user/scope123/my-slug/${file}`);
  });

  it.each([
    // fetch()/XHR: a library loading its own sound or document.
    ['media/sound.mp3', 'empty', 'cors'],
    ['files/deck.pdf', 'empty', 'cors'],
    ['media/clip.mp4', 'empty', 'same-origin'],
    // A UA that sends no fetch metadata.
    ['media/clip.mp4', undefined, undefined],
    // A `crossorigin` media element (Web Audio, a video drawn to a canvas).
    ['media/sound.mp3', 'audio', 'cors'],
    ['media/clip.mp4', 'video', 'cors'],
    // A <track> under a media element without crossorigin is fetched same-origin only.
    ['media/captions.vtt', 'track', 'same-origin'],
  ])('serves %s loaded as %s (mode %s) same-origin from the buffered path', async (file, fetchDest, fetchMode) => {
    mockArtifactFindOne.mockReturnValue(bundle({ manifest: FILES }));
    const { res, promise } = run(['u', 'scope123', 'my-slug', ...file.split('/')], { fetchDest, fetchMode });
    await promise;
    expect(res._getStatusCode()).toBe(200);
    expect(res.getHeader('Location')).toBeUndefined();
    expect(res._getData().toString()).toBe(storage[`user/scope123/my-slug/${file}`]);
    expect(mockGetSignedUrl).not.toHaveBeenCalled();
  });

  it('redirects a script load of a file too large for the buffered path', async () => {
    const manifest = FILES.map(f => (f.path === 'media/clip.mp4' ? { ...f, size: 5 * 1024 * 1024 } : f));
    mockArtifactFindOne.mockReturnValue(bundle({ manifest }));
    const { res, promise } = run(['u', 'scope123', 'my-slug', 'media', 'clip.mp4'], {
      fetchDest: 'empty',
      fetchMode: 'cors',
    });
    await promise;
    expect(res._getStatusCode()).toBe(302);
    expect(mockDownload).not.toHaveBeenCalled();
  });

  it.each([
    ['the app host', 'https://app.bike4mind.com'],
    ['an artifact usercontent host', 'https://pub1.usercontent.app.bike4mind.com'],
  ])('refuses to hand out signed links on %s and falls back to the buffered path', async (_label, origin) => {
    mockBrowserSigningOrigin.mockResolvedValue(origin);
    mockGetSignedUrl.mockImplementation((key: string) => Promise.resolve(`${origin}/${key}?X-Amz-Signature=sig`));
    mockArtifactFindOne.mockReturnValue(bundle({ manifest: FILES }));
    const { res, promise } = run(['u', 'scope123', 'my-slug', 'media', 'still.jpg'], { fetchDest: 'document' });
    await promise;
    expect(res._getStatusCode()).toBe(200);
    expect(res.getHeader('Content-Disposition')).toBe('attachment');
    expect(res.getHeader('Location')).toBeUndefined();
  });

  it('keeps the buffered path when the storage cannot sign for a browser (self-host without a public endpoint)', async () => {
    mockBrowserSigningOrigin.mockResolvedValue('');
    mockArtifactFindOne.mockReturnValue(bundle({ manifest: FILES }));
    const { res, promise } = run(['u', 'scope123', 'my-slug', 'media', 'still.jpg'], { fetchDest: 'document' });
    await promise;
    expect(res._getStatusCode()).toBe(200);
    expect(res.getHeader('Location')).toBeUndefined();
    expect(mockGetSignedUrl).not.toHaveBeenCalled();
  });

  it('drops a signed link that lands off the storage origin it was configured with', async () => {
    mockGetSignedUrl.mockImplementation((key: string) => Promise.resolve(`https://elsewhere.example/${key}?sig=1`));
    mockArtifactFindOne.mockReturnValue(bundle({ manifest: FILES }));
    const { res, promise } = run(['u', 'scope123', 'my-slug', 'media', 'still.jpg'], { fetchDest: 'document' });
    await promise;
    expect(res._getStatusCode()).toBe(200);
    expect(res.getHeader('Location')).toBeUndefined();
  });

  it('varies on Sec-Fetch-Dest wherever one file URL can answer with a redirect or bytes', async () => {
    mockArtifactFindOne.mockReturnValue(bundle({ manifest: FILES }));
    const nav = run(['u', 'scope123', 'my-slug', 'media', 'still.jpg'], { fetchDest: 'document' });
    await nav.promise;
    expect(nav.res._getStatusCode()).toBe(302);
    expect(nav.res.getHeader('Vary')).toBe('Sec-Fetch-Dest, Sec-Fetch-Mode');

    mockArtifactFindOne.mockReturnValue(bundle({ manifest: FILES }));
    const img = run(['u', 'scope123', 'my-slug', 'media', 'still.jpg'], { fetchDest: 'image' });
    await img.promise;
    expect(img.res._getStatusCode()).toBe(200);
    expect(img.res.getHeader('Vary')).toBe('Sec-Fetch-Dest, Sec-Fetch-Mode');
  });

  it('caps media links in a gated render at the remaining proof lifetime', async () => {
    const { signGateToken } = await import('@bike4mind/server-utils/services/publish/publishGateToken');
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
      const cookie = `b4m_pg_pub1=${signGateToken({ publicId: 'pub1' })}`;
      // 100 minutes into a 2h proof: 20 minutes left.
      vi.setSystemTime(new Date('2026-01-01T01:40:00Z'));
      mockArtifactFindOne.mockReturnValue(gated());
      const { res, promise } = run(['u', 'scope123', 'my-slug', 'player.html'], { cookie });
      await promise;
      expect(res._getStatusCode()).toBe(200);
      const call = mockGetSignedUrl.mock.calls.find(c => c[0] === 'user/scope123/my-slug/media/clip.mp4');
      expect(call?.[2].expiresIn).toBe(20 * 60);
    } finally {
      vi.useRealTimers();
    }
  });

  it('exports a sub-page with its own page-relative assets and media inlined, but not other pages', async () => {
    mockArtifactFindOne.mockReturnValue(gated());
    const { res, promise } = run(['u', 'scope123', 'my-slug', 'player.html'], {
      cookie: await proofCookie(),
      exportAs: 'html',
    });
    await promise;
    expect(res._getStatusCode()).toBe(200);
    const html = res._getData().toString();
    expect(html).toContain(`poster="data:image/jpeg;base64,${Buffer.from('JPEG').toString('base64')}"`);
    // A download cannot follow a signed link back, so the video rides along while it fits.
    expect(html).toContain(`src="data:video/mp4;base64,${Buffer.from('MP4').toString('base64')}"`);
    expect(mockGetSignedUrl).not.toHaveBeenCalled();
    expect(mockDownload).not.toHaveBeenCalledWith('user/scope123/my-slug/index.html');
    expect(res.getHeader('X-Publish-Dropped-Assets')).toBeUndefined();
  });

  const oversizedClip = () => {
    mockDownload.mockImplementation((key: string) => {
      if (key === 'user/scope123/my-slug/media/clip.mp4') return Promise.resolve(Buffer.alloc(4 * 1024 * 1024));
      return key in storage ? Promise.resolve(Buffer.from(storage[key])) : Promise.reject(new Error('missing'));
    });
  };

  it('counts media an export leaves out in X-Publish-Dropped-Assets', async () => {
    oversizedClip();
    mockArtifactFindOne.mockReturnValue(gated());
    const { res, promise } = run(['u', 'scope123', 'my-slug', 'player.html'], {
      cookie: await proofCookie(),
      exportAs: 'html',
    });
    await promise;
    expect(res._getStatusCode()).toBe(200);
    expect(res.getHeader('X-Publish-Dropped-Assets')).toBe('1');
    expect(res.getHeader('X-Publish-Dropped-Asset-Names')).toContain('media/clip.mp4');
  });

  it('keeps a stylesheet listed after the images and sends the overflow images to signed URLs', async () => {
    const images = Array.from({ length: 10 }, (_, i) => `slides/${i}.png`);
    mockArtifactFindOne.mockReturnValue(
      gated({
        manifest: [
          { path: 'index.html', mimeType: 'text/html' },
          ...images.map(path => ({ path, mimeType: 'image/png' })),
          { path: 'style.css', mimeType: 'text/css' },
        ],
      })
    );
    mockDownload.mockImplementation((key: string) => {
      if (key.endsWith('index.html')) {
        const imgs = images.map(path => `<img src="${path}">`).join('');
        return Promise.resolve(
          Buffer.from(`<html><head><link rel="stylesheet" href="style.css"></head><body>${imgs}</body></html>`)
        );
      }
      if (key.endsWith('.css')) return Promise.resolve(Buffer.from('.slide{color:red}'.repeat(9000))); // ~150 KB
      return Promise.resolve(Buffer.alloc(560 * 1024)); // six fill the budget, leaving no room for the CSS
    });
    const { res, promise } = run(['u', 'scope123', 'my-slug'], { cookie: await proofCookie(), fetchDest: 'document' });
    await promise;

    expect(res._getStatusCode()).toBe(200);
    expect(res.getHeader('X-Publish-Dropped-Assets')).toBeUndefined();
    expect(res._getData() as string).toContain('.slide{color:red}');
    const signedPngs = mockGetSignedUrl.mock.calls.filter(([key]) => String(key).endsWith('.png'));
    expect(signedPngs.length).toBeGreaterThan(0);
    expect(mockGetSignedUrl.mock.calls.some(([key]) => String(key).endsWith('.css'))).toBe(false);
  });

  describe('a gated render where storage cannot sign for the browser', () => {
    beforeEach(() => {
      mockBrowserSigningOrigin.mockResolvedValue('');
    });

    it('inlines media that fits, as the buffered path did', async () => {
      mockArtifactFindOne.mockReturnValue(gated());
      const { res, promise } = run(['u', 'scope123', 'my-slug', 'player.html'], {
        cookie: await proofCookie(),
        fetchDest: 'document',
      });
      await promise;
      expect(res._getStatusCode()).toBe(200);
      expect(res._getData() as string).toContain(
        `src=&quot;data:video/mp4;base64,${Buffer.from('MP4').toString('base64')}&quot;`
      );
      expect(mockGetSignedUrl).not.toHaveBeenCalled();
      expect(res.getHeader('X-Publish-Dropped-Assets')).toBeUndefined();
    });

    it('counts media that does not fit in X-Publish-Dropped-Assets', async () => {
      oversizedClip();
      mockArtifactFindOne.mockReturnValue(gated());
      const { res, promise } = run(['u', 'scope123', 'my-slug', 'player.html'], {
        cookie: await proofCookie(),
        fetchDest: 'document',
      });
      await promise;
      expect(res._getStatusCode()).toBe(200);
      expect(res.getHeader('X-Publish-Dropped-Assets')).toBe('1');
      expect(res.getHeader('X-Publish-Dropped-Asset-Names')).toContain('media/clip.mp4');
    });
  });

  it('gives media links in a render authorized by another gate the short file-link lifetime', async () => {
    mockArtifactFindOne.mockReturnValue(gated({ accessGate: undefined, visibility: 'private' }));
    const { res, promise } = run(['u', 'scope123', 'my-slug', 'player.html'], {
      user: { id: 'owner1' },
      fetchDest: 'document',
    });
    await promise;
    expect(res._getStatusCode()).toBe(200);
    const call = mockGetSignedUrl.mock.calls.find(c => c[0] === 'user/scope123/my-slug/media/clip.mp4');
    expect(call?.[2].expiresIn).toBe(15 * 60);
  });

  it('answers the loader shell ?sign=1 request with a signed link once the gate passes', async () => {
    mockArtifactFindOne.mockReturnValue(bundle({ visibility: 'private', manifest: FILES }));
    const denied = run(['u', 'scope123', 'my-slug', 'files', 'deck.pdf'], { sign: true });
    await denied.promise;
    expect(denied.res._getStatusCode()).toBe(401);
    expect(mockGetSignedUrl).not.toHaveBeenCalled();

    mockArtifactFindOne.mockReturnValue(bundle({ visibility: 'private', manifest: FILES }));
    const ok = run(['u', 'scope123', 'my-slug', 'files', 'deck.pdf'], { sign: true, user: { id: 'owner1' } });
    await ok.promise;
    expect(ok.res._getStatusCode()).toBe(200);
    expect(signedKey((ok.res._getJSONData() as { url: string }).url)).toBe('user/scope123/my-slug/files/deck.pdf');
  });

  it('walks the gated package journey on one unlock: index, player page with signed video, PDF, back', async () => {
    // 1. First visit: one passphrase prompt.
    mockArtifactFindOne.mockReturnValue(gated());
    const prompt = run(['u', 'scope123', 'my-slug']);
    await prompt.promise;
    expect(prompt.res._getData() as string).toContain('passphrase-protected');

    // The one proof cookie the gate sets is the only credential used from here on.
    const cookie = await proofCookie();

    // 2. Index renders; its player link points at the bundle's own player page.
    mockArtifactFindOne.mockReturnValue(gated());
    const index = run(['u', 'scope123', 'my-slug'], { cookie, fetchDest: 'document' });
    await index.promise;
    const indexHtml = index.res._getData() as string;
    expect(indexHtml).not.toContain('passphrase-protected');
    expect(indexHtml).toContain('href=&quot;https://app.bike4mind.com/p/u/scope123/my-slug/player.html&quot;');
    // The download link keeps its one allowed query through the rewrite.
    expect(indexHtml).toContain(
      'href=&quot;https://app.bike4mind.com/p/u/scope123/my-slug/files/deck.pdf?download=1&quot;'
    );

    // 3. Player page: no second prompt, the video and poster point at signed storage URLs, and
    //    the wrapper CSP (which the srcdoc inherits) admits exactly that storage origin.
    mockArtifactFindOne.mockReturnValue(gated());
    const player = run(['u', 'scope123', 'my-slug', 'player.html'], { cookie, fetchDest: 'document' });
    await player.promise;
    expect(player.res._getStatusCode()).toBe(200);
    const playerHtml = player.res._getData() as string;
    expect(playerHtml).not.toContain('passphrase-protected');
    expect(playerHtml).toContain(`src=&quot;${BUCKET}/user/scope123/my-slug/media/clip.mp4?X-Amz-Signature=sig&quot;`);
    expect(playerHtml).toContain('poster=&quot;data:image/jpeg;base64,');
    const csp = player.res.getHeader('Content-Security-Policy') as string;
    expect(csp).toMatch(new RegExp(`media-src [^;]*${BUCKET.replace(/\./g, '\\.')}`));
    expect(mockDownload).not.toHaveBeenCalledWith('user/scope123/my-slug/media/clip.mp4');

    // 4. The deck opens in the browser's own viewer from storage, inline.
    mockArtifactFindOne.mockReturnValue(gated());
    const deck = run(['u', 'scope123', 'my-slug', 'files', 'deck.pdf'], { cookie, fetchDest: 'document' });
    await deck.promise;
    expect(deck.res._getStatusCode()).toBe(302);
    expect(signedKey(deck.res.getHeader('Location') as string)).toBe('user/scope123/my-slug/files/deck.pdf');
    expect(mockGetSignedUrl).toHaveBeenCalledWith(
      'user/scope123/my-slug/files/deck.pdf',
      'get',
      expect.objectContaining({ ResponseContentType: 'application/pdf' })
    );

    // 4b. The download link signs the same deck as an attachment.
    mockArtifactFindOne.mockReturnValue(gated());
    const download = run(['u', 'scope123', 'my-slug', 'files', 'deck.pdf'], {
      cookie,
      download: true,
      fetchDest: 'document',
    });
    await download.promise;
    expect(download.res._getStatusCode()).toBe(302);
    expect(mockGetSignedUrl).toHaveBeenLastCalledWith(
      'user/scope123/my-slug/files/deck.pdf',
      'get',
      expect.objectContaining({
        ResponseContentDisposition: `attachment; filename="deck.pdf"; filename*=UTF-8''deck.pdf`,
      })
    );

    // 5. Back to the index: same cookie, renders again, no prompt.
    mockArtifactFindOne.mockReturnValue(gated());
    const back = run(['u', 'scope123', 'my-slug'], { cookie, fetchDest: 'document' });
    await back.promise;
    expect(back.res._getStatusCode()).toBe(200);
    expect(back.res._getData() as string).toContain('Index');
    expect(back.res._getData() as string).not.toContain('passphrase-protected');
  });
});

describe('GET /api/publish/serve - buffered binary bodies', () => {
  it('sends a type the edge adapter would text-convert as octet-stream, byte-exact', async () => {
    const bytes = Buffer.from([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0xff, 0xfe, 0x80]);
    mockArtifactFindOne.mockReturnValue(bundle({ manifest: [{ path: 'clip.mp4', mimeType: 'video/mp4' }] }));
    mockDownload.mockResolvedValue(bytes);
    const { res, promise } = run(['u', 'scope123', 'my-slug', 'clip.mp4']);
    await promise;
    expect(res._getStatusCode()).toBe(200);
    expect(res.getHeader('Content-Type')).toBe('application/octet-stream');
    expect(Buffer.compare(res._getData() as Buffer, bytes)).toBe(0);
  });
});

describe('GET /api/publish/serve - owner-only thumbnails never reach a served page or its share meta', () => {
  const THUMB_VERSION = 'd'.repeat(64);
  const THUMB_KEY = `publish-thumbnails/pub1/${THUMB_VERSION}.webp`;
  const withThumbnail = (over: Record<string, unknown> = {}) =>
    bundle({ thumbnail: { key: THUMB_KEY, versionId: THUMB_VERSION, renderedAt: new Date() }, ...over });

  const proofCookie = async () => {
    const { signGateToken } = await import('@bike4mind/server-utils/services/publish/publishGateToken');
    return `b4m_pg_pub1=${signGateToken({ publicId: 'pub1' })}`;
  };

  const expectNoThumbnailReference = (res: ReturnType<typeof run>['res']) => {
    const body = String(res._getData());
    const headers = JSON.stringify(res._getHeaders());
    for (const text of [body, headers]) {
      expect(text).not.toContain('publish-thumbnails');
      expect(text).not.toContain(THUMB_VERSION);
      expect(text).not.toMatch(/og:image|twitter:image/);
    }
  };

  const PASSPHRASE = { accessGate: { kind: 'passphrase' } };
  const PRIVATE = { visibility: 'private' };
  const OWNER = { user: { id: 'owner1' } };

  it.each<[string, () => Promise<{ over?: Record<string, unknown>; opts: RunOpts }>]>([
    ['a passphrase prompt to an anonymous viewer', async () => ({ over: PASSPHRASE, opts: {} })],
    [
      'a passphrase artifact unlocked by its proof',
      async () => ({ over: PASSPHRASE, opts: { cookie: await proofCookie() } }),
    ],
    ['a passphrase artifact viewed by its owner', async () => ({ over: PASSPHRASE, opts: OWNER })],
    ['a private artifact to an anonymous viewer', async () => ({ over: PRIVATE, opts: {} })],
    ['a private artifact viewed by its owner', async () => ({ over: PRIVATE, opts: OWNER })],
    ['a private artifact raw render for its owner', async () => ({ over: PRIVATE, opts: { ...OWNER, raw: true } })],
    [
      'an open-public share page (agent-readable meta)',
      async () => ({ opts: { userAgent: 'Slackbot-LinkExpanding 1.0' } }),
    ],
    ['an open-public page on the isolated origin', async () => ({ opts: { uc: 'pub1' } })],
  ])('%s', async (_label, scenario) => {
    const { over, opts } = await scenario();
    mockArtifactFindOne.mockReturnValue(withThumbnail(over));
    mockDownload.mockResolvedValue(Buffer.from('<html><head></head><body><h1>Body</h1></body></html>'));

    const { res, promise } = run(['u', 'scope123', 'my-slug'], opts);
    await promise;

    expectNoThumbnailReference(res);
  });

  it('checks a page whose share meta really rendered', async () => {
    mockArtifactFindOne.mockReturnValue(withThumbnail());
    mockDownload.mockResolvedValue(Buffer.from('<html><head></head><body><h1>Body</h1></body></html>'));

    const { res, promise } = run(['u', 'scope123', 'my-slug']);
    await promise;

    expect(String(res._getData())).toContain('<meta property="og:title" content="My Artifact">');
    expectNoThumbnailReference(res);
  });

  it('cannot reach the thumbnail object through a bundle path', async () => {
    mockArtifactFindOne.mockReturnValue(withThumbnail());
    mockDownload.mockResolvedValue(Buffer.from('webp'));

    const { res, promise } = run([
      'u',
      'scope123',
      'my-slug',
      '..',
      '..',
      '..',
      'publish-thumbnails',
      'pub1',
      `${THUMB_VERSION}.webp`,
    ]);
    await promise;

    expect(res._getStatusCode()).not.toBe(200);
    expect(mockDownload).not.toHaveBeenCalledWith(THUMB_KEY);
  });
});

describe('GET /api/publish/serve - per-artifact link-card image', () => {
  const DEFAULT_IMAGE = 'https://cdn.example.com/default-card.png';
  const OWN_IMAGE = 'https://images.example.org/covers/my-card.png';
  const BODY = '<html><head></head><body><p>Body</p></body></html>';
  const headOf = (res: ReturnType<typeof run>['res']) => String(res._getData()).split('</head>')[0];
  const reply = (over: Record<string, unknown> = {}) => ({
    publicId: 'r1',
    title: 'A reply',
    visibility: 'public',
    ownerId: 'owner1',
    source: { kind: 'reply' },
    renderedBody: 'Reply body.',
    storageKeyPrefix: '',
    manifest: [],
    tier: 'user',
    scopeId: 's',
    slug: 'x',
    ...over,
  });
  const expectOwnImage = (head: string, alt: string) => {
    expect(head).toContain(`<meta property="og:image" content="${OWN_IMAGE}">`);
    expect(head).toContain(`<meta property="og:image:alt" content="${alt}">`);
    expect(head).toContain(`<meta name="twitter:image" content="${OWN_IMAGE}">`);
    expect(head).toContain('<meta name="twitter:card" content="summary_large_image">');
    expect(head).not.toContain(DEFAULT_IMAGE);
  };

  beforeEach(() => {
    vi.stubEnv('PUBLISH_SHARE_IMAGE_URL', DEFAULT_IMAGE);
    vi.stubEnv('APP_NAME', 'ExampleApp');
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('prefers the artifact image over the default on an open-public bundle', async () => {
    mockArtifactFindOne.mockReturnValue(bundle({ shareImageUrl: OWN_IMAGE }));
    mockDownload.mockResolvedValue(Buffer.from(BODY));

    const { res, promise } = run(['u', 'scope123', 'my-slug']);
    await promise;

    expectOwnImage(headOf(res), 'My Artifact');
  });

  it('prefers the artifact image on an ungated share-token bundle link', async () => {
    mockArtifactFindOne.mockReturnValue(bundle({ visibility: 'private', shareImageUrl: OWN_IMAGE }));
    mockDownload.mockResolvedValue(Buffer.from(BODY));

    const { res, promise } = run(['a', 'tok123']);
    await promise;

    expect(res._getStatusCode()).toBe(200);
    expectOwnImage(headOf(res), 'My Artifact');
  });

  it('prefers the artifact image on an open-public reply page and its token link', async () => {
    mockArtifactFindOne.mockReturnValue(reply({ shareImageUrl: OWN_IMAGE }));
    const pub = run(['r', 'r1']);
    await pub.promise;
    expectOwnImage(headOf(pub.res), 'A reply');

    mockArtifactFindOne.mockReturnValue(reply({ visibility: 'private', shareImageUrl: OWN_IMAGE }));
    const tok = run(['a', 'tok123']);
    await tok.promise;
    expect(tok.res._getStatusCode()).toBe(200);
    expectOwnImage(headOf(tok.res), 'A reply');
  });

  it('still gives a gated artifact no card, on the public path and a token link', async () => {
    const gated = { accessGate: { kind: 'passphrase' }, shareImageUrl: OWN_IMAGE };
    for (const path of [
      ['u', 'scope123', 'my-slug'],
      ['a', 'tok123'],
    ]) {
      mockArtifactFindOne.mockReturnValue(bundle(gated));
      mockDownload.mockResolvedValue(Buffer.from(BODY));
      const { res, promise } = run(path);
      await promise;
      expect(String(res._getData())).not.toMatch(/og:image|twitter:image|my-card\.png/);
    }
  });

  it.each([
    ['an artifact thumbnail', `https://cdn.example.com/publish-thumbnails/pub1/${'d'.repeat(64)}.webp`],
    ['a presigned link', 'https://bucket.example.com/card.png?X-Amz-Signature=abc'],
    ['a non-https URL', 'http://images.example.org/card.png'],
  ])('drops a stored %s and falls back to the default image', async (_label, stored) => {
    mockArtifactFindOne.mockReturnValue(bundle({ shareImageUrl: stored }));
    mockDownload.mockResolvedValue(Buffer.from(BODY));

    const { res, promise } = run(['u', 'scope123', 'my-slug']);
    await promise;

    const page = String(res._getData());
    expect(headOf(res)).toContain(`<meta property="og:image" content="${DEFAULT_IMAGE}">`);
    expect(page).not.toContain(stored);
    expect(page).not.toContain('publish-thumbnails');
  });

  it('never turns the artifact thumbnail into the card, even with an image set', async () => {
    const thumbKey = `publish-thumbnails/pub1/${'e'.repeat(64)}.webp`;
    mockArtifactFindOne.mockReturnValue(
      bundle({
        shareImageUrl: OWN_IMAGE,
        thumbnail: { key: thumbKey, versionId: 'e'.repeat(64), renderedAt: new Date() },
      })
    );
    mockDownload.mockResolvedValue(Buffer.from(BODY));

    const { res, promise } = run(['u', 'scope123', 'my-slug']);
    await promise;

    expectOwnImage(headOf(res), 'My Artifact');
    expect(String(res._getData())).not.toContain('publish-thumbnails');
  });
});

describe('GET /api/publish/serve - immutable current index', () => {
  const indexObjectPath = 'revisions/11111111-1111-4111-8111-111111111111/index.html';
  it('serves the committed payload instead of a legacy canonical object', async () => {
    mockArtifactFindOne.mockReturnValue(bundle({ indexObjectPath }));
    mockDownload.mockImplementation(async (key: string) => {
      if (key !== `user/scope123/my-slug/${indexObjectPath}`) throw new Error('Wrong live payload');
      return Buffer.from('<html><head></head><body>COMMITTED_PAYLOAD</body></html>');
    });
    const { res, promise } = run(['u', 'scope123', 'my-slug'], { uc: 'pub1' });
    await promise;
    expect(res._getStatusCode()).toBe(200);
    expect(res._getData()).toContain('COMMITTED_PAYLOAD');
    expect(mockDownload).toHaveBeenCalledWith(`user/scope123/my-slug/${indexObjectPath}`);
  });
  it('keeps an archived version separate from the current payload', async () => {
    const oldSha = 'a'.repeat(64);
    mockArtifactFindOne.mockReturnValue(
      bundle({ indexObjectPath, sha256Index: 'b'.repeat(64), versions: [{ sha256Index: oldSha }] })
    );
    mockDownload.mockResolvedValue(Buffer.from('<html><head></head><body>ARCHIVED_PAYLOAD</body></html>'));
    const { res, promise } = run(['u', 'scope123', 'my-slug'], { uc: 'pub1', v: oldSha });
    await promise;
    expect(res._getStatusCode()).toBe(200);
    expect(mockDownload).toHaveBeenCalledWith(`user/scope123/my-slug/versions/${oldSha}.html`);
    expect(mockDownload).not.toHaveBeenCalledWith(`user/scope123/my-slug/${indexObjectPath}`);
  });
});

it('downloads the committed index payload even when a losing publisher left different canonical bytes', async () => {
  const indexObjectPath = 'revisions/11111111-1111-4111-8111-111111111111/index.html';
  mockArtifactFindOne.mockReturnValue(bundle({ indexObjectPath }));
  mockDownload.mockImplementation(async (key: string) =>
    Buffer.from(key.endsWith(indexObjectPath) ? 'WINNER_BYTES' : 'LOSER_BYTES')
  );
  const { res, promise } = run(['u', 'scope123', 'my-slug', 'index.html'], { download: true });
  await promise;
  expect(res._getStatusCode()).toBe(200);
  expect(Buffer.from(res._getData()).toString()).toBe('WINNER_BYTES');
  expect(res.getHeader('Content-Disposition')).toBe('attachment');
  expect(res.getHeader('Cache-Control')).toBe('private, no-store, must-revalidate');
});

it('signs the committed revision for an explicitly downloaded index', async () => {
  const indexObjectPath = 'revisions/11111111-1111-4111-8111-111111111111/index.html';
  const origin = 'https://objects.example.test';
  signing.enabled = true;
  mockBrowserSigningOrigin.mockResolvedValue(origin);
  mockGetSignedUrl.mockImplementation(async (key: string) => `${origin}/${key}?sig=test`);
  mockArtifactFindOne.mockReturnValue(bundle({ indexObjectPath }));
  try {
    const { res, promise } = run(['u', 'scope123', 'my-slug', 'index.html'], { download: true, sign: true });
    await promise;
    expect(res._getStatusCode()).toBe(200);
    expect(mockGetSignedUrl).toHaveBeenCalledWith(
      `user/scope123/my-slug/${indexObjectPath}`,
      'get',
      expect.any(Object)
    );
    expect(res._getJSONData().url).toContain(indexObjectPath);
  } finally {
    signing.enabled = false;
  }
});

describe('GET /api/publish/serve - official byline', () => {
  const ACME: OfficialByline = { organizationName: 'Acme <Labs>', authorName: 'Ada & Co' };
  const PAGE = '<html><head></head><body><p>Hi</p></body></html>';
  const serveBundle = async (opts: RunOpts = {}, over: Record<string, unknown> = {}) => {
    mockArtifactFindOne.mockReturnValue(bundle(over));
    mockDownload.mockResolvedValue(Buffer.from(PAGE));
    const { res, promise } = run(['u', 'scope123', 'my-slug'], opts);
    await promise;
    expect(res._getStatusCode()).toBe(200);
    return { html: res._getData() as string, csp: res.getHeader('Content-Security-Policy') as string };
  };

  it('puts the bar above the frame, outside it, in place of the bottom bar', async () => {
    officialPage.byline = ACME;
    const { html } = await serveBundle();
    const bar = html.indexOf('<header class="b4m-obar">');
    expect(bar).toBeGreaterThan(-1);
    expect(bar).toBeLessThan(html.indexOf('<iframe'));
    expect(html).toContain('Acme &lt;Labs&gt;');
    expect(html).toContain('by Ada &amp; Co');
    expect(html).toContain('aria-label="Verified organization"');
    expect(html).toContain('height:calc(100vh - 56px)');
    expect(html).not.toContain('<div class="b4m-bar">');
    // What the bottom bar carried stays reachable.
    expect(html).toContain('class="b4m-report"');
    expect(html).toContain('class="b4m-print"');
    expect(html).toContain('class="b4m-bar-theme"');
  });

  it('leaves the author out when there is none to show', async () => {
    officialPage.byline = { organizationName: 'Acme' };
    const { html } = await serveBundle();
    expect(html).toContain('data-testid="official-byline"');
    expect(html).not.toContain('<span class="b4m-by-author">');
  });

  it('links the name and "More posts" to the feed, when the organization has one', async () => {
    officialPage.byline = { ...ACME, feedPath: '/o/acme' };
    const { html } = await serveBundle();
    expect(html).toContain('<a class="b4m-by-name" href="/o/acme" target="_top">');
    expect(html).toContain('<a class="b4m-obar-more" href="/o/acme" target="_top">More posts</a>');
    officialPage.byline = ACME;
    expect((await serveBundle()).html).not.toContain('More posts');
  });

  it('allows the logo origin, and only when there is a logo', async () => {
    officialPage.byline = { ...ACME, logoUrl: 'https://files.example.com/app/organizations/1/a.png' };
    const withLogo = await serveBundle();
    expect(withLogo.html).toContain('src="https://files.example.com/app/organizations/1/a.png"');
    expect(withLogo.csp).toMatch(/img-src [^;]*https:\/\/files\.example\.com(;| )/);
    officialPage.byline = ACME;
    expect((await serveBundle()).csp).not.toContain('files.example.com');
  });

  it('adds no bar to an embed, and none to a personal page', async () => {
    expect((await serveBundle()).html).not.toContain('b4m-obar');
    officialPage.byline = ACME;
    expect((await serveBundle({ embed: true })).html).not.toContain('b4m-obar');
  });

  it('loads the byline only for a page that shows it', async () => {
    officialPage.byline = ACME;
    const manifest = [
      { path: 'index.html', mimeType: 'text/html' },
      { path: 'style.css', mimeType: 'text/css' },
    ];
    officialPage.load.mockClear();
    mockArtifactFindOne.mockReturnValue(bundle({ manifest }));
    mockDownload.mockResolvedValue(Buffer.from('p{}'));
    const asset = run(['u', 'scope123', 'my-slug', 'style.css']);
    await asset.promise;
    expect(asset.res._getStatusCode()).toBe(200);
    await serveBundle({ raw: true });
    await serveBundle({ embed: true });
    expect(officialPage.load).not.toHaveBeenCalled();
    await serveBundle();
    expect(officialPage.load).toHaveBeenCalledOnce();
  });

  it('replaces the "Shared by" line on a reply page', async () => {
    officialPage.byline = ACME;
    mockUserFindById.mockResolvedValue({ name: 'Ada' });
    mockArtifactFindOne.mockReturnValue(bundle({ source: { kind: 'reply' }, renderedBody: 'Hello' }));
    const { res, promise } = run(['r', 'pub1']);
    await promise;
    const html = res._getData() as string;
    expect(html).toContain('data-testid="official-byline"');
    expect(html).not.toContain('Shared by');
  });
});
