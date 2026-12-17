/**
 * An API key's exposure ceiling (`IUserApiKey.exposureCeiling`) applied to skills and the Skill Market. A write
 * that would let a skill reach people beyond the ceiling is refused with a 403 `exposure_ceiling_exceeded`;
 * nothing is held for confirmation. Live Artifacts apply the same ceiling in
 * server/services/publish/exposureCeiling.ts. Sessions and keys without a ceiling pass. The generic helpers live in
 * server/sharing/exposureCeiling.ts.
 */
import { CLOSED_LISTING_STATUSES, SkillListing } from '@bike4mind/database/models/ai/SkillListingModel';
import type { ApiKeyExposureCeiling, IUserShare, SkillListingVisibility } from '@bike4mind/common';
import type { ShareableSkill } from '@server/utils/skillAccess';
import {
  enforceExposureCeiling,
  ExposureCeilingError,
  widestAudience,
  type ExposureAudience,
} from '@server/sharing/exposureCeiling';

export {
  exceedsCeiling,
  ExposureCeilingError,
  requestExposureCeiling,
  widestAudience,
} from '@server/sharing/exposureCeiling';

export type SkillAudience = ExposureAudience;

/** An unlisted listing counts as public: its share link reaches anyone who holds it. */
export function listingAudience(visibility: SkillListingVisibility): SkillAudience {
  return visibility === 'organization' || visibility === 'space' ? 'organization' : 'public';
}

type SkillShareState = Pick<
  ShareableSkill,
  'isGlobalRead' | 'isGlobalWrite' | 'isSystem' | 'organizationId' | 'users' | 'groups'
>;

/**
 * Who besides the owner can see the skill itself. An organization skill is open to that organization's
 * administrators and invocable as "your organization", so it counts as `organization`.
 */
export function skillShareAudience(skill: SkillShareState): SkillAudience {
  if (skill.isGlobalRead || skill.isGlobalWrite || skill.isSystem) return 'public';
  if (skill.organizationId || skill.users?.length || skill.groups?.length) return 'organization';
  return 'private';
}

/** The audiences of the skill's listings that are still on the market. */
export async function liveListingAudiences(skillId: string): Promise<SkillAudience[]> {
  const listings = await SkillListing.find(
    { sourceSkillId: skillId, deletedAt: null, status: { $nin: [...CLOSED_LISTING_STATUSES] } },
    { visibility: 1 }
  ).lean();
  return listings.map(l => listingAudience(l.visibility));
}

/** Everyone the skill's content reaches: its shares and its live Skill Market listings. */
export async function skillAudience(skill: SkillShareState & { id: string }): Promise<SkillAudience> {
  return widestAudience([skillShareAudience(skill), ...(await liveListingAudiences(skill.id))]);
}

export const enforceSkillExposureCeiling = enforceExposureCeiling;

/**
 * Withdrawing a listing takes it away from its audience, so a key with a ceiling never does it, as Live
 * Artifacts always ask before an unpublish.
 */
export function refuseUnderExposureCeiling(ceiling: ApiKeyExposureCeiling | undefined, action: string): void {
  if (ceiling) throw new ExposureCeilingError(ceiling, action);
}

/**
 * The audience a share change opens the skill to, or undefined when it adds no person, no permission and no
 * global flag (removing access is never refused).
 */
export function shareWideningAudience(
  before: SkillShareState,
  next: { users?: IUserShare[]; isGlobalRead?: boolean; isGlobalWrite?: boolean }
): SkillAudience | undefined {
  const opensGlobal =
    (next.isGlobalRead === true && !before.isGlobalRead) || (next.isGlobalWrite === true && !before.isGlobalWrite);
  const grantsMore = (next.users ?? []).some(u => {
    const prior = before.users?.find(p => p.userId === u.userId);
    return !prior || u.permissions.some(p => !prior.permissions?.includes(p));
  });
  if (!opensGlobal && !grantsMore) return undefined;
  return skillShareAudience({
    ...before,
    ...(next.users !== undefined && { users: next.users }),
    ...(next.isGlobalRead !== undefined && { isGlobalRead: next.isGlobalRead }),
    ...(next.isGlobalWrite !== undefined && { isGlobalWrite: next.isGlobalWrite }),
  });
}

/**
 * Deleting a skill withdraws its live listings, which a key with a ceiling never does; deleting one shared
 * beyond the ceiling takes it away from those people, so it is refused like a content update.
 */
export async function enforceSkillDeleteCeiling(
  ceiling: ApiKeyExposureCeiling | undefined,
  skill: SkillShareState & { id: string }
): Promise<void> {
  if (!ceiling) return;
  if ((await liveListingAudiences(skill.id)).length > 0) {
    refuseUnderExposureCeiling(ceiling, 'Deleting a skill that has a live Skill Market listing');
  }
  await enforceSkillExposureCeiling(ceiling, 'Deleting this skill', skillShareAudience(skill));
}
