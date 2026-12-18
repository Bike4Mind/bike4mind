import type { Request } from 'express';
import { FeedbackModel, FeedbackRoutingTeamModel, staffUserIds, withTransaction } from '@bike4mind/database';
import { BadRequestError, NotFoundError, UpdateFeedbackAssigneeRequestSchema } from '@bike4mind/common';
import { adminApi } from '@server/middlewares/adminApi';
import { isValidObjectId } from '@bike4mind/server-utils/utils/objectId';
import { recordAdminActionFromRequest, userAuditTarget } from '@bike4mind/server-utils/utils/adminAudit';
import { sendOwnerNotice } from '@bike4mind/server-utils/utils/feedbackOwnerRouting';

/**
 * Hands a report to another staff member. Restarts the escalation clock (assignedAt, level 0) so the
 * new owner gets the full time, records it in the report's history, then tells the new owner.
 */
const handler = adminApi({ auth: 'jwtOnly', adminPermissions: { PATCH: 'users:moderate' } }).patch(
  async (req: Request, res) => {
    const requestedId = String(req.query.id ?? '');
    if (!isValidObjectId(requestedId)) throw new NotFoundError('Feedback not found');
    const id = requestedId.toLowerCase();

    const parsed = UpdateFeedbackAssigneeRequestSchema.safeParse(req.body ?? {});
    if (!parsed.success) throw new BadRequestError(parsed.error.issues[0]?.message ?? 'Invalid assignee');
    const assigneeId = parsed.data.assigneeId.toLowerCase();
    if (!(await staffUserIds([assigneeId])).has(assigneeId)) {
      throw new BadRequestError('Only staff accounts can own a feedback report');
    }

    const assignedAt = new Date();
    const result = await withTransaction(async () => {
      const current = await FeedbackModel.findById(id).select('userId assigneeId').lean();
      if (!current) throw new NotFoundError('Feedback not found');
      if (current.assigneeId === assigneeId) return { changed: false, team: null };
      const entry = await recordAdminActionFromRequest(req, {
        action: 'feedback.reassigned',
        target: await userAuditTarget(current.userId),
        summary: 'reassigned the report',
        changes: [{ field: 'assigneeId', before: current.assigneeId ?? null, after: assigneeId }],
        reason: parsed.data.reason,
        details: { feedbackId: id },
      });
      if (!entry) throw new Error('Feedback reassignment requires an audit entry');
      // The new owner's own team runs the escalation ladder from here; with none, the triage team does.
      // A member of several teams lands on a non-triage team first, then by name, so it never varies.
      const team = await FeedbackRoutingTeamModel.findOne({ 'members.userId': assigneeId })
        .sort({ isTriage: 1, name: 1 })
        .lean();
      await FeedbackModel.updateOne(
        { _id: id },
        {
          $set: { assigneeId, assignedAt, escalationLevel: 0, ...(team ? { routingTeamId: String(team._id) } : {}) },
          $unset: { lastEscalatedAt: '', routingRuleId: '', ...(team ? {} : { routingTeamId: '' }) },
        },
        { runValidators: true }
      );
      return { changed: true, team };
    });

    if (result.changed) {
      // The new owner's own team channel, when they are on one, so the mention lands where they look.
      const team = result.team;
      const member = team?.members.find(m => m.userId === assigneeId);
      await sendOwnerNotice({
        feedbackId: id,
        recipients: [{ userId: assigneeId, slackMemberId: member?.slackMemberId }],
        slackWebhookUrl: team?.slackWebhookUrl,
        headline: 'A feedback report was reassigned to you',
      });
    }
    return res.status(200).json({ assigneeId, assignedAt: assignedAt.toISOString(), changed: result.changed });
  }
);

export const config = {
  api: { externalResolver: true },
};

export default handler;
