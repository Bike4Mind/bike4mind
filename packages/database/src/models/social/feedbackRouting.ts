import {
  FeedbackStatus,
  type FeedbackRoutingMember,
  type IFeedback,
  type IFeedbackRoutingRule,
  type IFeedbackRoutingTeam,
} from '@bike4mind/common';
import { Logger } from '@bike4mind/observability';
import { FeedbackModel } from './FeedbackModel';
import { FeedbackAiModel } from './FeedbackAiModel';
import { FeedbackRoutingRuleModel, FeedbackRoutingTeamModel } from './FeedbackRoutingModel';
import { User } from '../auth/UserModel';

type RoutableFeedback = Pick<IFeedback, 'subject' | 'type' | 'organizationId' | 'clientContext'>;
type AiLabels = { area?: string; severity?: string } | undefined;
type Rule = IFeedbackRoutingRule & { _id: unknown };
export type RoutingTeam = IFeedbackRoutingTeam & { _id: unknown };

const OPEN_STATUSES = [FeedbackStatus.New, FeedbackStatus.InProgress];

const listMatches = (list: readonly string[] | undefined, value: string | null | undefined) =>
  !list?.length || (value != null && list.includes(value));

/** The first enabled rule, by `order`, whose every set field matches. Unset fields match anything. */
export function matchRule<R extends Rule>(feedback: RoutableFeedback, ai: AiLabels, rules: R[]): R | undefined {
  return (
    [...rules]
      .filter(rule => rule.enabled)
      // Equal orders fall back to creation order (ObjectId), so the winner never varies.
      .sort((a, b) => a.order - b.order || String(a._id).localeCompare(String(b._id)))
      .find(
        rule =>
          listMatches(rule.aiArea, ai?.area) &&
          listMatches(rule.aiSeverity, ai?.severity) &&
          listMatches(rule.subject, feedback.subject) &&
          listMatches(rule.type, feedback.type) &&
          listMatches(rule.platform, feedback.clientContext?.platform) &&
          listMatches(
            rule.organizationId?.map(id => id.toLowerCase()),
            feedback.organizationId ? String(feedback.organizationId).toLowerCase() : null
          ) &&
          (!rule.pathPrefix || !!feedback.clientContext?.path?.startsWith(rule.pathPrefix))
      )
  );
}

/** The present staff member with the fewest open reports; ties go to whoever was picked longest ago. */
export function pickMember(
  members: FeedbackRoutingMember[],
  openCounts: Map<string, number>,
  staff: Set<string>
): FeedbackRoutingMember | undefined {
  const lastPicked = (member: FeedbackRoutingMember) => member.lastAssignedAt?.getTime() ?? 0;
  return members
    .filter(member => !member.away && staff.has(member.userId))
    .sort(
      (a, b) => (openCounts.get(a.userId) ?? 0) - (openCounts.get(b.userId) ?? 0) || lastPicked(a) - lastPicked(b)
    )[0];
}

/** Which of these user ids are staff: a platform admin or a holder of an admin role, not banned or deleted. */
export async function staffUserIds(userIds: string[]): Promise<Set<string>> {
  if (userIds.length === 0) return new Set();
  const rows = await User.find({
    _id: { $in: userIds },
    $or: [{ isAdmin: true }, { 'adminRoleIds.0': { $exists: true } }],
    isBanned: { $ne: true },
    deletedAt: { $exists: false },
  })
    .select('_id')
    .lean();
  return new Set(rows.map(row => String(row._id)));
}

async function openCountsFor(userIds: string[]): Promise<Map<string, number>> {
  const rows = await FeedbackModel.aggregate<{ _id: string; n: number }>([
    { $match: { assigneeId: { $in: userIds }, status: { $in: OPEN_STATUSES } } },
    { $group: { _id: '$assigneeId', n: { $sum: 1 } } },
  ]);
  return new Map(rows.map(row => [row._id, row.n]));
}

/** Picks an owner from a team, or undefined when nobody on it can take a report right now. */
export async function pickFromTeam(team: RoutingTeam): Promise<FeedbackRoutingMember | undefined> {
  const ids = team.members.map(member => member.userId);
  const [staff, openCounts] = await Promise.all([staffUserIds(ids), openCountsFor(ids)]);
  return pickMember(team.members, openCounts, staff);
}

export const findTriageTeam = (): Promise<RoutingTeam | null> =>
  FeedbackRoutingTeamModel.findOne({ isTriage: true }).lean<RoutingTeam>();

export interface FeedbackAssignment {
  assigneeId: string;
  member: FeedbackRoutingMember;
  team: RoutingTeam;
  ruleId?: string;
  assignedAt: Date;
  reporterUserId: string;
}

