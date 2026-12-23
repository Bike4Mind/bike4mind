import { emailJobRepository, emailTemplateRepository } from '@bike4mind/database';
import {
  ApiKeyScope,
  EMAIL_CAMPAIGNS_MANAGE,
  EMAIL_CAMPAIGNS_READ,
  EmailCategory,
  PREHEADER_MAX_LENGTH,
} from '@bike4mind/common';
import { adminApi } from '@server/middlewares/adminApi';
import { BadRequestError, NotFoundError } from '@bike4mind/server-utils/utils/errors';
import { z } from 'zod';
import { definedKeys, recordAdminActionFromRequest } from '@bike4mind/server-utils/utils/adminAudit';
import {
  campaignSenderSaveProblem,
  describeCampaignSender,
  resolveSendingPolicy,
} from '@bike4mind/server-utils/utils/mailer/sender';
import {
  assertMayChangeLiveCampaignContent,
  campaignSenderOf,
} from '@bike4mind/server-utils/email/campaignSendSafeguards';

// What a campaign sends: the worker reads these from the template at send time (emailBatch.ts).
const SENT_CONTENT_FIELDS = [
  'subject',
  'htmlContent',
  'textContent',
  'preheader',
  'category',
  'variables',
  'fromName',
  'fromAddress',
  'replyTo',
] as const;

// The spread below reaches `BaseRepository.update`, which builds a `$set` -- so these cast
// before validators run. `isActive` is Boolean-typed (throws `CastError kind='Boolean'` on 2,
// {} or []), `variables` is `[String]` (throws on an object element), and the six String paths
// throw on an array or object.
//
// `category` is validated against the enum rather than left as a plain string. The schema
// declares `enum: Object.values(EmailCategory)`, but `BaseModel.update` calls
// `findOneAndUpdate` without `runValidators`, and mongoose does not run validators on update
// queries by default -- so an out-of-enum value is not a 500, it is a 200 that writes a
// category nothing recognises. `admin/email/jobs/index.ts` then copies it onto every job, and
// the unsubscribe-suppression check in `jobs/[id]/recipients.ts` compares `job.category`
// against the recipient's `unsubscribedCategories`, which silently stops matching for it.
const updateBodySchema = z.object({
  name: z.string().optional(),
  slug: z.string().optional(),
  description: z.string().optional(),
  subject: z.string().optional(),
  htmlContent: z.string().optional(),
  textContent: z.string().optional(),
  preheader: z.string().trim().max(PREHEADER_MAX_LENGTH).optional(),
  category: z.enum(EmailCategory).optional(),
  variables: z.array(z.string()).optional(),
  isActive: z.boolean().optional(),
  // An empty string clears the field, so the campaign falls back to the global sender.
  fromName: z.string().trim().optional(),
  fromAddress: z.string().trim().optional(),
  replyTo: z.string().trim().optional(),
});

const handler = adminApi({
  adminPermissions: { GET: EMAIL_CAMPAIGNS_READ, PUT: EMAIL_CAMPAIGNS_MANAGE, DELETE: EMAIL_CAMPAIGNS_MANAGE },
  requiredScopes: [ApiKeyScope.ADMIN, ApiKeyScope.EMAIL_CAMPAIGNS_WRITE],
})
  .get(async (req, res) => {
    const { id } = req.query as { id: string };

    const template = await emailTemplateRepository.findById(id);
    if (!template) {
      throw new NotFoundError('Template not found');
    }

    return res.json({ ...template, resolvedSender: describeCampaignSender(template, await resolveSendingPolicy()) });
  })
  .put(async (req, res) => {
    const { id } = req.query as { id: string };

    const existing = await emailTemplateRepository.findById(id);
    if (!existing) {
      throw new NotFoundError('Template not found');
    }

    const parsedBody = updateBodySchema.safeParse(req.body);
    if (!parsedBody.success) {
      throw new BadRequestError('Invalid request body');
    }
    const {
      name,
      slug,
      description,
      subject,
      htmlContent,
      textContent,
      preheader,
      variables,
      isActive,
      category,
      fromName,
      fromAddress,
      replyTo,
    } = parsedBody.data;

    if (
      SENT_CONTENT_FIELDS.some(field => parsedBody.data[field] !== undefined) &&
      (await emailJobRepository.hasLiveJobForTemplate(id))
    ) {
      assertMayChangeLiveCampaignContent(campaignSenderOf(req));
    }

    // Checked as the template will stand after the update, so a partial update cannot slip past the domain rule.
    const senderProblem = await campaignSenderSaveProblem({
      fromName: fromName ?? existing.fromName,
      fromAddress: fromAddress ?? existing.fromAddress,
      replyTo: replyTo ?? existing.replyTo,
    });
    if (senderProblem) throw new BadRequestError(senderProblem);

    // If slug is being changed, check for conflicts
    if (slug && slug !== existing.slug) {
      const conflict = await emailTemplateRepository.findBySlug(slug);
      if (conflict) {
        throw new BadRequestError('A template with this slug already exists');
      }
    }

    const updated = await emailTemplateRepository.update({
      id,
      ...(name !== undefined && { name }),
      ...(slug !== undefined && { slug }),
      ...(description !== undefined && { description }),
      ...(subject !== undefined && { subject }),
      ...(htmlContent !== undefined && { htmlContent }),
      ...(textContent !== undefined && { textContent }),
      ...(preheader !== undefined && { preheader }),
      ...(category !== undefined && { category }),
      ...(variables !== undefined && { variables }),
      ...(isActive !== undefined && { isActive }),
      ...(fromName !== undefined && { fromName }),
      ...(fromAddress !== undefined && { fromAddress }),
      ...(replyTo !== undefined && { replyTo }),
    });

    await recordAdminActionFromRequest(req, {
      action: 'email.template.updated',
      target: { kind: 'settings', id, displayName: updated?.name ?? existing.name },
      summary: `updated email template ${updated?.name ?? existing.name}`,
      details: { updatedFields: definedKeys(parsedBody.data) },
    });

    return res.json(updated);
  })
  .delete(async (req, res) => {
    const { id } = req.query as { id: string };

    const existing = await emailTemplateRepository.findById(id);
    if (!existing) {
      throw new NotFoundError('Template not found');
    }

    if (await emailJobRepository.hasLiveJobForTemplate(id)) {
      assertMayChangeLiveCampaignContent(campaignSenderOf(req));
    }

    await emailTemplateRepository.delete(id);

    await recordAdminActionFromRequest(req, {
      action: 'email.template.deleted',
      target: { kind: 'settings', id, displayName: existing.name },
      summary: `deleted email template ${existing.name}`,
      details: { slug: existing.slug, category: existing.category },
    });

    return res.json({ success: true });
  });

export const config = {
  api: {
    externalResolver: true,
  },
};

export default handler;
