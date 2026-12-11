import { describe, it, expect, vi, beforeEach } from 'vitest';
import { renderHook } from '@testing-library/react';
import { getWorkspaceSurface } from '@bike4mind/common';

const h = vi.hoisted(() => ({
  user: { currentUser: { id: 'user-1', tags: [] as string[] }, isAdmin: false } as Record<string, unknown>,
  entitlements: [] as string[],
  routes: [{ path: '/acme' }] as { path: string }[],
}));

vi.mock('@client/app/contexts/UserContext', () => ({
  useUser: (selector: (s: Record<string, unknown>) => unknown) => selector(h.user),
}));
vi.mock('@client/app/hooks/data/entitlements', () => ({ useEntitlements: () => ({ data: h.entitlements }) }));
vi.mock('@client/app/premium-generated/premiumRoutes.generated', () => ({
  get premiumRoutes() {
    return h.routes;
  },
}));

import { useHideableWorkspaces, useSessionHomeHref, useWorkspaceTargets } from './useWorkspaceTargets';
import { FIXTURE_WORKSPACE_ID, premiumWorkspaceSurfaces } from '@client/__tests__/fixtures/workspaceSurfaces';

vi.mock(
  '@bike4mind/server-utils/premium-generated/premiumWorkspaceSurfaces.generated',
  () => import('@client/__tests__/fixtures/workspaceSurfaces')
);

const WORKSPACE_ENTITLEMENT = getWorkspaceSurface(FIXTURE_WORKSPACE_ID, premiumWorkspaceSurfaces)?.requiredEntitlement;
if (!WORKSPACE_ENTITLEMENT) throw new Error('FIXTURE_WORKSPACE_ID has no registered requiredEntitlement');

const ids = (surfaces: { id: string | null }[]) => surfaces.map(surface => surface.id);

describe('useWorkspaceTargets', () => {
  beforeEach(() => {
    h.user = { currentUser: { id: 'user-1', tags: [] }, isAdmin: false };
    h.entitlements = [WORKSPACE_ENTITLEMENT];
    h.routes = [{ path: '/acme' }];
  });

  it('offers an entitled owner every workspace to copy into and the others to move to', () => {
    const { result } = renderHook(() => useWorkspaceTargets({ userId: 'user-1', surface: undefined }));

    expect(result.current.current?.id).toBeNull();
    expect(ids(result.current.copyTargets)).toEqual([null, FIXTURE_WORKSPACE_ID]);
    expect(ids(result.current.moveTargets)).toEqual([FIXTURE_WORKSPACE_ID]);
  });

  it('puts the current workspace first for an opti session', () => {
    const { result } = renderHook(() => useWorkspaceTargets({ userId: 'user-1', surface: FIXTURE_WORKSPACE_ID }));

    expect(ids(result.current.copyTargets)).toEqual([FIXTURE_WORKSPACE_ID, null]);
    expect(ids(result.current.moveTargets)).toEqual([null]);
  });

  it('offers no move to a user who does not own the session', () => {
    const { result } = renderHook(() => useWorkspaceTargets({ userId: 'someone-else', surface: undefined }));

    expect(ids(result.current.copyTargets)).toEqual([null, FIXTURE_WORKSPACE_ID]);
    expect(result.current.moveTargets).toEqual([]);
  });

  it('hides a workspace the user is not entitled to', () => {
    h.entitlements = ['base'];
    const { result } = renderHook(() => useWorkspaceTargets({ userId: 'user-1', surface: undefined }));

    expect(ids(result.current.copyTargets)).toEqual([null]);
    expect(result.current.moveTargets).toEqual([]);
  });

  it('hides a workspace whose route this build does not ship', () => {
    h.routes = [];
    const { result } = renderHook(() => useWorkspaceTargets({ userId: 'user-1', surface: undefined }));

    expect(ids(result.current.copyTargets)).toEqual([null]);
  });

  // Private surfaces are unknown to this repo: never a target, and their sessions cannot leave.
  it('offers nothing for a session in an unregistered surface', () => {
    const { result } = renderHook(() => useWorkspaceTargets({ userId: 'user-1', surface: 'some-private-surface' }));

    expect(result.current.current).toBeUndefined();
    expect(result.current.copyTargets).toEqual([]);
    expect(result.current.moveTargets).toEqual([]);
  });

  // A plain "Clone/Fork into <current>" sends no targetSurface, which the server only inherits
  // when the caller can use that workspace (resolveCopySurface) - so offering "current" here when
  // the caller cannot use it would check a box whose click silently lands the copy somewhere else.
  it('omits the current workspace from copy targets when the caller cannot use it', () => {
    h.entitlements = []; // e.g. a share holder, or an owner whose entitlement lapsed
    const { result } = renderHook(() => useWorkspaceTargets({ userId: 'user-1', surface: FIXTURE_WORKSPACE_ID }));

    expect(result.current.current?.id).toBe(FIXTURE_WORKSPACE_ID);
    expect(ids(result.current.copyTargets)).toEqual([null]);
  });
});

