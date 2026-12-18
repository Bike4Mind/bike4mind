import type { Request } from 'express';
import { z } from 'zod';
import {
  FeedbackRoutingRuleModel,
  FeedbackRoutingTeamModel,
  User,
  staffUserIds,
  withTransaction,
} from '@bike4mind/database';
import {
  BadRequestError,
  NotFoundError,
  FeedbackRoutingRuleInputSchema,
  FeedbackRoutingTeamInputSchema,
  type AuditTarget,
  type FeedbackRoutingConfigResponse,
} from '@bike4mind/common';
import { adminApi } from '@server/middlewares/adminApi';
import { isValidObjectId } from '@bike4mind/server-utils/utils/objectId';
import { recordAdminActionFromRequest } from '@bike4mind/server-utils/utils/adminAudit';

/**
 * The feedback owner-routing setup: teams (members, away flags, channel, escalation hours) and the
 * ordered rules that pick a team. Read by @bike4mind/database feedbackRouting.ts on every new report.
 *
 * POST `{ kind, id?, data }` creates (no id) or replaces (id) one team or rule; DELETE `?kind=&id=`.
 */
const SaveBodySchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('team'), id: z.string().optional(), data: FeedbackRoutingTeamInputSchema }).strict(),
  z.object({ kind: z.literal('rule'), id: z.string().optional(), data: FeedbackRoutingRuleInputSchema }).strict(),
]);

const ROUTING_TARGET: AuditTarget = { kind: 'settings', id: 'feedback-routing', displayName: 'Feedback routing' };

const audit = async (req: Request, summary: string, before: unknown, after: unknown) => {
  const entry = await recordAdminActionFromRequest(req, {
    action: 'feedback.routing_changed',
    target: ROUTING_TARGET,
    summary,
    changes: [{ field: 'routing', before: before ?? null, after: after ?? null }],
  });
  if (!entry) throw new Error('Feedback routing changes require an audit entry');
};

const checkId = (id: string | undefined) => {
  if (id !== undefined && !isValidObjectId(id)) throw new NotFoundError('Not found');
  return id;
};

async function readConfig(): Promise<FeedbackRoutingConfigResponse> {
  const [teams, rules] = await Promise.all([
    FeedbackRoutingTeamModel.find().sort({ name: 1 }).lean(),
    FeedbackRoutingRuleModel.find().sort({ order: 1 }).lean(),
  ]);
  const memberIds = [...new Set(teams.flatMap(team => team.members.map(m => m.userId)))];
  const users = memberIds.length
    ? await User.find({ _id: { $in: memberIds } })
        .select('username email')
        .lean()
    : [];
  const labels = new Map(users.map(user => [String(user._id), user.username || user.email || String(user._id)]));
  return {
    teams: teams.map(({ _id, name, members, slackWebhookUrl, isTriage, escalationHours }) => ({
      id: String(_id),
      name,
      slackWebhookUrl,
      isTriage,
      escalationHours,
      members: members.map(({ userId, slackMemberId, away }) => ({
        userId,
        slackMemberId,
        away,
        label: labels.get(userId) ?? userId,
      })),
    })),
    rules: rules.map(
      ({ _id, order, teamId, enabled, aiArea, aiSeverity, pathPrefix, subject, type, platform, organizationId }) => ({
        id: String(_id),
        order,
        teamId,
        enabled,
        aiArea,
        aiSeverity,
        pathPrefix,
        subject,
        type,
        platform,
        organizationId,
      })
    ),
  };
}

