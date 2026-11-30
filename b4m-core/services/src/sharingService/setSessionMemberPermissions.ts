import {
  grantablePermissions,
  IFabFileRepository,
  IOrganizationRepository,
  ISessionRepository,
  IUserRepository,
  IUserShare,
  Permission,
  ShareableAccessShape,
} from '@bike4mind/common';
import { BadRequestError, NotFoundError, secureParameters } from '@bike4mind/utils';
import { z } from 'zod';
import { canonicalId } from '../utils/objectIds';
import { grantWrite } from './grantWrite';
import { assertContentInvitePolicy } from './organizationPolicy';

const setSessionMemberPermissionsSchema = z.object({
  id: z.string(),
  userId: z.string(),
  permissions: z.array(z.enum(Permission)).min(1),
});

type SetSessionMemberPermissionsParameters = z.infer<typeof setSessionMemberPermissionsSchema>;

interface SetSessionMemberPermissionsAdapters {
  db: {
    sessions: Pick<ISessionRepository, 'findById' | 'updateGuarded'>;
    fabFiles: Pick<IFabFileRepository, 'findAllByIds' | 'findSharingGrantFilesBySession' | 'updateGuarded'>;
    users: Pick<IUserRepository, 'findById'>;
    organizations: Pick<IOrganizationRepository, 'findById'>;
  };
}

const sameSet = (a: readonly string[], b: readonly string[]) => a.length === b.length && a.every(p => b.includes(p));

/**
 * Replaces the permissions on a member's direct share of a session; only the session's owner may.
 * Rows a project materialized are left alone: they follow the project. The rows this session's
 * invite put on its knowledge files (accept.ts) follow the change, narrowed to the new set and
 * widened only as far as the owner can re-share each file. Removing a member is revoke's job, so
 * the new set must keep `read`. Run inside the caller's transaction, as revoke is.
 */
export const setSessionMemberPermissions = async (
  callerId: string,
  parameters: SetSessionMemberPermissionsParameters,
  { db }: SetSessionMemberPermissionsAdapters
) => {
  const { id, userId, permissions: requested } = secureParameters(parameters, setSessionMemberPermissionsSchema);
  const permissions = [...new Set(requested)];
  if (!permissions.includes(Permission.read)) throw new BadRequestError('A member keeps read access');
  if (!db.sessions.updateGuarded || !db.fabFiles.updateGuarded) {
    throw new Error('Member permission changes require guarded writes');
  }

  const session = await db.sessions.findById(id);
  if (!session || canonicalId(session.userId) !== canonicalId(callerId)) {
    throw new NotFoundError(`sessions not found for ${id}`);
  }

  const isMember = (row: IUserShare) => canonicalId(String(row.userId)) === canonicalId(userId);
  const direct = (session.users ?? []).find(row => isMember(row) && !row.projectId && !row.sessionId);
  if (!direct) throw new NotFoundError('User not found in document');
  if (sameSet(direct.permissions, permissions)) return session;

  if (permissions.some(permission => !direct.permissions.includes(permission))) {
    const member = await db.users.findById(userId);
    if (!member) throw new NotFoundError(`User not found for id: ${userId}`);
    await assertContentInvitePolicy(session, [member], db.organizations);
  }

  const owner = await db.users.findById(callerId);
  const files = [
    ...(await db.fabFiles.findAllByIds(session.knowledgeIds ?? [], { includeDeleted: true })),
    ...(await db.fabFiles.findSharingGrantFilesBySession(session.id, userId)),
  ];
  const seen = new Set<string>();
  for (const file of files) {
    if (seen.has(file.id)) continue;
    seen.add(file.id);
    const held = grantablePermissions(file as ShareableAccessShape, callerId, owner?.groups ?? []);
    const reshareable = held.has(Permission.share) ? permissions.filter(permission => held.has(permission)) : [];
    let changed = false;
    for (const row of file.users ?? []) {
      if (!isMember(row) || !row.sessionId || canonicalId(row.sessionId) !== canonicalId(session.id)) continue;
      const next = permissions.filter(
        permission => reshareable.includes(permission) || row.permissions.includes(permission)
      );
      if (!next.length || sameSet(row.permissions, next)) continue;
      row.permissions = next;
      changed = true;
    }
    if (changed) await db.fabFiles.updateGuarded(grantWrite(file), { includeDeleted: true });
  }

  direct.permissions = permissions;
  await db.sessions.updateGuarded(grantWrite(session), { includeDeleted: true });
  return session;
};
