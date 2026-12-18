import {
  ForbiddenError,
  ISpaceDocument,
  ISpaceAuditRepository,
  ISpaceRepository,
  IUserDocument,
  isSpaceOwner,
  NotFoundError,
  secureParameters,
} from '@bike4mind/common';
import { z } from 'zod';
import { loadForMember } from './loadForMember';

const setMemberRoleSchema = z.object({
  spaceId: z.string().min(1),
  userId: z.string().min(1),
  role: z.enum(['admin', 'member']),
});

type SetMemberRoleParameters = z.infer<typeof setMemberRoleSchema>;

interface SetMemberRoleAdapters {
  db: {
    spaces: Pick<ISpaceRepository, 'findLiveById' | 'setMemberRole'>;
    spaceAudit: Pick<ISpaceAuditRepository, 'record'>;
  };
}

export async function setMemberRole(
  user: IUserDocument,
  parameters: SetMemberRoleParameters,
  adapters: SetMemberRoleAdapters
): Promise<ISpaceDocument> {
  const { spaceId, userId, role } = secureParameters(parameters, setMemberRoleSchema);
  const { db } = adapters;

  const space = await loadForMember(db.spaces, user.id, spaceId);
  if (!isSpaceOwner(user.id, space)) throw new ForbiddenError('Only the owner can change roles');

  const updated = await db.spaces.setMemberRole(spaceId, userId, role);
  if (!updated) throw new NotFoundError('Member not found');
  const oldRole = space.members.find(m => m.userId === userId)?.role;
  await db.spaceAudit.record({
    spaceId,
    actorUserId: user.id,
    action: 'member.role_changed',
    targetUserId: userId,
    ...(oldRole && { oldRole }),
    newRole: role,
  });
  return updated;
}
