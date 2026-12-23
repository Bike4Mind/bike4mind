import { emailTemplateRepository } from '@bike4mind/database';
import {
  ApiKeyScope,
  EMAIL_CAMPAIGNS_MANAGE,
  EMAIL_CAMPAIGNS_READ,
  EmailCategory,
  PREHEADER_MAX_LENGTH,
} from '@bike4mind/common';
import { adminApi } from '@server/middlewares/adminApi';
import { BadRequestError } from '@bike4mind/server-utils/utils/errors';
import { recordAdminActionFromRequest } from '@bike4mind/server-utils/utils/adminAudit';
import {
  campaignSenderSaveProblem,
  describeCampaignSender,
  resolveMailSender,
  resolveSendingPolicy,
} from '@bike4mind/server-utils/utils/mailer/sender';

const handler = adminApi({
  adminPermissions: { GET: EMAIL_CAMPAIGNS_READ, POST: EMAIL_CAMPAIGNS_MANAGE },
  requiredScopes: [ApiKeyScope.ADMIN, ApiKeyScope.EMAIL_CAMPAIGNS_WRITE],
})
  .get(async (req, res) => {
    const {
      page = '1',
      limit = '20',
      search,
      category,
    } = req.query as {
      page?: string;
      limit?: string;
      search?: string;
      category?: EmailCategory;
    };

    const result = await emailTemplateRepository.listTemplates({
      page: parseInt(page, 10),
      limit: parseInt(limit, 10),
      search,
      category,
    });

    // Self-host reads an unset MAIL_FROM as undefined, which resolveSendingPolicy cannot parse.
    if (result.data.length === 0 || (await resolveMailSender()).from === undefined) return res.json(result);

    const policy = await resolveSendingPolicy();
    return res.json({
      ...result,
      data: result.data.map(template => ({ ...template, resolvedSender: describeCampaignSender(template, policy) })),
    });
  })
  .post(async (req, res) => {
    const {
      name,
      slug,
      description,
      subject,
      htmlContent,
      textContent,
      preheader,
      category,
      variables = [],
      isActive = true,
      fromName,
      fromAddress,
      replyTo,
    } = req.body as {
      name: string;
      slug: string;
      description?: string;
      subject: string;
      htmlContent: string;
      textContent?: string;
      preheader?: string;
      category: EmailCategory;
      variables?: string[];
      isActive?: boolean;
      fromName?: string;
      fromAddress?: string;
      replyTo?: string;
    };

    if (!name || !slug || !subject || !htmlContent || !category) {
      throw new BadRequestError('Name, slug, subject, htmlContent, and category are required');
    }
    if (preheader !== undefined && (typeof preheader !== 'string' || preheader.trim().length > PREHEADER_MAX_LENGTH)) {
      throw new BadRequestError(`preheader must be a string of at most ${PREHEADER_MAX_LENGTH} characters`);
    }

    const sender = senderFields({ fromName, fromAddress, replyTo });
    const senderProblem = await campaignSenderSaveProblem(sender);
    if (senderProblem) throw new BadRequestError(senderProblem);

    // Check if slug already exists
    const existing = await emailTemplateRepository.findBySlug(slug);
    if (existing) {
      throw new BadRequestError('A template with this slug already exists');
    }

    const template = await emailTemplateRepository.create({
      name,
      slug,
      description,
      subject,
      htmlContent,
      textContent,
      preheader: preheader?.trim() || undefined,
      category,
      variables,
      isActive,
      ...sender,
      createdBy: req.user.id,
    });

    await recordAdminActionFromRequest(req, {
      action: 'email.template.created',
      target: { kind: 'settings', id: template.id, displayName: template.name },
      summary: `created email template ${template.name}`,
      details: { slug: template.slug, category: template.category, isActive: template.isActive },
    });

    return res.status(201).json(template);
  });

/** Trimmed sender fields, blanks dropped; a non-string is a 400. */
function senderFields(raw: Record<'fromName' | 'fromAddress' | 'replyTo', unknown>) {
  const fields: { fromName?: string; fromAddress?: string; replyTo?: string } = {};
  for (const [key, value] of Object.entries(raw) as [keyof typeof fields, unknown][]) {
    if (value === undefined || value === null) continue;
    if (typeof value !== 'string') throw new BadRequestError(`${key} must be a string`);
    if (value.trim()) fields[key] = value.trim();
  }
  return fields;
}

export const config = {
  api: {
    externalResolver: true,
  },
};

export default handler;
