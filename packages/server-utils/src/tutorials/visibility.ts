import { hasDeveloperUserTag, type CoreTutorialVisibility } from '@bike4mind/common';
import type { Request } from 'express';
import { isFeatureEnabled } from '../middlewares/featureFlag';
import { isStudioFeatureEnabled } from '../middlewares/studioFeatureFlag';
import { userHasEntitlement, type EntitlementUser } from '../entitlements/index';
import type { CoreTutorialRequirement, UsableModelKind } from './registry';

/**
 * Whether the user may see a core tutorial. Admins and developers see everything, as the client gate does;
 * the developer bypass lives here because `userHasEntitlement` bypasses for admins only.
 */
export async function coreTutorialVisibleTo(
  user: EntitlementUser,
  visibility: CoreTutorialVisibility
): Promise<boolean> {
  if ('public' in visibility) return true;
  if (user.isAdmin || hasDeveloperUserTag(user.tags)) return true;
  return userHasEntitlement(user, visibility.entitlement);
}

export async function filterCoreTutorialsVisibleTo<T extends { visibility: CoreTutorialVisibility }>(
  user: EntitlementUser,
  tutorials: readonly T[]
): Promise<T[]> {
  const visible = await Promise.all(tutorials.map(t => coreTutorialVisibleTo(user, t.visibility)));
  return tutorials.filter((_, i) => visible[i]);
}

/** Whether this user can generate with a kind of model right now. The model list lives in the app, so the route passes it in. */
export type UsableModelCheck = (kind: UsableModelKind) => Promise<boolean>;

export interface TutorialAvailabilityContext {
  /** The caller's request: a Studio feature reads its user and, for a paid audience, the user's plan. */
  req: Request;
  /**
   * `unchecked` only where a walk is already running (the chat path, and the run route's in-walk actions): its
   * recorded turns spend nothing, so a model that went away mid-walk does not strand it. Listing, start and resume
   * always check (see apps/client/pages/api/tutorials/run.ts).
   */
  usableModel: UsableModelCheck | 'unchecked';
}

/**
 * Whether every product surface a tutorial requires is available to this user. Admins get no bypass for a flag:
 * the surface is off for them too. A Studio feature applies its own audience rule, admins included.
 */
export async function coreTutorialAvailable(
  requires: readonly CoreTutorialRequirement[] | undefined,
  ctx: TutorialAvailabilityContext
): Promise<boolean> {
  if (!requires?.length) return true;
  const checks = requires.map(requirement => {
    if (typeof requirement === 'string') return isFeatureEnabled(requirement);
    if ('studioFeature' in requirement) return isStudioFeatureEnabled(requirement.studioFeature, ctx.req);
    return ctx.usableModel === 'unchecked' ? true : ctx.usableModel(requirement.usableModel);
  });
  return (await Promise.all(checks)).every(Boolean);
}
