import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { Logger } from '@bike4mind/observability';

// Each production deps factory wires a job kind and a settings key by hand, so a swapped kind or key
// still typechecks and the pure-half tests stay green. Pin them here.

const h = vi.hoisted(() => ({
  claimAgentGenerationSlot: vi.fn(async (_questId: string, _kind: string, _limit: number) => true),
  releaseAgentGenerationSlot: vi.fn(async (_questId: string, _kind: string) => undefined),
  resolveScopedSetting: vi.fn(async (_key: string, _scope: unknown, _db: unknown, _opts?: unknown) => ({ value: 7 })),
  scopeForCaller: vi.fn((caller: { userId: string; organizationId?: string | null }) => ({
    organizationId: caller.organizationId || undefined,
  })),
}));

vi.mock('@bike4mind/database', () => ({
  questRepository: {
    claimAgentGenerationSlot: h.claimAgentGenerationSlot,
    releaseAgentGenerationSlot: h.releaseAgentGenerationSlot,
  },
  adminSettingsRepository: {},
  scopedSettingsRepository: {},
}));

vi.mock('@bike4mind/services', async () => {
  const actual = await vi.importActual<typeof import('@bike4mind/services')>('@bike4mind/services');
  return {
    ...actual,
    scopedSettingsService: { resolveScopedSetting: h.resolveScopedSetting, scopeForCaller: h.scopeForCaller },
  };
});

vi.mock('@bike4mind/server-utils/generationJobs/wiring', () => ({
  getMusicJobDeps: vi.fn(),
  getCreateMusicJobDeps: vi.fn(),
  getVideoJobDeps: vi.fn(),
  getCreateVideoJobDeps: vi.fn(),
  getCreateImageJobsDeps: vi.fn(),
}));
vi.mock('@bike4mind/server-utils/musicGenerations/buildMusicToolConfig', () => ({ buildMusicToolConfig: vi.fn() }));
vi.mock('@bike4mind/server-utils/videoGenerations/buildVideoToolConfig', () => ({ buildVideoToolConfig: vi.fn() }));
vi.mock('@bike4mind/server-utils/generationJobs/audioJobWiring', () => ({ buildAudioToolJobs: vi.fn() }));
vi.mock('@bike4mind/services/imageJobs', () => ({ createImageJobs: vi.fn() }));

const { getAgentMusicToolConfigDeps } = await import('./agentExecutor.musicToolConfig');
const { getAgentVideoToolConfigDeps } = await import('./agentExecutor.videoToolConfig');
const { getAgentAudioToolJobsDeps } = await import('./agentExecutor.audioToolConfig');
const { getAgentImageToolConfigDeps } = await import('./agentExecutor.imageToolConfig');

const logger = { warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() } as unknown as Logger;

beforeEach(() => {
  vi.clearAllMocks();
  h.claimAgentGenerationSlot.mockResolvedValue(true);
  h.releaseAgentGenerationSlot.mockResolvedValue(undefined);
  h.resolveScopedSetting.mockResolvedValue({ value: 7 });
});

