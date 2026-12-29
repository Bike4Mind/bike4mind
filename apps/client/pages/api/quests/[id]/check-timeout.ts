import { settleFeatureOperationFromQuest } from '@bike4mind/server-utils/analytics/featureOperations';
import { chatMessageResponseSchema, redactChatMessageForViewer, turnStopNow } from '@bike4mind/common';
import { baseApi } from '@server/middlewares/baseApi';
import { respond } from '@server/utils/respond';
import { BadRequestError, NotFoundError } from '@bike4mind/server-utils/utils/errors';
import { questRepository, sessionRepository } from '@bike4mind/database';
import {
  resolveQuestTimeoutRecovery,
  STUCK_QUEST_RECOVERED_LOG,
} from '@bike4mind/server-utils/chatCompletion/questTimeoutRecovery';
import { dispatchQuestCallback } from '@bike4mind/server-utils/generationCallback/dispatchQuestCallback';
import type { Request } from 'express';

// Polled by the client while a reply looks stalled, so it is not an action.
const handler = baseApi({ recordsActivity: false }).post(async (req: Request<{}, {}, {}, { id: string }>, res) => {
  const { id: questId } = req.query;
  const userId = req.user?.id;

  if (!questId) {
    throw new BadRequestError('Quest ID is required');
  }

  const quest = await questRepository.findById(questId);
  if (!quest) {
    throw new NotFoundError('Quest not found');
  }

  // Validate user access via session ownership
  const session = await sessionRepository.findById(quest.sessionId);
  if (!session) {
    throw new NotFoundError('Quest not found');
  }

  const userHasAccess = session.userId === userId || session.users?.some(userShare => userShare.userId === userId);
  if (!userHasAccess) {
    throw new NotFoundError('Quest not found');
  }
  // A sharee reads the conversation, not what the owner's tools returned - same boundary as the
  // sibling quest/chat routes; see redactChatMessageForViewer.
  const isOwner = session.userId === userId;

  // Recovery is a pure function of liveness (see resolveQuestTimeoutRecovery). A live quest keeps
  // its updatedAt fresh via the streaming heartbeat, so only a genuinely dead run is recovered.
  // Already-terminal quests return null here and are sent back as-is - that is how the client
  // recovers a successful run whose terminal WebSocket frame was lost (DB already 'done', content
  // intact).
  const recovery = resolveQuestTimeoutRecovery(quest, Date.now());
  if (!recovery) {
    return respond(res, chatMessageResponseSchema, redactChatMessageForViewer(quest, isOwner));
  }

  // Conditional, so a real answer that landed after the read above is returned rather than
  // overwritten; the re-read returns whichever state won.
  const applied = await questRepository.settleIfUnfinished(quest.id, {
    ...recovery,
    turnStop: turnStopNow('worker_lost'),
  });
  const updatedQuest = await questRepository.findById(quest.id);
  if (!updatedQuest) {
    throw new NotFoundError('Quest not found');
  }
  // An applied recovery settles the quest; same settle-site dispatch as the poll route's recovery.
  // A lost race means another settle site won and dispatches for itself.
  if (applied) {
    // Error level is what feeds the LiveOps Slack subscription on this Lambda's log group
    // (infra/logMonitor.ts); this is the path that actually recovers a watched quest, so the
    // sweep rarely gets the chance to log it.
    req.logger.error(STUCK_QUEST_RECOVERED_LOG, { questId: quest.id, via: 'check-timeout' });
    await dispatchQuestCallback(quest.id, req.logger);
    await settleFeatureOperationFromQuest(quest.id, req.logger);
  }
  return respond(res, chatMessageResponseSchema, redactChatMessageForViewer(updatedQuest, isOwner));
});

export default handler;
