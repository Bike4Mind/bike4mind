import { z } from 'zod';
import { Request } from 'express';
import { Agent, agentRepository } from '@bike4mind/database/models/ai/AgentModel';
import { spaceRepository } from '@bike4mind/database/models/infra/admin/SpaceModel';
import { BadRequestError, NotFoundError } from '@bike4mind/server-utils/utils/errors';
import { requireFeatureEnabled } from '@bike4mind/server-utils/middlewares/featureFlag';
import { firstQueryValue } from '@bike4mind/server-utils/dataLakes/firstQueryValue';
import { baseApi } from '@server/middlewares/baseApi';
import { loadSpaceForMember } from '@server/spaces/spaceAccess';

// Space ids are lowercase hex; stored shares and Space reach compare the canonical string.
const spaceIdSchema = z.string().trim().toLowerCase().min(1);
const bodySchema = z.object({ spaceId: spaceIdSchema });

type SpaceSharesQuery = { id?: string; spaceId?: string | string[] };

const agentIdOf = (req: Request<{}, unknown, unknown, SpaceSharesQuery>) => {
  const id = req.query.id;
  if (typeof id !== 'string' || !id) throw new BadRequestError('Invalid agent id');
  return id;
};

const spacesOf = async (id: string) =>
  ((await Agent.findById(id, { spaces: 1 }).lean())?.spaces ?? []).map(({ spaceId, permissions }) => ({
    spaceId,
    permissions,
  }));

/**
 * POST /api/agents/[id]/space-shares `{ spaceId }` shares an agent read-only with a Space.
 * DELETE /api/agents/[id]/space-shares?spaceId= removes that share.
 *
 * Who may add: the agent's owner, who must be a live member of the Space. A system agent is never
 * shared, and an organization agent goes only to a Space inside that organization. Who may remove:
 * the owner, or the Space's owner for their own Space's row. Internal web route, not a public contract.
 */
const handler = baseApi({ auth: 'jwtOnly' })
  .use(requireFeatureEnabled('EnableSpaces'))
  .post(async (req: Request<{}, unknown, unknown, SpaceSharesQuery>, res) => {
    const id = agentIdOf(req);
    const { spaceId } = bodySchema.parse(req.body);

    const agent = await agentRepository.findById(id);
    if (!agent || agent.userId !== req.user!.id) throw new NotFoundError('Agent not found');
    if (agent.isSystem) throw new BadRequestError('A system agent cannot be shared with a Space');

    const space = await loadSpaceForMember(req.user!, spaceId);
    if (agent.organizationId && space.parentOrganizationId !== agent.organizationId) {
      throw new BadRequestError("An organization's agent can only be shared with a Space inside that organization");
    }

    // The $ne guard makes a repeat share a no-op instead of a second row. space.id is canonical; reach compares it.
    await Agent.updateOne(
      { _id: id, 'spaces.spaceId': { $ne: space.id } },
      { $push: { spaces: { spaceId: space.id, permissions: ['read'] } } },
      { runValidators: true }
    );
    return res.json({ spaces: await spacesOf(id) });
  })
  .delete(async (req: Request<{}, unknown, unknown, SpaceSharesQuery>, res) => {
    const id = agentIdOf(req);
    const spaceId = spaceIdSchema.parse(firstQueryValue(req.query.spaceId));

    const agent = await agentRepository.findById(id);
    if (!agent) throw new NotFoundError('Agent not found');
    if (agent.userId !== req.user!.id) {
      const space = await spaceRepository.findLiveById(spaceId);
      const shared = agent.spaces?.some(row => row.spaceId === spaceId);
      if (!shared || space?.ownerUserId !== req.user!.id) throw new NotFoundError('Agent not found');
    }

    await Agent.updateOne({ _id: id }, { $pull: { spaces: { spaceId } } }, { runValidators: true });
    return res.json({ spaces: await spacesOf(id) });
  });

export default handler;
