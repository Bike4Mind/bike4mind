import { readableGroupIds, spaceShareGrantsRead } from '@bike4mind/common';
import { ForbiddenError, NotFoundError } from '@bike4mind/utils';

/**
 * `view`: owner, or shared through a `users[]` or `groups[]` row with read, or a `spaces[]` row the
 * caller's attached Space reach matches. `own`: owner only.
 */
export type AgentAccess = 'view' | 'own';

type ShareRow = { permissions?: readonly string[] | null };

export type AgentAccessShape = {
  userId?: string | null;
  organizationId?: string | null;
  spaces?: { spaceId: string; permissions?: readonly string[] | null }[] | null;
  users?: (ShareRow & { userId: string })[] | null;
  groups?: (ShareRow & { groupId: string })[] | null;
};

/**
 * Pass `req.user` itself, not a copy: an org API key's granted groups and the Space reach from
 * `withSpaceReach` ride on it as non-enumerable properties. Without reach the Space arm is absent.
 */
export type AgentCaller = { id: string; groups?: readonly string[] | null };

// Must match sharedReadArms in packages/database/src/models/content/SharableDocumentModel.ts, which
// the agent lists and the notebook attach path use, so a viewable agent is also listed and attachable.
const READ_PERMISSIONS = ['read', 'write'];
const grantsRead = (row: ShareRow) => (row.permissions ?? []).some(p => READ_PERMISSIONS.includes(p));

const DEFAULT_FORBIDDEN_MESSAGE = "You don't have permission to modify this agent";

/**
 * Throws unless `caller` may act on `agent` at the requested level.
 *
 * A missing agent and one the caller cannot see throw the identical NotFoundError, so a stranger
 * cannot probe which ids exist. Only a caller who can already view the agent (a shared user asking
 * for `own` access) gets a ForbiddenError, since for them nothing is leaked.
 */
export function assertAgentAccess<T extends AgentAccessShape>(
  agent: T | null | undefined,
  caller: AgentCaller,
  access: AgentAccess,
  forbiddenMessage: string = DEFAULT_FORBIDDEN_MESSAGE
): asserts agent is T {
  if (!agent) throw new NotFoundError('Agent not found');

  if (agent.userId === caller.id) return;

  const sharedWithUser = agent.users?.some(share => share.userId === caller.id && grantsRead(share)) ?? false;
  const sharedWithGroup = () => {
    if (!agent.groups?.length) return false;
    const groupIds = new Set(readableGroupIds(caller));
    return agent.groups.some(share => groupIds.has(share.groupId) && grantsRead(share));
  };
  if (!sharedWithUser && !sharedWithGroup() && !spaceShareGrantsRead(agent, caller))
    throw new NotFoundError('Agent not found');

  if (access === 'own') throw new ForbiddenError(forbiddenMessage);
}
