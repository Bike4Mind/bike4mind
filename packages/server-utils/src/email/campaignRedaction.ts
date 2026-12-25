import { isInternalStaffEmail } from '@bike4mind/common';
import { escapeRegex } from '@bike4mind/utils/escapeRegex';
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
  renderedSubject?: string;
  clickedLinks?: string[];
  errorMessage?: string;
  trackingToken?: string;
};

/** Masks the address's local part wherever `text` has it, with or without the domain. */
function maskAddressIn(text: string, email: string): string {
  const localPart = email.slice(0, email.lastIndexOf('@'));
  if (!localPart) return text;
  return text.replace(new RegExp(`(?<!\\w)${escapeRegex(localPart)}(?!\\w)`, 'gi'), () => `${localPart[0]}***`);
}

/**
 * Masks the recipient and drops the per-recipient secrets: the tracking token (it acts on the recipient's
 * behalf) and the rendered body (it carries their name and unsubscribe link). For a recipient outside the staff
 * domains it also drops the personalised subject and clicked links, and masks the address in the error text.
 */
export function redactAttemptForAgent<T extends AttemptAddressFields>(
  attempt: T,
  staffDomains: readonly string[]
): Omit<T, 'renderedHtml' | 'trackingToken'> {
  const { renderedHtml: _renderedHtml, trackingToken: _trackingToken, ...rest } = attempt;
  const redacted = {
    ...rest,
    recipientEmail: maskExternalAddress(attempt.recipientEmail, staffDomains),
    ...(attempt.originalRecipient && {
      originalRecipient: maskExternalAddress(attempt.originalRecipient, staffDomains),
    }),
  };

  const external = [attempt.recipientEmail, attempt.originalRecipient].filter(
    (email): email is string => !!email && !isInternalStaffEmail(email, staffDomains)
  );
  if (external.length === 0) return redacted;
  delete redacted.renderedSubject;
  delete redacted.clickedLinks;
  if (attempt.errorMessage) redacted.errorMessage = external.reduce(maskAddressIn, attempt.errorMessage);
  return redacted;
}
