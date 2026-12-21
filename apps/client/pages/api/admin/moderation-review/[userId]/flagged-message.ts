import { z } from 'zod';
import { AdminSupportAccessAction, ApiKeyScope, type IAdminSupportQuest } from '@bike4mind/common';
import { questRepository, sessionRepository, userRepository } from '@bike4mind/database';
import { FLAGGED_MESSAGE_GONE, type AdminFlaggedMessageResponse } from '@client/shared/flaggedMessage';
import { ForbiddenError, NotFoundError } from '@bike4mind/server-utils/utils/errors';
import { adminApi } from '@server/middlewares/adminApi';
import {
  assertSupportReadableOwner,
  authorizeSupportCase,
  recordSupportAccess,
} from '@server/utils/adminSupportAccess';

const querySchema = z.object({
  userId: z.string().min(1),
  questId: z.string().min(1),
  // Validated by authorizeSupportCase, after the permission check.
  supportCase: z.unknown().optional(),
});

/**
 * GET /api/admin/moderation-review/[userId]/flagged-message?questId=<id>&supportCase=<ref>
 *
 * The one quest (prompt and reply) behind a text-moderation hit, so a reviewer can read what was
 * flagged before deciding. It is a support read of customer content with the same gate as the
 * notebook reader (sessions/[id]/quests.ts): `support:read` itself, not the review page's
 * MODERATION_PAGE_READ, a required case, and an audit row written before the content is served.
 *
 * Narrower than the notebook reader by construction: the quest must be named by one of this user's
 * retained `moderation.hits[]` AND belong to a notebook this user owns, so a reviewer cannot reach
 * anyone else's content through it. The moderation record itself keeps storing no prompt text.
 */
const handler = adminApi({
  auth: 'jwtOnly',
  requiredScopes: [ApiKeyScope.ADMIN],
  adminPermissions: { GET: 'support:read' },
}).get(async (req, res) => {
  const { userId, questId, supportCase } = querySchema.parse(req.query);
  const ctx = authorizeSupportCase(req, supportCase);

  const user = await userRepository.findById(userId);
  if (!user) {
    throw new NotFoundError('User not found');
  }
  // Owner rules first, so a refused target gets the same answer whatever questId was asked for.
  await assertSupportReadableOwner(req.user, userId);

  const flagged = (user.moderation?.hits ?? []).some(hit => hit.questId === questId);
  if (!flagged) {
    throw new ForbiddenError("That message is not one of this user's moderation hits");
  }

  const quest = await questRepository.findById(questId);
  if (!quest) {
    throw new NotFoundError(FLAGGED_MESSAGE_GONE);
  }
  const session = await sessionRepository.findById(quest.sessionId);
  if (!session) {
    throw new NotFoundError(FLAGGED_MESSAGE_GONE);
  }
  // The hit names the quest, but the notebook decides whose content it is.
  if (session.userId !== userId) {
    throw new ForbiddenError('That message does not belong to this user');
  }

  // Awaited before responding: an unauditable support read is not served. Recorded as a content
  // read of that notebook, with `source` telling it apart from a page of the notebook reader.
  await recordSupportAccess(
    ctx,
    AdminSupportAccessAction.SessionQuestsRead,
    { targetUserId: userId, sessionId: session.id },
    { source: 'moderation_review', questId: quest.id, returned: 1 }
  );

  const message: IAdminSupportQuest = {
    id: quest.id,
    timestamp: quest.timestamp,
    type: quest.type,
    status: quest.status,
    errorCode: quest.errorCode,
    prompt: quest.prompt,
    reply: quest.reply,
    replies: quest.replies,
    model: quest.promptMeta?.model?.name,
  };
  const response: AdminFlaggedMessageResponse = { sessionId: session.id, message };
  return res.status(200).json(response);
});

export const config = {
  api: { externalResolver: true },
};

export default handler;
