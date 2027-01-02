import { baseApi } from '@server/middlewares/baseApi';
import { asyncHandler } from '@server/middlewares/asyncHandler';
import { sessionRepository } from '@bike4mind/database/models/auth/SessionModel';
import { agentRepository } from '@bike4mind/database/models/ai/AgentModel';
import { sessionAgentConfigRepository } from '@bike4mind/database/models/ai/SessionAgentConfigModel';
import { userRepository } from '@bike4mind/database/models/auth/UserModel';
import { withTransaction } from '@bike4mind/db-core';
import { findUsableAttachedAgents } from '@bike4mind/services/llm/attachedAgents';
import { BadRequestError, NotFoundError } from '@bike4mind/common';
import { presentAgentsForViewer } from '@server/agents/presentAgentsForViewer';
import { assertSessionAccess } from '@bike4mind/server-utils/utils/sessionAccess';
import { withSpaceReach } from '@bike4mind/server-utils/auth/spaceReach';
import { redactSessionForClient } from '@bike4mind/common';

const handler = baseApi()
  .get(
    asyncHandler<{}, unknown, unknown, { id: string }>(async (req, res) => {
      const { id: sessionId } = req.query;

      if (typeof sessionId !== 'string') {
        throw new BadRequestError('Invalid session ID');
      }

      const session = await assertSessionAccess(sessionId, req.user!.id);

      const agentIds = await sessionRepository.getAttachedAgents(sessionId);
      const sessionOwner = session.userId !== req.user!.id ? await userRepository.findById(session.userId) : null;
      const validAgents = await findUsableAttachedAgents(
        agentIds,
        [await withSpaceReach(req.user!), sessionOwner],
        agentRepository
      );

      const usable = new Set(validAgents.map(agent => String(agent.id)));
      const unavailableAgentIds = agentIds.map(String).filter(id => !usable.has(id));

      res.json({ agents: await presentAgentsForViewer(validAgents, req.user!.id), unavailableAgentIds });
    })
  )
  .post(
    asyncHandler<{}, unknown, { agentId: string }, { id: string }>(async (req, res) => {
      const { id: sessionId } = req.query;
      const { agentId } = req.body;

      if (typeof sessionId !== 'string') {
        throw new BadRequestError('Invalid session ID');
      }

      if (!agentId || typeof agentId !== 'string') {
        throw new BadRequestError('Agent ID is required');
      }

      await assertSessionAccess(sessionId, req.user!.id, 'write', req.user!.groups ?? []);

      // Object-level authz honoring owner + user-shares + group-shares
      const agent = await agentRepository.shareable.findAccessibleById(await withSpaceReach(req.user!), agentId);
      if (!agent) {
        throw new NotFoundError('Agent not found');
      }

      const updatedSession = await sessionRepository.attachAgent(sessionId, agentId);

      res.json({ session: redactSessionForClient(updatedSession) });
    })
  )
  .delete(
    asyncHandler<{}, unknown, { agentId: string }, { id: string }>(async (req, res) => {
      const { id: sessionId } = req.query;
      const { agentId } = req.body;

      if (typeof sessionId !== 'string') {
        throw new BadRequestError('Invalid session ID');
      }

      if (!agentId || typeof agentId !== 'string') {
        throw new BadRequestError('Agent ID is required');
      }

      await assertSessionAccess(sessionId, req.user!.id, 'write', req.user!.groups ?? []);

      // Detach and config cleanup must land together: a transient failure on either write must
      // not leave the agent detached with its config row orphaned. A config re-created by a
      // racing PUT right after this runs is left as an orphan for now (the eligibility scan
      // skips it without deleting - see getEligibleConfigs.ts - and the queue worker refuses to
      // execute a detached config regardless), pending a race-safe reconciliation follow-up.
      const updatedSession = await withTransaction(async () => {
        const session = await sessionRepository.detachAgent(sessionId, agentId);
        await sessionAgentConfigRepository.deleteBySessionAndAgent(sessionId, agentId);
        return session;
      });

      res.json({ session: redactSessionForClient(updatedSession) });
    })
  );

export default handler;
