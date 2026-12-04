import {
  ForbiddenError,
  IInviteRepository,
  IOrgDomainClaimRepository,
  ISpaceDocument,
  ISpaceRepository,
  IUserDocument,
  InviteType,
  isSpaceOwner,
  NotFoundError,
  secureParameters,
} from '@bike4mind/common';
import { z } from 'zod';
import { loadForMember } from './loadForMember';

const removeSchema = z.object({ spaceId: z.string().min(1) });

type RemoveParameters = z.infer<typeof removeSchema>;

interface RemoveAdapters {
  db: {
    spaces: Pick<ISpaceRepository, 'findLiveById' | 'softDelete'>;
    invites: Pick<IInviteRepository, 'revokeAllForDocument'>;
    orgDomainClaims: Pick<IOrgDomainClaimRepository, 'deleteBySpace'>;
  };
}

/**
 * Owner only. Soft-deletes the Space, revokes every live invite and frees its domain claims. Caller wraps in withTransaction.
 * Returns the Space: callers cascade by its canonical `id`, since a lookup also accepts an uppercase id.
 */
export async function remove(
  user: IUserDocument,
  parameters: RemoveParameters,
  adapters: RemoveAdapters
): Promise<ISpaceDocument> {
  const { spaceId } = secureParameters(parameters, removeSchema);
  const { db } = adapters;

  const space = await loadForMember(db.spaces, user.id, spaceId);
  if (!isSpaceOwner(user.id, space)) throw new ForbiddenError('Only the owner can delete a Space');

  if (!(await db.spaces.softDelete(space.id, user.id))) throw new NotFoundError('Space not found');
  await db.invites.revokeAllForDocument(space.id, InviteType.Space);
  await db.orgDomainClaims.deleteBySpace(space.id);
  return space;
}
