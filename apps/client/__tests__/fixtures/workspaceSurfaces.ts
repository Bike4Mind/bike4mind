import { buildWorkspaceSurfaces, type ContributedWorkspaceSurface } from '@bike4mind/common';

// Stands in for the generated premiumWorkspaceSurfaces module, which is empty in an open-core checkout.
// Mock it with: vi.mock('<generated path>', () => import('@client/__tests__/fixtures/workspaceSurfaces')).
export const FIXTURE_WORKSPACE_ID = 'acme';
export const FIXTURE_WORKSPACE_ENTITLEMENT = 'acme:pro';

export function fixtureWorkspaceRow(overrides: Partial<ContributedWorkspaceSurface> = {}): ContributedWorkspaceSurface {
  return {
    id: FIXTURE_WORKSPACE_ID,
    label: 'Acme',
    iconKey: 'acme',
    routePrefix: '/acme',
    sessionHref: '/acme?mode=canvas&session={sessionId}',
    requiredEntitlement: FIXTURE_WORKSPACE_ENTITLEMENT,
    accessTags: ['acme'],
    movable: true,
    hideable: true,
    toolNamePrefix: 'acme_',
    primaryNav: { label: 'Acme', logoTarget: true },
    ...overrides,
  };
}

export const premiumWorkspaceSurfaces = buildWorkspaceSurfaces([fixtureWorkspaceRow()]);
