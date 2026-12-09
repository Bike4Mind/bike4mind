import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ findById: vi.fn() }));

vi.mock('@bike4mind/database', () => ({ generationJobRepository: { findById: mocks.findById } }));
vi.mock('@bike4mind/services', () => ({ studioCompositionService: {} }));
vi.mock('@bike4mind/services/imageJobs', () => ({ createImageJobs: vi.fn() }));
vi.mock('@bike4mind/server-utils/generationJobs/audioJobWiring', () => ({ buildAudioToolJobs: vi.fn() }));
vi.mock('@bike4mind/server-utils/generationJobs/wiring', () => ({}));
vi.mock('@bike4mind/server-utils/imageGenerations/listUsableImageModels', () => ({ listUsableImageModels: vi.fn() }));
vi.mock('@bike4mind/server-utils/musicGenerations/buildMusicToolConfig', () => ({ buildMusicToolConfig: vi.fn() }));
vi.mock('@bike4mind/server-utils/videoGenerations/buildVideoToolConfig', () => ({ buildVideoToolConfig: vi.fn() }));
vi.mock('./studioCompositionAdapters', () => ({ studioCompositionAdapters: {} }));

const { ACTION_CALL_BUDGET_MS, buildProductionActionConfig } = await import('./productionActionConfig');

describe('buildProductionActionConfig', () => {
  beforeEach(() => vi.clearAllMocks());

  it('scopes job keys by the run id and sets the call deadline', async () => {
    const config = await buildProductionActionConfig({ userId: 'user-1', runId: 'run-1', needs: {}, now: 1000 });
    expect(config.jobScope).toBe('action:run-1');
    expect(config.deadlineAt).toBe(1000 + ACTION_CALL_BUDGET_MS);
    expect(config.image).toBeNull();
    expect(config.video).toBeNull();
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
});
