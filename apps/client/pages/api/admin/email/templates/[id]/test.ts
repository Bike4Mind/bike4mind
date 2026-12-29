import { emailTemplateRepository } from '@bike4mind/database';
import { adminApi } from '@server/middlewares/adminApi';
import { BadRequestError, NotFoundError } from '@bike4mind/server-utils/utils/errors';
import { queuedMailer } from '@bike4mind/server-utils/utils/mailer/queuedMailer';
import { personalizeCampaignContent } from '@bike4mind/server-utils/email/renderCampaign';
import { resolveCampaignSender, resolveSendingPolicy } from '@bike4mind/server-utils/utils/mailer/sender';
import { ApiKeyScope, EMAIL_CAMPAIGNS_MANAGE } from '@bike4mind/common';
import { recordAdminActionFromRequest } from '@bike4mind/server-utils/utils/adminAudit';
import { assertTestAddressesAllowed, campaignSenderOf } from '@bike4mind/server-utils/email/campaignSendSafeguards';

const handler = adminApi({
  adminPermissions: { POST: EMAIL_CAMPAIGNS_MANAGE },
  auth: true,
  requiredScopes: [ApiKeyScope.ADMIN],
}).post(async (req, res) => {
  const { id } = req.query as { id: string };
  const { email } = req.body as { email: string };

  if (!email) {
    throw new BadRequestError('Email address is required');
  }

  // Validate email format
  const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
  if (!emailRegex.test(email)) {
    throw new BadRequestError('Invalid email address format');
  }

  // A key (even `admin:*`) sends a template test to staff addresses only, like every other key send.
  assertTestAddressesAllowed(campaignSenderOf(req), [email]);

  const template = await emailTemplateRepository.findById(id);
  if (!template) {
    throw new NotFoundError('Template not found');
  }

  const rendered = personalizeCampaignContent({
    template,
    variables: {
      userName: 'Test User',
      userFirstName: 'Test',
      userEmail: email,
      appName: process.env.APP_NAME || '',
      date: new Date().toLocaleDateString(),
    },
    unsubscribeUrl: '#unsubscribe-test',
    webVersionUrl: '#web-version-test',
  });

  // Add test indicator to subject
  const subject = `[TEST] ${rendered.subject}`;

  try {
    // The same From and Reply-To a campaign from this template sends with (emailBatch.ts).
    const policy = await resolveSendingPolicy();
    const sender = resolveCampaignSender(template, policy);
    if (!sender.from && !policy.sendingFrom) throw new Error('No global sender is configured');

    const result = await queuedMailer.sendEmail(email, {
      subject,
      html: rendered.html,
      text: rendered.text,
      ...sender,
    });

    if (result === false) {
      throw new Error('Email service returned failure');
    }
  } catch (error: any) {
    throw new BadRequestError(`Failed to send test email: ${error.message}`);
  }

  await recordAdminActionFromRequest(req, {
    action: 'email.template.test_sent',
    target: { kind: 'settings', id, displayName: template.name },
    summary: `sent test of email template ${template.name}`,
    details: { recipientCount: 1 },
  });

  return res.json({
    success: true,
    message: `Test email accepted for delivery to ${email}`,
    subject,
  });
});

export const config = {
  api: {
    externalResolver: true,
  },
};

export default handler;
