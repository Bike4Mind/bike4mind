import { z } from 'zod';
import {
  ApiKeyScope,
  EMAIL_CAMPAIGNS_MANAGE,
  EMAIL_COMPUTED_VARIABLE_MAX_OFFSET_HOURS,
  EmailAudienceSegmentSchema,
  NewsletterIssueSchema,
  requireEnv,
} from '@bike4mind/common';
import {
  ADMIN_EMAIL_MARKETING_TAB_SLUG,
  EMAIL_MARKETING_SEARCH_KEYS,
} from '@client/app/components/admin/email/emailMarketingSearch';
import { saveNewsletterDraft } from '@server/email/saveNewsletterDraft';
import { adminApi } from '@server/middlewares/adminApi';
import { recordAdminActionFromRequest } from '@bike4mind/server-utils/utils/adminAudit';
import { BadRequestError } from '@bike4mind/server-utils/utils/errors';

const DraftBodySchema = z
  .object({
    // Optional when rendering, but a saved draft is found again by it.
    issue: NewsletterIssueSchema.extend({ id: z.string().trim().min(1).max(300) }),
    segment: EmailAudienceSegmentSchema,
    offerEndsInHours: z.number().int().min(1).max(EMAIL_COMPUTED_VARIABLE_MAX_OFFSET_HOURS).optional(),
  })
  .strict();

const campaignAdminUrl = (appUrl: string, campaignId: string) => {
  const url = new URL('/admin', appUrl);
  url.searchParams.set('tab', ADMIN_EMAIL_MARKETING_TAB_SLUG);
  url.searchParams.set(EMAIL_MARKETING_SEARCH_KEYS.campaign, campaignId);
  return url.toString();
};

/**
 * Saves an authored newsletter issue as a template and a draft campaign, keyed by `issue.id`: posting the
 * same id again updates both. Sends nothing. The sender is always the caller, so the body has no sender
 * fields, and the audience comes back as a count only.
 */
const handler = adminApi({
  adminPermissions: { POST: EMAIL_CAMPAIGNS_MANAGE },
  requiredScopes: [ApiKeyScope.ADMIN, ApiKeyScope.EMAIL_CAMPAIGNS_WRITE],
}).post(async (req, res) => {
  const parsed = DraftBodySchema.safeParse(req.body);
  if (!parsed.success) {
    const issues = parsed.error.issues.map(i => ({ path: i.path.join('.'), message: i.message }));
    const first = issues[0];
    throw new BadRequestError(first.path ? `${first.path}: ${first.message}` : first.message, { issues });
  }
  // Read before saving, so a missing setting cannot fail the request after the draft is stored.
  const appUrl = requireEnv('APP_URL', process.env.APP_URL);

  const { segment } = parsed.data;
  const { template, job, templateCreated, jobCreated, audienceCount, warnings } = await saveNewsletterDraft({
    ...parsed.data,
    admin: { id: req.user.id, name: req.user.name, email: req.user.email },
  });

  await recordAdminActionFromRequest(req, {
    action: templateCreated ? 'email.template.created' : 'email.template.updated',
    target: { kind: 'settings', id: template.id, displayName: template.name },
    summary: `${templateCreated ? 'created' : 'updated'} email template ${template.name} from a newsletter issue`,
    details: { campaignId: job.id },
  });
  await recordAdminActionFromRequest(req, {
    action: jobCreated ? 'email.job.created' : 'email.job.updated',
    target: { kind: 'settings', id: job.id, displayName: job.name },
    summary: `${jobCreated ? 'created' : 'updated'} email job ${job.name} from a newsletter issue`,
    details: { templateId: template.id, segment, audienceCount },
  });

  return res.status(jobCreated ? 201 : 200).json({
    templateId: template.id,
    campaignId: job.id,
    status: job.status,
    audienceCount,
    adminUrl: campaignAdminUrl(appUrl, job.id),
    warnings,
  });
});

export const config = { api: { externalResolver: true, bodyParser: { sizeLimit: '512kb' } } };

export default handler;
