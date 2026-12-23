import { isInternalStaffEmail } from '@bike4mind/common';
import { campaignSenderOf, maskEmailAddress } from './campaignSendSafeguards';
import { configuredInternalStaffDomains } from './emailRecipients';

/**
 * What an agent (any actor but `session`) sees of stored campaign data: addresses outside the staff domains masked, the
 * same rule `jobs/preview-recipients` applies to an audience preview. A person in the console sees it all.
 */
export function maskExternalAddress(email: string, staffDomains: readonly string[]): string {
  return isInternalStaffEmail(email, staffDomains) ? email : maskEmailAddress(email);
}

type JobAddressFields = {
  testEmailAddresses?: string[];
  recipientFilter?: { specificEmails?: string[] } | null;
};

export function redactJobAddresses<T extends JobAddressFields>(job: T, staffDomains: readonly string[]): T {
  const mask = (email: string) => maskExternalAddress(email, staffDomains);
  const specificEmails = job.recipientFilter?.specificEmails;
  return {
    ...job,
    ...(job.testEmailAddresses && { testEmailAddresses: job.testEmailAddresses.map(mask) }),
    ...(job.recipientFilter &&
      specificEmails && { recipientFilter: { ...job.recipientFilter, specificEmails: specificEmails.map(mask) } }),
  };
}

/** A stored job as the route returns it to this caller: masked for an agent, whole for a person. */
export function jobResponseFor<T extends JobAddressFields>(req: Parameters<typeof campaignSenderOf>[0], job: T): T {
  return campaignSenderOf(req).actor === 'session' ? job : redactJobAddresses(job, configuredInternalStaffDomains());
}

type AttemptAddressFields = {
  recipientEmail: string;
  originalRecipient?: string;
  renderedHtml?: string;
  trackingToken?: string;
};

/**
 * Masks the recipient and drops the per-recipient secrets: the tracking token (it acts on the recipient's
 * behalf) and the rendered body (it carries their name and unsubscribe link).
 */
export function redactAttemptForAgent<T extends AttemptAddressFields>(
  attempt: T,
  staffDomains: readonly string[]
): Omit<T, 'renderedHtml' | 'trackingToken'> {
  const { renderedHtml: _renderedHtml, trackingToken: _trackingToken, ...rest } = attempt;
  return {
    ...rest,
    recipientEmail: maskExternalAddress(attempt.recipientEmail, staffDomains),
    ...(attempt.originalRecipient && {
      originalRecipient: maskExternalAddress(attempt.originalRecipient, staffDomains),
    }),
  };
}
