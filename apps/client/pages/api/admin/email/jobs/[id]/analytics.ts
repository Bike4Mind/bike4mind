import { emailJobRepository, emailSendAttemptRepository } from '@bike4mind/database';
import { ApiKeyScope, EMAIL_CAMPAIGNS_READ, EmailSendStatus } from '@bike4mind/common';
import { adminApi } from '@server/middlewares/adminApi';
import { ForbiddenError, NotFoundError } from '@bike4mind/server-utils/utils/errors';
import { assertParseableDate } from '@server/utils/dateParam';
import { campaignSenderOf } from '@bike4mind/server-utils/email/campaignSendSafeguards';
import { redactAttemptForAgent } from '@bike4mind/server-utils/email/campaignRedaction';
import { configuredInternalStaffDomains } from '@bike4mind/server-utils/email/emailRecipients';

const handler = adminApi({
  adminPermissions: { GET: EMAIL_CAMPAIGNS_READ },
  requiredScopes: [ApiKeyScope.ADMIN, ApiKeyScope.EMAIL_CAMPAIGNS_WRITE],
}).get(async (req, res) => {
  const {
    id,
    page = '1',
    limit = '50',
    status,
    search,
    excludeTest,
    startDate,
    endDate,
  } = req.query as {
    id: string;
    page?: string;
    limit?: string;
    status?: EmailSendStatus;
    search?: string;
    excludeTest?: string;
    startDate?: string;
    endDate?: string;
  };

  assertParseableDate('startDate', startDate);
  assertParseableDate('endDate', endDate);

  // An agent sees recipients masked (campaignRedaction), so it may not search by address either.
  const forAgent = campaignSenderOf(req).actor !== 'session';
  if (forAgent && search) {
    throw new ForbiddenError('An agent cannot search a campaign by recipient address.');
  }

  const job = await emailJobRepository.findById(id);
  if (!job) {
    throw new NotFoundError('Job not found');
  }

  const found = await emailSendAttemptRepository.findByJob(id, {
    page: parseInt(page, 10),
    limit: parseInt(limit, 10),
    status,
    search,
    excludeTest: excludeTest === 'true',
    startDate: startDate ? new Date(startDate) : undefined,
    endDate: endDate ? new Date(endDate) : undefined,
  });

  const staffDomains = forAgent ? configuredInternalStaffDomains() : [];
  const attempts = forAgent
    ? { ...found, data: found.data.map(attempt => redactAttemptForAgent(attempt, staffDomains)) }
    : found;

  const openRate = job.sentCount > 0 ? ((job.openedCount / job.sentCount) * 100).toFixed(2) : '0.00';
  const clickRate = job.sentCount > 0 ? ((job.clickedCount / job.sentCount) * 100).toFixed(2) : '0.00';
  const failureRate = job.recipientCount > 0 ? ((job.failedCount / job.recipientCount) * 100).toFixed(2) : '0.00';

  return res.json({
    job: {
      id: job.id,
      name: job.name,
      status: job.status,
      recipientCount: job.recipientCount,
      sentCount: job.sentCount,
      failedCount: job.failedCount,
      openedCount: job.openedCount,
      clickedCount: job.clickedCount,
      openRate: `${openRate}%`,
      clickRate: `${clickRate}%`,
      failureRate: `${failureRate}%`,
      startedAt: job.startedAt,
      completedAt: job.completedAt,
    },
    attempts,
  });
});

export const config = {
  api: {
    externalResolver: true,
  },
};

export default handler;
