import { premiumNavigableViews } from '@bike4mind/server-utils/premium-generated/premiumNavigableViews.generated';
import { premiumWorkspaceSurfaces } from '@bike4mind/server-utils/premium-generated/premiumWorkspaceSurfaces.generated';
import { useCallback } from 'react';
import { useLocation } from '@tanstack/react-router';
import {
  getWorkspaceSurface,
  isAcceptableContributedView,
  isSurfaceHidden,
  VIEW_REGISTRY,
  type NavigableView,
  type NavigationIntent,
  type WorkspaceSurfaceTable,
} from '@bike4mind/common';
import { useHiddenSurfaceIds } from '@client/app/hooks/useHiddenSurfaces';
import { useOptiNavigation } from '@client/app/hooks/useOptiNavigation';

/**
 * Action target -> the registered workspace its view files under. Every static action claims its
 * target first, surface or not, so a contributed copy cannot remap it; a contributed view counts only
 * when registerContributedViews would accept it, which admits opti actions alone. Any other action
 * maps to no workspace, so it is never hidden.
 */
export function buildActionTargetSurfaces(
  staticViews: readonly NavigableView[],
  contributedViews: readonly NavigableView[],
  surfaces: WorkspaceSurfaceTable
): ReadonlyMap<string, string> {
  const claimed = new Set<string>();
  const map = new Map<string, string>();
  const claim = (view: NavigableView) => {
    if (view.navigationType !== 'action' || claimed.has(view.target)) return;
    claimed.add(view.target);
    if (view.surface && surfaces.some(entry => entry.id === view.surface)) map.set(view.target, view.surface);
  };
  staticViews.forEach(claim);
  contributedViews.filter(view => isAcceptableContributedView(view, surfaces)).forEach(claim);
  return map;
}

const ACTION_TARGET_SURFACES = buildActionTargetSurfaces(
  VIEW_REGISTRY,
  premiumNavigableViews,
  premiumWorkspaceSurfaces
);

const isUnderPrefix = (path: string, prefix: string) => path === prefix || path.startsWith(`${prefix}/`);

/** The registered workspace a suggested navigation leads into, or null for the main app. */
export function intentSurface(intent: NavigationIntent): string | null {
  if (intent.navigationType === 'action') return ACTION_TARGET_SURFACES.get(intent.target) ?? null;
  if (intent.navigationType !== 'route') return null;
  const path = intent.target.split(/[?#]/)[0];
  const surface = premiumWorkspaceSurfaces.find(entry => entry.id !== null && isUnderPrefix(path, entry.routePrefix));
  return surface?.id ?? null;
}

export interface IntentContext {
  hiddenSurfaces: readonly string[];
  pathname: string;
  /** A host is drawing the opti family console in place (useOptiNavigation). */
  hostHandlesFamilyInPlace: boolean;
}

/**
 * True when `intent` leads into a workspace the user hid and they are not already in it (anywhere
 * under its route prefix, or a host drawing it in place).
 */
export function leadsIntoHiddenSurface(intent: NavigationIntent, context: IntentContext): boolean {
  const target = intentSurface(intent);
  if (!target || !isSurfaceHidden(context.hiddenSurfaces, target, premiumWorkspaceSurfaces)) return false;
  const prefix = getWorkspaceSurface(target, premiumWorkspaceSurfaces)?.routePrefix;
  const alreadyThere =
    (!!prefix && isUnderPrefix(context.pathname, prefix)) ||
    (intent.navigationType === 'action' && context.hostHandlesFamilyInPlace);
  return !alreadyThere;
}

/** Predicate for a suggested navigation that leads into a workspace the user hid (see leadsIntoHiddenSurface). */
export function useIsIntentHidden(): (intent: NavigationIntent) => boolean {
  const hiddenSurfaces = useHiddenSurfaceIds();
  const pathname = useLocation({ select: location => location.pathname });
  const hostHandlesFamilyInPlace = useOptiNavigation(state => state.hostHandlesFamilyInPlace);
  return useCallback(
    (intent: NavigationIntent) =>
      leadsIntoHiddenSurface(intent, { hiddenSurfaces, pathname, hostHandlesFamilyInPlace }),
    [hiddenSurfaces, pathname, hostHandlesFamilyInPlace]
  );
}
