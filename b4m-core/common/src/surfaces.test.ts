import { describe, expect, it } from 'vitest';
import {
  buildWorkspaceSurfaces,
  canUseSurface,
  checkSurfaceTransition,
  CORE_WORKSPACE_SURFACES,
  getWorkspaceSurface,
  isSurfaceHidden,
  isToolHiddenBySurface,
  normalizeSurfaceId,
  resolveWorkspaceDeniedTools,
  type ContributedWorkspaceSurface,
} from './surfaces';

const ACME = 'acme';
const acmeRow: ContributedWorkspaceSurface = {
  id: ACME,
  label: 'Acme',
  iconKey: 'acme',
  routePrefix: '/acme',
  sessionHref: '/acme?mode=canvas&session={sessionId}',
  requiredEntitlement: 'acme:pro',
  accessTags: ['acme'],
  movable: true,
  hideable: true,
  toolNamePrefix: 'acme_',
  primaryNav: { label: 'Acme', logoTarget: true },
};
const surfaces = buildWorkspaceSurfaces([acmeRow]);

const plainUser = { isAdmin: false, tags: [], entitlements: ['base'] };
const acmeUser = { isAdmin: false, tags: [], entitlements: ['base', 'acme:pro'] };

describe('buildWorkspaceSurfaces', () => {
  it('registers only the main list when nothing is contributed', () => {
    expect(buildWorkspaceSurfaces([]).map(surface => surface.id)).toEqual([null]);
    expect(CORE_WORKSPACE_SURFACES.map(surface => surface.id)).toEqual([null]);
  });

  it('appends contributed workspaces after the main list', () => {
    expect(surfaces.map(surface => surface.id)).toEqual([null, ACME]);
  });

  it('drops an entry that would shadow a registered id', () => {
    const shadow = { ...acmeRow, label: 'Shadow' };
    const table = buildWorkspaceSurfaces([acmeRow, shadow, { ...acmeRow, id: '' }]);
    expect(table.map(surface => surface.id)).toEqual([null, ACME]);
    expect(getWorkspaceSurface(ACME, table)?.label).toBe('Acme');
  });

  it('fills the session id into the href template, encoded', () => {
    expect(getWorkspaceSurface(ACME, surfaces)?.sessionHref('a b')).toBe('/acme?mode=canvas&session=a%20b');
  });
});

describe('workspace surface registry', () => {
  it('treats undefined, null and the empty string as the main list', () => {
    expect(normalizeSurfaceId(undefined)).toBeNull();
    expect(normalizeSurfaceId('')).toBeNull();
    expect(getWorkspaceSurface(undefined, surfaces)?.id).toBeNull();
  });

  // Private surfaces keep their string out of this repo, so anything unregistered must be unknown.
  it('does not resolve a surface the table does not register', () => {
    expect(getWorkspaceSurface('some-private-surface', surfaces)).toBeUndefined();
    expect(getWorkspaceSurface(ACME, CORE_WORKSPACE_SURFACES)).toBeUndefined();
  });

  it('builds the session URL for each workspace', () => {
    expect(getWorkspaceSurface(null, surfaces)?.sessionHref('abc')).toBe('/notebooks/abc');
    expect(getWorkspaceSurface(ACME, surfaces)?.sessionHref('abc')).toBe('/acme?mode=canvas&session=abc');
  });
});

describe('canUseSurface', () => {
  it('lets every user use the main list', () => {
    expect(canUseSurface(plainUser, null, surfaces)).toBe(true);
  });

  it('requires the workspace entitlement, matched case-insensitively', () => {
    expect(canUseSurface(plainUser, ACME, surfaces)).toBe(false);
    expect(canUseSurface(acmeUser, ACME, surfaces)).toBe(true);
    expect(canUseSurface({ entitlements: [' Acme:Pro '] }, ACME, surfaces)).toBe(true);
  });

  it('lets admins and developers bypass the entitlement', () => {
    expect(canUseSurface({ isAdmin: true }, ACME, surfaces)).toBe(true);
    expect(canUseSurface({ tags: ['developer'] }, ACME, surfaces)).toBe(true);
  });

  it('denies an unregistered surface even to an admin, and denies a missing user', () => {
    expect(canUseSurface({ isAdmin: true }, 'some-private-surface', surfaces)).toBe(false);
    expect(canUseSurface({ isAdmin: true }, ACME, CORE_WORKSPACE_SURFACES)).toBe(false);
    expect(canUseSurface(null, null, surfaces)).toBe(false);
  });
});

