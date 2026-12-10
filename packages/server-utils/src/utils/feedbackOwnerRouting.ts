import {
  classifyStage,
  FEEDBACK_ESCALATION_DEFAULT_HOURS,
  FeedbackStatus,
  type AdminAuditAction,
  type AuditChange,
} from '@bike4mind/common';
import { Logger } from '@bike4mind/observability';
import { getSettingsMap, getSettingsValue } from '@bike4mind/utils/settings';
import { escapeHtml } from '@bike4mind/utils/escapeHtml';
import { adminSettingsRepository } from '@bike4mind/database/models/infra/ops/AdminSettingsModel';
import { adminAuditLogRepository } from '@bike4mind/database/models/infra/admin/AdminAuditLogModel';
import { User } from '@bike4mind/database/models/auth/UserModel';
import {
  assignFeedback,
  claimEscalationStep,
  escalationDue,
  FEEDBACK_ESCALATION_MAX_LEVEL,
  type RoutingTeam,
} from '@bike4mind/database/models/social/feedbackRouting';
import { FeedbackModel } from '@bike4mind/database/models/social/FeedbackModel';
import { FeedbackAiModel } from '@bike4mind/database/models/social/FeedbackAiModel';
import { FeedbackRoutingTeamModel } from '@bike4mind/database/models/social/FeedbackRoutingModel';
import * as adminAuditService from '@bike4mind/services/adminAuditService';
import { resolveFeedbackSlackRoute } from '../integrations/slack/slack';
import { Config } from './config';
import { EmailEvents } from './eventBus';
import { buildFeedbackDeepLinks } from './feedbackDeepLinks';
import { systemAuditActor, userAuditTarget } from './adminAudit';

export interface OwnerNotice {
  feedbackId: string;
  /** Who is being told. A Slack member id turns into an @mention in the team channel. */
  recipients: { userId: string; slackMemberId?: string }[];
  /** The team channel. Absent: email only. */
  slackWebhookUrl?: string;
  /** One line, e.g. "A feedback report was assigned to you". */
  headline: string;
}

/**
 * Production (or a single-environment self-host) tells the real owners. Every other stage sends only
 * to the non-prod feedback Slack + inbox, the same split resolveFeedbackSlackRoute and the create
 * route's resolveFeedbackEmailRoute make for the global feedback ping.
 */
export function ownerNoticeTargets(
  stage: string | undefined,
  settings: Record<string, string>,
  singleEnvironmentInstall: boolean,
  notice: Pick<OwnerNotice, 'slackWebhookUrl'>,
  ownerEmails: string[]
): { slackWebhookUrl?: string; emails: string[]; real: boolean } {
  if (classifyStage(stage) === 'production' || singleEnvironmentInstall) {
    return { slackWebhookUrl: notice.slackWebhookUrl || undefined, emails: ownerEmails, real: true };
  }
  const slack = resolveFeedbackSlackRoute(stage, settings, false);
  const emails = (getSettingsValue('FeedbackReceiveEmailNonProd', settings) || '')
    .split(',')
    .map(email => email.trim())
    .filter(Boolean);
  return { slackWebhookUrl: slack.kind === 'post' ? slack.webhookUrl : undefined, emails, real: false };
}

// ms. Short because this post sits in the POST /api/feedback request path, after the global
// Slack post; a slow team webhook must not hold up every submission.
const OWNER_SLACK_TIMEOUT_MS = 3_000;

