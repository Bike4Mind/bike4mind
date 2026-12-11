import { describe, expect, it, vi } from 'vitest';
import { buildWorkspaceSurfaces, type NavigableView, type NavigationIntent } from '@bike4mind/common';
import { fixtureWorkspaceRow } from '@client/__tests__/fixtures/workspaceSurfaces';

import { buildActionTargetSurfaces, intentSurface, leadsIntoHiddenSurface } from './navigationIntentSurface';

// The view registry still files its family actions under OPTI_SURFACE, so the contributed workspace
// here carries that id for the action cases to reach it.
vi.mock('@bike4mind/server-utils/premium-generated/premiumWorkspaceSurfaces.generated', async () => {
  const { OPTI_SURFACE } = await import('@bike4mind/common');
  const { fixtureWorkspaceRow } = await import('@client/__tests__/fixtures/workspaceSurfaces');
  const { buildWorkspaceSurfaces } = await import('@bike4mind/common');
  return {
    premiumWorkspaceSurfaces: buildWorkspaceSurfaces([
      fixtureWorkspaceRow({ id: OPTI_SURFACE, routePrefix: `/${OPTI_SURFACE}` }),
      fixtureWorkspaceRow({ id: 'lab', routePrefix: '/lab' }),
    ]),
  };
});

const { contributedAction } = vi.hoisted(() => ({
  contributedAction: (target: string, surface: string) =>
    ({ id: `${surface}.${target}`, section: surface, surface, navigationType: 'action', target }) as NavigableView,
}));

vi.mock('@bike4mind/server-utils/premium-generated/premiumNavigableViews.generated', () => ({
  premiumNavigableViews: [
    contributedAction('bench', 'lab'),
    contributedAction('crater', 'moon'),
    contributedAction('scheduling', 'lab'),
  ],
}));

const intent = (navigationType: string, target: string) => ({ navigationType, target }) as NavigationIntent;
const outside = { hiddenSurfaces: ['opti'], pathname: '/notebooks/abc', hostHandlesFamilyInPlace: false };

describe('intentSurface', () => {
  it('maps workspace routes and known family actions to the workspace', () => {
    expect(intentSurface(intent('route', '/opti?mode=canvas'))).toBe('opti');
    expect(intentSurface(intent('route', '/opti/session/1'))).toBe('opti');
    expect(intentSurface(intent('action', 'scheduling'))).toBe('opti');
    expect(intentSurface(intent('action', 'scheduling.solvers'))).toBe('opti');
  });

  it('maps everything else, including unknown actions, to the main app', () => {
    expect(intentSurface(intent('action', 'file_browser'))).toBeNull();
    expect(intentSurface(intent('action', 'some_future_action'))).toBeNull();
    expect(intentSurface(intent('route', '/optimize-later'))).toBeNull();
    expect(intentSurface(intent('tab', '3'))).toBeNull();
  });
});

describe('contributed action views', () => {
  it('maps a contributed action to its registered workspace', () => {
    expect(intentSurface(intent('action', 'bench'))).toBe('lab');
  });

  it('maps an action under an unregistered surface to the main app', () => {
    expect(intentSurface(intent('action', 'crater'))).toBeNull();
  });

  it('keeps the static surface when a contributed view reuses a static action target', () => {
    expect(intentSurface(intent('action', 'scheduling'))).toBe('opti');
  });
});

describe('buildActionTargetSurfaces', () => {
  const surfaces = buildWorkspaceSurfaces([fixtureWorkspaceRow({ id: 'lab', routePrefix: '/lab' })]);

  it('keeps only action views whose surface is a registered workspace', () => {
    const route = { ...contributedAction('bench_route', 'lab'), navigationType: 'route' } as NavigableView;
    const noSurface = { ...contributedAction('loose', 'lab'), surface: undefined } as NavigableView;
    const map = buildActionTargetSurfaces(
      [contributedAction('bench', 'lab'), contributedAction('crater', 'moon'), route, noSurface],
      surfaces
    );
    expect([...map]).toEqual([['bench', 'lab']]);
  });

  it('maps nothing against the main list alone', () => {
    expect(buildActionTargetSurfaces([contributedAction('bench', 'lab')], buildWorkspaceSurfaces([])).size).toBe(0);
  });
});

describe('leadsIntoHiddenSurface', () => {
  it('flags a suggestion into a hidden workspace from outside it', () => {
    expect(leadsIntoHiddenSurface(intent('route', '/opti'), outside)).toBe(true);
    expect(leadsIntoHiddenSurface(intent('action', 'scheduling'), outside)).toBe(true);
  });

  it('never flags an unknown action', () => {
    expect(leadsIntoHiddenSurface(intent('action', 'some_future_action'), outside)).toBe(false);
  });

  it('does not flag it anywhere under the workspace route prefix', () => {
    expect(leadsIntoHiddenSurface(intent('action', 'scheduling'), { ...outside, pathname: '/opti' })).toBe(false);
    expect(leadsIntoHiddenSurface(intent('route', '/opti'), { ...outside, pathname: '/opti/session/1' })).toBe(false);
  });

  it('does not treat a route that only shares the prefix text as inside the workspace', () => {
    expect(leadsIntoHiddenSurface(intent('route', '/opti'), { ...outside, pathname: '/optimize-later' })).toBe(true);
  });

  it('does not flag a family action while a host draws the console in place', () => {
    expect(leadsIntoHiddenSurface(intent('action', 'scheduling'), { ...outside, hostHandlesFamilyInPlace: true })).toBe(
      false
    );
  });

  it('does not flag anything when the workspace is not hidden', () => {
    expect(leadsIntoHiddenSurface(intent('route', '/opti'), { ...outside, hiddenSurfaces: [] })).toBe(false);
  });
});
