import type { IncomingHttpHeaders } from 'node:http';
import * as z from 'zod';
import {
  type AdminIdentity,
  EMAIL_CAMPAIGNS_BROAD_SEND,
  type EmailCategory,
  type EmailRecipientFilter,
  isInternalOnlyAudience,
  isInternalStaffEmail,
  meetsAdminPermissionRequirement,
  TYPED_CONFIRM_RECIPIENT_THRESHOLD,
} from '@bike4mind/common';
import { emailSendAttemptRepository } from '@bike4mind/database/models/infra/email/EmailSendAttemptModel';
import { emailTemplateRepository } from '@bike4mind/database/models/infra/email/EmailTemplateModel';
import { unresolvableCampaignBonusTokens } from '../gearPromotions/campaignPools';
import { isChatDispatch, isInProcessDispatch } from '../auth/dispatchMarker';
import { campaignContentTexts } from './campaignContent';
import { BadRequestError, ConflictError, ForbiddenError } from '../utils/errors';
import {
  configuredInternalStaffDomains,
  InternalStaffDomainsNotConfiguredError,
  resolveEligibleRecipients,
} from './emailRecipients';

/** The count an admin typed to confirm a send to a non-internal audience. */
export const ConfirmRecipientCountSchema = z.number().int().nonnegative().optional();

/**
 * Who asks for a send, as campaignSenderOf derives it. Every actor but `session` is an agent; only a `session` user
 * may send outside the staff domains.
 */
export type CampaignSendActor = 'session' | 'apiKey' | 'mcp' | 'chat' | 'desktop' | 'cli';

/** `errorCode` of the 403 for an agent send that reaches anyone outside the staff domains. */
export const INTERNAL_ONLY_FOR_AGENTS = 'internal_only_for_agents';

export type CampaignSender = {
  actor: CampaignSendActor;
  /** Holds a permission to send to any audience (EMAIL_CAMPAIGNS_BROAD_SEND); only a session actor uses it. */
  mayBroadSend: boolean;
};

type CampaignRequest = { apiKeyInfo?: unknown; user?: AdminIdentity | null; headers?: IncomingHttpHeaders };

/**
 * Whether User-Agent or X-B4M-Client names one of these first-party clients. Both are read, unlike resolveRequestClient, which
 * stops at the User-Agent. Client headers may only narrow what a request can do, never widen it.
 */
function namesClient(headers: IncomingHttpHeaders | undefined, ...clients: string[]): boolean {
  return [headers?.['user-agent'], headers?.['x-b4m-client']]
    .flat()
    .some(value => clients.some(client => value?.trim().toLowerCase().startsWith(`b4m-${client}/`)));
}

/** First match wins: a chat dispatch may also carry the MCP mark, and an MCP dispatch also carries `apiKeyInfo`. */
function campaignActorOf(req: CampaignRequest): CampaignSendActor {
  if (isChatDispatch(req)) return 'chat';
  if (isInProcessDispatch(req) || namesClient(req.headers, 'mcp')) return 'mcp';
  if (req.apiKeyInfo) return 'apiKey';
  // `host` is Desktop's headless host (apps/desktop/src/host/headless).
  if (namesClient(req.headers, 'desktop', 'host')) return 'desktop';
  return namesClient(req.headers, 'cli') ? 'cli' : 'session';
}

/** The sender a send route acts for. Pass the request itself: the dispatch marks are keyed by object identity. */
export function campaignSenderOf(req: CampaignRequest): CampaignSender {
  return {
    actor: campaignActorOf(req),
    mayBroadSend: meetsAdminPermissionRequirement(req.user, EMAIL_CAMPAIGNS_BROAD_SEND),
  };
}

