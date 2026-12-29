import { afterEach, describe, expect, it, vi } from 'vitest';
import type { CreateSoundEffectJobDeps, CreateSpeechJobDeps } from '@bike4mind/services/audioJobs';

const { createSpeechJob, createSoundEffectJob } = vi.hoisted(() => ({
  createSpeechJob: vi.fn(async (_input: unknown, _deps: CreateSpeechJobDeps) => undefined),
  createSoundEffectJob: vi.fn(async (_input: unknown, _deps: CreateSoundEffectJobDeps) => undefined),
}));
vi.mock('@bike4mind/services/audioJobs', async importOriginal => ({
  ...(await importOriginal<typeof import('@bike4mind/services/audioJobs')>()),
  createSpeechJob,
  createSoundEffectJob,
}));
// Both read SST resources at import; nothing under test uses them.
vi.mock('../utils/config', () => ({ Config: {} }));
vi.mock('sst', () => ({ Resource: {} }));

import { generationJobRepository } from '@bike4mind/database';
import { buildAudioToolJobs } from './audioJobWiring';

describe('buildAudioToolJobs', () => {
  afterEach(() => vi.restoreAllMocks());

  const createdRepositories = async (jobs: ReturnType<typeof buildAudioToolJobs>) => {
    await jobs.createSpeechJob({} as never);
    await jobs.createSoundEffectJob({} as never);
    return [createSpeechJob.mock.lastCall![1].repository, createSoundEffectJob.mock.lastCall![1].repository];
  };

  it('stores the origin on the speech and sound-effect jobs it creates', async () => {
    const createJob = vi.spyOn(generationJobRepository, 'createJob').mockResolvedValue({} as never);
    const origin = { client: 'cli' as const, impersonated: true, notCounted: true };

    for (const repository of await createdRepositories(buildAudioToolJobs(undefined, origin))) {
      await repository.createJob({ kind: 'audio' } as never);
      expect(createJob).toHaveBeenLastCalledWith({ kind: 'audio', ...origin });
    }
  });

  it('keeps the plain repository without an origin', async () => {
    for (const repository of await createdRepositories(buildAudioToolJobs())) {
      expect(repository).toBe(generationJobRepository);
    }
  });
});
