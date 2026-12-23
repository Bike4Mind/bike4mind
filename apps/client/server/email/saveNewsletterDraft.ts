import { createHash, randomUUID } from 'node:crypto';
import {
  emailJobRepository,
  emailSendAttemptRepository,
  emailTemplateRepository,
  isTransientTransactionError,
  withTransaction,
} from '@bike4mind/database';
import {
  EmailCategory,
  EmailJobOverallStatus,
  EmailJobStatus,
  PREHEADER_MAX_LENGTH,
  type EmailAudienceSegment,
  type EmailComputedVariable,
  type IEmailJobDocument,
  type IEmailTemplate,
  type IEmailTemplateDocument,
  type NewsletterIssue,
  type NewsletterProblem,
} from '@bike4mind/common';
import {
  configuredInternalStaffDomains,
  resolveEligibleRecipients,
} from '@bike4mind/server-utils/email/emailRecipients';
import { authorNewsletter } from '@bike4mind/server-utils/email/newsletter/author';
import {
  DEFAULT_NEWSLETTER_VARIABLES,
  OFFER_ENDS_VARIABLE,
} from '@bike4mind/server-utils/email/newsletter/campaignReadiness';
import { renderNewsletterIssue } from '@bike4mind/server-utils/email/newsletter/renderNewsletterIssue';
import { emailAssetPublicUrl } from '@bike4mind/server-utils/utils/emailAssetUrl';
import { EMAIL_ASSETS_PREFIX } from '@bike4mind/server-utils/utils/emailAssetsPrefix';
import { BadRequestError, ConflictError } from '@bike4mind/server-utils/utils/errors';
import { isDuplicateKeyError } from '@bike4mind/server-utils/utils/isDuplicateKeyError';
import {
  describeCampaignSender,
  resolveMailSender,
  resolveSendingPolicy,
} from '@bike4mind/server-utils/utils/mailer/sender';
import { preflightEmailImages, type EmailImageFetcher, type EmailImageResult } from './emailImagePreflight';

/** `errorCode` values of the refusals; NEWSLETTER_NOT_READY carries `problems`. */
export const NEWSLETTER_NOT_READY = 'newsletter_not_ready';
export const CAMPAIGN_NOT_DRAFT = 'campaign_not_draft';
export const ISSUE_ID_TAKEN = 'issue_id_taken';
export const CAMPAIGN_CHANGED = 'campaign_changed';
export const SLUG_TAKEN = 'slug_taken';

export interface SaveNewsletterDraftInput {
  issue: NewsletterIssue & { id: string };
  segment: EmailAudienceSegment;
  /** Fills {{offerEndsAt}} with the send start plus this many hours. */
  offerEndsInHours?: number;
  /** The signed-in admin: owner, sender and sign-off of the campaign. */
  admin: { id: string; name?: string | null; email?: string | null };
}

export interface SavedNewsletterDraft {
  template: IEmailTemplateDocument;
  job: IEmailJobDocument;
  templateCreated: boolean;
  jobCreated: boolean;
  audienceCount: number;
  warnings: NewsletterProblem[];
}

type StoredDraft = { template: IEmailTemplateDocument | null; job: IEmailJobDocument | null };

const newsletterSlug = (issueId: string) =>
  `newsletter-${createHash('sha256').update(issueId).digest('hex').slice(0, 16)}`;

const notDraft = (reason: string, campaignId?: string) =>
  new ConflictError(`${reason}, so this newsletter can no longer be changed. Use a new issue id.`, {
    errorCode: CAMPAIGN_NOT_DRAFT,
    ...(campaignId && { campaignId }),
  });

const changedMeanwhile = () =>
  new ConflictError('The campaign or template changed while the newsletter was being saved. Save it again.', {
    errorCode: CAMPAIGN_CHANGED,
  });

const LIVE_STATUSES: ReadonlySet<EmailJobStatus> = new Set([
  EmailJobStatus.SCHEDULED,
  EmailJobStatus.QUEUED,
  EmailJobStatus.PROCESSING,
]);

/**
 * Why the campaign can no longer be rewritten, or undefined while nobody outside a test send can have
 * received it and nothing is about to send it.
 */
async function lockedReason(job: IEmailJobDocument): Promise<string | undefined> {
  if (LIVE_STATUSES.has(job.status) || job.overallStatus === EmailJobOverallStatus.SENDING)
    return 'The campaign is scheduled or sending';
  const { hasReal, hasTest } = await emailSendAttemptRepository.getRunHistory(job.id);
  if (hasReal) return 'The campaign already has a send to real recipients';
  if (job.status === EmailJobStatus.CANCELLED) return 'The campaign was cancelled';
  // A failed real run can still be retried from the queue, even when it made no attempts or a test ran since.
  if (job.onlyTestRunsFailed === false || (job.status === EmailJobStatus.FAILED && !job.onlyTestRunsFailed))
    return 'A send of the campaign to real recipients failed';
  if (job.status === EmailJobStatus.COMPLETED && !hasTest) return 'The campaign has already been run';
  return undefined;
}