function assertMaySendBroadly(sender: CampaignSender, testMode: boolean): void {
  if (sender.actor !== 'session') {
    throw new ForbiddenError(
      'An agent (API key, MCP, chat, Desktop or CLI) can only send to internal staff. A person sends to anyone else from the admin console.',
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

/** `errorCode` of the 403 for a content change to a campaign that is scheduled or sending. */
export const CAMPAIGN_CONTENT_LOCKED = 'campaign_content_locked';

/**
 * Once a campaign is scheduled or sending, the worker reads its template and variables at send time, so a
 * change then rewrites what was approved. Only a person who may send to anyone (EMAIL_CAMPAIGNS_BROAD_SEND)
 * changes it; an agent, or a person with only email:manage, cancels the schedule first.
 */
export function assertMayChangeLiveCampaignContent(sender: CampaignSender): void {
  if (sender.actor === 'session' && sender.mayBroadSend) return;
  throw new ForbiddenError(
    'This campaign is scheduled or sending, so its content is locked. Cancel it first, or have a person with email:send make the change.',
    { errorCode: CAMPAIGN_CONTENT_LOCKED, required_any_of: [...EMAIL_CAMPAIGNS_BROAD_SEND] }
  );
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
 * A test send to addresses alone, such as a template test: internal-only when every address is on a staff
 * domain. Anything else needs a session sender; an agent gets 403 `internal_only_for_agents`.
 */
export function assertTestAddressesAllowed(
  sender: CampaignSender,
  addresses: readonly string[]
): { internalOnly: boolean } {
  const staffDomains = configuredInternalStaffDomains();
  const internalOnly = addresses.length > 0 && addresses.every(email => isInternalStaffEmail(email, staffDomains));
  if (!internalOnly) assertMaySendBroadly(sender, true);
  return { internalOnly };
}

/**
 * The checks every path that enqueues a campaign onto emailJobQueue runs first (send, start,
 * schedule; the scheduler cron runs assertScheduledCampaignSendAllowed instead):
 * - a campaign that has delivered to real recipients is never sent again (clone it instead);
 * - a send must reach someone;
 * - a send to anyone outside the staff domains that reaches TYPED_CONFIRM_RECIPIENT_THRESHOLD or more
 *   recipients needs `confirmRecipientCount` equal to the freshly resolved recipient count, so an admin
 *   cannot email the whole user base by a stray click.
 * - a send that reaches anyone outside the staff domains needs a session sender (never an agent:
 *   403 `internal_only_for_agents`) holding EMAIL_CAMPAIGNS_BROAD_SEND.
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
    return { recipientCount: null, ...assertTestAddressesAllowed(input.sender, input.testRecipients ?? []) };
  }

  const audience = await resolveSendableAudience({ ...input, staffDomains });
  if (!audience.internalOnly) assertMaySendBroadly(input.sender, false);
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
 * Refuses a send whose content uses a `{{bonusEndsAt}}` / `{{bonusClaimBy}}` token (or a `:<key>` form)
 * that none of the campaign's bonuses fills, so a deadline never goes out as literal braces. Run by
 * send, start, schedule, test-send and the scheduler at fire time; a missing template is left to the
 * caller's own handling.
 */
export async function assertBonusTokensResolvable(job: {
  id: string;
  templateId: string;
  subject?: string | null;
  variables?: Map<string, string> | Record<string, string> | null;
}): Promise<void> {
  const template = await emailTemplateRepository.findById(job.templateId);
  if (!template) return;
  const tokens = await unresolvableCampaignBonusTokens(
    { channel: 'email', id: job.id },
    campaignContentTexts(job, template)
  );
  if (tokens.length > 0) {
    throw new BadRequestError(
      `The email uses ${tokens.join(', ')}, but no bonus on this campaign fills ${tokens.length === 1 ? 'it' : 'them'}. Add the bonus or remove the token.`,
      { field: 'template' }
    );
  }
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
      testRecipients: job.testEmailAddresses,
      confirmRecipientCount: undefined,
      // The schedule route checked the real sender; the edit route locks the test addresses until it fires.
      sender: { actor: 'session', mayBroadSend: true },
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
