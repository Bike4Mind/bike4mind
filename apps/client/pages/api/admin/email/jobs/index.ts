import { emailJobRepository, emailTemplateRepository } from '@bike4mind/database';
import {
  ApiKeyScope,
  EMAIL_CAMPAIGNS_MANAGE,
  EMAIL_CAMPAIGNS_READ,
  EMAIL_JOB_ARCHIVED_FILTERS,
  EmailJobOverallStatus,
  EmailJobStatus,
  EmailRecipientFilterSchema,
  emailComputedVariablesSchema,
  emailJobVariablesSchema,
  findEmailVariableKeyConflicts,
  type IEmailJobDocument,
} from '@bike4mind/common';
import { adminApi } from '@server/middlewares/adminApi';
import { BadRequestError, ConflictError, NotFoundError } from '@bike4mind/server-utils/utils/errors';
import { isDuplicateKeyError } from '@bike4mind/server-utils/utils/isDuplicateKeyError';
import { z } from 'zod';
import { assertParseableDate } from '@server/utils/dateParam';
import { recordAdminActionFromRequest } from '@bike4mind/server-utils/utils/adminAudit';
import { jobResponseFor } from '@bike4mind/server-utils/email/campaignRedaction';
import { withNewsletterTemplateAttachment } from '@server/email/withNewsletterTemplateAttachment';

const DraftKeySchema = z.string().min(8).max(128).optional();

/** The job an earlier create from the same form made, or a conflict if another admin's form owns the key. */
const findJobForDraftKey = async (draftKey: string, userId: string): Promise<IEmailJobDocument | null> => {
  const existing = await emailJobRepository.findByDraftKey(draftKey);
  if (existing && existing.createdBy !== userId) {
    throw new ConflictError('This draft key belongs to another campaign.');
  }
  return existing;
};

const handler = adminApi({
  adminPermissions: { GET: EMAIL_CAMPAIGNS_READ, POST: EMAIL_CAMPAIGNS_MANAGE },
  requiredScopes: [ApiKeyScope.ADMIN, ApiKeyScope.EMAIL_CAMPAIGNS_WRITE],
})
  .get(async (req, res) => {
    const {
      page = '1',
      limit = '20',
      status,
      excludeTest,
      archived = 'hide',
      startDate,
      endDate,
    } = req.query as {
      page?: string;
      limit?: string;
      status?: EmailJobStatus;
      excludeTest?: string;
      archived?: string;
      startDate?: string;
      endDate?: string;
    };

    assertParseableDate('startDate', startDate);
    assertParseableDate('endDate', endDate);
    const archivedFilter = EMAIL_JOB_ARCHIVED_FILTERS.find(value => value === archived);
    if (!archivedFilter) {
      throw new BadRequestError(`archived must be one of: ${EMAIL_JOB_ARCHIVED_FILTERS.join(', ')}`);
    }

    const result = await emailJobRepository.listJobs({
      page: parseInt(page, 10),
      limit: parseInt(limit, 10),
      status,
      excludeTest: excludeTest === 'true',
      archived: archivedFilter,
      startDate: startDate ? new Date(startDate) : undefined,
      endDate: endDate ? new Date(endDate) : undefined,
    });

    return res.json({ ...result, data: result.data.map(job => jobResponseFor(req, job)) });
  })
  .post(async (req, res) => {
    const { name, templateId, subject, isTestMode, testEmailAddresses } = req.body;

    const variablesResult = emailJobVariablesSchema.optional().safeParse(req.body.variables);
    const computedResult = emailComputedVariablesSchema.optional().safeParse(req.body.computedVariables);
    if (!variablesResult.success || !computedResult.success) {
      throw new BadRequestError('Invalid variables or computedVariables');
    }
    const variables = variablesResult.data ?? {};
    const computedVariables = computedResult.data ?? [];
    const conflicts = findEmailVariableKeyConflicts(variables, computedVariables);
    if (conflicts.length > 0) {
      throw new BadRequestError(`Variable set both as a value and as a computed rule: ${conflicts.join(', ')}`);
    }

    const recipientFilterResult = EmailRecipientFilterSchema.optional().safeParse(req.body.recipientFilter);
    if (!recipientFilterResult.success) {
      throw new BadRequestError(`Invalid recipientFilter: ${recipientFilterResult.error.message}`);
    }
    const recipientFilter = recipientFilterResult.data;

    if (!name || !templateId) {
      throw new BadRequestError('Name and templateId are required');
    }

    const draftKeyResult = DraftKeySchema.safeParse(req.body.draftKey);
    if (!draftKeyResult.success) {
      throw new BadRequestError('draftKey must be a string of 8 to 128 characters');
    }
    const draftKey = draftKeyResult.data;

    // A form sends the same draftKey on every create, so a retried or double-clicked Save & Send gets the
    // job the first request made instead of a second campaign. The unique index settles a concurrent pair.
    const createOrReplay = async (): Promise<{ job: IEmailJobDocument; isNew: boolean }> => {
      const earlier = draftKey ? await findJobForDraftKey(draftKey, req.user.id) : null;
      if (earlier) return { job: earlier, isNew: false };

      const template = await emailTemplateRepository.findById(templateId);
      if (!template) {
        throw new NotFoundError('Template not found');
      }

      try {
        const job = await withNewsletterTemplateAttachment(template, () =>
          emailJobRepository.create({
            name,
            templateId,
            subject,
            variables,
            computedVariables,
            category: template.category,
            status: EmailJobStatus.DRAFT,
            overallStatus: EmailJobOverallStatus.DRAFT,
            recipientFilter,
            recipientCount: 0,
            isTestMode: isTestMode || false,
            testEmailAddresses: testEmailAddresses || [],
            sentCount: 0,
            failedCount: 0,
            cancelledCount: 0,
            openedCount: 0,
            clickedCount: 0,
            totalEmailsSent: 0,
            createdBy: req.user.id,
            ...(draftKey && { draftKey }),
          })
        );
        return { job, isNew: true };
      } catch (error) {
        if (!draftKey || !isDuplicateKeyError(error)) throw error;
        const winner = await findJobForDraftKey(draftKey, req.user.id);
        if (!winner) throw error;
        return { job: winner, isNew: false };
      }
    };

    const { job, isNew } = await createOrReplay();
    if (isNew) {
      await recordAdminActionFromRequest(req, {
        action: 'email.job.created',
        target: { kind: 'settings', id: job.id, displayName: job.name },
        summary: `created email job ${job.name}`,
        details: { templateId, isTestMode: Boolean(job.isTestMode) },
      });
    }

    // A replayed draftKey answers 200 with the job the first create made.
    return res.status(isNew ? 201 : 200).json(jobResponseFor(req, job));
  });

export const config = {
  api: {
    externalResolver: true,
  },
};

export default handler;