describe('production generation deps factories', () => {
  it('counts music on the music counter, via the music Quest', async () => {
    const deps = getAgentMusicToolConfigDeps(logger);

    await deps.slots.claim('q-1', 3);
    await deps.slots.release('q-1');

    expect(h.claimAgentGenerationSlot).toHaveBeenCalledWith('q-1', 'music', 3);
    expect(h.releaseAgentGenerationSlot).toHaveBeenCalledWith('q-1', 'music');
  });

  it('counts video on the video counter, via the video Quest', async () => {
    const deps = getAgentVideoToolConfigDeps(logger);

    await deps.slots.claim('q-1', 2);
    await deps.slots.release('q-1');

    expect(h.claimAgentGenerationSlot).toHaveBeenCalledWith('q-1', 'video', 2);
    expect(h.releaseAgentGenerationSlot).toHaveBeenCalledWith('q-1', 'video');
  });

  it('counts images on the image counter, via the image Quest', async () => {
    const deps = getAgentImageToolConfigDeps(logger);

    await deps.slots.claim('q-1', 12);
    await deps.slots.release('q-1');

    expect(h.claimAgentGenerationSlot).toHaveBeenCalledWith('q-1', 'image', 12);
    expect(h.releaseAgentGenerationSlot).toHaveBeenCalledWith('q-1', 'image');
  });

  it('reads the image setting key for the run org and returns its value', async () => {
    const deps = getAgentImageToolConfigDeps(logger);

    await expect(deps.resolveImageLimit({ userId: 'u-1', organizationId: 'org-1' })).resolves.toBe(7);

    expect(h.resolveScopedSetting.mock.calls[0]?.[0]).toBe('agentImagesPerRun');
  });

  it('reads the music setting key for the run org and returns its value', async () => {
    const deps = getAgentMusicToolConfigDeps(logger);

    await expect(deps.resolveTrackLimit({ userId: 'u-1', organizationId: 'org-1' })).resolves.toBe(7);

    expect(h.scopeForCaller).toHaveBeenCalledWith({ userId: 'u-1', organizationId: 'org-1' });
    expect(h.resolveScopedSetting.mock.calls[0]?.[0]).toBe('agentMusicTracksPerRun');
  });

  it('reads the video setting key for the run org and returns its value', async () => {
    const deps = getAgentVideoToolConfigDeps(logger);

    await expect(deps.resolveClipLimit({ userId: 'u-1', organizationId: 'org-1' })).resolves.toBe(7);

    expect(h.scopeForCaller).toHaveBeenCalledWith({ userId: 'u-1', organizationId: 'org-1' });
    expect(h.resolveScopedSetting.mock.calls[0]?.[0]).toBe('agentVideoClipsPerRun');
  });

  it('counts speech and sound effects on their own counters', async () => {
    const deps = getAgentAudioToolJobsDeps(logger);

    await deps.speechSlots.claim('q-1', 4);
    await deps.speechSlots.release('q-1');
    await deps.soundEffectSlots.claim('q-1', 5);
    await deps.soundEffectSlots.release('q-1');

    expect(h.claimAgentGenerationSlot).toHaveBeenCalledWith('q-1', 'speech', 4);
    expect(h.releaseAgentGenerationSlot).toHaveBeenCalledWith('q-1', 'speech');
    expect(h.claimAgentGenerationSlot).toHaveBeenCalledWith('q-1', 'sound_effect', 5);
    expect(h.releaseAgentGenerationSlot).toHaveBeenCalledWith('q-1', 'sound_effect');
  });

  it('reads the speech and sound-effect setting keys for the run org', async () => {
    const deps = getAgentAudioToolJobsDeps(logger);

    await expect(deps.resolveSpeechLimit({ userId: 'u-1', organizationId: 'org-1' })).resolves.toBe(7);
    await expect(deps.resolveSoundEffectLimit({ userId: 'u-1', organizationId: 'org-1' })).resolves.toBe(7);

    expect(h.scopeForCaller).toHaveBeenCalledWith({ userId: 'u-1', organizationId: 'org-1' });
    expect(h.resolveScopedSetting.mock.calls.map(call => call[0])).toEqual([
      'agentSpeechClipsPerRun',
      'agentSoundEffectsPerRun',
    ]);
  });
});

describe('run origin on created jobs', () => {
  it.each([
    ['a known client', { client: 'desktop' }],
    ['an impersonated session', { client: 'web', impersonated: true }],
  ] as const)('hands %s to every job kind', async (_case, origin) => {
    const wiring = await import('@bike4mind/server-utils/generationJobs/wiring');
    const { buildAudioToolJobs } = await import('@bike4mind/server-utils/generationJobs/audioJobWiring');
    const { createImageJobs } = await import('@bike4mind/services/imageJobs');
    const createJob = vi.fn();
    vi.mocked(wiring.getCreateImageJobsDeps).mockReturnValue({ repository: { createJob } } as never);

    await getAgentVideoToolConfigDeps(logger, origin).buildBaseConfig('u-1');
    await getAgentMusicToolConfigDeps(logger, origin).buildBaseConfig('u-1');
    getAgentAudioToolJobsDeps(logger, origin).buildBaseJobs();
    await getAgentImageToolConfigDeps(logger, origin).createJobs({} as never);

    expect(wiring.getCreateVideoJobDeps).toHaveBeenCalledWith(origin);
    expect(wiring.getCreateMusicJobDeps).toHaveBeenCalledWith(origin);
    expect(buildAudioToolJobs).toHaveBeenCalledWith(undefined, origin);
    await vi.mocked(createImageJobs).mock.calls[0][1].repository.createJob({ kind: 'image' } as never);
    expect(createJob).toHaveBeenCalledWith({ kind: 'image', ...origin });
  });
});

describe('agentImagesPerRun setting bounds', () => {
  it('defaults to 12 and floors at 1', async () => {
    const { settingsMap } = await import('@bike4mind/common');
    expect(settingsMap.agentImagesPerRun).toMatchObject({ defaultValue: 12, min: 1 });
  });
});