/** Emails and Slack-pings the owners of a report. Never throws: a failed notice must not fail the caller. */
export async function sendOwnerNotice(notice: OwnerNotice): Promise<void> {
  try {
    const [settings, users] = await Promise.all([
      getSettingsMap({ adminSettings: adminSettingsRepository }),
      User.find({ _id: { $in: notice.recipients.map(r => r.userId) } })
        .select('email username')
        .lean(),
    ]);
    const byId = new Map(users.map(user => [String(user._id), user]));
    const targets = ownerNoticeTargets(
      Config.STAGE,
      settings,
      process.env.B4M_SELF_HOST === 'true',
      notice,
      users.flatMap(user => (user.email ? [user.email] : []))
    );
    const link = buildFeedbackDeepLinks({ feedbackId: notice.feedbackId })?.record;
    const names = notice.recipients.map(r => byId.get(r.userId)?.username ?? r.userId);
    // Off production the mention would ping a real person, so it is spelled out as text instead.
    const mentions = notice.recipients
      .map((r, i) => (targets.real && r.slackMemberId ? `<@${r.slackMemberId}>` : `@${names[i]}`))
      .join(' ');
    const prefix = targets.real ? '' : '[non-prod] ';

    const sends: Promise<unknown>[] = targets.emails.map(to =>
      EmailEvents.Send.publish({
        to,
        subject: `${prefix}${notice.headline}`,
        body: `<p>${escapeHtml(notice.headline)} (${escapeHtml(names.join(', '))}).</p>${
          link ? `<p><a href="${escapeHtml(link)}">Open the report</a></p>` : ''
        }`,
      })
    );
    if (targets.slackWebhookUrl) {
      const url = targets.slackWebhookUrl;
      sends.push(
        (async () => {
          const axios = (await import('axios')).default;
          await axios.post(
            url,
            { text: `${prefix}${mentions} ${notice.headline}${link ? `: <${link}|open the report>` : ''}` },
            { headers: { 'Content-Type': 'application/json' }, timeout: OWNER_SLACK_TIMEOUT_MS }
          );
        })()
      );
    }
    const failed = (await Promise.allSettled(sends)).filter(r => r.status === 'rejected');
    if (failed.length > 0) {
      Logger.error('[feedback-routing] owner notice partly failed', {
        feedbackId: notice.feedbackId,
        failed: failed.length,
        attempted: sends.length,
      });
    }
  } catch (error) {
    Logger.error('[feedback-routing] owner notice failed', { feedbackId: notice.feedbackId, error });
  }
}

/** A system-actor entry in the report's history panel. Best-effort, like the catalogue says. */
export async function auditFeedbackRouting(input: {
  action: Extract<AdminAuditAction, 'feedback.assigned' | 'feedback.escalated'>;
  feedbackId: string;
  reporterUserId: string;
  summary: string;
  changes?: AuditChange[];
  details?: Record<string, unknown>;
}): Promise<void> {
  try {
    await adminAuditService.recordAdminAction(
      {
        action: input.action,
        actor: systemAuditActor('Feedback routing'),
        target: await userAuditTarget(input.reporterUserId),
        summary: input.summary,
        changes: input.changes,
        context: { source: 'worker', route: 'feedback-routing' },
        details: { feedbackId: input.feedbackId, ...input.details },
      },
      { db: { adminAuditLog: adminAuditLogRepository }, logger: Logger }
    );
  } catch (error) {
    Logger.error('[feedback-routing] audit write failed', { feedbackId: input.feedbackId, error });
  }
}

/**
 * Assigns a New report to its owner, records it in the report's history and (unless `notify` is
 * false, as in the backfill) tells the owner. Never throws: the report is already saved.
 */
export async function routeNewFeedback(feedbackId: string, { notify = true } = {}): Promise<string | null> {
  try {
    const assignment = await assignFeedback(feedbackId);
    if (!assignment) return null;
    const { assigneeId, member, team, ruleId, reporterUserId } = assignment;
    await auditFeedbackRouting({
      action: 'feedback.assigned',
      feedbackId,
      reporterUserId,
      summary: `assigned the report to a member of ${team.name}${ruleId ? '' : ' (no rule matched)'}`,
      changes: [{ field: 'assigneeId', before: null, after: assigneeId }],
      details: { teamId: String(team._id), ...(ruleId ? { ruleId } : {}) },
    });
    if (notify) {
      await sendOwnerNotice({
        feedbackId,
        recipients: [member],
        slackWebhookUrl: team.slackWebhookUrl,
        headline: 'A feedback report was assigned to you',
      });
    }
    return assigneeId;
  } catch (error) {
    Logger.error('[feedback-routing] could not route a new report', { feedbackId, error });
    return null;
  }
}

const DAY_MS = 24 * 60 * 60 * 1000;
/** Older unowned reports are left alone, so turning routing on does not wake up a stale backlog. */
const SWEEP_ASSIGN_WINDOW_DAYS = 30;
/**
 * Older unowned reports are a backlog (e.g. filed before the first triage team was saved), so they
 * are assigned silently, like the migration's backfill, instead of pinging everyone at once.
 */
const SWEEP_NOTIFY_MAX_AGE_MS = 2 * 60 * 60 * 1000;
// ponytail: fixed batch caps; a backlog beyond them drains over the next hourly runs.
const SWEEP_ASSIGN_LIMIT = 500;
const SWEEP_ESCALATE_LIMIT = 2000;

