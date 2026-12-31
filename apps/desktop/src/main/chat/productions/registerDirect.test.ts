import { describe, expect, it, vi } from 'vitest';
import { STUDIO_COMPOSITION_LIMITS } from '@bike4mind/common';
import type { ChatSessionSummary } from '@shared/chat';
import { productionDirectRequestSchema } from '@shared/productions';
import { createDirect, directedSessionFor } from './registerDirect';
import { ProductionsError, type ProductionRead } from './ProductionsClient';

const ID = 'a'.repeat(24);

const composition = {
  id: ID,
  supportsLocalMedia: true,
  template: 'ad_campaign',
  brief: { summary: 'Old brief' },
  brandKit: { colors: [], productFileIds: [], characters: [{ id: 'c1', name: 'Ava', fileId: 'f'.repeat(24) }] },
  shots: [{ id: 'shot-1', title: 'Hook', prompt: 'a runner', fileIds: [] }],
  timeline: { durationMs: 15_000, outputs: [], tracks: [] },
} as unknown as ProductionRead;

const PRICING = { imageCredits: 10, videoModelIds: [], musicModelIds: null };
const extras = () => ({ saveSteps: vi.fn(async () => undefined), pricing: async () => PRICING });

const summary = (overrides: Partial<ChatSessionSummary>): ChatSessionSummary =>
  ({ id: 's', title: 't', updatedAt: '2026-01-01T00:00:00Z', ...overrides }) as ChatSessionSummary;

