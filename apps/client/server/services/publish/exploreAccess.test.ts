import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createMocks } from 'node-mocks-http';

const flag = vi.hoisted(() => ({ isFeatureEnabled: vi.fn(async (_key: string) => false) }));
vi.mock('@bike4mind/server-utils/middlewares/featureFlag', async importOriginal => ({
  ...(await importOriginal<typeof import('@bike4mind/server-utils/middlewares/featureFlag')>()),
  isFeatureEnabled: flag.isFeatureEnabled,
}));

import { isExploreOpenTo, requireExploreAccess } from './exploreAccess';

describe('isExploreOpenTo', () => {
  beforeEach(() => flag.isFeatureEnabled.mockReset().mockResolvedValue(false));

  it('follows the EnableExplore setting for everyone', async () => {
    expect(await isExploreOpenTo({ isAdmin: false })).toBe(false);
    flag.isFeatureEnabled.mockResolvedValue(true);
    expect(await isExploreOpenTo({ isAdmin: false })).toBe(true);
    expect(flag.isFeatureEnabled).toHaveBeenCalledWith('EnableExplore');
  });

  it('stays open to platform admins while the setting is off', async () => {
    expect(await isExploreOpenTo({ isAdmin: true })).toBe(true);
    expect(await isExploreOpenTo(undefined)).toBe(false);
  });
});

describe('requireExploreAccess', () => {
  beforeEach(() => flag.isFeatureEnabled.mockReset().mockResolvedValue(false));

  const run = async (user: { isAdmin?: boolean } | undefined) => {
    const { req, res } = createMocks();
    Object.assign(req, { user });
    const next = vi.fn();
    await (requireExploreAccess() as unknown as (req: unknown, res: unknown, next: () => void) => Promise<void>)(
      req,
      res,
      next
    );
    return { status: res._getStatusCode(), next };
  };

  it('answers 403 FEATURE_DISABLED to a non-admin while Explore is off', async () => {
    const { status, next } = await run({ isAdmin: false });
    expect(status).toBe(403);
    expect(next).not.toHaveBeenCalled();
  });

  it('lets an admin through while Explore is off', async () => {
    const { next } = await run({ isAdmin: true });
    expect(next).toHaveBeenCalled();
  });
});