/** Why another campaign on the template keeps its content from being rewritten, or undefined when none does. */
async function siblingLockedReason(templateId: string, jobId?: string): Promise<string | undefined> {
  if (await emailJobRepository.hasLiveJobForTemplate(templateId, jobId))
    return 'Another campaign on the same template is scheduled or sending';
  if (await emailJobRepository.hasFailedRealRunOnTemplate(templateId, jobId))
    return 'Another campaign on the same template had a send to real recipients fail';
  const siblings = await emailJobRepository.idsOnTemplate(templateId, jobId);
  if (await emailSendAttemptRepository.hasRealAttempts(siblings))
    return 'Another campaign on the same template already has a send to real recipients';
  return undefined;
}

/** What the issue is stored as now, refusing anything this admin may not overwrite. */
async function loadOverwritable(issueId: string, adminId: string): Promise<StoredDraft> {
  const template = await emailTemplateRepository.findByNewsletterIssueId(issueId);
  const job = await emailJobRepository.findByNewsletterIssueId(issueId);
  if ([template, job].some(stored => stored && stored.createdBy !== adminId)) {
    throw new ConflictError('Another admin already uses this issue id. Choose a different one.', {
      errorCode: ISSUE_ID_TAKEN,
    });
  }
  const locked = job && (await lockedReason(job));
  if (locked) throw notDraft(locked, job.id);
  if (template) {
    // Rewriting the template would change what another campaign on it was approved to send, or sent.
    const siblingLocked = await siblingLockedReason(template.id, job?.id);
    if (siblingLocked) throw notDraft(siblingLocked, job?.id);
  } else {
    const slug = newsletterSlug(issueId);
    const holder = await emailTemplateRepository.findBySlug(slug);
    // A concurrent first save of this issue may have stored its template since the read above.
    if (holder && holder.newsletterIssueId !== issueId)
      throw new ConflictError(
        `Another template already uses the slug "${slug}" that this issue id needs. Change that template's slug or use a new issue id.`,
        { errorCode: SLUG_TAKEN, templateId: holder.id }
      );
  }
  return { template, job };
}

const imageProblem = ({ src, reason, status }: EmailImageResult): NewsletterProblem => ({
  severity: 'error',
  code: 'image_unavailable',
  message: `Image "${src}" failed its check: ${reason ?? 'unknown'}${status ? ` (HTTP ${status})` : ''}`,
  where: 'html',
});

async function senderProblem(sender: Parameters<typeof describeCampaignSender>[0]): Promise<NewsletterProblem[]> {
  // Self-host reads an unset MAIL_FROM as undefined, which resolveSendingPolicy cannot parse.
  const noGlobalSender = (await resolveMailSender()).from === undefined;
  const { from, ignoredReason } = noGlobalSender
    ? { from: '', ignoredReason: undefined }
    : describeCampaignSender(sender, await resolveSendingPolicy());
  if (!ignoredReason && from) return [];
  return [
    {
      severity: 'error',
      code: 'sender_unavailable',
      message: ignoredReason ?? 'No global sender is configured, so the campaign could not be sent',
      where: 'sender',
    },
  ];
}

const tokensIn = (...parts: string[]) => [
  ...new Set(parts.flatMap(part => [...part.matchAll(/\{\{(\w+)\}\}/g)].map(match => match[1]))),
];

type RenderedDraft = {
  content: Pick<IEmailTemplate, 'name' | 'subject' | 'preheader' | 'htmlContent' | 'textContent' | 'variables'>;
  sender: Pick<IEmailTemplate, 'fromName' | 'replyTo'>;
  category: EmailCategory;
  fromAddress: string | undefined;
  computedVariables: EmailComputedVariable[];
};

/** Creates or rewrites the issue's template and campaign. Idempotent: withTransaction may run it again. */
async function writeDraft(
  { issue, segment, admin }: SaveNewsletterDraftInput,
  { content, sender, category, fromAddress, computedVariables }: RenderedDraft
): Promise<Pick<SavedNewsletterDraft, 'template' | 'job' | 'templateCreated' | 'jobCreated'>> {
  const stored = await loadOverwritable(issue.id, admin.id);
  // The audience count and sender policy were checked against these fields before entering the transaction.
  if (
    (stored.template?.category ?? EmailCategory.NEWSLETTER) !== category ||
    stored.template?.fromAddress !== fromAddress
  ) {
    throw changedMeanwhile();
  }

  // fromAddress is never written, so one an admin set in the console survives a re-save.
  const template = stored.template
    ? await emailTemplateRepository.update(
        { id: stored.template.id, ...content, ...sender },
        {
          runValidators: true,
          unset: (['fromName', 'replyTo'] as const).filter(field => sender[field] === undefined),
        }
      )
    : await emailTemplateRepository.create({
        ...content,
        ...sender,
        slug: newsletterSlug(issue.id),
        category: EmailCategory.NEWSLETTER,
        isActive: true,
        newsletterIssueId: issue.id,
        createdBy: admin.id,
      });
  if (!template) throw changedMeanwhile();

  const newsletterRevision = randomUUID();
  const campaign = {
    name: content.subject,
    templateId: template.id,
    // The template's own, since it decides who has unsubscribed.
    category: template.category,
    recipientFilter: { segment },
    variables: {},
    computedVariables,
  };
  // Status and send history stay as they are after a test run: a late recount completes the job by its
  // lastSentAt, and must not land on a campaign that looks new and has since been scheduled.
  const job = stored.job
    ? await emailJobRepository.updateIfCurrent(stored.job, { ...campaign, newsletterRevision }, ['subject'])
    : await emailJobRepository.create({
        ...campaign,
        status: EmailJobStatus.DRAFT,
        overallStatus: EmailJobOverallStatus.DRAFT,
        recipientCount: 0,
        sentCount: 0,
        failedCount: 0,
        cancelledCount: 0,
        openedCount: 0,
        clickedCount: 0,
        totalEmailsSent: 0,
        newsletter: { issueId: issue.id },
        createdBy: admin.id,
      });
  if (!job) throw changedMeanwhile();

  await emailJobRepository.touchOthersOnTemplate(template.id, job.id, newsletterRevision);
  if (stored.template) {
    // Queued batches for the previous content are now obsolete. Retire their pending attempts so
    // they cannot keep a later run waiting for a batch that will be skipped.
    const retired = await emailSendAttemptRepository.cancelPendingTests(
      await emailJobRepository.idsOnTemplate(template.id)
    );
    if (!retired) {
      throw new ConflictError('A test email is still processing. Wait for it to finish before saving again.', {
        errorCode: CAMPAIGN_CHANGED,
      });
    }
  }
  return { template, job, templateCreated: !stored.template, jobCreated: !stored.job };
}

