import { spaceRepository } from '@bike4mind/database/models/infra/admin/SpaceModel';
import type { LakeSpaceMembership } from '@bike4mind/services/dataLakeService/resolveLakeReadAccess';
import { isFeatureEnabled } from '../middlewares/featureFlag';

/** Live Space ids for Space lake grants; none while `EnableSpaces` is off. */
export async function liveSpaceIdsForUser(userId: string): Promise<string[]> {
  return (await isFeatureEnabled('EnableSpaces')) ? spaceRepository.findIdsForUser(userId) : [];
}

export const lakeSpaceMembership: LakeSpaceMembership = { liveSpaceIdsForUser };
