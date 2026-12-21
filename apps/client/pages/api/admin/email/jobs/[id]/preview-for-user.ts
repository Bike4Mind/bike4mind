import { emailJobRepository, emailTemplateRepository, userRepository, subscriberRepository } from '@bike4mind/database';
import { adminApi } from '@server/middlewares/adminApi';
import { BadRequestError, NotFoundError } from '@bike4mind/server-utils/utils/errors';
import { isValidObjectId } from '@bike4mind/server-utils/utils/objectId';
import { PREVIEW_TRACKING_TOKEN, renderCampaignForRecipient } from '@bike4mind/server-utils/email/renderCampaign';
import { ApiKeyScope, EMAIL_CAMPAIGNS_READ, requireEnv } from '@bike4mind/common';
import { gearLinkVariables } from '@bike4mind/server-utils/gearPromotions/campaignPools';

/**
 * GET /api/admin/email/jobs/:id/preview-for-user?userId=xxx&type=user|subscriber
 *
 * Renders the saved job for one user or subscriber through the same render the send worker uses,
 * with a placeholder tracking token in place of the per-send one.
 */
const handler = adminApi({
  adminPermissions: { GET: EMAIL_CAMPAIGNS_READ },
  requiredScopes: [ApiKeyScope.ADMIN],
}).get(async (req, res) => {
  const { id, userId, type = 'user' } = req.query as { id: string; userId?: string; type?: string };

  if (typeof userId !== 'string' || !isValidObjectId(userId)) {
    throw new BadRequestError('userId must be a valid id');
  }
  if (type !== 'user' && type !== 'subscriber') {
    throw new BadRequestError('type must be user or subscriber');
  }

  const job = await emailJobRepository.findById(id);
  if (!job) {
    throw new NotFoundError('Job not found');
  }

  const template = await emailTemplateRepository.findById(job.templateId);
  if (!template) {
    throw new NotFoundError('Template not found');
  }

  let recipient: { id: string; email: string; name?: string };
  if (type === 'subscriber') {
    const subscriber = await subscriberRepository.findById(userId);
    if (!subscriber) {
      throw new NotFoundError('Subscriber not found');
    }
    const name = [subscriber.firstName, subscriber.lastName].filter(Boolean).join(' ');
    recipient = { id: subscriber.id, email: subscriber.email, name: name || undefined };
  } else {
    const user = await userRepository.findById(userId);
    if (!user) {
      throw new NotFoundError('User not found');
    }
    recipient = { id: user.id, email: user.email || '', name: user.name };
  }

  const baseUrl = requireEnv('APP_URL', process.env.APP_URL);
  const rendered = await renderCampaignForRecipient({
    job,
    template,
    recipientId: recipient.id,
    recipientType: type,
    email: recipient.email,
    trackingToken: PREVIEW_TRACKING_TOKEN,
    baseUrl,
    // The campaign's bonus links, as the send path resolves them (apps/workers emailBatch.ts).
    gearLinks: await gearLinkVariables({ channel: 'email', id }, baseUrl),
  });

  return res.json({
    subject: rendered.subject,
    preheader: rendered.preheader,
    html: rendered.html,
    text: rendered.text,
    recipient: { ...recipient, type },
  });
});

export const config = {
  api: {
    externalResolver: true,
  },
};

export default handler;