describe('checkSurfaceTransition', () => {
  it('allows an entitled user from the main list into the workspace and back', () => {
    expect(checkSurfaceTransition(acmeUser, undefined, ACME, surfaces)).toEqual({ ok: true, target: ACME });
    expect(checkSurfaceTransition(acmeUser, ACME, null, surfaces)).toEqual({ ok: true, target: null });
  });

  it('lets a user who lost the entitlement still move a session out of the workspace', () => {
    expect(checkSurfaceTransition(plainUser, ACME, null, surfaces)).toEqual({ ok: true, target: null });
  });

  it('403s a destination the user is not entitled to', () => {
    expect(checkSurfaceTransition(plainUser, null, ACME, surfaces)).toMatchObject({ ok: false, status: 403 });
  });

  it('400s an unregistered destination', () => {
    expect(checkSurfaceTransition({ isAdmin: true }, null, 'some-private-surface', surfaces)).toMatchObject({
      ok: false,
      status: 400,
    });
  });

  it('400s a session whose surface is not registered, so it cannot be moved or copied out', () => {
    expect(checkSurfaceTransition({ isAdmin: true }, 'some-private-surface', null, surfaces)).toMatchObject({
      ok: false,
      status: 400,
    });
    expect(checkSurfaceTransition({ isAdmin: true }, ACME, null, CORE_WORKSPACE_SURFACES)).toMatchObject({
      ok: false,
      status: 400,
    });
  });
});

describe('isSurfaceHidden', () => {
  it('hides a hideable surface the preference lists', () => {
    expect(isSurfaceHidden([ACME], ACME, surfaces)).toBe(true);
  });

  it('shows the surface again when the preference no longer lists it', () => {
    expect(isSurfaceHidden([], ACME, surfaces)).toBe(false);
    expect(isSurfaceHidden(undefined, ACME, surfaces)).toBe(false);
  });

  it('never hides the main list, even when the preference names it', () => {
    expect(getWorkspaceSurface(null, surfaces)?.hideable).toBe(false);
    expect(isSurfaceHidden(['', 'null'], null, surfaces)).toBe(false);
  });

  it('ignores ids the table does not register', () => {
    expect(isSurfaceHidden(['some-private-surface'], 'some-private-surface', surfaces)).toBe(false);
    expect(isSurfaceHidden([ACME], ACME, CORE_WORKSPACE_SURFACES)).toBe(false);
  });
});

describe('isToolHiddenBySurface', () => {
  const acmeTool = 'acme_schedule';

  it('hides a hidden surface tool outside that surface', () => {
    expect(isToolHiddenBySurface(acmeTool, [ACME], null, surfaces)).toBe(true);
    expect(isToolHiddenBySurface(acmeTool, [ACME], undefined, surfaces)).toBe(true);
  });

  it('keeps the tool available inside the surface it belongs to', () => {
    expect(isToolHiddenBySurface(acmeTool, [ACME], ACME, surfaces)).toBe(false);
  });

  it('keeps the tool when the surface is not hidden', () => {
    expect(isToolHiddenBySurface(acmeTool, [], null, surfaces)).toBe(false);
    expect(isToolHiddenBySurface(acmeTool, undefined, null, surfaces)).toBe(false);
  });

  it('never hides a tool that no surface contributes', () => {
    expect(isToolHiddenBySurface('web_search', [ACME], null, surfaces)).toBe(false);
    expect(isToolHiddenBySurface(acmeTool, [ACME], null, CORE_WORKSPACE_SURFACES)).toBe(false);
  });
});

describe('resolveWorkspaceDeniedTools', () => {
  const table = { 'example-workspace': ['tool_a', 'tool_b'], other: ['tool_c'] };

  it('returns the tools denied for a matching surface', () => {
    expect(resolveWorkspaceDeniedTools('example-workspace', table)).toEqual(['tool_a', 'tool_b']);
  });

  it('returns nothing for the main list, whatever its stored form', () => {
    expect(resolveWorkspaceDeniedTools(undefined, table)).toEqual([]);
    expect(resolveWorkspaceDeniedTools('', table)).toEqual([]);
    expect(resolveWorkspaceDeniedTools(null, table)).toEqual([]);
  });

  it('returns nothing for an unknown surface or a missing table', () => {
    expect(resolveWorkspaceDeniedTools('unknown', table)).toEqual([]);
    expect(resolveWorkspaceDeniedTools('example-workspace', undefined)).toEqual([]);
    expect(resolveWorkspaceDeniedTools('example-workspace', {})).toEqual([]);
  });

  it('does not read inherited object keys', () => {
    expect(resolveWorkspaceDeniedTools('constructor', table)).toEqual([]);
    expect(resolveWorkspaceDeniedTools('toString', table)).toEqual([]);
  });

  it('returns a copy, so callers cannot mutate the table', () => {
    resolveWorkspaceDeniedTools('example-workspace', table).push('tool_z');
    expect(table['example-workspace']).toEqual(['tool_a', 'tool_b']);
  });
});