describe('useWorkspaceTargets with a hidden workspace', () => {
  beforeEach(() => {
    h.user = {
      currentUser: { id: 'user-1', tags: [], preferences: { hiddenSurfaces: [FIXTURE_WORKSPACE_ID] } },
      isAdmin: false,
    };
    h.entitlements = [WORKSPACE_ENTITLEMENT];
    h.routes = [{ path: '/acme' }];
  });

  it('does not list a hidden surface as a move or copy target', () => {
    const { result } = renderHook(() => useWorkspaceTargets({ userId: 'user-1', surface: undefined }));

    expect(ids(result.current.copyTargets)).toEqual([null]);
    expect(result.current.moveTargets).toEqual([]);
  });

  it('still resolves a session already in the hidden surface, and lets it copy in place or move out', () => {
    const { result } = renderHook(() => useWorkspaceTargets({ userId: 'user-1', surface: FIXTURE_WORKSPACE_ID }));

    expect(result.current.current?.id).toBe(FIXTURE_WORKSPACE_ID);
    expect(ids(result.current.copyTargets)).toEqual([FIXTURE_WORKSPACE_ID, null]);
    expect(ids(result.current.moveTargets)).toEqual([null]);
  });

  it('shows the surface again when unhidden', () => {
    h.user = { currentUser: { id: 'user-1', tags: [], preferences: { hiddenSurfaces: [] } }, isAdmin: false };
    const { result } = renderHook(() => useWorkspaceTargets({ userId: 'user-1', surface: undefined }));

    expect(ids(result.current.moveTargets)).toEqual([FIXTURE_WORKSPACE_ID]);
  });
});

describe('useHideableWorkspaces', () => {
  beforeEach(() => {
    h.user = { currentUser: { id: 'user-1', tags: [] }, isAdmin: false };
    h.entitlements = [WORKSPACE_ENTITLEMENT];
    h.routes = [{ path: '/acme' }];
  });

  it("lists an entitled user's hideable workspaces, never the main list", () => {
    const { result } = renderHook(() => useHideableWorkspaces());
    expect(ids(result.current)).toEqual([FIXTURE_WORKSPACE_ID]);
  });

  it('lists the workspace for a user whose access comes from the tag', () => {
    h.user = { currentUser: { id: 'user-1', tags: [FIXTURE_WORKSPACE_ID] }, isAdmin: false };
    h.entitlements = ['base'];
    const { result } = renderHook(() => useHideableWorkspaces());
    expect(ids(result.current)).toEqual([FIXTURE_WORKSPACE_ID]);
  });

  it('lists nothing without access or without the route', () => {
    h.entitlements = ['base'];
    expect(renderHook(() => useHideableWorkspaces()).result.current).toEqual([]);
    h.entitlements = [WORKSPACE_ENTITLEMENT];
    h.routes = [];
    expect(renderHook(() => useHideableWorkspaces()).result.current).toEqual([]);
  });
});

describe('useSessionHomeHref', () => {
  beforeEach(() => {
    h.user = { currentUser: { id: 'user-1', tags: [] }, isAdmin: false };
    h.entitlements = [WORKSPACE_ENTITLEMENT];
    h.routes = [{ path: '/acme' }];
  });

  const hrefFor = (surface?: string) => renderHook(() => useSessionHomeHref()).result.current({ id: 's 1', surface });

  it('opens a session in its workspace', () => {
    expect(hrefFor(FIXTURE_WORKSPACE_ID)).toBe('/acme?mode=canvas&session=s%201');
    expect(hrefFor()).toBe('/notebooks/s%201');
  });

  it('keeps the notebook route for a workspace the user cannot use', () => {
    h.entitlements = ['base'];
    expect(hrefFor(FIXTURE_WORKSPACE_ID)).toBe('/notebooks/s%201');
  });

  it('keeps the notebook route for a workspace this build does not ship or register', () => {
    h.routes = [];
    expect(hrefFor(FIXTURE_WORKSPACE_ID)).toBe('/notebooks/s%201');
    expect(hrefFor('some-private-surface')).toBe('/notebooks/s%201');
  });
});