/**
 * Gives a New, unowned report one owner: the first matching rule's team, else the triage team (also
 * when the matched team has nobody present). Null when the report is not New, already has an owner,
 * or no team can take it. The write is conditional on "still unowned", so concurrent callers (create,
 * the sweep, the backfill) can never double-assign. Writes nothing else: audit and notify are the
 * caller's (server-utils utils/feedbackOwnerRouting.ts).
 */
export async function assignFeedback(feedbackId: string, now = new Date()): Promise<FeedbackAssignment | null> {
  const feedback = await FeedbackModel.findById(feedbackId)
    .select('userId status assigneeId subject type organizationId clientContext')
    .lean();
  if (!feedback || feedback.status !== FeedbackStatus.New || feedback.assigneeId) return null;

  const [ai, rules] = await Promise.all([
    FeedbackAiModel.findOne({ feedbackId: String(feedback._id) })
      .select('labels override')
      .lean(),
    FeedbackRoutingRuleModel.find({ enabled: true }).sort({ order: 1, _id: 1 }).lean<Rule[]>(),
  ]);
  const rule = matchRule(feedback, ai?.override ?? ai?.labels, rules);

  let team = rule ? await FeedbackRoutingTeamModel.findById(rule.teamId).lean<RoutingTeam>() : null;
  let member = team ? await pickFromTeam(team) : undefined;
  let ruleId = rule ? String(rule._id) : undefined;
  if (!member) {
    team = await findTriageTeam();
    member = team ? await pickFromTeam(team) : undefined;
    ruleId = undefined;
  }
  if (!team || !member) return null;

  // ponytail: two creates at once can read the same open counts and pick the same person. Load
  // balancing is soft, so that is accepted; the "still unowned" guard below is the hard part.
  const { modifiedCount } = await FeedbackModel.updateOne(
    { _id: feedback._id, status: FeedbackStatus.New, assigneeId: { $exists: false } },
    {
      $set: {
        assigneeId: member.userId,
        assignedAt: now,
        routingTeamId: String(team._id),
        escalationLevel: 0,
        ...(ruleId ? { routingRuleId: ruleId } : {}),
      },
    },
    { runValidators: true }
  );
  if (modifiedCount === 0) return null;
  // A soft round-robin hint: if it fails the report is still owned, so the caller must still audit and notify.
  await FeedbackRoutingTeamModel.updateOne(
    { _id: team._id, 'members.userId': member.userId },
    { $set: { 'members.$.lastAssignedAt': now } },
    { runValidators: true }
  ).catch(error => Logger.error('[feedback-routing] could not record the round-robin pick', { error }));
  return { assigneeId: member.userId, member, team, ruleId, assignedAt: now, reporterUserId: feedback.userId };
}

export const FEEDBACK_ESCALATION_MAX_LEVEL = 3;
/** The top AI severity escalates this much faster (hours are divided by it). */
export const FEEDBACK_ESCALATION_SEVERITY_SPEEDUP = 2;
const HOUR_MS = 60 * 60 * 1000;

/**
 * The escalation step due now (1 remind, 2 team, 3 triage), or null. One step past `level` at most:
 * after a missed run the ladder catches up one step per run, so every step is still sent once.
 * Hours are wall-clock, counted from `assignedAt`.
 */
export function escalationDue(
  report: { assignedAt?: Date; escalationLevel?: number },
  hours: IFeedbackRoutingTeam['escalationHours'],
  severity: string | undefined,
  now: Date
): number | null {
  const level = report.escalationLevel ?? 0;
  if (!report.assignedAt || level >= FEEDBACK_ESCALATION_MAX_LEVEL) return null;
  const next = level + 1;
  const threshold = [hours.remind, hours.team, hours.triage][level];
  const factor = severity === 'blocking' ? FEEDBACK_ESCALATION_SEVERITY_SPEEDUP : 1;
  return now.getTime() - report.assignedAt.getTime() >= (threshold * HOUR_MS) / factor ? next : null;
}

/**
 * Moves a report from `fromLevel` to `fromLevel + 1`, only if it is still New, still owned by
 * `assigneeId`, still on the `assignedAt` clock the caller checked, and still at `fromLevel`. True
 * means this caller won the step and must send it; two overlapping sweeps can never both win, and a
 * status change stops the ladder, and a reassign or reopen (each moves `assignedAt`) voids a stale claim.
 */
export async function claimEscalationStep(
  feedbackId: string,
  assigneeId: string,
  assignedAt: Date,
  fromLevel: number,
  now: Date
): Promise<boolean> {
  const { modifiedCount } = await FeedbackModel.updateOne(
    {
      _id: feedbackId,
      status: FeedbackStatus.New,
      assigneeId,
      assignedAt,
      // A report from before routing has no level stored; it counts as 0.
      ...(fromLevel === 0 ? { escalationLevel: { $in: [0, null] } } : { escalationLevel: fromLevel }),
    },
    { $set: { escalationLevel: fromLevel + 1, lastEscalatedAt: now } },
    { runValidators: true }
  );
  return modifiedCount === 1;
}
