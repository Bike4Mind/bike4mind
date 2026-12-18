import { describe, it, expect, vi, beforeEach } from 'vitest';

const userHasEntitlement = vi.hoisted(() => vi.fn());
vi.mock('../../entitlements/index', () => ({ userHasEntitlement }));
const isFeatureEnabled = vi.hoisted(() => vi.fn());
vi.mock('../../middlewares/featureFlag', () => ({ isFeatureEnabled }));
const isStudioFeatureEnabled = vi.hoisted(() => vi.fn());
vi.mock('../../middlewares/studioFeatureFlag', () => ({ isStudioFeatureEnabled }));

import { coreTutorialAvailable, coreTutorialVisibleTo, filterCoreTutorialsVisibleTo } from '../visibility';

const KEY = 'tutorials:pro';
const gated = { entitlement: KEY } as const;
const user = (extra: Record<string, unknown> = {}) => ({ id: 'u1', isAdmin: false, tags: [], ...extra });

beforeEach(() => {
  vi.clearAllMocks();
  userHasEntitlement.mockResolvedValue(false);
});

describe('coreTutorialVisibleTo', () => {
  it('denies a user without the entitlement', async () => {
    await expect(coreTutorialVisibleTo(user(), gated)).resolves.toBe(false);
    expect(userHasEntitlement).toHaveBeenCalledWith(expect.objectContaining({ id: 'u1' }), KEY);
  });

  it('allows a user with the entitlement', async () => {
    userHasEntitlement.mockResolvedValue(true);
    await expect(coreTutorialVisibleTo(user(), gated)).resolves.toBe(true);
  });

  it('allows an admin', async () => {
    await expect(coreTutorialVisibleTo(user({ isAdmin: true }), gated)).resolves.toBe(true);
  });

  it('allows a developer without consulting entitlements', async () => {
    await expect(coreTutorialVisibleTo(user({ tags: ['developer'] }), gated)).resolves.toBe(true);
    expect(userHasEntitlement).not.toHaveBeenCalled();
  });

  it('always allows a public tutorial', async () => {
    await expect(coreTutorialVisibleTo(user(), { public: true })).resolves.toBe(true);
    expect(userHasEntitlement).not.toHaveBeenCalled();
  });
});

describe('filterCoreTutorialsVisibleTo', () => {
  const tutorials = [
    { id: 'open', visibility: { public: true } as const },
    { id: 'locked', visibility: gated },
  ];

  it('drops what the user may not see and keeps order', async () => {
    const result = await filterCoreTutorialsVisibleTo(user(), tutorials);
    expect(result.map(t => t.id)).toEqual(['open']);
  });

  it('keeps everything for a developer', async () => {
    const result = await filterCoreTutorialsVisibleTo(user({ tags: ['developer'] }), tutorials);
    expect(result.map(t => t.id)).toEqual(['open', 'locked']);
  });
});

describe('coreTutorialAvailable', () => {
  const req = { user: user() } as never;
  const usableModel = vi.fn();
  const ctx = { req, usableModel };

  it('is available with nothing required, without reading a flag', async () => {
    await expect(coreTutorialAvailable(undefined, ctx)).resolves.toBe(true);
    await expect(coreTutorialAvailable([], ctx)).resolves.toBe(true);
    expect(isFeatureEnabled).not.toHaveBeenCalled();
  });

  it('is available when every required flag is on', async () => {
    isFeatureEnabled.mockResolvedValue(true);
    await expect(coreTutorialAvailable(['EnableDeepResearch'], ctx)).resolves.toBe(true);
    expect(isFeatureEnabled).toHaveBeenCalledWith('EnableDeepResearch');
  });

  it('is unavailable when any required flag is off', async () => {
    isFeatureEnabled.mockImplementation(async (key: string) => key === 'EnableDeepResearch');
    await expect(coreTutorialAvailable(['EnableDeepResearch', 'EnableDataLakes'], ctx)).resolves.toBe(false);
  });

  it('asks the Studio rule about this request for a Studio feature', async () => {
    isStudioFeatureEnabled.mockResolvedValue(true);
    await expect(coreTutorialAvailable([{ studioFeature: 'image' }], ctx)).resolves.toBe(true);
    expect(isStudioFeatureEnabled).toHaveBeenCalledWith('image', req);
    isStudioFeatureEnabled.mockResolvedValue(false);
    await expect(coreTutorialAvailable([{ studioFeature: 'image' }], ctx)).resolves.toBe(false);
  });

  it('asks the injected check for a usable model', async () => {
    usableModel.mockResolvedValue(true);
    await expect(coreTutorialAvailable([{ usableModel: 'image' }], ctx)).resolves.toBe(true);
    expect(usableModel).toHaveBeenCalledWith('image');
    usableModel.mockResolvedValue(false);
    await expect(coreTutorialAvailable([{ usableModel: 'image' }], ctx)).resolves.toBe(false);
  });

  it('passes a usable model it was told not to check, but still checks the rest', async () => {
    isStudioFeatureEnabled.mockResolvedValue(false);
    const unchecked = { req, usableModel: 'unchecked' as const };
    await expect(coreTutorialAvailable([{ usableModel: 'image' }], unchecked)).resolves.toBe(true);
    await expect(
      coreTutorialAvailable([{ usableModel: 'image' }, { studioFeature: 'image' }], unchecked)
    ).resolves.toBe(false);
  });

  it('needs every kind of requirement to pass together', async () => {
    isFeatureEnabled.mockResolvedValue(true);
    isStudioFeatureEnabled.mockResolvedValue(true);
    usableModel.mockResolvedValue(false);
    await expect(
      coreTutorialAvailable(['EnableDeepResearch', { studioFeature: 'image' }, { usableModel: 'image' }], ctx)
    ).resolves.toBe(false);
  });
});
