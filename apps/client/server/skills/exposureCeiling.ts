/**
 * An API key's exposure ceiling (`IUserApiKey.exposureCeiling`) applied to skills and the Skill Market. A write
 * that would let a skill reach people beyond the ceiling is refused with a 403 `exposure_ceiling_exceeded`;
 * nothing is held for confirmation. Live Artifacts apply the same ceiling in
 * server/services/publish/exposureCeiling.ts. Sessions and keys without a ceiling pass.
 */
import { CLOSED_LISTING_STATUSES, SkillListing } from '@bike4mind/database/models/ai/SkillListingModel';
import {
  EXPOSURE_CEILING_EXCEEDED_ERROR_CODE,
  ForbiddenError,
  VISIBILITY_ORDER,
  type ApiKeyExposureCeiling,
  type IUserShare,
  type SkillListingVisibility,
} from '@bike4mind/common';
import type { ShareableSkill } from '@server/utils/skillAccess';

export type SkillAudience = ApiKeyExposureCeiling;

const AUDIENCE_WORDS: Record<SkillAudience, string> = {
  private: 'only you',
  organization: 'other people in an organization, a Space or a share list',
  public: 'anyone',
};

/** The ceiling of the API key on this request; undefined for a session or a key minted without one. */
export function requestExposureCeiling(req: {
  apiKeyInfo?: { exposureCeiling?: ApiKeyExposureCeiling };
}): ApiKeyExposureCeiling | undefined {
  return req.apiKeyInfo?.exposureCeiling;
}

export class ExposureCeilingError extends ForbiddenError {
  constructor(ceiling: ApiKeyExposureCeiling, action: string, audience?: SkillAudience) {
    super(
      audience
        ? `${action} would reach ${AUDIENCE_WORDS[audience]} (${audience}), beyond this API key's exposure ceiling ` +
            `(${ceiling}). Do this in Bike4Mind in the browser, or with a key whose exposure ceiling is ${audience}` +
            `${audience === 'public' ? '' : ' or wider'}.`
        : `${action} is not available to an API key with an exposure ceiling (${ceiling}). Do this in Bike4Mind ` +
            'in the browser.',
      {
        errorCode: EXPOSURE_CEILING_EXCEEDED_ERROR_CODE,
        exposure_ceiling: ceiling,
        ...(audience && { audience }),
      }
    );
    this.name = 'ExposureCeilingError';
  }
}

const rank = (audience: SkillAudience) => VISIBILITY_ORDER.indexOf(audience);

export function exceedsCeiling(audience: SkillAudience, ceiling: ApiKeyExposureCeiling): boolean {
  return rank(audience) > rank(ceiling);
}

export function widestAudience(audiences: SkillAudience[]): SkillAudience {
  return audiences.reduce<SkillAudience>((widest, a) => (rank(a) > rank(widest) ? a : widest), 'private');
}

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

/**
 * Refuses the write when its audience exceeds the ceiling. A function audience is evaluated only for a key with
 * a ceiling, so sessions and uncapped keys do no extra work; undefined means the write widens nothing.
 */
export async function enforceSkillExposureCeiling(
  ceiling: ApiKeyExposureCeiling | undefined,
  action: string,
  audience: SkillAudience | undefined | (() => SkillAudience | undefined | Promise<SkillAudience | undefined>)
): Promise<void> {
  if (!ceiling) return;
  const to = typeof audience === 'function' ? await audience() : audience;
  if (to !== undefined && exceedsCeiling(to, ceiling)) throw new ExposureCeilingError(ceiling, action, to);
}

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
