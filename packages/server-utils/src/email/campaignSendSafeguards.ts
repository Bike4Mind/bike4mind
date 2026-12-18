import * as z from 'zod';
import {
  type AdminIdentity,
  EMAIL_CAMPAIGNS_BROAD_SEND,
  type EmailCategory,
  type EmailRecipientFilter,
  isInternalOnlyAudience,
  isInternalStaffEmail,
  meetsAdminPermissionRequirement,
} from '@bike4mind/common';
import { emailSendAttemptRepository } from '@bike4mind/database/models/infra/email/EmailSendAttemptModel';
import { BadRequestError, ConflictError, ForbiddenError } from '../utils/errors';
import {
  configuredInternalStaffDomains,
  InternalStaffDomainsNotConfiguredError,
  resolveEligibleRecipients,
} from './emailRecipients';

/** The count an admin typed to confirm a send to a non-internal audience. */
export const ConfirmRecipientCountSchema = z.number().int().nonnegative().optional();

/**
 * Who asks for a send. Any request authenticated by an API key is `apiKey`, even from a browser; the MCP and chat
 * tools pass their own. Only a `session` user may send outside the staff domains.
 */
export type CampaignSendActor = 'session' | 'apiKey' | 'mcp' | 'chat';

/** `errorCode` of the 403 for a key, MCP or chat send that reaches anyone outside the staff domains. */
export const INTERNAL_ONLY_FOR_AGENTS = 'internal_only_for_agents';

export type CampaignSender = {
  actor: CampaignSendActor;
  /** Holds a permission to send to any audience (EMAIL_CAMPAIGNS_BROAD_SEND); only a session actor uses it. */
  mayBroadSend: boolean;
};

/** The sender a send route acts for. */
export function campaignSenderOf(req: { apiKeyInfo?: unknown; user?: AdminIdentity | null }): CampaignSender {
  return {
    actor: req.apiKeyInfo ? 'apiKey' : 'session',
    mayBroadSend: meetsAdminPermissionRequirement(req.user, EMAIL_CAMPAIGNS_BROAD_SEND),
  };
}

function assertMaySendBroadly(sender: CampaignSender, testMode: boolean): void {
  if (sender.actor !== 'session') {
    throw new ForbiddenError(
      'An API key, MCP or chat tool can only send to internal staff. A person sends to anyone else from the admin console.',
      { errorCode: INTERNAL_ONLY_FOR_AGENTS }
    );
  }
  // Test sends are part of drafting (email:manage); only a real send outside the staff domains needs email:send.
  if (!testMode && !sender.mayBroadSend) {
    throw new ForbiddenError('Sending to people outside the staff domains needs the email:send permission.', {
      required_any_of: [...EMAIL_CAMPAIGNS_BROAD_SEND],
    });
  }
}

/** `jane@example.com` -> `j***@example.com`: the audience preview an agent gets outside the staff domains. */
export function maskEmailAddress(email: string): string {
  const at = email.lastIndexOf('@');
  if (at <= 0) return '***';
  return `${email[0]}***${email.slice(at)}`;
}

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
 * - a send to anyone outside the staff domains needs `confirmRecipientCount` equal to the freshly
 *   resolved recipient count, so an admin cannot email the whole user base by a stray click.
 * - a send that reaches anyone outside the staff domains needs a session sender (never a key, MCP or chat
 *   tool: 403 `internal_only_for_agents`) holding EMAIL_CAMPAIGNS_BROAD_SEND.
 * Test sends go only to the typed test addresses, so they skip the resend and count checks; they count as
 * internal-only when every test address is on a staff domain.
 * campaignSendGate.repo.test.ts fails the build when an emailJobQueue producer calls neither check.
 */
export async function assertCampaignSendAllowed(input: {
  jobId: string;
  category: EmailCategory | string;
  filter: EmailRecipientFilter | undefined | null;
  userIds?: readonly string[];
  testMode: boolean;
  /** The addresses a test send goes to; required to treat a test send as internal-only. */
  testRecipients?: readonly string[];
  confirmRecipientCount: number | undefined;
  sender: CampaignSender;
}): Promise<CampaignSendCheck> {
  const staffDomains = configuredInternalStaffDomains();

  if (input.testMode) {
    if (input.filter?.segment && staffDomains.length === 0) throw new InternalStaffDomainsNotConfiguredError();
    const testRecipients = input.testRecipients ?? [];
    const internalOnly =
      testRecipients.length > 0 && testRecipients.every(email => isInternalStaffEmail(email, staffDomains));
    if (!internalOnly) assertMaySendBroadly(input.sender, true);
    return { recipientCount: null, internalOnly };
  }

  const audience = await resolveSendableAudience({ ...input, staffDomains });
  if (!audience.internalOnly) assertMaySendBroadly(input.sender, false);
  if (!audience.internalOnly && input.confirmRecipientCount !== audience.recipientCount) {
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
  if (!audience.internalOnly && typeof job.confirmedRecipientCount !== 'number') {
    throw new BadRequestError(
      'This audience reaches people outside the staff domains, but no recipient count was confirmed when it was scheduled.'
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
