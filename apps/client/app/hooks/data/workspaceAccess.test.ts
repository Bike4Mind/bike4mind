import { describe, it, expect, vi, beforeEach } from 'vitest';
import { renderHook } from '@testing-library/react';
import { FIXTURE_WORKSPACE_ENTITLEMENT, FIXTURE_WORKSPACE_ID } from '@client/__tests__/fixtures/workspaceSurfaces';

// The hooks read the user store via selectors, so the mock applies the selector to a mutable state
// object the tests reassign per case.
const { userState, hidden } = vi.hoisted(() => ({
  userState: { currentUser: null as Record<string, unknown> | null, isAdmin: false },
  hidden: { ids: [] as string[] },
}));
vi.mock('@client/app/contexts/UserContext', () => ({
  useUser: (selector?: (s: typeof userState) => unknown) => (selector ? selector(userState) : userState),
}));
vi.mock('@client/app/hooks/useHiddenSurfaces', () => ({ useHiddenSurfaceIds: () => hidden.ids }));

// `userIsDeveloper` stays real so the developer bypass exercises the shared predicate.
const mockUseEntitlements = vi.fn();
vi.mock('@client/app/hooks/data/entitlements', () => ({
  useEntitlements: (options?: { enabled?: boolean }) => mockUseEntitlements(options),
}));

vi.mock(
  '@bike4mind/server-utils/premium-generated/premiumWorkspaceSurfaces.generated',
  () => import('@client/__tests__/fixtures/workspaceSurfaces')
);
// A workspace ships only with its route, so mock a build that carries it; the build without it has
// its own suite below.
vi.mock('@client/app/premium-generated/premiumRoutes.generated', () => ({
  premiumRoutes: [{ path: '/acme', lazyImport: async () => ({ default: () => null }) }],
}));

import { useLogoTargetWorkspace, useWorkspaceAccess, useWorkspaceVisible } from './workspaceAccess';

const setUser = (currentUser: Record<string, unknown> | null, isAdmin = false) => {
  userState.currentUser = currentUser;
  userState.isAdmin = isAdmin;
};
const access = () => renderHook(() => useWorkspaceAccess(FIXTURE_WORKSPACE_ID)).result.current;

describe('useWorkspaceAccess', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    hidden.ids = [];
    mockUseEntitlements.mockReturnValue({ data: undefined });
    setUser({ id: 'u1', tags: [] });
  });

  // Admin, developer and tag holders grant from the loaded user, so launch points paint on first
  // render instead of waiting for the entitlement fetch.
  it('grants an admin synchronously and skips the entitlement fetch', () => {
    setUser({ id: 'a1', tags: [] }, true);
    expect(access()).toBe(true);
    expect(mockUseEntitlements).toHaveBeenCalledWith({ enabled: false });
  });

  it('grants a developer synchronously and skips the fetch', () => {
    setUser({ id: 'd1', tags: ['developer'] });
    expect(access()).toBe(true);
    expect(mockUseEntitlements).toHaveBeenCalledWith({ enabled: false });
  });

  it('grants a holder of an access tag, case- and whitespace-insensitively, without the fetch', () => {
    for (const tag of ['acme', 'ACME', '  Acme  ']) {
      setUser({ id: 't1', tags: [tag] });
      expect(access(), `tag=${JSON.stringify(tag)}`).toBe(true);
    }
    expect(mockUseEntitlements).not.toHaveBeenCalledWith({ enabled: true });
  });

  it('falls through to the entitlement fetch for a tag-less holder', () => {
    mockUseEntitlements.mockReturnValue({ data: [FIXTURE_WORKSPACE_ENTITLEMENT] });
    expect(access()).toBe(true);
    expect(mockUseEntitlements).toHaveBeenCalledWith({ enabled: true });
  });

  it('denies while the entitlement query is still loading', () => {
    expect(access()).toBe(false);
    expect(mockUseEntitlements).toHaveBeenCalledWith({ enabled: true });
  });

  it('denies when the entitlements resolve without the key', () => {
    setUser({ id: 'i3', tags: ['customer'] });
    mockUseEntitlements.mockReturnValue({ data: ['other:pro'] });
    expect(access()).toBe(false);
  });

  it('denies an id the table does not register, even to an admin', () => {
    setUser({ id: 'a1', tags: [] }, true);
    expect(renderHook(() => useWorkspaceAccess('some-private-surface')).result.current).toBe(false);
  });

  it('handles a null currentUser without throwing', () => {
    setUser(null);
    expect(access()).toBe(false);
  });
});

describe('useWorkspaceVisible and useLogoTargetWorkspace', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockUseEntitlements.mockReturnValue({ data: undefined });
    setUser({ id: 'a1', tags: [] }, true);
  });

  it('shows an accessible workspace and makes it the logo target', () => {
    hidden.ids = [];
    expect(renderHook(() => useWorkspaceVisible(FIXTURE_WORKSPACE_ID)).result.current).toBe(true);
    expect(renderHook(() => useLogoTargetWorkspace()).result.current?.id).toBe(FIXTURE_WORKSPACE_ID);
  });

  it('hides a workspace the user hid, without revoking access', () => {
    hidden.ids = [FIXTURE_WORKSPACE_ID];
    expect(renderHook(() => useWorkspaceVisible(FIXTURE_WORKSPACE_ID)).result.current).toBe(false);
    expect(renderHook(() => useLogoTargetWorkspace()).result.current).toBeUndefined();
    expect(access()).toBe(true);
  });
});

describe('useWorkspaceAccess in a build without the workspace route', () => {
  it('denies an admin and disables the entitlement fetch', async () => {
    vi.resetModules();
    vi.doMock('@client/app/premium-generated/premiumRoutes.generated', () => ({ premiumRoutes: [] }));
    const { useWorkspaceAccess: useAccessNoRoute } = await import('./workspaceAccess');
    setUser({ id: 'a1', tags: [] }, true);
    mockUseEntitlements.mockReturnValue({ data: [FIXTURE_WORKSPACE_ENTITLEMENT] });
    const { result } = renderHook(() => useAccessNoRoute(FIXTURE_WORKSPACE_ID));
    expect(result.current).toBe(false);
    expect(mockUseEntitlements).toHaveBeenCalledWith({ enabled: false });
  });
});
