import { emailJobRepository, emailSendAttemptRepository } from '@bike4mind/database';
import {
  configuredInternalStaffDomains,
  filterUnsubscribed,
  resolveRecipientsFromFilter,
} from '@bike4mind/server-utils/email/emailRecipients';
import { campaignSenderOf } from '@bike4mind/server-utils/email/campaignSendSafeguards';
import { maskExternalAddress } from '@bike4mind/server-utils/email/campaignRedaction';
import { adminApi } from '@server/middlewares/adminApi';
import { ForbiddenError, NotFoundError } from '@bike4mind/server-utils/utils/errors';
import { ApiKeyScope, EMAIL_CAMPAIGNS_READ } from '@bike4mind/common';

interface RecipientWithStatus {
  id: string;
  email: string;
  name?: string;
  type: 'user' | 'subscriber' | 'direct';
  lastSentAt?: Date;
  sendCount: number;
}

function maskRecipient(recipient: RecipientWithStatus, staffDomains: readonly string[]): RecipientWithStatus {
  const email = maskExternalAddress(recipient.email, staffDomains);
  if (email === recipient.email) return recipient;
  const { name: _name, ...rest } = recipient;
  return { ...rest, email, id: recipient.type === 'direct' ? email : recipient.id };
}

/**
 * GET /api/admin/email/jobs/:id/recipients
 *
 * Get list of recipients for a job based on its recipientFilter.
 * Includes send status for each recipient. An agent sees external recipients masked and cannot search.
 */
const handler = adminApi({
  adminPermissions: { GET: EMAIL_CAMPAIGNS_READ },
  requiredScopes: [ApiKeyScope.ADMIN],
}).get(async (req, res) => {
  const { id } = req.query as { id: string };
  const { page = '1', limit = '50', search } = req.query as { page?: string; limit?: string; search?: string };

  const pageNum = parseInt(page, 10) || 1;
  const limitNum = Math.min(parseInt(limit, 10) || 50, 100); // Max 100 per page

  const forAgent = campaignSenderOf(req).actor !== 'session';
  if (forAgent && search) {
    throw new ForbiddenError('An agent cannot search a campaign by recipient address.');
  }

  const job = await emailJobRepository.findById(id);
  if (!job) {
    throw new NotFoundError('Job not found');
  }

  const recipientFilter = job.recipientFilter;
  if (!recipientFilter) {
    return res.json({
      recipients: [],
      meta: {
        currentPage: 1,
        totalPages: 0,
        total: 0,
      },
    });
  }

  // The resolver the orchestrator sends with, so this list matches what a send reaches.
  const staffDomains = configuredInternalStaffDomains();
  const resolved = await resolveRecipientsFromFilter(recipientFilter, { staffDomains });
  const recipients: RecipientWithStatus[] = resolved.map(recipient => ({
    // Direct addresses have no stable id, so the address stands in for one.
    id: recipient.type === 'direct' ? recipient.email : recipient.id,
    email: recipient.email,
    name: recipient.name,
    type: recipient.type,
    sendCount: 0,
  }));
  const eligibleEmails = new Set((await filterUnsubscribed(resolved, job.category)).map(eligible => eligible.email));
  const eligibleRecipients = recipients.filter(recipient => eligibleEmails.has(recipient.email));

  // Apply search filter if provided
  let filteredRecipients = eligibleRecipients;
  if (search) {
    const searchLower = search.toLowerCase();
    filteredRecipients = eligibleRecipients.filter(
      r => r.email.toLowerCase().includes(searchLower) || r.name?.toLowerCase().includes(searchLower)
    );
  }

  // Get send status for paginated results
  const skip = (pageNum - 1) * limitNum;
  const paginatedRecipients = filteredRecipients.slice(skip, skip + limitNum);

  // Fetch send attempts for these recipients to get send status
  const recipientIds = paginatedRecipients.map(r => r.id);

  // Get send counts and last sent dates for these recipients
  const sendStatusMap = await emailSendAttemptRepository.getRecipientSendStatus(id, recipientIds);

  // Merge send status into recipients
  const recipientsWithStatus = paginatedRecipients.map(r => {
    const status = sendStatusMap.get(r.id);
    return {
      ...(forAgent ? maskRecipient(r, staffDomains) : r),
      sendCount: status?.sendCount || 0,
      lastSentAt: status?.lastSentAt,
    };
  });

  return res.json({
    recipients: recipientsWithStatus,
    meta: {
      currentPage: pageNum,
      totalPages: Math.ceil(filteredRecipients.length / limitNum),
      total: filteredRecipients.length,
      totalEligible: eligibleRecipients.length,
      totalAll: recipients.length,
    },
  });
});

export const config = {
  api: {
    externalResolver: true,
  },
};

export default handler;
