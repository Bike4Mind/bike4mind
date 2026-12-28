import { escapeSlackLine } from '@bike4mind/common';
import { emailSendAttemptRepository } from '@bike4mind/database/models/infra/email/EmailSendAttemptModel';
import { emailTemplateRepository } from '@bike4mind/database/models/infra/email/EmailTemplateModel';
import { Logger } from '@bike4mind/observability';
import { postToEmailAuditChannel } from '../integrations/slack/slack';
import { describeCampaignSender, resolveSendingPolicy } from '../utils/mailer/sender';

export type CampaignRunSummary = {
  name: string;
  category: string;
  sender: string;
  overallStatus: string;
  isTest: boolean;
  sentCount: number;
  failedCount: number;
  cancelledCount: number;
};

/** Counts only: the summary never carries a recipient address. */
export function buildCampaignSummaryMessage(summary: CampaignRunSummary): string {
  const title = `${summary.isTest ? '[TEST] ' : ''}${escapeSlackLine(summary.name)}`;
  return [
    `:mailbox_with_mail: *Email campaign finished*: ${title}`,
    `*Category:* ${escapeSlackLine(summary.category)} | *Sender:* ${escapeSlackLine(summary.sender)} | *Status:* ${summary.overallStatus}`,
    `*Sent:* ${summary.sentCount} | *Failed:* ${summary.failedCount} | *Cancelled:* ${summary.cancelledCount}`,
  ].join('\n');
}

/**
 * Posts the one email-audit Slack message for a campaign run; campaign mail itself is sent with
 * `mirror: false` (emailBatch.ts). Called by reconcileEmailJob only when its write completed the run,
 * so concurrent recounts post once. Best-effort: never throws.
 */
export async function postCampaignRunSummary(
  job: { id: string; name: string; category: string; templateId: string; lastSentAt?: Date | null },
  outcome: { overallStatus: string; sentCount: number; failedCount: number; cancelledCount: number }
): Promise<void> {
  try {
    const runFilter = job.lastSentAt ? { jobId: job.id, createdAt: { $gte: job.lastSentAt } } : { jobId: job.id };
    const [testAttempts, template, policy] = await Promise.all([
      emailSendAttemptRepository.count({ ...runFilter, isTestEmail: true, testRequestedAt: null }),
      emailTemplateRepository.findById(job.templateId),
      resolveSendingPolicy(),
    ]);
    const sender = (template ? describeCampaignSender(template, policy).from : policy.sendingFrom) || '-';
    await postToEmailAuditChannel(
      buildCampaignSummaryMessage({
        name: job.name,
        category: job.category,
        sender,
        isTest: testAttempts > 0,
        ...outcome,
      }),
      'Error posting the email campaign summary to Slack:'
    );
  } catch (error) {
    Logger.error(`Email campaign summary for job ${job.id} not posted:`, error);
  }
}
