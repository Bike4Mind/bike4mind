// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ surfaceOn: true }));

vi.mock('../../middlewares/featureFlag', () => ({
  isFeatureEnabled: async (key: string) => (key === 'EnableDeepResearch' ? state.surfaceOn : true),
}));
vi.mock('../../entitlements/index', () => ({ userHasEntitlement: async () => true }));
vi.mock('../registry', async () => {
  const { FIXTURE_REGISTRY } = await import('./fixture');
  const CORE_TUTORIALS = [{ ...FIXTURE_REGISTRY, requires: ['EnableDeepResearch'] }];
  return {
    CORE_TUTORIALS,
    resolveCoreTutorial: (id: string) => CORE_TUTORIALS.find(t => t.id === id) ?? null,
    byCoreTutorialRank: () => 0,
  };
});
vi.mock('../content', async () => {
  const { FIXTURE_CONTENT } = await import('./fixture');
  return { CORE_TUTORIAL_CONTENT: [FIXTURE_CONTENT] };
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
});

describe('coreServiceFor with a required surface', () => {
  it('lists the tutorial while the surface is on', async () => {
    const service = await coreServiceFor(req);
    expect(service.modules().map(m => m.id)).toEqual(['fixture']);
  });

  it('hides it, and answers start like an unknown id, while the surface is off', async () => {
    state.surfaceOn = false;
    const service = await coreServiceFor(req);
    expect(service.modules()).toEqual([]);
    expect(await service.start('u1', 'fixture')).toMatchObject({ ok: false, status: 404 });
    expect(await service.resume('u1', 'fixture')).toMatchObject({ ok: false, status: 404 });
  });
});
