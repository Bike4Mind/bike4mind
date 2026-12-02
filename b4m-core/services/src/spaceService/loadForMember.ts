import { ISpaceDocument, ISpaceRepository, isSpaceMember, NotFoundError } from '@bike4mind/common';

/** One answer for a missing and a forbidden Space, so the id cannot be probed. */
export async function loadForMember(
  spaces: Pick<ISpaceRepository, 'findLiveById'>,
  userId: string,
  spaceId: string
): Promise<ISpaceDocument> {
  const space = await spaces.findLiveById(spaceId);
  if (!space || !isSpaceMember(userId, space)) throw new NotFoundError('Space not found');
  return space;
}
