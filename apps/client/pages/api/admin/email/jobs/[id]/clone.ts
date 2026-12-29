import { emailJobRepository, emailTemplateRepository } from '@bike4mind/database';
import { ApiKeyScope, EMAIL_CAMPAIGNS_MANAGE, EmailJobOverallStatus, EmailJobStatus } from '@bike4mind/common';
import { jobResponseFor } from '@bike4mind/server-utils/email/campaignRedaction';
import { adminApi } from '@server/middlewares/adminApi';
import { NotFoundError } from '@bike4mind/server-utils/utils/errors';
import { recordAdminActionFromRequest } from '@bike4mind/server-utils/utils/adminAudit';
import { withNewsletterTemplateAttachment } from '@server/email/withNewsletterTemplateAttachment';

/**
 * Clone an existing email job to create a new draft
 * This allows reusing completed/cancelled campaigns
 */
const handler = adminApi({
  adminPermissions: { POST: EMAIL_CAMPAIGNS_MANAGE },
  requiredScopes: [ApiKeyScope.ADMIN, ApiKeyScope.EMAIL_CAMPAIGNS_WRITE],
}).post(async (req, res) => {
  const { id } = req.query as { id: string };

  const existing = await emailJobRepository.findById(id);
  if (!existing) {
    throw new NotFoundError('Job not found');
  }

  const template = await emailTemplateRepository.findById(existing.templateId);
  const issue = await emailJobRepository.findNewsletterIssue(id);
  const cloned = await withNewsletterTemplateAttachment(template, () =>
    emailJobRepository.create({
      name: `${existing.name} (Copy)`,
      templateId: existing.templateId,
      subject: existing.subject,
      variables: existing.variables,
      computedVariables: existing.computedVariables ?? [],
      category: existing.category,
      status: EmailJobStatus.DRAFT,
      overallStatus: EmailJobOverallStatus.DRAFT,
      recipientFilter: existing.recipientFilter,
      recipientCount: 0,
      isTestMode: existing.isTestMode || false,
      testEmailAddresses: existing.testEmailAddresses || [],
      sentCount: 0,
      failedCount: 0,
      cancelledCount: 0,
      openedCount: 0,
      clickedCount: 0,
      totalEmailsSent: 0,
      // Without the issue id or coverage: the id belongs to one campaign, and history lists the issue once.
      ...(issue && { newsletter: { issue } }),
      createdBy: req.user.id,
    })
  );

  await recordAdminActionFromRequest(req, {
    action: 'email.job.cloned',
    target: { kind: 'settings', id: cloned.id, displayName: cloned.name },
    summary: `cloned email job ${existing.name}`,
    details: { sourceJobId: id },
  });

  return res.status(201).json(jobResponseFor(req, cloned));
});

export const config = {
  api: {
    externalResolver: true,
  },
};

export default handler;