const handler = adminApi({
  auth: 'jwtOnly',
  adminPermissions: { GET: 'users:moderate', POST: 'users:moderate', DELETE: 'users:moderate' },
})
  .get(async (_req, res) => res.json(await readConfig()))
  .post(async (req: Request, res) => {
    const parsed = SaveBodySchema.safeParse(req.body ?? {});
    if (!parsed.success) throw new BadRequestError(parsed.error.issues[0]?.message ?? 'Invalid routing change');
    const id = checkId(parsed.data.id);

    await withTransaction(async () => {
      if (parsed.data.kind === 'team') {
        const data = { ...parsed.data.data, slackWebhookUrl: parsed.data.data.slackWebhookUrl || undefined };
        const memberIds = data.members.map(m => m.userId.toLowerCase());
        if (new Set(memberIds).size !== memberIds.length) throw new BadRequestError('A person can be listed only once');
        const staff = await staffUserIds(memberIds);
        if (memberIds.some(userId => !staff.has(userId))) {
          throw new BadRequestError('Only staff accounts can be team members');
        }
        const members = data.members.map(m => ({ ...m, userId: m.userId.toLowerCase() }));
        const before = id ? await FeedbackRoutingTeamModel.findById(id).lean() : null;
        if (id && !before) throw new NotFoundError('Team not found');
        // Keep each member's round-robin position across edits.
        const lastPicked = new Map(before?.members.map(m => [m.userId, m.lastAssignedAt]) ?? []);
        const doc = {
          ...data,
          members: members.map(m => ({ ...m, lastAssignedAt: lastPicked.get(m.userId) })),
        };
        if (before?.isTriage && !data.isTriage) throw new BadRequestError('Make another team the triage team first');
        // One triage team: making this one triage moves the flag off any other. Cleared first, because a
        // partial unique index on isTriage also rejects a concurrent save that would leave two.
        if (data.isTriage) {
          await FeedbackRoutingTeamModel.updateMany(
            { ...(id ? { _id: { $ne: id } } : {}), isTriage: true },
            { $set: { isTriage: false } },
            { runValidators: true }
          );
        }
        if (id) {
          await FeedbackRoutingTeamModel.updateOne(
            { _id: id },
            { $set: doc, ...(doc.slackWebhookUrl ? {} : { $unset: { slackWebhookUrl: '' } }) },
            { runValidators: true }
          );
        } else {
          await FeedbackRoutingTeamModel.create(doc);
        }
        // The webhook URL is a credential: the audit says whether one is set, never what it is.
        const redact = <T extends { slackWebhookUrl?: string }>(team: T | null) =>
          team && { ...team, slackWebhookUrl: team.slackWebhookUrl ? 'set' : undefined };
        await audit(req, `${id ? 'edited' : 'added'} feedback team ${data.name}`, redact(before), redact(data));
      } else {
        const data = parsed.data.data;
        if (!(await FeedbackRoutingTeamModel.exists({ _id: data.teamId }))) {
          throw new BadRequestError('Choose an existing team');
        }
        const before = id ? await FeedbackRoutingRuleModel.findById(id).lean() : null;
        if (id && !before) throw new NotFoundError('Rule not found');
        if (id) await FeedbackRoutingRuleModel.replaceOne({ _id: id }, data, { runValidators: true });
        else await FeedbackRoutingRuleModel.create(data);
        await audit(req, `${id ? 'edited' : 'added'} a feedback routing rule`, before, data);
      }
    });
    return res.json(await readConfig());
  })
  .delete(async (req: Request, res) => {
    const kind = String(req.query.kind ?? '');
    const id = checkId(String(req.query.id ?? ''));
    await withTransaction(async () => {
      if (kind === 'team') {
        const team = await FeedbackRoutingTeamModel.findById(id).lean();
        if (!team) throw new NotFoundError('Team not found');
        if (team.isTriage) throw new BadRequestError('Make another team the triage team first');
        if (await FeedbackRoutingRuleModel.exists({ teamId: id })) {
          throw new BadRequestError('Delete or move the rules that use this team first');
        }
        await FeedbackRoutingTeamModel.deleteOne({ _id: id });
        await audit(req, `deleted feedback team ${team.name}`, { name: team.name }, null);
      } else if (kind === 'rule') {
        const rule = await FeedbackRoutingRuleModel.findById(id).lean();
        if (!rule) throw new NotFoundError('Rule not found');
        await FeedbackRoutingRuleModel.deleteOne({ _id: id });
        await audit(req, 'deleted a feedback routing rule', rule, null);
      } else {
        throw new BadRequestError('kind must be team or rule');
      }
    });
    return res.json(await readConfig());
  });

export const config = {
  api: { externalResolver: true },
};

export default handler;
