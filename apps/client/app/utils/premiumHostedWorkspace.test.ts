import { describe, it, expect, vi } from 'vitest';

import { hostedWorkspaceAt, matchesRoutePath } from './premiumHostedWorkspace';
import { premiumWorkspaceSurfaces } from '@client/__tests__/fixtures/workspaceSurfaces';

vi.mock(
  '@bike4mind/server-utils/premium-generated/premiumWorkspaceSurfaces.generated',
  () => import('@client/__tests__/fixtures/workspaceSurfaces')
);

// Found by shape rather than by name, so these cases follow whichever workspace the registry carries.
const workspace = premiumWorkspaceSurfaces.find(surface => surface.id !== null);
if (!workspace?.id) throw new Error('expected a registered workspace');
const ID = workspace.id;

describe('matchesRoutePath', () => {
  it('matches the exact path, ignoring a trailing slash', () => {
    expect(matchesRoutePath('/desk', '/desk')).toBe(true);
    expect(matchesRoutePath('/desk/', '/desk')).toBe(true);
  });

  it('lets a $param segment stand for exactly one segment', () => {
    expect(matchesRoutePath('/desk/abc', '/desk/$id')).toBe(true);
    expect(matchesRoutePath('/desk', '/desk/$id')).toBe(false);
    expect(matchesRoutePath('/desk/abc/def', '/desk/$id')).toBe(false);
  });

  it('matches neither a sub-path nor a longer sibling', () => {
    expect(matchesRoutePath('/desk/abc', '/desk')).toBe(false);
    expect(matchesRoutePath('/desktop', '/desk')).toBe(false);
  });
});

describe('hostedWorkspaceAt', () => {
  it('returns the workspace on its own route, with or without contributed routes', () => {
    expect(hostedWorkspaceAt(workspace.routePrefix, [])).toBe(ID);
  });

  it('returns the workspace an app-shell route declares it hosts', () => {
    const routes = [{ path: '/desk', appShell: true, hostsWorkspace: ID }];

    expect(hostedWorkspaceAt('/desk', routes)).toBe(ID);
  });

  it('matches a parameterised hosting route', () => {
    const routes = [{ path: '/desk/$id', appShell: true, hostsWorkspace: ID }];

    expect(hostedWorkspaceAt('/desk/s1', routes)).toBe(ID);
    expect(hostedWorkspaceAt('/desk', routes)).toBeNull();
  });

  it('ignores a route that does not declare it, or is not in the app shell', () => {
    expect(hostedWorkspaceAt('/desk', [{ path: '/desk', appShell: true }])).toBeNull();
    expect(hostedWorkspaceAt('/desk', [{ path: '/desk', hostsWorkspace: ID }])).toBeNull();
  });

  it('ignores a declared workspace this repo does not register, and the main list', () => {
    expect(hostedWorkspaceAt('/desk', [{ path: '/desk', appShell: true, hostsWorkspace: 'unregistered' }])).toBeNull();
    expect(hostedWorkspaceAt('/desk', [{ path: '/desk', appShell: true, hostsWorkspace: '' }])).toBeNull();
  });

  it('returns null on the main list routes and anywhere else', () => {
    expect(hostedWorkspaceAt('/notebooks/abc', [])).toBeNull();
    expect(hostedWorkspaceAt(`${workspace.routePrefix}/sub`, [])).toBeNull();
  });
});
