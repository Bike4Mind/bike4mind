import { beforeEach, describe, expect, it, vi } from 'vitest';
import { renderHook } from '@testing-library/react';

const { userState, useEntitlements } = vi.hoisted(() => ({
  userState: { currentUser: null as Record<string, unknown> | null },
  useEntitlements: vi.fn(),
}));
vi.mock('@client/app/contexts/UserContext', () => ({
  useUser: (selector: (state: typeof userState) => unknown) => selector(userState),
}));
vi.mock('@client/app/hooks/data/entitlements', () => ({ useEntitlements }));
vi.mock('@client/app/premium-generated/premiumRoutes.generated', () => ({ premiumRoutes: [{ path: '/tavern' }] }));

import { useTavernAccess } from './tavern';

beforeEach(() => {
  userState.currentUser = { id: 'u1', tags: [] };
  useEntitlements.mockReset().mockReturnValue({ data: undefined });
});

const access = () => renderHook(() => useTavernAccess()).result.current;

describe('useTavernAccess', () => {
  it.each([{ isAdmin: true }, { tags: ['developer'] }, { tags: ['tavern'] }])(
    'grants %o from user state without fetching entitlements',
    user => {
      userState.currentUser = { id: 'u1', tags: [], ...user };
      expect(access()).toBe(true);
      expect(useEntitlements).toHaveBeenCalledWith({ enabled: false });
    }
  );

  it('grants an untagged user who holds tavern:pro', () => {
    useEntitlements.mockReturnValue({ data: ['tavern:pro'] });
    expect(access()).toBe(true);
  });

  it('refuses everyone else, including while entitlements load', () => {
    expect(access()).toBe(false);
    useEntitlements.mockReturnValue({ data: ['other:pro'] });
    expect(access()).toBe(false);
  });
});

describe('useTavernAccess without the route', () => {
  it('hides the entry from a holder and never fetches', async () => {
    vi.resetModules();
    vi.doMock('@client/app/premium-generated/premiumRoutes.generated', () => ({ premiumRoutes: [] }));
    const { useTavernAccess: useOpenCoreAccess } = await import('./tavern');
    useEntitlements.mockReturnValue({ data: ['tavern:pro'] });
    expect(renderHook(() => useOpenCoreAccess()).result.current).toBe(false);
    expect(useEntitlements).toHaveBeenCalledWith({ enabled: false });
  });
});
