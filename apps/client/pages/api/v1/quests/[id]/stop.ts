import { settleFeatureOperationFromQuest } from '@bike4mind/server-utils/analytics/featureOperations';
import { stopReply } from '@bike4mind/server-utils/managers/sessionManager';
import { nextRouteForContract } from '@server/middlewares/defineNextRoute';
import { NotFoundError } from '@bike4mind/server-utils/utils/errors';
import { questRepository } from '@bike4mind/database/models/content/QuestModel';
import { sessionRepository } from '@bike4mind/database/models/auth/SessionModel';
import { stopQuestContract } from '@bike4mind/common';
import { dispatchQuestCallback } from '@bike4mind/server-utils/generationCallback/dispatchQuestCallback';

// Keyed by quest id, so a caller holding only a job id (the MCP chat_reply job) can stop it. Mirrors
// pages/api/sessions/[id]/chat/stop-reply.ts, but owner-only: a share grant reads a turn, it does not stop one.
const handler = nextRouteForContract(stopQuestContract).post(async (req, res) => {
  const questId = req.validatedParams.id;
  const quest = await questRepository.findById(questId);
  const session = quest ? await sessionRepository.findById(quest.sessionId) : null;
  if (!quest || !session || session.userId !== req.user.id) throw new NotFoundError('Quest not found');

  const result = await stopReply(quest.sessionId, req.ability!, quest.id, 'api_stop');
  if (result.status === 'stopped' && quest.status !== 'stopped') {
    await dispatchQuestCallback(result.id, req.logger);
    await settleFeatureOperationFromQuest(result.id, req.logger);
  }
  return res.json({ id: result.id, status: result.status ?? 'pending' });
});

export default handler;
