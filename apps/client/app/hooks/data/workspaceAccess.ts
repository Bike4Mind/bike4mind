import { useMemo } from 'react';
import { isSurfaceHidden, type WorkspaceSurface } from '@bike4mind/common';
import { premiumWorkspaceSurfaces } from '@bike4mind/server-utils/premium-generated/premiumWorkspaceSurfaces.generated';
import { useUser } from '@client/app/contexts/UserContext';
import { premiumRoutes } from '@client/app/premium-generated/premiumRoutes.generated';
import { useHiddenSurfaceIds } from '@client/app/hooks/useHiddenSurfaces';
import { userIsDeveloper } from '@client/app/utils/user';
import { useEntitlements } from './entitlements';

/** Whether `path` is `prefix` or below it, so `/acme` does not also claim `/acme-labs`. */
export const isUnderRoutePrefix = (path: string, prefix: string): boolean =>
  path === prefix || path.startsWith(`${prefix}/`);

// A product surface ships only in builds that carry its route; offering one without it dead-ends.
export const surfaceRouteExists = (surface: WorkspaceSurface): boolean =>
  surface.id === null || premiumRoutes.some(route => isUnderRoutePrefix(route.path, surface.routePrefix));

const normalize = (value: string) => value.trim().toLowerCase();

/**
 * The registered workspaces (main list excluded) whose route this build ships and that the current
 * user may open: admin, developer, a tag the workspace lists in `accessTags`, or its required
 * entitlement. Mirrors `canUseSurface`, which the workspace's own server gates enforce.
 *
 * Admin, developer and tag holders resolve synchronously from the loaded user, so their launch points
 * paint on first render; the entitlement fetch runs only when some shipped workspace still needs it.
 */
export function useAccessibleWorkspaces(): readonly WorkspaceSurface[] {
  const currentUser = useUser(s => s.currentUser);
  const isAdmin = useUser(s => s.isAdmin);
  const bypass = isAdmin || userIsDeveloper(currentUser);
  const tags = currentUser?.tags;
  const shipped = useMemo(() => premiumWorkspaceSurfaces.filter(s => s.id !== null && surfaceRouteExists(s)), []);
  const syncGranted = useMemo(() => {
    const held = new Set((tags ?? []).map(normalize));
    return (surface: WorkspaceSurface) =>
      bypass || !surface.requiredEntitlement || (surface.accessTags ?? []).some(tag => held.has(normalize(tag)));
  }, [bypass, tags]);
  const needsFetch = shipped.some(surface => !syncGranted(surface));
  const { data: entitlements } = useEntitlements({ enabled: needsFetch });
  return useMemo(() => {
    const held = new Set((entitlements ?? []).map(normalize));
    return shipped.filter(
      surface =>
        syncGranted(surface) || (!!surface.requiredEntitlement && held.has(normalize(surface.requiredEntitlement)))
    );
  }, [shipped, syncGranted, entitlements]);
}

/** Whether the current user may open workspace `id` in this build (see `useAccessibleWorkspaces`). */
export function useWorkspaceAccess(id: string): boolean {
  return useAccessibleWorkspaces().some(surface => surface.id === id);
}

/**
 * The accessible workspaces minus those the user hid in Settings: where launch points (sidebar row,
 * logo target) show. Hiding is display-only; access checks keep using `useAccessibleWorkspaces`.
 */
export function useVisibleWorkspaces(): readonly WorkspaceSurface[] {
  const accessible = useAccessibleWorkspaces();
  const hidden = useHiddenSurfaceIds();
  return useMemo(
    () => accessible.filter(surface => !isSurfaceHidden(hidden, surface.id, premiumWorkspaceSurfaces)),
    [accessible, hidden]
  );
}

/** Whether workspace `id`'s launch points show for the current user (see `useVisibleWorkspaces`). */
export function useWorkspaceVisible(id: string): boolean {
  return useVisibleWorkspaces().some(surface => surface.id === id);
}

/** The visible workspace the sidebar logo opens, if one declares itself the logo target. */
export function useLogoTargetWorkspace(): WorkspaceSurface | undefined {
  return useVisibleWorkspaces().find(surface => surface.primaryNav?.logoTarget);
}