const STEP_HEADLINES: Record<number, string> = {
  1: 'Reminder: a feedback report assigned to you is still New',
  2: 'A feedback report on your team is still New and needs an owner to act',
  3: 'A feedback report is still New after every reminder; triage, please take a look',
};

const present = (team: RoutingTeam | undefined) => team?.members.filter(member => !member.away) ?? [];

/**
 * The hourly escalation job (apps/workers/src/cron/feedbackEscalationSweep.ts). First gives an owner
 * to any recent New report that has none (routing failed, or no triage team existed yet), then walks
 * each owned New report one ladder step: remind the owner, then ping their team, then the triage
 * team. Each step is claimed in the database before it is sent (claimEscalationStep), so overlapping
 * runs send it at most once (a send that fails after the claim is not retried); a report that
 * leaves New drops out of the query and stops.
 */
export async function runFeedbackEscalationSweep(now = new Date()) {
  // Until an admin sets up a team, nothing can be assigned; skip the hourly retry of every report.
  const routingConfigured = !!(await FeedbackRoutingTeamModel.exists({}));
  const unowned = !routingConfigured
    ? []
    : await FeedbackModel.find({
        status: FeedbackStatus.New,
        assigneeId: { $exists: false },
        createdAt: { $gte: new Date(now.getTime() - SWEEP_ASSIGN_WINDOW_DAYS * DAY_MS) },
      })
        .select('_id createdAt')
        .sort({ createdAt: -1 })
        .limit(SWEEP_ASSIGN_LIMIT)
        .lean();
  let assigned = 0;
  for (const report of unowned) {
    const notify = now.getTime() - report.createdAt.getTime() <= SWEEP_NOTIFY_MAX_AGE_MS;
    if (await routeNewFeedback(String(report._id), { notify })) assigned++;
  }

  const owned = await FeedbackModel.find({
    status: FeedbackStatus.New,
    assigneeId: { $exists: true },
    escalationLevel: { $ne: FEEDBACK_ESCALATION_MAX_LEVEL },
  })
    .select('userId assigneeId assignedAt escalationLevel routingTeamId')
    .sort({ assignedAt: 1 })
    .limit(SWEEP_ESCALATE_LIMIT)
    .lean();
  if (owned.length === 0) return { assigned, escalated: 0 };

  const [teams, labels] = await Promise.all([
    FeedbackRoutingTeamModel.find().lean<RoutingTeam[]>(),
    FeedbackAiModel.find({ feedbackId: { $in: owned.map(report => String(report._id)) } })
      .select('feedbackId labels override')
      .lean(),
  ]);
  const teamById = new Map(teams.map(team => [String(team._id), team]));
  const triage = teams.find(team => team.isTriage);
  const severityById = new Map(labels.map(row => [row.feedbackId, (row.override ?? row.labels)?.severity]));

  let escalated = 0;
  for (const report of owned) {
    const feedbackId = String(report._id);
    const assigneeId = report.assigneeId!;
    const team = (report.routingTeamId && teamById.get(report.routingTeamId)) || triage;
    const level = report.escalationLevel ?? 0;
    const step = escalationDue(
      report,
      team?.escalationHours ?? FEEDBACK_ESCALATION_DEFAULT_HOURS,
      severityById.get(feedbackId),
      now
    );
    if (!step || !(await claimEscalationStep(feedbackId, assigneeId, report.assignedAt!, level, now))) continue;
    escalated++;

    const owner = team?.members.find(member => member.userId === assigneeId) ?? { userId: assigneeId };
    const [recipients, slackWebhookUrl] =
      step === 1
        ? [[owner], team?.slackWebhookUrl]
        : step === 2
          ? [present(team), team?.slackWebhookUrl]
          : [present(triage), triage?.slackWebhookUrl];
    await auditFeedbackRouting({
      action: 'feedback.escalated',
      feedbackId,
      reporterUserId: report.userId,
      summary: `escalation step ${step}: ${['', 'reminded the owner', 'pinged the team', 'sent to triage'][step]}`,
      changes: [{ field: 'escalationLevel', before: level, after: step }],
    });
    // A report whose own team is triage already reached triage at step 2; don't ping them twice.
    const alreadySent = step === 3 && team === triage;
    if (recipients.length > 0 && !alreadySent) {
      await sendOwnerNotice({ feedbackId, recipients, slackWebhookUrl, headline: STEP_HEADLINES[step] });
    }
  }
  return { assigned, escalated };
}