describe('Direct main half', () => {
  it('finds the newest unarchived session directing the production', () => {
    const sessions = [
      summary({ id: 'old', productionId: ID, updatedAt: '2026-01-01T00:00:00Z' }),
      summary({ id: 'new', productionId: ID, updatedAt: '2026-02-01T00:00:00Z' }),
      summary({ id: 'gone', productionId: ID, updatedAt: '2026-03-01T00:00:00Z', archived: true }),
      summary({ id: 'other', productionId: 'b'.repeat(24), updatedAt: '2026-04-01T00:00:00Z' }),
    ];
    expect(directedSessionFor(sessions, ID)?.id).toBe('new');
  });

  it('creates a directed session and builds the web prompt', async () => {
    const createDirectedSession = vi.fn(async () => summary({ id: 'fresh' }));
    const direct = createDirect({
      getProduction: async () => composition,
      listSessions: async () => [],
      createDirectedSession,
      ...extras(),
    });
    const result = await direct.start({ id: ID, brief: 'A new shoe ad' });
    expect(createDirectedSession).toHaveBeenCalledWith(ID, 'Direct: A new shoe ad');
    expect(result.ok && result.value.sessionId).toBe('fresh');
    const prompt = result.ok ? result.value.prompt : '';
    expect(prompt).toContain('Direct this production: A new shoe ad');
    expect(prompt).toContain(`Production id: ${ID}`);
    expect(prompt).toContain('Saved characters: Ava.');
    expect(prompt).toContain('It already has 1 shot from an earlier brief.');
  });

  it('leaves a legacy production unchanged when local generation is requested', async () => {
    const saveModes = vi.fn(async () => undefined);
    const createDirectedSession = vi.fn(async () => summary({ id: 'fresh' }));
    const direct = createDirect({
      getProduction: async () => ({ ...composition, supportsLocalMedia: undefined }),
      listSessions: async () => [],
      createDirectedSession,
      saveModes,
      ...extras(),
    });
    const result = await direct.start({ id: ID, brief: 'A new shoe ad', modes: { images: 'local' } });
    expect(result).toMatchObject({ ok: false, error: { message: expect.stringContaining('cannot save local') } });
    expect(saveModes).not.toHaveBeenCalled();
    expect(createDirectedSession).not.toHaveBeenCalled();

    await expect(direct.start({ id: ID, brief: 'A new shoe ad', modes: { images: 'cloud' } })).resolves.toMatchObject({
      ok: true,
    });
  });

  it('offers the existing session and the saved brief', async () => {
    const direct = createDirect({
      getProduction: async () => composition,
      listSessions: async () => [summary({ id: 'live', title: 'Direct: shoe', productionId: ID })],
      createDirectedSession: vi.fn(),
      ...extras(),
    });
    await expect(direct.state({ id: ID })).resolves.toEqual({
      ok: true,
      value: {
        session: { sessionId: 'live', title: 'Direct: shoe' },
        brief: 'Old brief',
        template: 'ad_campaign',
        durationMs: 15_000,
        steps: {},
        pricing: { ...PRICING, ratios: 1 },
      },
    });
  });

  it('names the local key-frame backend, and none when its lookup fails', async () => {
    const base = {
      getProduction: async () => composition,
      listSessions: async () => [],
      createDirectedSession: vi.fn(),
      ...extras(),
    };
    const named = await createDirect({ ...base, localImageBackend: async () => 'your local image server' }).state({
      id: ID,
    });
    expect(named.ok && named.value.localImageBackend).toBe('your local image server');
    const failed = await createDirect({
      ...base,
      localImageBackend: async () => Promise.reject(new Error('probe')),
    }).state({ id: ID });
    expect(failed.ok && failed.value.localImageBackend).toBeNull();
  });

  it('saves changed steps before the run and names a picked product photo', async () => {
    const deps = {
      getProduction: async () => composition,
      listSessions: async () => [],
      createDirectedSession: vi.fn(async () => summary({ id: 'fresh' })),
      ...extras(),
    };
    const photo = 'e'.repeat(24);
    const result = await createDirect(deps).start({
      id: ID,
      brief: 'A shoe ad',
      steps: { music: false },
      productFileId: photo,
    });
    expect(deps.saveSteps).toHaveBeenCalledWith(ID, {
      clips: true,
      voiceover: true,
      music: false,
      soundEffects: true,
      captions: true,
    });
    expect(result.ok && result.value.prompt).toContain(`Product photo (Files id): ${photo}`);
  });

  it('saves picked images into the brand kit for an ad', async () => {
    const saveBrandKit = vi.fn(async () => undefined);
    const photo = 'e'.repeat(24);
    await createDirect({
      getProduction: async () => composition,
      listSessions: async () => [],
      createDirectedSession: vi.fn(async () => summary({ id: 'fresh' })),
      saveBrandKit,
      ...extras(),
    }).start({ id: ID, brief: 'A shoe ad', productFileIds: [photo] });
    expect(saveBrandKit).toHaveBeenCalledTimes(1);
    expect(saveBrandKit).toHaveBeenCalledWith(ID, expect.objectContaining({ productFileIds: [photo] }));
  });

  it('never saves a brand kit for a short film', async () => {
    const saveBrandKit = vi.fn(async () => undefined);
    await createDirect({
      getProduction: async () => ({ ...composition, template: 'short_film' }) as ProductionRead,
      listSessions: async () => [],
      createDirectedSession: vi.fn(async () => summary({ id: 'fresh' })),
      saveBrandKit,
      ...extras(),
    }).start({ id: ID, brief: 'A film', productFileIds: ['e'.repeat(24)] });
    expect(saveBrandKit).not.toHaveBeenCalled();
  });

  it('leaves unchanged steps alone', async () => {
    const deps = {
      getProduction: async () => composition,
      listSessions: async () => [],
      createDirectedSession: vi.fn(async () => summary({ id: 'fresh' })),
      ...extras(),
    };
    await createDirect(deps).start({ id: ID, brief: 'A shoe ad', steps: {} });
    expect(deps.saveSteps).not.toHaveBeenCalled();
  });

  it('carries the saved modes and local availability, and saves new modes on start', async () => {
    const local = {
      images: { available: false, reason: 'none' },
      clips: { available: true },
      voiceover: { available: false, reason: 'none' },
      music: { available: false, reason: 'none' },
      soundEffects: { available: false, reason: 'none' },
    };
    const saveModes = vi.fn(async () => undefined);
    const direct = createDirect({
      getProduction: async () => composition,
      listSessions: async () => [],
      createDirectedSession: vi.fn(async () => summary({ id: 'fresh' })),
      ...extras(),
      readModes: async () => ({ clips: 'local' }),
      saveModes,
      probeLocal: async () => local,
    });
    const state = await direct.state({ id: ID });
    expect(state.ok && state.value).toMatchObject({ modes: { clips: 'local' }, local });
    await direct.start({ id: ID, brief: 'x', modes: { clips: 'local', music: 'cloud' } });
    expect(saveModes).toHaveBeenCalledWith(ID, { clips: 'local' });
    await direct.start({ id: ID, brief: 'x', modes: { images: 'local', clips: 'local' } });
    expect(saveModes).toHaveBeenCalledWith(ID, { images: 'local', clips: 'local' });
    await vi.waitFor(() => expect(saveModes).toHaveBeenLastCalledWith(ID, { clips: 'local' }));
  });

  it('opens the session without waiting on the local generator check', async () => {
    const createDirectedSession = vi.fn(async () => summary({ id: 'fresh' }));
    const saveModes = vi.fn(async () => undefined);
    const probeLocal = vi.fn(() => new Promise<never>(() => undefined));
    const result = await createDirect({
      getProduction: async () => composition,
      listSessions: async () => [],
      createDirectedSession,
      ...extras(),
      saveModes,
      probeLocal,
    }).start({ id: ID, brief: 'x', modes: { clips: 'local' } });
    expect(result.ok && result.value.sessionId).toBe('fresh');
    expect(saveModes).toHaveBeenCalledWith(ID, { clips: 'local' });
    expect(probeLocal).toHaveBeenCalledTimes(1);
  });

  it('probes nothing when every step is on the cloud', async () => {
    const probeLocal = vi.fn();
    await createDirect({
      getProduction: async () => composition,
      listSessions: async () => [],
      createDirectedSession: vi.fn(async () => summary({ id: 'fresh' })),
      ...extras(),
      saveModes: vi.fn(async () => undefined),
      probeLocal,
    }).start({ id: ID, brief: 'x', modes: { clips: 'cloud' } });
    expect(probeLocal).not.toHaveBeenCalled();
  });

  it('saves the chosen voice on start and returns it in the state', async () => {
    const saveVoice = vi.fn(async () => undefined);
    const direct = createDirect({
      getProduction: async () => composition,
      listSessions: async () => [],
      createDirectedSession: vi.fn(async () => summary({ id: 'fresh' })),
      ...extras(),
      readVoice: async () => 'bf_emma',
      saveVoice,
    });
    const state = await direct.state({ id: ID });
    expect(state.ok && state.value).toMatchObject({ voice: 'bf_emma' });
    await direct.start({ id: ID, brief: 'x', voice: 'am_adam' });
    expect(saveVoice).toHaveBeenCalledWith(ID, 'am_adam');
  });

  it('saves and clears the look on start and keeps it when start omits the field', async () => {
    const saveLook = vi.fn(async () => undefined);
    const direct = createDirect({
      getProduction: async () => composition,
      listSessions: async () => [],
      createDirectedSession: vi.fn(async () => summary({ id: 'fresh' })),
      ...extras(),
      readLook: async () => 'cinematic',
      saveLook,
    });
    const state = await direct.state({ id: ID });
    expect(state.ok && state.value).toMatchObject({ look: 'cinematic' });
    await direct.start({ id: ID, brief: 'x' });
    await direct.save({ id: ID, brief: 'y' });
    expect(saveLook).not.toHaveBeenCalled();
    await direct.start({ id: ID, brief: 'x', look: 'paper-collage' });
    expect(saveLook).toHaveBeenLastCalledWith(ID, 'paper-collage');
    await direct.start({ id: ID, brief: 'x', look: null });
    expect(saveLook).toHaveBeenLastCalledWith(ID, null);
    expect(productionDirectRequestSchema.safeParse({ id: ID, brief: 'x', look: null }).success).toBe(true);
    expect(productionDirectRequestSchema.safeParse({ id: ID, brief: 'x', look: 'nope' }).success).toBe(false);
  });

  it('does not create a session if clearing the template fails', async () => {
    const createDirectedSession = vi.fn(async () => summary({ id: 'fresh' }));
    const saveLook = vi.fn().mockRejectedValueOnce(new Error('Save refused')).mockResolvedValueOnce(undefined);
    const direct = createDirect({
      getProduction: async () => composition,
      listSessions: async () => [],
      ...extras(),
      createDirectedSession,
      saveLook,
    });

    const request = { id: ID, brief: 'x', look: null };
    expect(await direct.start(request)).toMatchObject({ ok: false, error: { message: 'Save refused' } });
    expect(createDirectedSession).not.toHaveBeenCalled();
    expect(await direct.start(request)).toMatchObject({ ok: true });
    expect(createDirectedSession).toHaveBeenCalledTimes(1);
  });

  it('saves every step on the cloud and warns when the local check fails', async () => {
    const saveModes = vi.fn(async () => undefined);
    const warn = vi.fn();
    await createDirect({
      getProduction: async () => composition,
      listSessions: async () => [],
      createDirectedSession: vi.fn(async () => summary({ id: 'fresh' })),
      ...extras(),
      saveModes,
      probeLocal: async () => Promise.reject(new Error('probe crashed')),
      warn,
    }).start({ id: ID, brief: 'x', modes: { clips: 'local' } });
    await vi.waitFor(() => expect(saveModes).toHaveBeenLastCalledWith(ID, {}));
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('probe crashed'));
  });

  it('reports a production failure with its kind', async () => {
    const direct = createDirect({
      getProduction: async () => Promise.reject(new ProductionsError('signed-out', 'Sign in.')),
      listSessions: async () => [],
      createDirectedSession: vi.fn(),
      ...extras(),
    });
    await expect(direct.start({ id: ID, brief: 'x' })).resolves.toEqual({
      ok: false,
      error: { kind: 'signed-out', message: 'Sign in.' },
    });
  });
});

