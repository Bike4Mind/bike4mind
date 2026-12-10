import { classifyStage, type AdminAuditAction, type AuditChange } from '@bike4mind/common';
import { Logger } from '@bike4mind/observability';
import { getSettingsMap, getSettingsValue } from '@bike4mind/utils/settings';
import { escapeHtml } from '@bike4mind/utils/escapeHtml';
import { adminSettingsRepository } from '@bike4mind/database/models/infra/ops/AdminSettingsModel';
import { adminAuditLogRepository } from '@bike4mind/database/models/infra/admin/AdminAuditLogModel';
import { User } from '@bike4mind/database/models/auth/UserModel';
import { assignFeedback } from '@bike4mind/database/models/social/feedbackRouting';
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
