import * as z from 'zod';
import { type EmailCategory, type EmailRecipientFilter, isInternalOnlyAudience } from '@bike4mind/common';
import { emailSendAttemptRepository } from '@bike4mind/database/models/infra/email/EmailSendAttemptModel';
import { BadRequestError, ConflictError } from '../utils/errors';
import {
  configuredInternalStaffDomains,
  InternalStaffDomainsNotConfiguredError,
  resolveEligibleRecipients,
} from './emailRecipients';

/** The count an admin typed to confirm a send to a non-internal audience. */
export const ConfirmRecipientCountSchema = z.number().int().nonnegative().optional();

export type CampaignSendCheck = {
  /** Recipients the send resolves to now; null for a test send, which goes to its test addresses. */
  recipientCount: number | null;
  internalOnly: boolean;
};

/**
 * The checks every path that enqueues a campaign onto emailJobQueue runs first (send, start,
 * schedule):
 * - a campaign that has delivered to real recipients is never sent again (clone it instead);
 * - a send must reach someone;
 * - a send to anyone outside the staff domains needs `confirmRecipientCount` equal to the freshly
 *   resolved recipient count, so an admin cannot email the whole user base by a stray click.
 * Test sends go only to the typed test addresses, so they skip the resend and count checks.
 */
export async function assertCampaignSendAllowed(input: {
  jobId: string;
  category: EmailCategory | string;
  filter: EmailRecipientFilter | undefined | null;
  userIds?: readonly string[];
  testMode: boolean;
  confirmRecipientCount: number | undefined;
}): Promise<CampaignSendCheck> {
  const staffDomains = configuredInternalStaffDomains();

  if (input.testMode) {
    if (input.filter?.segment && staffDomains.length === 0) throw new InternalStaffDomainsNotConfiguredError();
    return { recipientCount: null, internalOnly: false };
  }

  if (await emailSendAttemptRepository.hasDeliveredToRealRecipients(input.jobId)) {
    throw new ConflictError('This campaign has already been sent. Clone it to send it again.');
  }

  const recipients = await resolveEligibleRecipients({
    filter: input.filter,
    userIds: input.userIds,
    category: input.category,
    staffDomains,
  });
  if (recipients.length === 0) {
    throw new BadRequestError('This audience has no eligible recipients.');
  }

  const audience = input.userIds?.length ? { userIds: [...input.userIds] } : input.filter;
  const internalOnly = isInternalOnlyAudience(
    audience,
    staffDomains,
    recipients.map(recipient => recipient.email)
  );
  if (!internalOnly && input.confirmRecipientCount !== recipients.length) {
    throw new BadRequestError(
      `This audience has ${recipients.length} recipients. Type that number to confirm the send.`
    );
  }

  return { recipientCount: recipients.length, internalOnly };
}
