import { dropUnfollowedPublic, sessionNamesALake } from '@bike4mind/services/dataLakeService/narrowLakeAccessToSession';
import { resolveSessionLakeAdmission } from '@bike4mind/services/dataLakeService/sessionLakeAdmission';
import { vetPreauthorizedLakeIds } from '@bike4mind/services/dataLakeService/vetPreauthorizedLakeIds';
import { dataLakeAccessGrantRepository } from '@bike4mind/database/models/ai/DataLakeAccessGrantModel';
import { dataLakeRepository } from '@bike4mind/database/models/ai/DataLakeModel';
import { organizationRepository } from '@bike4mind/database/models/infra/admin/OrganizationModel';
import { sessionRepository } from '@bike4mind/database/models/auth/SessionModel';
import { isValidObjectId } from '@bike4mind/server-utils/utils/objectId';
import {
  resolveRetrievalLakeScope,
  type RetrievalLakeScope,
} from '@bike4mind/server-utils/dataLakes/resolveRetrievalLakeScope';
import { resolveCallerFollowedLakeIds } from './resolveCallerFollowedLakeIds';

/**
 * The scope GET /api/data-lakes labels `retrievable` against: the caller's chat retrieval scope
 * (no static-registry bypass, as on a chat turn) and, for one of the caller's OWN sessions, that
 * session's admissions via the same resolveSessionLakeAdmission chat's knowledge tools run.
 *
 * Uses the pre-narrowing `admitted` set: the explorer's selection IS the session scope
 * (lakeIdsForTags over retrievalTags), so for a selected lake the two agree, and narrowing would
 * only mark every unselected lake unsearchable. A missing, malformed or foreign session id is
 * indistinguishable from no session in the response.
 *
 * Unless the session names a lake, unfollowed public lakes are dropped (dropUnfollowedPublic), so
 * the list never calls a lake searchable that unscoped chat would skip.
 */
export async function resolveLakeListRetrievalScope(
  req: Parameters<typeof resolveRetrievalLakeScope>[0],
  rawSessionId: unknown
): Promise<RetrievalLakeScope> {
  const userId = req.user!.id;
  const [scope, session, followedLakeIds] = await Promise.all([
    resolveRetrievalLakeScope(req, { staticRegistryBypass: false }),
    findOwnSession(rawSessionId, userId),
    resolveCallerFollowedLakeIds(userId, req.logger),
  ]);
  const admitted = session ? await admitSessionLakes(scope, session, userId) : scope;
  return sessionNamesALake(admitted, session?.retrievalTags)
    ? admitted
    : dropUnfollowedPublic(admitted, followedLakeIds);
}

type ListSession = NonNullable<Awaited<ReturnType<typeof sessionRepository.findByIdAndUserId>>>;

export function findOwnSession(rawSessionId: unknown, userId: string): Promise<ListSession | null> {
  if (typeof rawSessionId !== 'string' || !isValidObjectId(rawSessionId)) return Promise.resolve(null);
  return sessionRepository.findByIdAndUserId(rawSessionId, userId);
}

export async function admitSessionLakes(
  scope: RetrievalLakeScope,
  session: Pick<ListSession, 'userId' | 'retrievalTags' | 'lakeScopeExplicit' | 'preauthorizedLakeIds'>,
  userId: string
): Promise<RetrievalLakeScope> {
  const { admitted } = await resolveSessionLakeAdmission(
    scope,
    {
      retrievalTags: session.retrievalTags,
      lakeScopeExplicit: session.lakeScopeExplicit,
      preauthorizedLakeIds: vetPreauthorizedLakeIds(session, userId),
    },
    userId,
    {
      dataLakes: dataLakeRepository,
      dataLakeAccessGrants: dataLakeAccessGrantRepository,
      organizations: organizationRepository,
    }
  );
  return admitted;
}
