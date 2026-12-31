import { describe, it, expect, vi, beforeEach } from 'vitest';
vi.mock('@server/services/publish/formerAddress', async importOriginal => ({
  ...(await importOriginal<typeof import('@server/services/publish/formerAddress')>()),
  findPostByFormerAddress: async () => null,
  resolveAddressUse: async () => ({ kind: 'ordinary' }),
}));
vi.mock('@server/auth/assertOutboundActionAllowed', () => ({
  outboundActionGate: () => (_req: unknown, _res: unknown, next: () => void) => next(),
  assertOutboundActionAllowed: async () => undefined,
}));
import { createMocks } from 'node-mocks-http';

// Integration guard for the React branch of finalize (issue #21): a React draft uploads RAW JSX as
// index.html; finalize must transpile it, recompute size/sha, promote the INERT bundle (not the raw
// JSX), and 200 - while an unsupported-dep / bad-JSX React draft must land a clean 422 (never a
// broken publish). Keeps the REAL buildReactArtifactBundle + validateBundle (the logic under test)
// and stubs only the heavy permission/quota/path/DB/storage surface.

const { mockFindOne, mockFindOneAndUpdate, mockDownload, mockUpload } = vi.hoisted(() => ({
  mockFindOne: vi.fn(),
  mockFindOneAndUpdate: vi.fn(),
  mockDownload: vi.fn(),
  mockUpload: vi.fn(() => Promise.resolve()),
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

vi.mock('@bike4mind/server-utils/utils/storage/index', () => ({
  getPublishedArtifactsStorage: () => ({
    download: mockDownload,
    upload: mockUpload,
    delete: vi.fn(() => Promise.resolve()),
  }),
}));

vi.mock('@bike4mind/database', () => ({
  artifactRepository: { findOne: vi.fn(async () => null) },
  PublishedArtifact: {
    findOne: () => ({ select: () => ({ lean: () => Promise.resolve(mockFindOne()) }) }),
    findOneAndUpdate: (...a: unknown[]) => Promise.resolve(mockFindOneAndUpdate(...a)),
  },
}));

// Keep the REAL buildReactArtifactBundle + validateBundle (that's what we're exercising); stub the
// rest of the heavy publish-service surface so the handler reaches the transpile + upsert.
// finalize reaches the quota check through planVersionedPublish, which imports it from this module.
vi.mock('@server/services/publish/checkPublishQuota', async importOriginal => {
  const actual = (await importOriginal()) as Record<string, unknown>;
  return { ...actual, checkPublishQuota: () => Promise.resolve({ ok: true }) };
});
vi.mock('@server/services/publish', async importOriginal => {
  const actual = (await importOriginal()) as Record<string, unknown>;
  return {
    ...actual,
    checkScopePermission: () => Promise.resolve({ ok: true }),
    resolveVisibility: (_tier: string, visibility: string) => ({ ok: true, visibility }),
    buildPublishS3KeyPrefix: () => 'user/owner1/counter/',
    buildPublishUrlPath: () => '/p/u/owner1/counter',
    invalidatePublishCdn: () => undefined,
    toCacheTarget: () => ({}),
  };
});

import handler from '../finalize';

const DRAFT_ID = '22222222-2222-4222-8222-222222222222';

const COUNTER_JSX = `import { useState } from 'react';
function Counter() {
  const [n, setN] = useState(0);
  return <button onClick={() => setN(n + 1)}>{n}</button>;
}
export default Counter;`;

// recharts is a blessed publish dep (PR 2) - finalizes to an inert bundle referencing its UMD.
const RECHARTS_JSX = `import { LineChart } from 'recharts';
export default function C() {
  return <LineChart />;
}`;

// `three` is not blessed for publish (nor in the in-app allowlist) - must be rejected at finalize.
const UNSUPPORTED_JSX = `import * as THREE from 'three';
export default function C() {
  return <div>{typeof THREE}</div>;
}`;

// No default export -> ReactArtifactTranspileError (a DIFFERENT 422 arm than the unsupported-dep
// UnsupportedReactDependencyError above). Guards the transpile-error branch at the handler level.
const NO_DEFAULT_EXPORT_JSX = `import { useState } from 'react';
function C() {
  const [n] = useState(0);
  return <div>{n}</div>;
}`;

const reactManifest = (rawSource: string) => ({
  draftId: DRAFT_ID,
  createdAt: '2026-01-01T00:00:00.000Z',
  createdBy: 'owner1',
  tier: 'user',
  scopeId: 'owner1',
  slug: 'counter',
  title: 'Counter',
  visibility: 'public',
  source: { kind: 'bundle', artifactId: 'a1', artifactType: 'react' },
  files: [{ path: 'index.html', size: rawSource.length, mimeType: 'text/html' }],
});

const setDraft = (m: Record<string, unknown>, rawIndexHtml: string) => {
  mockDownload.mockImplementation((key: string) =>
    key.endsWith('_manifest.json')
      ? Promise.resolve(Buffer.from(JSON.stringify(m)))
      : Promise.resolve(Buffer.from(rawIndexHtml))
  );
};

const run = (body: unknown) => {
  const { req, res } = createMocks({ method: 'POST', body });
  const r = req as Record<string, unknown>;
  r.user = { id: 'owner1', isAdmin: false, organizationId: null };
  r.logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
  return { res, promise: (handler as unknown as (req: unknown, res: unknown) => Promise<void>)(req, res) };
};

const savedSet = () => (mockFindOneAndUpdate.mock.calls[0]?.[1] as { $set: Record<string, unknown> }).$set;

beforeEach(() => {
  mockFindOne.mockReset().mockResolvedValue(null); // first publish (no previous version)
  mockFindOneAndUpdate.mockReset().mockResolvedValue({ visibility: 'public', publicId: 'pub1' });
  mockDownload.mockReset();
  mockUpload.mockReset().mockResolvedValue(undefined);
});

describe('finalize - React artifact transpile branch', () => {
  it('transpiles the React draft and promotes the INERT bundle, recomputing size/sha (200)', async () => {
    setDraft(reactManifest(COUNTER_JSX), COUNTER_JSX);
    const { res, promise } = run({ draftId: DRAFT_ID });
    await promise;

    expect(res._getStatusCode()).toBe(200);

    // The promoted index.html is the transpiled bundle, NOT the raw JSX that was uploaded.
    const indexUpload = mockUpload.mock.calls.find(c => String(c[1]).endsWith('index.html'));
    expect(indexUpload).toBeTruthy();
    const promotedHtml = (indexUpload![0] as Buffer).toString('utf-8');
    expect(promotedHtml).toContain('React.createElement'); // transpiled
    expect(promotedHtml).not.toContain('import { useState }'); // raw JSX is not what gets served

    // size + sha were recomputed on the FINAL bytes before the record was written.
    const set = savedSet();
    expect((set.size as { totalBytes: number }).totalBytes).toBe(Buffer.byteLength(promotedHtml, 'utf-8'));
    expect(typeof set.sha256Index).toBe('string');
  });

  it('transpiles a React draft importing a blessed dep (recharts) and promotes the inert bundle (200)', async () => {
    setDraft(reactManifest(RECHARTS_JSX), RECHARTS_JSX);
    const { res, promise } = run({ draftId: DRAFT_ID });
    await promise;

    expect(res._getStatusCode()).toBe(200);
    const indexUpload = mockUpload.mock.calls.find(c => String(c[1]).endsWith('index.html'));
    const promotedHtml = (indexUpload![0] as Buffer).toString('utf-8');
    expect(promotedHtml).toContain('/static/lib/recharts@2.x.js'); // blessed self-hosted UMD
    expect(promotedHtml).toContain('"recharts":window.Recharts'); // wired into require()
    expect(promotedHtml).not.toContain('unpkg.com');
  });

  it('rejects a React draft importing an unsupported dep with a clean 422 (nothing promoted)', async () => {
    setDraft(reactManifest(UNSUPPORTED_JSX), UNSUPPORTED_JSX);
    const { res, promise } = run({ draftId: DRAFT_ID });
    await promise;

    expect(res._getStatusCode()).toBe(422);
    const body = res._getJSONData() as { violations?: Array<{ message: string }> };
    expect(body.violations?.[0]?.message ?? '').toMatch(/not publishable yet|three/i);
    expect(mockFindOneAndUpdate).not.toHaveBeenCalled(); // no upsert - nothing published
  });

  it('rejects a React draft with no default export via the transpile-error arm (clean 422, nothing promoted)', async () => {
    setDraft(reactManifest(NO_DEFAULT_EXPORT_JSX), NO_DEFAULT_EXPORT_JSX);
    const { res, promise } = run({ draftId: DRAFT_ID });
    await promise;

    expect(res._getStatusCode()).toBe(422);
    const body = res._getJSONData() as { violations?: Array<{ message: string }> };
    expect(body.violations?.[0]?.message ?? '').toMatch(/default export/i);
    expect(mockFindOneAndUpdate).not.toHaveBeenCalled(); // no upsert - nothing published
  });
});

describe('finalize - multi-file React upload', () => {
  const APP = `import Stopwatch from './Stopwatch';
export default function App() { return <Stopwatch />; }`;
  const STOPWATCH = `export default function Stopwatch() { return <span>0</span>; }`;
  const multiManifest = (raw: string, reactSiblings: string[]) => ({
    ...reactManifest(raw),
    source: { kind: 'bundle', artifactId: 'a1', artifactType: 'react', reactSiblings },
  });

  it('bundles the entry with its siblings and keeps the sibling identifiers on the record', async () => {
    const raw = JSON.stringify({ entry: APP, files: { Stopwatch: STOPWATCH } });
    setDraft(multiManifest(raw, ['Stopwatch']), raw);
    const { res, promise } = run({ draftId: DRAFT_ID });
    await promise;

    expect(res._getStatusCode()).toBe(200);
    const indexUpload = mockUpload.mock.calls.find(c => String(c[1]).endsWith('index.html'));
    const promotedHtml = (indexUpload![0] as Buffer).toString('utf-8');
    expect(promotedHtml).toContain('["Stopwatch", function (module, exports, require)');
    expect(promotedHtml).not.toContain('"entry"');
    expect(savedSet().source).toEqual(expect.objectContaining({ reactSiblings: ['Stopwatch'] }));
  });

  it('rejects an entry importing a sibling the upload does not carry (clean 422)', async () => {
    const raw = JSON.stringify({ entry: APP, files: { Clock: STOPWATCH } });
    setDraft(multiManifest(raw, ['Clock']), raw);
    const { res, promise } = run({ draftId: DRAFT_ID });
    await promise;

    expect(res._getStatusCode()).toBe(422);
    const body = res._getJSONData() as { violations?: Array<{ type: string; message: string }> };
    expect(body.violations?.[0]).toEqual(
      expect.objectContaining({
        type: 'forbidden_pattern',
        message: 'Cannot resolve "./Stopwatch": no artifact file is named "stopwatch". Available files: Clock.',
      })
    );
    expect(mockFindOneAndUpdate).not.toHaveBeenCalled();
  });

  it('rejects an upload whose files differ from the declared siblings (clean 422)', async () => {
    const raw = JSON.stringify({ entry: APP, files: { Stopwatch: STOPWATCH } });
    setDraft(multiManifest(raw, ['Stopwatch', 'Extra']), raw);
    const { res, promise } = run({ draftId: DRAFT_ID });
    await promise;

    expect(res._getStatusCode()).toBe(422);
    expect(mockFindOneAndUpdate).not.toHaveBeenCalled();
  });
});