describe('the Direct fields shared with the Brief tab', () => {
  const PHOTO = 'e'.repeat(24);
  const DOC = 'd'.repeat(24);

  function setup(overrides: Partial<ProductionRead> = {}) {
    let current = { ...composition, ...overrides } as ProductionRead;
    let directed: string | undefined;
    const deps = {
      ...extras(),
      getProduction: vi.fn(async () => current),
      listSessions: async () => [],
      createDirectedSession: vi.fn(async () => summary({ id: 'fresh' })),
      saveBrief: vi.fn(async (_id: string, brief: ProductionRead['brief']) => {
        current = { ...current, brief };
      }),
      saveBrandKit: vi.fn(async (_id: string, brandKit: ProductionRead['brandKit']) => {
        current = { ...current, brandKit };
      }),
      saveModes: vi.fn(async () => undefined),
      saveVoice: vi.fn(async () => undefined),
      saveFiles: vi.fn(async () => undefined),
      readDirectedBrief: async () => directed,
      saveDirectedBrief: async (_id: string, brief: string) => {
        directed = brief;
      },
    };
    const direct = createDirect(deps);
    const prompt = async (brief: string) => {
      const result = await direct.start({ id: ID, brief });
      return result.ok ? result.value.prompt : result.error.message;
    };
    return { deps, direct, prompt };
  }

  it('saves the typed brief as the summary and keeps the other brief fields', async () => {
    const { deps, prompt } = setup({ brief: { summary: 'Old', audience: 'Runners', productFileId: PHOTO } });
    await prompt('  New idea  ');
    const saved = { summary: 'New idea', audience: 'Runners', productFileId: PHOTO };
    expect(deps.saveBrief).toHaveBeenCalledWith(ID, saved);
  });

  it('fails the start with the reason when the brief cannot be saved', async () => {
    const { deps, prompt } = setup();
    deps.saveBrief.mockRejectedValueOnce(new Error('Saving the brief failed'));
    await expect(prompt('New idea')).resolves.toBe('Saving the brief failed');
    expect(deps.createDirectedSession).not.toHaveBeenCalled();
  });

  it('compares a brief edited in the tab with the one last directed', async () => {
    const redirect = 'from an earlier brief';
    const { deps, prompt } = setup({ brief: { summary: 'First idea' } });
    expect(await prompt('First idea')).not.toContain(redirect);
    await deps.saveBrief(ID, { summary: 'Edited in the tab' });
    expect(await prompt('Edited in the tab')).toContain(redirect);
    expect(await prompt('Edited in the tab')).toContain(redirect);
    await deps.saveDirectedBrief(ID, 'Edited in the tab');
    expect(await prompt('Edited in the tab')).not.toContain(redirect);
  });

  it('redirects shots this computer never directed, once their brief is edited', async () => {
    const { direct, prompt } = setup({ brief: { summary: 'Made on the web' } });
    await direct.save({ id: ID, brief: 'Edited here' });
    expect(await prompt('Edited here')).toContain('from an earlier brief');
  });

  it('leaves local-only metadata alone when the production cannot be opened', async () => {
    const { direct, deps } = setup();
    deps.getProduction.mockRejectedValueOnce(new ProductionsError('not-found', 'Production not found.'));
    await expect(direct.save({ id: ID, voice: 'bf_emma', files: [] })).resolves.toMatchObject({
      ok: false,
      error: { kind: 'not-found' },
    });
    expect(deps.saveVoice).not.toHaveBeenCalled();
    expect(deps.saveFiles).not.toHaveBeenCalled();
  });

  it('keeps Local tools selected even when its generators become unavailable', async () => {
    const { deps } = setup();
    const probeLocal = vi.fn(async () => {
      throw new Error('Generator check failed.');
    });
    const direct = createDirect({ ...deps, probeLocal });
    const modes = {
      images: 'local',
      clips: 'local',
      voiceover: 'local',
      music: 'local',
      soundEffects: 'local',
    } as const;
    await expect(direct.start({ id: ID, brief: 'Idea', modes })).resolves.toMatchObject({ ok: true });
    expect(deps.saveModes).toHaveBeenCalledExactlyOnceWith(ID, modes);
    expect(probeLocal).not.toHaveBeenCalled();
  });

  it('accepts a brief as long as the saved summary may be', () => {
    const request = { id: ID, brief: 'a'.repeat(STUDIO_COMPOSITION_LIMITS.briefSummaryMaxLength) };
    expect(productionDirectRequestSchema.safeParse(request).success).toBe(true);
  });

  it('offers saved product images and drops a context image since removed from the production', async () => {
    const { deps } = setup({ brief: { productFileId: PHOTO } });
    const files = [
      { fileId: DOC, name: 'spec.pdf', image: false },
      { fileId: 'c'.repeat(24), name: 'old.png', image: true, saved: true },
    ];
    const result = await createDirect({ ...deps, readFiles: async () => files }).state({ id: ID });
    expect(result.ok && result.value.productFileIds).toEqual([PHOTO]);
    expect(result.ok && result.value.files).toEqual([files[0]]);
  });

  it('saves only what changed, and removes a product image from the brief and the brand kit', async () => {
    const brandKit = { ...composition.brandKit, productFileIds: [PHOTO] };
    const { deps, direct } = setup({ brief: { summary: 'Idea', productFileId: PHOTO }, brandKit });
    await direct.save({ id: ID, voice: 'bf_emma', files: [] });
    expect(deps.getProduction).toHaveBeenCalledWith(ID);
    expect(deps.saveVoice).toHaveBeenCalledWith(ID, 'bf_emma');
    expect(deps.saveFiles).toHaveBeenCalledWith(ID, []);

    await direct.save({ id: ID, steps: { music: false }, modes: { images: 'local' }, removeProductId: PHOTO });
    expect(deps.saveSteps).toHaveBeenCalled();
    expect(deps.saveModes).toHaveBeenCalledWith(ID, { images: 'local' });
    expect(deps.saveBrandKit).toHaveBeenCalledWith(ID, { ...brandKit, productFileIds: [] });
    expect(deps.saveBrief).toHaveBeenCalledWith(ID, { summary: 'Idea' });
  });
});
