import { describe, expect, it } from 'vitest';
import { buildWorkspaceSurfaces, canCopyWithinSurface, canUseSurface, checkSurfaceTransition } from './surfaces';

const GATED = 'acme';
const REQUIRED = 'acme:pro';
const surfaces = buildWorkspaceSurfaces([
  {
    id: GATED,
    label: 'Acme',
    iconKey: 'acme',
    routePrefix: '/acme',
    sessionHref: '/acme?session={sessionId}',
    requiredEntitlement: REQUIRED,
    movable: true,
    hideable: true,
  },
]);
const GRANTED = 'acme-lite:pro';
const copyEntitlements = { [GATED]: [GRANTED] };

const grantHolder = { entitlements: [GRANTED], copyEntitlements };

describe('canCopyWithinSurface', () => {
  it('admits a holder of a key the grant table lists for the workspace', () => {
    expect(canCopyWithinSurface(grantHolder, GATED, surfaces)).toBe(true);
  });

  it("admits a holder of the workspace's own entitlement, with or without a grant table", () => {
    expect(canCopyWithinSurface({ entitlements: [REQUIRED], copyEntitlements }, GATED, surfaces)).toBe(true);
    expect(canCopyWithinSurface({ entitlements: [REQUIRED] }, GATED, surfaces)).toBe(true);
  });

  it('admits admins and developers, as canUseSurface does', () => {
    expect(canCopyWithinSurface({ isAdmin: true }, GATED, surfaces)).toBe(true);
    expect(canCopyWithinSurface({ tags: ['developer'] }, GATED, surfaces)).toBe(true);
  });

  it('denies a user with neither the entitlement nor a granted key', () => {
    expect(canCopyWithinSurface({ entitlements: [], copyEntitlements }, GATED, surfaces)).toBe(false);
    expect(canCopyWithinSurface({ entitlements: ['some-other:pro'], copyEntitlements }, GATED, surfaces)).toBe(false);
    expect(canCopyWithinSurface(null, GATED, surfaces)).toBe(false);
  });

  it('denies a granted key when the host supplies no grant table', () => {
    expect(canCopyWithinSurface({ entitlements: [GRANTED] }, GATED, surfaces)).toBe(false);
    expect(canCopyWithinSurface({ entitlements: [GRANTED], copyEntitlements: {} }, GATED, surfaces)).toBe(false);
  });

  it('scopes a grant to the workspace it is listed for', () => {
    const elsewhere = { entitlements: [GRANTED], copyEntitlements: { 'some-other-surface': [GRANTED] } };
    expect(canCopyWithinSurface(elsewhere, GATED, surfaces)).toBe(false);
  });

  it('never makes an unregistered surface copyable, even when the table names it', () => {
    const named = { entitlements: [GRANTED], copyEntitlements: { 'some-private-surface': [GRANTED] } };
    expect(canCopyWithinSurface(named, 'some-private-surface', surfaces)).toBe(false);
  });

  it('matches keys case- and whitespace-insensitively', () => {
    expect(
      canCopyWithinSurface({ entitlements: [` ${GRANTED.toUpperCase()} `], copyEntitlements }, GATED, surfaces)
    ).toBe(true);
  });

  it('always admits the main list', () => {
    expect(canCopyWithinSurface({ entitlements: [] }, null, surfaces)).toBe(true);
  });
});

describe('a copy grant does not widen workspace use', () => {
  it('leaves canUseSurface false, so it admits no create', () => {
    expect(canUseSurface(grantHolder, GATED, surfaces)).toBe(false);
  });

  it('still 403s a move or explicit copy target into the workspace', () => {
    expect(checkSurfaceTransition(grantHolder, null, GATED, surfaces)).toMatchObject({ ok: false, status: 403 });
    expect(checkSurfaceTransition(grantHolder, GATED, GATED, surfaces)).toMatchObject({ ok: false, status: 403 });
  });
});
