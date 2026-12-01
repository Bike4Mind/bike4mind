import { dlqFailureRepository, dlqFixLinkRepository } from '@bike4mind/database';
import { resolveConsumerLogs, settleWithinBudget } from '@bike4mind/server-utils/utils/dlqConsumerLogs';
import { getDlqByLabel, getSourceQueueUrl } from '@bike4mind/server-utils/utils/dlqRegistry';
import { BadRequestError } from '@bike4mind/server-utils/utils/errors';
import { recordedFailureSignature } from './failureSignature';
import { parseFixPrUrl, verifyFixLink, type FixPr, type FixVerification } from './fixVerification';

const RUNNING_COMMIT_BUDGET_MS = 3_000;

/**
 * Attaches a fix PR to the recorded bug behind one dead letter. The link covers every message
 * with the same failure signature; verification runs now and again on each later triage.
 */
export async function attachDlqFix(input: {
  queueLabel: string;
  messageId: string;
  prUrl: string;
  attachedBy: string;
}): Promise<{
  signature: string;
  repository: string;
  pullNumber: number;
  fixVerification: FixVerification;
  previousFix: FixPr | null;
}> {
  const pr = parseFixPrUrl(input.prUrl);
  if (!pr) throw new BadRequestError('Enter a GitHub pull request URL, like https://github.com/owner/repo/pull/123');
  const entry = getDlqByLabel(input.queueLabel);
  if (!entry?.sourceQueue) throw new BadRequestError('This queue has no registered consumer');
  const sourceQueueUrl = getSourceQueueUrl(entry.sourceQueue);
  const sourceName = new URL(sourceQueueUrl).pathname.split('/').pop();
  const [failure] = sourceName ? await dlqFailureRepository.findForMessages(sourceName, [input.messageId]) : [];
  if (failure?.category !== 'bug') throw new BadRequestError('Only a recorded bug can take a fix PR');

  const link = {
    queueLabel: failure.queueLabel,
    signature: recordedFailureSignature(failure),
    ...pr,
    attachedBy: input.attachedBy,
    attachedAt: new Date(),
  };
  const previousFix = await dlqFixLinkRepository.attach(link);
  const [logs] = await settleWithinBudget([resolveConsumerLogs(sourceQueueUrl)], RUNNING_COMMIT_BUDGET_MS).catch(
    () => []
  );
  const fixVerification = await verifyFixLink(link, logs?.consumerCommit);
  return {
    signature: link.signature,
    ...pr,
    // The attach result is advisory text; triage rechecks on its next run.
    fixVerification: fixVerification === 'error' ? 'unverified' : fixVerification,
    previousFix,
  };
}
