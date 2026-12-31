import { readableGroupIds, spaceReachOf, spaceShareGrantsRead, type ISpaceShare } from '@bike4mind/common';
import { spaceRepository } from '@bike4mind/database/models/infra/admin/SpaceModel';

export type SharedViaSpace = { id: string; name: string };

// IAgent omits the sharing arrays the stored document carries, so they are named here.
type SharedAgent = {
  id: string;
  userId?: string;
  organizationId?: string;
  users?: { userId: string; permissions?: readonly string[] }[];
  groups?: { groupId: string; permissions?: readonly string[] }[];
  spaces?: ISpaceShare[];
};

const grantsRead = (row: { permissions?: readonly string[] | null }) =>
  (row.permissions ?? []).some(permission => permission === 'read' || permission === 'write');

/**
 * Labels agents the viewer reaches only through a Space: not theirs, not shared with them by hand or
 * through a group. Only Spaces in the viewer's own reach are ever named. `viewer` must carry reach
 * from `withSpaceReach`; without it nothing is labeled.
 */
export async function sharedViaSpaceByAgentId(
  agents: SharedAgent[],
  viewer: { id: string; groups?: readonly string[] | null }
): Promise<Map<string, SharedViaSpace>> {
  const reach = spaceReachOf(viewer);
  const labels = new Map<string, SharedViaSpace>();
  if (!reach?.spaceIds.length) return labels;

  const groupIds = new Set(readableGroupIds(viewer));
  const candidates = agents.filter(
    agent =>
      agent.userId !== viewer.id &&
      spaceShareGrantsRead(agent, viewer) &&
      !agent.users?.some(row => row.userId === viewer.id && grantsRead(row)) &&
      !agent.groups?.some(row => groupIds.has(row.groupId) && grantsRead(row))
  );
  const spaceIdOf = (agent: (typeof candidates)[number]) =>
    agent.spaces?.find(row => reach.spaceIds.includes(row.spaceId))?.spaceId;
  const wanted = [...new Set(candidates.map(spaceIdOf).filter((id): id is string => !!id))];
  if (!wanted.length) return labels;

  const spaces = await Promise.all(wanted.map(id => spaceRepository.findLiveById(id)));
  const names = new Map(spaces.flatMap(space => (space ? [[space.id, space.name] as const] : [])));
  for (const agent of candidates) {
    const spaceId = spaceIdOf(agent);
    const name = spaceId ? names.get(spaceId) : undefined;
    if (spaceId && name) labels.set(agent.id, { id: spaceId, name });
  }
  return labels;
}