/**
 * Renders an issue and saves it as one template and one draft campaign, keyed by the issue id: saving the
 * same id again rewrites both. Nothing is written unless the issue is ready to send, and never over a
 * campaign that is scheduled, sending, cancelled or has any real send, even a failed one, nor over a template
 * another campaign is sending or has sent.
 */
export async function saveNewsletterDraft(
  input: SaveNewsletterDraftInput,
  { fetcher }: { fetcher?: EmailImageFetcher } = {}
): Promise<SavedNewsletterDraft> {
  const { segment, offerEndsInHours, admin } = input;
  const stored = await loadOverwritable(input.issue.id, admin.id);

  const { issue, sender, problems: authorProblems } = authorNewsletter(input.issue, admin, process.env.APP_NAME);
  const computedVariables: EmailComputedVariable[] =
    offerEndsInHours === undefined
      ? []
      : [{ key: OFFER_ENDS_VARIABLE, kind: 'offerEndsAt', offsetHours: offerEndsInHours }];
  const rendered = renderNewsletterIssue(issue, {
    assetUrlPrefix: emailAssetPublicUrl(EMAIL_ASSETS_PREFIX),
    knownVariables: [...DEFAULT_NEWSLETTER_VARIABLES, ...computedVariables.map(rule => rule.key)],
  });

  const category = stored.template?.category ?? EmailCategory.NEWSLETTER;
  const fromAddress = stored.template?.fromAddress;
  const [preflight, senderProblems] = await Promise.all([
    preflightEmailImages(rendered.html, { fetcher }),
    senderProblem({ ...sender, fromAddress }),
  ]);

  const problems: NewsletterProblem[] = [
    ...rendered.problems.map(problem =>
      // Reported only when no offer end rule was given, and then the token would be sent as typed.
      problem.code === 'conditional_token' ? { ...problem, severity: 'error' as const } : problem
    ),
    ...authorProblems,
    ...senderProblems,
    ...preflight.results.filter(result => !result.ok).map(imageProblem),
  ];
  if (rendered.preheader.length > PREHEADER_MAX_LENGTH)
    problems.push({
      severity: 'error',
      code: 'preheader_too_long',
      message: `Preheader is ${rendered.preheader.length} characters; the limit is ${PREHEADER_MAX_LENGTH}`,
      where: 'preheader',
    });
  if (problems.some(problem => problem.severity === 'error'))
    throw new BadRequestError('The newsletter is not ready to save. Fix the listed problems and save again.', {
      errorCode: NEWSLETTER_NOT_READY,
      problems,
    });

  const recipients = await resolveEligibleRecipients({
    filter: { segment },
    category,
    staffDomains: configuredInternalStaffDomains(),
  });

  const draft: RenderedDraft = {
    content: {
      name: rendered.subject,
      subject: rendered.subject,
      preheader: rendered.preheader,
      htmlContent: rendered.html,
      textContent: rendered.text,
      variables: tokensIn(rendered.subject, rendered.preheader, rendered.html, rendered.text),
    },
    sender,
    category,
    fromAddress,
    computedVariables,
  };
  const write = () => withTransaction(() => writeDraft(input, draft));
  const lostRace = (error: unknown) => isDuplicateKeyError(error) || isTransientTransactionError(error);
  // A duplicate key aborts the transaction, so the winner's rows are only readable from a new one.
  const saved = await write()
    .catch(error => {
      if (!lostRace(error)) throw error;
      return write();
    })
    .catch(error => {
      throw lostRace(error) ? changedMeanwhile() : error;
    });

  return { ...saved, audienceCount: recipients.length, warnings: problems };
}
