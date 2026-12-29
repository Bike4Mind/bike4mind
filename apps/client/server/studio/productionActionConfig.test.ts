import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ findById: vi.fn(), findByIdempotencyKey: vi.fn(), createJob: vi.fn() }));

vi.mock('@bike4mind/database', () => ({
  generationJobRepository: {
    findById: mocks.findById,
    findByIdempotencyKey: mocks.findByIdempotencyKey,
    createJob: mocks.createJob,
  },
}));
vi.mock('@bike4mind/services/generationJobs', () => ({
  resolveJobOwner: (user: { id: string; organizationId: string | null }) =>
    user.organizationId
      ? { ownerType: 'organization', ownerId: user.organizationId }
      : { ownerType: 'user', ownerId: user.id },
}));
vi.mock('@bike4mind/services', () => ({ studioCompositionService: {} }));
vi.mock('@bike4mind/services/imageJobs', () => ({ createImageJobs: vi.fn() }));
vi.mock('@bike4mind/server-utils/generationJobs/audioJobWiring', () => ({ buildAudioToolJobs: vi.fn() }));
vi.mock('@bike4mind/server-utils/generationJobs/wiring', () => ({
  getCreateImageJobsDeps: vi.fn(() => ({})),
  getCreateMusicJobDeps: vi.fn(),
  getCreateVideoJobDeps: vi.fn(),
  getImageJobDeps: vi.fn(),
  getMusicJobDeps: vi.fn(),
  getVideoJobDeps: vi.fn(),
}));
vi.mock('@bike4mind/server-utils/imageGenerations/listUsableImageModels', () => ({
  listUsableImageModels: vi.fn(async () => []),
}));
vi.mock('@bike4mind/server-utils/musicGenerations/buildMusicToolConfig', () => ({ buildMusicToolConfig: vi.fn() }));
vi.mock('@bike4mind/server-utils/videoGenerations/buildVideoToolConfig', () => ({ buildVideoToolConfig: vi.fn() }));
vi.mock('./studioCompositionAdapters', () => ({ studioCompositionAdapters: {} }));

const { ACTION_CALL_BUDGET_MS, buildProductionActionConfig } = await import('./productionActionConfig');
const { createImageJobs } = await import('@bike4mind/services/imageJobs');
const { buildAudioToolJobs } = await import('@bike4mind/server-utils/generationJobs/audioJobWiring');
const { getCreateMusicJobDeps, getCreateVideoJobDeps } = await import('@bike4mind/server-utils/generationJobs/wiring');

describe('buildProductionActionConfig', () => {
  beforeEach(() => vi.clearAllMocks());

  it('scopes job keys by the run id and sets the call deadline', async () => {
    const config = await buildProductionActionConfig({ userId: 'user-1', runId: 'run-1', needs: {}, now: 1000 });
    expect(config.jobScope).toBe('action:run-1');
    expect(config.deadlineAt).toBe(1000 + ACTION_CALL_BUDGET_MS);
    expect(config.image).toBeNull();
    expect(config.video).toBeNull();
  });

  it('stores the request origin on every kind of job an action starts', async () => {
    const origin = { client: 'desktop' as const, impersonated: true };
    const config = await buildProductionActionConfig({
      userId: 'user-1',
      runId: 'run-1',
      needs: { image: true, video: true, music: true, audio: true },
      origin,
    });

    expect(getCreateVideoJobDeps).toHaveBeenCalledWith(origin);
    expect(getCreateMusicJobDeps).toHaveBeenCalledWith(origin);
    expect(buildAudioToolJobs).toHaveBeenCalledWith(undefined, origin);
    await config.image?.createJobs({} as never);
    await vi.mocked(createImageJobs).mock.calls[0][1].repository.createJob({ kind: 'image' } as never);
    expect(mocks.createJob).toHaveBeenCalledWith({ kind: 'image', ...origin });
  });

  it("reads back only the caller's own jobs, whatever ids are asked for", async () => {
    const jobs: Record<string, unknown> = {
      mine: { id: 'mine', requestedBy: 'user-1', state: 'succeeded', payload: { output: { fileId: 'f1' } } },
      theirs: { id: 'theirs', requestedBy: 'user-2', state: 'succeeded', payload: { output: { fileId: 'f2' } } },
    };
    mocks.findById.mockImplementation(async (id: string) => jobs[id] ?? null);
    const config = await buildProductionActionConfig({ userId: 'user-1', runId: 'run-1', needs: {} });

    expect(await config.findJobs(['mine', 'theirs', 'missing'])).toEqual([
      { id: 'mine', state: 'succeeded', fileId: 'f1' },
    ]);
  });

  it("finds the caller's own job by its key under the billing owner, and no one else's", async () => {
    mocks.findByIdempotencyKey.mockImplementation(async (_type: string, _id: string, key: string) =>
      key === 'mine'
        ? { id: 'j1', requestedBy: 'user-1', state: 'running' }
        : key === 'theirs'
          ? { id: 'j2', requestedBy: 'user-2', state: 'running' }
          : null
    );
    const config = await buildProductionActionConfig({ userId: 'user-1', runId: 'run-1', needs: {} });
    const user = { id: 'user-1', organizationId: 'org-1' };

    expect(await config.findJobByKey?.(user, 'mine')).toEqual({ id: 'j1', state: 'running' });
    expect(mocks.findByIdempotencyKey).toHaveBeenCalledWith('organization', 'org-1', 'mine');
    expect(await config.findJobByKey?.(user, 'theirs')).toBeNull();
    expect(await config.findJobByKey?.(user, 'none')).toBeNull();
  });
});
