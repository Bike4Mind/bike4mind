import { describe, expect, it, vi } from 'vitest';
import { buildWorkspaceSurfaces, OPTI_SURFACE, type NavigableView, type NavigationIntent } from '@bike4mind/common';
import { fixtureWorkspaceRow } from '@client/__tests__/fixtures/workspaceSurfaces';

import { buildActionTargetSurfaces, intentSurface, leadsIntoHiddenSurface } from './navigationIntentSurface';

// Family actions are contributed views whose intents carry OPTI_SURFACE, so the contributed workspace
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

const view = (target: string, surface?: string) =>
  ({
    id: `${surface}.${target}`,
    section: 'test',
    surface,
    navigationType: 'action',
    target,
    label: 'Bench',
    description: 'An action',
    keywords: [],
  }) as NavigableView;

const intent = (navigationType: string, target: string, surface?: string) =>
  ({ navigationType, target, ...(surface ? { surface } : {}) }) as NavigationIntent;
const outside = { hiddenSurfaces: ['opti'], pathname: '/notebooks/abc', hostHandlesFamilyInPlace: false };

describe('intentSurface', () => {
  it('maps workspace routes and family actions carrying the surface to the workspace', () => {
    expect(intentSurface(intent('route', '/opti?mode=canvas'))).toBe('opti');
    expect(intentSurface(intent('route', '/opti/session/1'))).toBe('opti');
    expect(intentSurface(intent('action', 'scheduling', 'opti'))).toBe('opti');
    expect(intentSurface(intent('action', 'scheduling.solvers', 'opti'))).toBe('opti');
  });

  // Intents stored before they carried a surface have no static action left to map them.
  it('maps a family action without a surface to the main app', () => {
    expect(intentSurface(intent('action', 'scheduling'))).toBeNull();
  });

  it('maps everything else, including unknown actions, to the main app', () => {
    expect(intentSurface(intent('action', 'file_browser'))).toBeNull();
    expect(intentSurface(intent('action', 'some_future_action'))).toBeNull();
    expect(intentSurface(intent('route', '/optimize-later'))).toBeNull();
    expect(intentSurface(intent('tab', '3'))).toBeNull();
  });
});

describe('buildActionTargetSurfaces', () => {
  const surfaces = buildWorkspaceSurfaces([fixtureWorkspaceRow({ id: OPTI_SURFACE, routePrefix: `/${OPTI_SURFACE}` })]);

  it('maps actions that carry a registered surface', () => {
    const route = { ...view('bench_route', 'opti'), navigationType: 'route' } as NavigableView;
    const map = buildActionTargetSurfaces([view('bench', 'opti'), view('crater', 'moon'), route], surfaces);
    expect([...map]).toEqual([['bench', 'opti']]);
  });

  it('lets the first view for a target claim it, surface-less or not', () => {
    expect(buildActionTargetSurfaces([view('loose'), view('loose', 'opti')], surfaces).size).toBe(0);
  });

  it('maps nothing against an empty surface table', () => {
    expect(buildActionTargetSurfaces([view('bench', 'opti')], buildWorkspaceSurfaces([])).size).toBe(0);
  });
});

describe('leadsIntoHiddenSurface', () => {
  it('flags a suggestion into a hidden workspace from outside it', () => {
    expect(leadsIntoHiddenSurface(intent('route', '/opti'), outside)).toBe(true);
    expect(leadsIntoHiddenSurface(intent('action', 'scheduling', 'opti'), outside)).toBe(true);
  });

  it('flags a contributed action by the surface it carries', () => {
    expect(leadsIntoHiddenSurface(intent('action', 'bench', 'opti'), outside)).toBe(true);
    expect(leadsIntoHiddenSurface(intent('action', 'bench', 'opti'), { ...outside, hiddenSurfaces: [] })).toBe(false);
    expect(leadsIntoHiddenSurface(intent('action', 'bench'), outside)).toBe(false);
  });

  it('flags a contributed workspace route by its prefix', () => {
    expect(leadsIntoHiddenSurface(intent('route', '/lab/bench'), { ...outside, hiddenSurfaces: ['lab'] })).toBe(true);
  });

  it('never flags an unknown action', () => {
    expect(leadsIntoHiddenSurface(intent('action', 'some_future_action'), outside)).toBe(false);
  });

  it('does not flag it anywhere under the workspace route prefix', () => {
    expect(leadsIntoHiddenSurface(intent('action', 'scheduling', 'opti'), { ...outside, pathname: '/opti' })).toBe(
      false
    );
    expect(leadsIntoHiddenSurface(intent('route', '/opti'), { ...outside, pathname: '/opti/session/1' })).toBe(false);
  });

  it('does not treat a route that only shares the prefix text as inside the workspace', () => {
    expect(leadsIntoHiddenSurface(intent('route', '/opti'), { ...outside, pathname: '/optimize-later' })).toBe(true);
  });

  it('does not flag a family action while a host draws the console in place', () => {
    expect(
      leadsIntoHiddenSurface(intent('action', 'scheduling', 'opti'), { ...outside, hostHandlesFamilyInPlace: true })
    ).toBe(false);
  });

  it('does not flag anything when the workspace is not hidden', () => {
    expect(leadsIntoHiddenSurface(intent('route', '/opti'), { ...outside, hiddenSurfaces: [] })).toBe(false);
  });
});
