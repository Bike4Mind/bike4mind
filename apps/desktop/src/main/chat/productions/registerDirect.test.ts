import { describe, expect, it, vi } from 'vitest';
import type { StudioCompositionResponse } from '@bike4mind/common';
import type { DirectLocalSteps } from '@shared/directSteps';
import type { ChatSessionSummary } from '@shared/chat';
import { createDirect, directedSessionFor } from './registerDirect';
import { ProductionsError } from './ProductionsClient';

const ID = 'a'.repeat(24);

const composition = {
  id: ID,
  template: 'ad_campaign',
  brief: { summary: 'Old brief' },
  brandKit: { colors: [], productFileIds: [], characters: [{ id: 'c1', name: 'Ava', fileId: 'f'.repeat(24) }] },
  shots: [{ id: 'shot-1', title: 'Hook', prompt: 'a runner', fileIds: [] }],
  timeline: { durationMs: 15_000, outputs: [], tracks: [] },
} as unknown as StudioCompositionResponse;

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
        pricing: PRICING,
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
      getProduction: async () => ({ ...composition, template: 'short_film' }) as StudioCompositionResponse,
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
    expect(saveModes.mock.calls).toEqual([
      [ID, { clips: 'local' }],
      [ID, { images: 'local', clips: 'local' }],
    ]);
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

  it('keeps newer step choices when an earlier generator check completes late', async () => {
    const earlier = Promise.withResolvers<DirectLocalSteps>();
    const available = {
      images: { available: false },
      clips: { available: false },
      voiceover: { available: false },
      music: { available: true },
      soundEffects: { available: false },
    };
    const probeLocal = vi
      .fn<() => Promise<DirectLocalSteps>>()
      .mockReturnValueOnce(earlier.promise)
      .mockResolvedValue(available);
    const saveModes = vi.fn(async () => undefined);
    const direct = createDirect({
      getProduction: async () => composition,
      listSessions: async () => [],
      createDirectedSession: vi.fn(async () => summary({ id: 'fresh' })),
      ...extras(),
      saveModes,
      probeLocal,
    });

    await direct.start({ id: ID, brief: 'Clips', modes: { clips: 'local' } });
    await direct.start({ id: ID, brief: 'Music', modes: { music: 'local' } });
    earlier.resolve(available);
    await earlier.promise;
    await Promise.resolve();

    expect(saveModes.mock.calls).toEqual([
      [ID, { clips: 'local' }],
      [ID, { music: 'local' }],
    ]);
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

  it('warns and keeps the saved choices when the local check fails', async () => {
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
    await vi.waitFor(() => expect(warn).toHaveBeenCalledWith(expect.stringContaining('probe crashed')));
    expect(saveModes.mock.calls).toEqual([[ID, { clips: 'local' }]]);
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
