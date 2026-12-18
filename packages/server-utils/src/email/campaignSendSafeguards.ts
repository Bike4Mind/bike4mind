import * as z from 'zod';
import {
  type EmailCategory,
  type EmailRecipientFilter,
  isInternalOnlyAudience,
  TYPED_CONFIRM_RECIPIENT_THRESHOLD,
} from '@bike4mind/common';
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
 * schedule; the scheduler cron runs assertScheduledCampaignSendAllowed instead):
 * - a campaign that has delivered to real recipients is never sent again (clone it instead);
 * - a send must reach someone;
 * - a send to anyone outside the staff domains that reaches TYPED_CONFIRM_RECIPIENT_THRESHOLD or more
 *   recipients needs `confirmRecipientCount` equal to the freshly resolved recipient count, so an admin
 *   cannot email the whole user base by a stray click.
 * Test sends go only to the typed test addresses, so they skip the resend and count checks.
 * campaignSendGate.repo.test.ts fails the build when an emailJobQueue producer calls neither check.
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

  const audience = await resolveSendableAudience({ ...input, staffDomains });
  if (
    !audience.internalOnly &&
    audience.recipientCount >= TYPED_CONFIRM_RECIPIENT_THRESHOLD &&
    input.confirmRecipientCount !== audience.recipientCount
  ) {
    throw new BadRequestError(
      `This audience has ${audience.recipientCount} recipients. Type that number to confirm the send.`
    );
  }

  return audience;
}

/**
 * The fire-time check for a scheduled campaign. The schedule route confirmed the count and stored it
 * as `confirmedRecipientCount` (null for an internal-only or test-mode job), and the edit route refuses
 * audience and test-mode changes while the job is scheduled, so what fires is what was confirmed. The
 * count itself may have drifted since (sign-ups, unsubscribes), so it is not compared again; an
 * audience that is no longer internal-only without a confirmed count is refused.
 * A test-mode job is checked as a manual test send: it must have test addresses, because the
 * orchestrator sends a test-mode message without them to the real audience.
 */
export async function assertScheduledCampaignSendAllowed(job: {
  id: string;
  category: EmailCategory | string;
  recipientFilter?: EmailRecipientFilter | null;
  confirmedRecipientCount?: number | null;
  isTestMode?: boolean;
  testEmailAddresses?: readonly string[];
}): Promise<CampaignSendCheck> {
  if (job.isTestMode) {
    if (!job.testEmailAddresses?.length) {
      throw new BadRequestError('Test mode requires at least one test recipient email address.');
    }
    return assertCampaignSendAllowed({
      jobId: job.id,
      category: job.category,
      filter: job.recipientFilter,
      testMode: true,
      confirmRecipientCount: undefined,
    });
  }

  const audience = await resolveSendableAudience({
    jobId: job.id,
    category: job.category,
    filter: job.recipientFilter,
    staffDomains: configuredInternalStaffDomains(),
  });
  const confirmedCount = job.confirmedRecipientCount;
  if (!audience.internalOnly && typeof confirmedCount !== 'number') {
    throw new BadRequestError(
      'This audience reaches people outside the staff domains, but no recipient count was confirmed when it was scheduled.'
    );
  }
  if (
    typeof confirmedCount === 'number' &&
    audience.recipientCount >= TYPED_CONFIRM_RECIPIENT_THRESHOLD &&
    confirmedCount < TYPED_CONFIRM_RECIPIENT_THRESHOLD
  ) {
    throw new BadRequestError(
      `This audience has grown to ${audience.recipientCount} recipients since it was scheduled. Reschedule it and type the count to confirm.`
    );
  }
  return audience;
}

async function resolveSendableAudience(input: {
  jobId: string;
  category: EmailCategory | string;
  filter: EmailRecipientFilter | undefined | null;
  userIds?: readonly string[];
  staffDomains: string[];
}): Promise<{ recipientCount: number; internalOnly: boolean }> {
  if (await emailSendAttemptRepository.hasDeliveredToRealRecipients(input.jobId)) {
    throw new ConflictError('This campaign has already been sent. Clone it to send it again.');
  }

  const recipients = await resolveEligibleRecipients({
    filter: input.filter,
    userIds: input.userIds,
    category: input.category,
    staffDomains: input.staffDomains,
  });
  if (recipients.length === 0) {
    throw new BadRequestError('This audience has no eligible recipients.');
  }

  const audience = input.userIds?.length ? { userIds: [...input.userIds] } : input.filter;
  const internalOnly = isInternalOnlyAudience(
    audience,
    input.staffDomains,
    recipients.map(recipient => recipient.email)
  );
  return { recipientCount: recipients.length, internalOnly };
}
