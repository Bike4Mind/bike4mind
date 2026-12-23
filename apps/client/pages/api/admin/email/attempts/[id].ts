import { emailSendAttemptRepository } from '@bike4mind/database';
import { campaignSenderOf } from '@bike4mind/server-utils/email/campaignSendSafeguards';
import { redactAttemptForAgent } from '@bike4mind/server-utils/email/campaignRedaction';
import { configuredInternalStaffDomains } from '@bike4mind/server-utils/email/emailRecipients';
import { adminApi } from '@server/middlewares/adminApi';
import { NotFoundError } from '@bike4mind/server-utils/utils/errors';
import { ApiKeyScope, EMAIL_CAMPAIGNS_READ } from '@bike4mind/common';

const handler = adminApi({
  adminPermissions: { GET: EMAIL_CAMPAIGNS_READ },
  requiredScopes: [ApiKeyScope.ADMIN],
}).get(async (req, res) => {
  const { id } = req.query as { id: string };

  const attempt = await emailSendAttemptRepository.findById(id);
  if (!attempt) {
    throw new NotFoundError('Email attempt not found');
  }

  if (campaignSenderOf(req).actor === 'session') return res.json(attempt);
  return res.json(redactAttemptForAgent(attempt, configuredInternalStaffDomains()));
});

export const config = {
  api: {
    externalResolver: true,
  },
};

export default handler;
