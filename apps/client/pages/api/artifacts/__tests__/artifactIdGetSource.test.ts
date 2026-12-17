// @vitest-environment node
/**
 * Route tests for `GET /api/artifacts/[id]?includeSource=true`: who is told where the artifact was
 * filed. Which notebooks and projects a caller may read is resolveArtifactSource's job, covered in
 * server/services/artifacts/artifactList.e2e.test.ts; here it is a seam.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createMocks } from 'node-mocks-http';

const { mockGet, mockResolveSource } = vi.hoisted(() => ({
  mockGet: vi.fn(),
  mockResolveSource: vi.fn(),
}));

vi.mock('@server/middlewares/baseApi', () => ({
  baseApi: () => {
    const chain: Record<string, unknown> = {};
    chain.get = (handler: unknown) => ((chain.handleGet = handler), chain);
    chain.put = () => chain;
    chain.delete = () => chain;
    return chain;
  },
}));
vi.mock('@bike4mind/services', () => ({ artifactService: { get: mockGet } }));
vi.mock('@bike4mind/database', () => ({
  artifactRepository: {},
  artifactContentRepository: {},
  artifactVersionRepository: {},
}));
vi.mock('@bike4mind/server-utils/artifacts/artifactAccess', () => ({
  ARTIFACT_DB: {},
  hideArtifactDenial: (result: unknown) => result,
}));
vi.mock('@server/services/artifacts/artifactListReaders', () => ({ resolveArtifactSource: mockResolveSource }));

const { default: route } = await import('@pages/api/artifacts/[id]/index');
const handleGet = (route as unknown as { handleGet: (req: unknown, res: unknown) => Promise<unknown> }).handleGet;

const ARTIFACT = { id: 'artifact-1', sessionId: 'session-1', title: 'Pricing page' };

async function get(access: 'owner' | 'shared' | 'public', query: Record<string, string> = { includeSource: 'true' }) {
  mockGet.mockResolvedValue({ access, artifact: ARTIFACT });
  const { req, res } = createMocks({ method: 'GET', query: { id: ARTIFACT.id, ...query } });
  Object.assign(req, { user: { id: 'reader-1' }, logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } });
  await handleGet(req, res);
  return res._getJSONData() as { source?: unknown };
}

describe('GET /api/artifacts/[id] with includeSource', () => {
  beforeEach(() => {
    mockGet.mockReset();
    mockResolveSource.mockReset().mockResolvedValue({ exists: true, name: 'Q3 planning' });
  });

  it('names the source to the owner, even when it is not named', async () => {
    expect((await get('owner')).source).toEqual({ exists: true, name: 'Q3 planning' });

    mockResolveSource.mockResolvedValue({ exists: true, name: null });
    expect((await get('owner')).source).toEqual({ exists: true, name: null });
  });

  it('names the source to a shared reader who can open it, resolved as that reader', async () => {
    expect((await get('shared')).source).toEqual({ exists: true, name: 'Q3 planning' });
    expect(mockResolveSource).toHaveBeenCalledWith('reader-1', ARTIFACT);
  });

  it('tells a shared reader nothing about a source they cannot open', async () => {
    mockResolveSource.mockResolvedValue({ exists: true, name: null });
    expect(await get('shared')).not.toHaveProperty('source');

    mockResolveSource.mockResolvedValue({ exists: false, name: null });
    expect(await get('shared')).not.toHaveProperty('source');
  });

  it('never resolves a source for a public reader', async () => {
    expect(await get('public')).not.toHaveProperty('source');
    expect(mockResolveSource).not.toHaveBeenCalled();
  });

  it('resolves nothing unless asked', async () => {
    expect(await get('owner', {})).not.toHaveProperty('source');
    expect(mockResolveSource).not.toHaveBeenCalled();
  });
});
