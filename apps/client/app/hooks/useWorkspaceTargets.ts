import { useCallback, useMemo } from 'react';
import {
  canCopyWithinSurface,
  canUseSurface,
  getWorkspaceSurface,
  isSurfaceHidden,
  sessionPath,
  type ISessionDocument,
  type SurfaceAccessUser,
  type WorkspaceSurface,
} from '@bike4mind/common';
import { useUser } from '@client/app/contexts/UserContext';
import type { PremiumWorkspaceGrantDisplays } from '@client/app/premiumContract';
import { premiumWorkspaceCopyEntitlements } from '@client/app/premium-generated/premiumWorkspaceCopyEntitlements.generated';
import { premiumWorkspaceGrantDisplays } from '@client/app/premium-generated/premiumWorkspaceGrantDisplays.generated';
import { useEntitlements } from '@client/app/hooks/data/entitlements';
import { useHiddenSurfaceIds } from '@client/app/hooks/useHiddenSurfaces';
import { surfaceRouteExists, useAccessibleWorkspaces } from '@client/app/hooks/data/workspaceAccess';
import { premiumWorkspaceSurfaces } from '@bike4mind/server-utils/premium-generated/premiumWorkspaceSurfaces.generated';

export { surfaceRouteExists };

const SESSION_ID_SLOT = '{sessionId}';

/**
 * `surface` as `user` should see it. A user who can use the workspace, or who holds no grant for it
 * that declares a display, gets the registry entry untouched. One whose only way in is a copy grant
 * gets the label (and, when declared, the link and route) of the first displayed grant they hold, so
 * menus and dialogs never name a product that user does not have.
 */
export function presentWorkspace(
  surface: WorkspaceSurface,
  user: SurfaceAccessUser,
  displays: PremiumWorkspaceGrantDisplays = premiumWorkspaceGrantDisplays
): WorkspaceSurface {
  if (surface.id === null || canUseSurface(user, surface.id, premiumWorkspaceSurfaces)) return surface;
  const held = new Set((user.entitlements ?? []).map(key => key.trim().toLowerCase()));
  const display = displays[surface.id]?.find(entry => held.has(entry.key.trim().toLowerCase()));
  if (!display) return surface;
  const template = display.sessionHref;
  if (!template) return { ...surface, label: display.label };
  return {
    ...surface,
    label: display.label,
    // The path the template opens, so surfaceRouteExists checks the route this user is sent to.
    routePrefix: template.split(/[?{]/)[0].replace(/(.)\/+$/, '$1'),
    sessionHref: sessionId => template.replace(SESSION_ID_SLOT, encodeURIComponent(sessionId)),
  };
}

function useSurfaceAccessUser(): SurfaceAccessUser {
  const currentUser = useUser(s => s.currentUser);
  const isAdmin = useUser(s => s.isAdmin);
  const { data: entitlements } = useEntitlements();
  return useMemo(
    () => ({ isAdmin, tags: currentUser?.tags, entitlements, copyEntitlements: premiumWorkspaceCopyEntitlements }),
    [isAdmin, currentUser, entitlements]
  );
}

/** `presentWorkspace` bound to the current user, for a workspace reached outside `useWorkspaceTargets`. */
export function useWorkspacePresenter(): (surface: WorkspaceSurface) => WorkspaceSurface {
  const accessUser = useSurfaceAccessUser();
  return useCallback((surface: WorkspaceSurface) => presentWorkspace(surface, accessUser), [accessUser]);
}

/**
 * Whether the current user can open a workspace: entitled, and this build ships its route. A
 * workspace's `accessTags` also open it, as they do for its sidebar row (`useAccessibleWorkspaces`).
 */
function useCanOpenWorkspace(): (surface: WorkspaceSurface) => boolean {
  const accessUser = useSurfaceAccessUser();
  const accessible = useAccessibleWorkspaces();
  return useCallback(
    surface =>
      surfaceRouteExists(surface) &&
      (canUseSurface(accessUser, surface.id, premiumWorkspaceSurfaces) ||
        accessible.some(entry => entry.id === surface.id)),
    [accessUser, accessible]
  );
}

/**
 * Hideable workspaces the current user can open: what the Settings visibility switches list. Empty
 * for a user without access to any of them.
 */
export function useHideableWorkspaces(): WorkspaceSurface[] {
  const canOpen = useCanOpenWorkspace();
  return useMemo(() => premiumWorkspaceSurfaces.filter(surface => surface.hideable && canOpen(surface)), [canOpen]);
}

/**
 * The client URL that opens a session where it lives: its workspace when this build ships that
 * route and the current user can use it, the notebook route otherwise.
 */
export function useSessionHomeHref(): (session: Pick<ISessionDocument, 'id' | 'surface'>) => string {
  const canOpen = useCanOpenWorkspace();
  return useCallback(
    session => {
      const registered = getWorkspaceSurface(session.surface, premiumWorkspaceSurfaces);
      return registered && canOpen(registered) ? registered.sessionHref(session.id) : sessionPath(session.id);
    },
    [canOpen]
  );
}

export interface WorkspaceTargets {
  /** The session's registered workspace as the user sees it; undefined for a surface this repo does not register. */
  current: WorkspaceSurface | undefined;
  /**
   * Copy (clone/fork) destinations, current first. Empty when the session's surface is not movable.
   * A workspace the user hid is never offered as a destination, except as `current`: a session
   * already there was opened on purpose, so copying it in place stays available.
   */
  copyTargets: WorkspaceSurface[];
  /** Move destinations, excluding the current one. Empty unless the caller owns a movable session. */
  moveTargets: WorkspaceSurface[];
}

/**
 * Workspaces a session can be cloned, forked or moved into by the current user. Mirrors the
 * server's `checkSurfaceTransition` (@bike4mind/common surfaces.ts), which is what enforces it.
 */
export function useWorkspaceTargets(session: Pick<ISessionDocument, 'surface' | 'userId'> | null | undefined) {
  const currentUser = useUser(s => s.currentUser);
  const accessUser = useSurfaceAccessUser();
  const hiddenSurfaces = useHiddenSurfaceIds();

  return useMemo<WorkspaceTargets>(() => {
    const registered = session ? getWorkspaceSurface(session.surface, premiumWorkspaceSurfaces) : undefined;
    // Only the current workspace can be one the user reaches through a grant alone; every other
    // target passes canUseSurface below, and presentWorkspace leaves those as registered.
    const current = registered && presentWorkspace(registered, accessUser);
    if (!session || !current?.movable) return { current, copyTargets: [], moveTargets: [] };

    const others = premiumWorkspaceSurfaces.filter(
      surface =>
        surface.id !== current.id &&
        surface.movable &&
        surfaceRouteExists(surface) &&
        canUseSurface(accessUser, surface.id, premiumWorkspaceSurfaces) &&
        !isSurfaceHidden(hiddenSurfaces, surface.id, premiumWorkspaceSurfaces)
    );
    const isOwner = !!currentUser && session.userId === currentUser.id;
    // A copy into "current" is sent as a plain clone/fork (no explicit targetSurface), which the
    // server only inherits when the caller can copy within that workspace (use it, or hold a copy
    // grant for it) - offering it otherwise would check the box but silently land the copy in the
    // main list instead. Omit it in that case.
    const copyTargets = canCopyWithinSurface(accessUser, current.id, premiumWorkspaceSurfaces)
      ? [current, ...others]
      : others;
    return { current, copyTargets, moveTargets: isOwner ? others : [] };
  }, [session, currentUser, accessUser, hiddenSurfaces]);
}
