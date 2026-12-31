import { emailJobRepository, emailSendAttemptRepository } from '@bike4mind/database';
import { EmailJobStatus, newsletterCoverage, type IEmailJobDocument, type NewsletterIssue } from '@bike4mind/common';
import { campaignSubjectSource } from '@bike4mind/server-utils/email/campaignContent';
import { renderNewsletterSubject } from '@bike4mind/server-utils/email/newsletter/renderNewsletterIssue';
import { ConflictError, NotFoundError } from '@bike4mind/server-utils/utils/errors';
import { isDuplicateKeyError } from '@bike4mind/server-utils/utils/isDuplicateKeyError';
import { ISSUE_ID_TAKEN } from './saveNewsletterDraft';

export const CAMPAIGN_NOT_SENT = 'campaign_not_sent';
export const ISSUE_ALREADY_ATTACHED = 'issue_already_attached';

/** One sent issue. Built field by field, so a campaign's recipients can never reach a response. */
export interface NewsletterHistoryEntry {
  campaignId: string;
  issueId: string | null;
  subject: string;
  sentAt: Date;
  featuredSources: string[];
  otherSources: string[];
}

/** When the campaign went to real recipients, or null while it has not or once it was cancelled. */
async function sentAtOf(job: IEmailJobDocument): Promise<Date | null> {
  if (job.status === EmailJobStatus.CANCELLED) return null;
  const delivered = await emailSendAttemptRepository.firstRealDeliveryAt(job.id);
  // A real run starts before its first attempt. Older sends have no startedAt, or one that a later test send moved.
  return delivered && (job.startedAt && job.startedAt < delivered ? job.startedAt : delivered);
}

/** Takes the issue's own subject: the campaign's template can be replaced or deleted after the send. */
function entryOf(job: IEmailJobDocument, sentAt: Date, issueSubject: string): NewsletterHistoryEntry {
  const coverage = job.newsletter?.coverage ?? [];
  const sourcesWhere = (featured: boolean) =>
    coverage.filter(entry => entry.featured === featured).map(entry => entry.source);
  return {
    campaignId: job.id,
    issueId: job.newsletter?.issueId ?? null,
    subject: campaignSubjectSource(job.subject, issueSubject),
    sentAt,
    featuredSources: sourcesWhere(true),
    otherSources: sourcesWhere(false),
  };
}

/** Issues that reached real recipients, newest first. */
export async function listNewsletterHistory(): Promise<NewsletterHistoryEntry[]> {
  const candidates = await emailJobRepository.listNewsletterHistoryCandidates();
  const entries = await Promise.all(
    candidates.map(async job => {
      const sentAt = await sentAtOf(job);
      if (!sentAt) return null;
      const subject = await emailJobRepository.findNewsletterSubject(job.id);
      return entryOf(job, sentAt, subject === null ? job.name : renderNewsletterSubject(subject));
    })
  );
  return entries.filter(entry => entry !== null).sort((a, b) => b.sentAt.getTime() - a.sentAt.getTime());
}

/** Records, once, which issue an already-sent campaign carried. Its template and content stay as they were. */
export async function attachNewsletterIssue(
  campaignId: string,
  issue: NewsletterIssue & { id: string }
): Promise<NewsletterHistoryEntry> {
  const job = await emailJobRepository.findById(campaignId);
  if (!job) throw new NotFoundError('Campaign not found');
  const sentAt = await sentAtOf(job);
  if (!sentAt)
    throw new ConflictError('Only a campaign that was sent to real recipients and not cancelled can get an issue.', {
      errorCode: CAMPAIGN_NOT_SENT,
    });

  const attached = await emailJobRepository
    .attachNewsletterIssue(job.id, { issueId: issue.id, issue, coverage: newsletterCoverage(issue) })
    .catch(error => {
      if (!isDuplicateKeyError(error)) throw error;
      throw new ConflictError('Another campaign already has this issue id.', { errorCode: ISSUE_ID_TAKEN });
    });
  if (!attached)
    throw new ConflictError('This campaign already has a newsletter issue.', { errorCode: ISSUE_ALREADY_ATTACHED });
  return entryOf(attached, sentAt, renderNewsletterSubject(issue.subject));
}
