/**
 * An API key's exposure ceiling (`IUserApiKey.exposureCeiling`): the widest audience a key may share or publish
 * to. A write that would reach people beyond it is refused with a 403 `exposure_ceiling_exceeded`; nothing is
 * held for confirmation. Sessions and keys minted without a ceiling pass. Skills add their own audience rules in
 * server/skills/exposureCeiling.ts; Live Artifacts apply the ceiling in server/services/publish/exposureCeiling.ts.
 */
import {
  EXPOSURE_CEILING_EXCEEDED_ERROR_CODE,
  ForbiddenError,
  VISIBILITY_ORDER,
  type ApiKeyExposureCeiling,
} from '@bike4mind/common';

export type ExposureAudience = ApiKeyExposureCeiling;

const AUDIENCE_WORDS: Record<ExposureAudience, string> = {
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
  constructor(ceiling: ApiKeyExposureCeiling, action: string, audience?: ExposureAudience) {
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

const rank = (audience: ExposureAudience) => VISIBILITY_ORDER.indexOf(audience);

export function exceedsCeiling(audience: ExposureAudience, ceiling: ApiKeyExposureCeiling): boolean {
  return rank(audience) > rank(ceiling);
}

export function widestAudience(audiences: ExposureAudience[]): ExposureAudience {
  return audiences.reduce<ExposureAudience>((widest, a) => (rank(a) > rank(widest) ? a : widest), 'private');
}

/**
 * Refuses the write when its audience exceeds the ceiling. A function audience is evaluated only for a key with
 * a ceiling, so sessions and uncapped keys do no extra work; undefined means the write widens nothing.
 */
export async function enforceExposureCeiling(
  ceiling: ApiKeyExposureCeiling | undefined,
  action: string,
  audience: ExposureAudience | undefined | (() => ExposureAudience | undefined | Promise<ExposureAudience | undefined>)
): Promise<void> {
  if (!ceiling) return;
  const to = typeof audience === 'function' ? await audience() : audience;
  if (to !== undefined && exceedsCeiling(to, ceiling)) throw new ExposureCeilingError(ceiling, action, to);
}

/**
 * An invite to named recipients lets those people in; a share link with no recipients lets in anyone who holds
 * the link, so it counts as public (as an unlisted skill does).
 */
export const inviteAudience = (recipients: readonly string[] | undefined): ExposureAudience =>
  recipients?.length ? 'organization' : 'public';

type ArtifactShareFields = {
  visibility?: 'private' | 'project' | 'organization' | 'public';
  permissions?: { canRead?: string[]; canWrite?: string[]; canDelete?: string[]; isPublic?: boolean };
};

/**
 * Who besides `ownerId` the requested artifact visibility and permissions reach (see artifactService/get.ts for
 * how they grant reads), or undefined when the request sets neither. Judged on the requested values alone: a
 * request that sets `private` and names nobody else always passes.
 */
export function artifactShareAudience(ownerId: string, fields: ArtifactShareFields): ExposureAudience | undefined {
  const { visibility, permissions } = fields;
  if (visibility === undefined && permissions === undefined) return undefined;
  if (visibility === 'public' || permissions?.isPublic) return 'public';
  const grantsOthers = [permissions?.canRead, permissions?.canWrite, permissions?.canDelete].some(ids =>
    ids?.some(id => id !== ownerId)
  );
  if (visibility === 'organization' || visibility === 'project' || grantsOthers) return 'organization';
  return 'private';
}
