// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  surfaceOn: true,
  requires: ['EnableDeepResearch'] as unknown[],
}));

vi.mock('../../middlewares/featureFlag', () => ({
  isFeatureEnabled: async (key: string) => (key === 'EnableDeepResearch' ? state.surfaceOn : true),
}));
vi.mock('../../entitlements/index', () => ({ userHasEntitlement: async () => true }));
vi.mock('../registry', async () => {
  const { FIXTURE_REGISTRY } = await import('./fixture');
  // A getter, so a test can swap what the fixture requires.
  const entry = {
    ...FIXTURE_REGISTRY,
    get requires() {
      return state.requires;
    },
  };
  const CORE_TUTORIALS = [entry, { ...FIXTURE_REGISTRY, id: 'ungated' }];
  return {
    CORE_TUTORIALS,
    resolveCoreTutorial: (id: string) => CORE_TUTORIALS.find(t => t.id === id) ?? null,
    byCoreTutorialRank: () => 0,
  };
});
vi.mock('../content', async () => {
  const { FIXTURE_CONTENT } = await import('./fixture');
  return {
    CORE_TUTORIAL_CONTENT: [
      FIXTURE_CONTENT,
      { ...FIXTURE_CONTENT, intro: { ...FIXTURE_CONTENT.intro, id: 'ungated' } },
    ],
  };
});
vi.mock('../models', async importOriginal => ({
  ...(await importOriginal<Record<string, unknown>>()),
  tutorialModels: () => ({
    Progress: {},
    Override: { find: () => ({ lean: async () => [] }) },
    OverrideChange: {},
    Draft: {},
  }),
}));
vi.mock('../coreDrafts', () => ({ coreDraftStore: { servable: async () => [] } }));
vi.mock('../coreDeps', () => ({ coreTutorialDepsFor: () => ({}) }));
vi.mock('../progressStore', () => ({ progressStoreFor: () => ({}) }));

import { coreServiceFor } from '../core';

const req = { user: { id: 'u1', isAdmin: false, tags: [] } } as never;

beforeEach(() => {
  state.surfaceOn = true;
  state.requires = ['EnableDeepResearch'];
});

describe('coreServiceFor with a required surface', () => {
  it('lists the tutorial while the surface is on', async () => {
    const service = await coreServiceFor(req);
    expect(service.modules().map(m => m.id)).toEqual(['fixture', 'ungated']);
  });

  it('hides it, and answers start like an unknown id, while the surface is off', async () => {
    state.surfaceOn = false;
    const service = await coreServiceFor(req);
    expect(service.modules().map(m => m.id)).toEqual(['ungated']);
    expect(await service.start('u1', 'fixture')).toMatchObject({ ok: false, status: 404 });
    expect(await service.resume('u1', 'fixture')).toMatchObject({ ok: false, status: 404 });
  });

  it('hides it from an admin too, with no bypass', async () => {
    state.surfaceOn = false;
    const admin = { user: { id: 'a1', isAdmin: true, tags: ['admin'] } } as never;
    const service = await coreServiceFor(admin);
    expect(service.modules().map(m => m.id)).toEqual(['ungated']);
    expect(await service.start('a1', 'fixture')).toMatchObject({ ok: false, status: 404 });
  });
});

describe('coreServiceFor with a usable model required', () => {
  beforeEach(() => {
    state.requires = [{ usableModel: 'image' }];
  });

  it('lists the tutorial when the route says the user has a usable model', async () => {
    const usableModel = vi.fn(async () => true);
    const service = await coreServiceFor(req, { usableModel });
    expect(service.modules().map(m => m.id)).toEqual(['fixture', 'ungated']);
    expect(usableModel).toHaveBeenCalledWith('image');
  });

  it('hides it when the user has none', async () => {
    const service = await coreServiceFor(req, { usableModel: async () => false });
    expect(service.modules().map(m => m.id)).toEqual(['ungated']);
    expect(await service.start('u1', 'fixture')).toMatchObject({ ok: false, status: 404 });
  });

  it('hides it when the caller cannot answer for models', async () => {
    const service = await coreServiceFor(req);
    expect(service.modules().map(m => m.id)).toEqual(['ungated']);
  });
});
