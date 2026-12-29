import addressparser from 'nodemailer/lib/addressparser';
import { MAIL_FROM_SETTING_MAX_LENGTH, emailDomainOf, isDomainInDomains, partitionDomainList } from '@bike4mind/common';
import { adminSettingsRepository } from '@bike4mind/database';
import { Logger } from '@bike4mind/observability';
import { DELETED_USER_EMAIL } from '../../dataSubject/deletedUserEmail';
import { Config } from '../config';
import {
  getMailConfigStatus,
  isUnsetMailValue,
  statusTransportKind,
  type EmailConfigStatus,
  type MailSenderSource,
} from './configStatus';
import type { MailTransportKind } from './transport';

export interface MailSender {
  from: string;
  source: MailSenderSource;
}

const ADDRESS = /^[^\s@<>]+@[^\s@<>]+$/;

/** The address of `value` when it is exactly one mailbox, with or without a display name. */
export function parseMailSender(value: string): string | undefined {
  if (value.length > MAIL_FROM_SETTING_MAX_LENGTH || /[\r\n]/.test(value)) return undefined;
  const entries = addressparser(value);
  if (entries.length !== 1) return undefined;
  const [entry] = entries;
  if ('group' in entry || !ADDRESS.test(entry.address) || entry.name.includes('@')) return undefined;
  return entry.address;
}

const domainOf = (address: string) => address.slice(address.lastIndexOf('@') + 1).toLowerCase();

/**
 * Why `value` cannot be saved as the mailFrom setting, or undefined when it can; blank clears it.
 * The web function does not know the stage's SES identity, so SES holds the address to the MAIL_FROM secret's domain.
 */
export function mailSenderSettingProblem(
  value: string,
  { transport, secretFrom }: { transport: MailTransportKind; secretFrom: string | undefined }
): string | undefined {
  if (value.trim() === '') return undefined;
  if (/[\r\n]/.test(value)) return 'The sender must be on one line.';
  if (value.length > MAIL_FROM_SETTING_MAX_LENGTH) {
    return `The sender must be at most ${MAIL_FROM_SETTING_MAX_LENGTH} characters.`;
  }
  const address = parseMailSender(value);
  if (!address) {
    return 'Enter one sender, such as noreply@example.com or Example <noreply@example.com>.';
  }
  const secretAddress = transport === 'ses' && !isUnsetMailValue(secretFrom) ? parseMailSender(secretFrom!) : undefined;
  if (secretAddress && domainOf(address) !== domainOf(secretAddress)) {
    return `On Amazon SES the sender must use the domain of the MAIL_FROM secret (${domainOf(secretAddress)}).`;
  }
  return undefined;
}

/** The sender for the next email: the mailFrom admin setting when it holds a valid mailbox, else the MAIL_FROM secret. */
export async function resolveMailSender(): Promise<MailSender> {
  let setting = '';
  try {
    const row = await adminSettingsRepository.findOne({ settingName: 'mailFrom' });
    if (typeof row?.settingValue === 'string') setting = row.settingValue.trim();
  } catch (error) {
    Logger.warn(
      `Could not read the mailFrom admin setting, sending from the MAIL_FROM secret: ${error instanceof Error ? error.message : String(error)}`
    );
  }
  if (setting) {
    if (parseMailSender(setting)) return { from: setting, source: 'setting' };
    Logger.warn('The mailFrom admin setting is not a single valid sender; sending from the MAIL_FROM secret instead.');
  }
  const secretFrom = Config.MAIL_FROM;
  return { from: isUnsetMailValue(secretFrom) ? '' : secretFrom, source: 'secret' };
}

/** getMailConfigStatus with the mailFrom admin setting counted as a sender. */
export async function loadMailConfigStatus(
  kind: MailTransportKind = statusTransportKind()
): Promise<EmailConfigStatus> {
  const { source } = await resolveMailSender();
  return getMailConfigStatus(kind, source === 'setting');
}

/** The sender a campaign template may set; every field is optional and falls back to the global sender. */
export interface CampaignSenderFields {
  fromName?: string;
  fromAddress?: string;
  replyTo?: string;
}

export const CAMPAIGN_FROM_NAME_MAX_LENGTH = 100;

/** `Name <address>` with the name quoted, or the bare address when there is no name. */
export function formatMailbox(name: string | undefined, address: string): string {
  const trimmed = name?.trim();
  if (!trimmed) return address;
  return `"${trimmed.replace(/[\\"]/g, match => `\\${match}`)}" <${address}>`;
}

/** The address part of a mailbox the caller already validated with parseMailSender. */
const addressOf = (mailbox: string) => parseMailSender(mailbox);

/** The domains a campaign may send from, as the admin settings stand now. */
export interface SendingPolicy {
  /** The global sender (resolveMailSender). */
  sendingFrom: string;
  /** The global sender's domain plus the campaignSenderDomains setting; matched exactly, not by subdomain. */
  allowedDomains: ReadonlySet<string>;
  /** The campaignBlockedSenderDomains setting; a domain also blocks its subdomains, and wins over allowedDomains. */
  blockedDomains: ReadonlySet<string>;
  /** The blocked list could not be read, so every domain counts as blocked. */
  blockedUnreadable?: boolean;
}

/** A policy from already-read values; invalid list entries are dropped. */
export function buildSendingPolicy(
  sendingFrom: string,
  { allowed, blocked, blockedUnreadable }: { allowed?: unknown; blocked?: unknown; blockedUnreadable?: boolean } = {}
): SendingPolicy {
  const globalAddress = addressOf(sendingFrom);
  const globalDomain = globalAddress ? emailDomainOf(globalAddress) : null;
  return {
    sendingFrom,
    allowedDomains: new Set([...(globalDomain ? [globalDomain] : []), ...partitionDomainList(allowed).valid]),
    blockedDomains: new Set(partitionDomainList(blocked).valid),
    ...(blockedUnreadable && { blockedUnreadable }),
  };
}

/** A setting's value, or `failed` when it cannot be read (logged). */
const readSetting = async (settingName: string): Promise<{ value?: unknown; failed?: true }> => {
  try {
    return { value: (await adminSettingsRepository.findOne({ settingName }))?.settingValue };
  } catch (error) {
    Logger.warn(`Could not read the ${settingName} setting: ${error instanceof Error ? error.message : String(error)}`);
    return { failed: true };
  }
};

/**
 * The sending policy as the admin settings stand now. Each list is read on its own: an unreadable allowed list
 * leaves only the global sender's domain, and an unreadable blocked list blocks every domain.
 */
export async function resolveSendingPolicy(): Promise<SendingPolicy> {
  const [{ from }, allowed, blocked] = await Promise.all([
    resolveMailSender(),
    readSetting('campaignSenderDomains'),
    readSetting('campaignBlockedSenderDomains'),
  ]);
  return buildSendingPolicy(from, {
    allowed: allowed.value,
    blocked: blocked.value,
    blockedUnreadable: blocked.failed,
  });
}

function blockedDomainProblem(domain: string, policy: SendingPolicy): string | undefined {
  if (policy.blockedUnreadable) return 'The blocked campaign sending domains could not be read; try again later.';
  if (isDomainInDomains(domain, policy.blockedDomains)) {
    return `Campaigns cannot send from ${domain}; it is a blocked sending domain.`;
  }
  return undefined;
}

/** Why a from address cannot be used under the policy, or undefined when it can. */
function sendingDomainProblem(address: string, policy: SendingPolicy): string | undefined {
  const domain = emailDomainOf(address) ?? '';
  // The header carries the raw address, so it must already be in the form the lists are matched in.
  if (domain !== domainOf(address)) return 'Enter the from address as one plain address.';
  const blocked = blockedDomainProblem(domain, policy);
  if (blocked) return blocked;
  if (policy.allowedDomains.has(domain)) return undefined;
  if (policy.allowedDomains.size === 0) {
    return 'The global sender is not configured, so a campaign cannot set its own address.';
  }
  return "The from address must use the global sender's domain or one of the Campaign Sending Domains.";
}

/**
 * Why a template's sender fields cannot be saved, or undefined when they can. The from-address must use an
 * allowed, unblocked domain of `policy`, so a campaign cannot claim a domain the stage does not send from;
 * the reply-to may be any single address, since replies do not speak for the sending domain.
 */
export function campaignSenderProblem(fields: CampaignSenderFields, policy: SendingPolicy): string | undefined {
  const fromName = fields.fromName?.trim() ?? '';
  const fromAddress = fields.fromAddress?.trim() ?? '';
  const replyTo = fields.replyTo?.trim() ?? '';
  if (fromName.length > CAMPAIGN_FROM_NAME_MAX_LENGTH) {
    return `The from name must be at most ${CAMPAIGN_FROM_NAME_MAX_LENGTH} characters.`;
  }
  if (/[\r\n<>@]/.test(fromName)) return 'The from name cannot contain line breaks, <, > or @.';
  if (fromAddress) {
    if (parseMailSender(fromAddress) !== fromAddress) return 'Enter the from address as one plain address.';
    const problem = sendingDomainProblem(fromAddress, policy);
    if (problem) return problem;
  } else if (fromName) {
    // A name alone is sent with the global address, so the template is held to that domain's block.
    const globalAddress = addressOf(policy.sendingFrom);
    const problem = globalAddress && blockedDomainProblem(emailDomainOf(globalAddress) ?? '', policy);
    if (problem) return problem;
  }
  if (replyTo && parseMailSender(replyTo) !== replyTo) return 'Enter the reply-to as one plain address.';
  return undefined;
}

/**
 * The From and Reply-To for a campaign email: the template's fields where they are set and valid, the global
 * sender otherwise. A name alone keeps the global address under the new name. Invalid fields (saved before a
 * domain was removed from the list, say) are ignored with a warning rather than failing the send.
 */
export function resolveCampaignSender(
  fields: CampaignSenderFields,
  policy: SendingPolicy
): { from?: string; replyTo?: string } {
  const fromName = fields.fromName?.trim() || undefined;
  const fromAddress = fields.fromAddress?.trim() || undefined;
  const storedReplyTo = fields.replyTo?.trim() || undefined;
  // An erased person's placeholder reaches nobody, so replies go to the global sender.
  const replyTo = storedReplyTo === DELETED_USER_EMAIL ? undefined : storedReplyTo;
  if (!fromName && !fromAddress && !replyTo) return {};
  const problem = campaignSenderProblem(fields, policy);
  if (problem) {
    Logger.warn(`Campaign sender ignored, sending from the global sender: ${problem}`);
    return {};
  }
  const address = fromAddress ?? addressOf(policy.sendingFrom);
  return {
    ...((fromName || fromAddress) && address && { from: formatMailbox(fromName, address) }),
    ...(replyTo && { replyTo }),
  };
}

/**
 * The From a send uses: `requested` when it is one mailbox on an allowed, unblocked domain of `policy`, the
 * global sender otherwise. The last check before the transport, so a queued event cannot send as another domain
 * whatever its producer did. Throws when it must fall back and there is no global sender, so nothing goes out
 * without a From.
 */
export function enforceSendingDomain(requested: string | undefined, policy: SendingPolicy): string {
  if (requested !== undefined) {
    const address = parseMailSender(requested);
    if (address && !sendingDomainProblem(address, policy)) return requested;
  }
  if (!policy.sendingFrom) throw new Error('No global sender is configured');
  if (requested !== undefined) {
    Logger.warn(
      'A requested From is not one mailbox on an allowed sending domain; sending from the global sender instead.'
    );
  }
  return policy.sendingFrom;
}

/** campaignSenderProblem against the settings as they stand now, for the template save routes. */
export async function campaignSenderSaveProblem(fields: CampaignSenderFields): Promise<string | undefined> {
  const policy =
    fields.fromAddress?.trim() || fields.fromName?.trim() ? await resolveSendingPolicy() : buildSendingPolicy('');
  return campaignSenderProblem(fields, policy);
}

/** The sender a campaign will use, for display; mirrors what resolveCampaignSender sends. */
export interface ResolvedCampaignSender {
  /** Empty when no global sender is configured. */
  from: string;
  replyTo?: string;
  source: 'template' | 'global';
  /** Set when the template has sender fields that the send would ignore. */
  ignoredReason?: string;
}

export function describeCampaignSender(fields: CampaignSenderFields, policy: SendingPolicy): ResolvedCampaignSender {
  const globalFrom = isUnsetMailValue(policy.sendingFrom) ? '' : policy.sendingFrom;
  const hasFields = [fields.fromName, fields.fromAddress, fields.replyTo].some(value => value?.trim());
  const ignoredReason = hasFields ? campaignSenderProblem(fields, policy) : undefined;
  if (ignoredReason) return { from: globalFrom, source: 'global', ignoredReason };
  const { from, replyTo } = resolveCampaignSender(fields, policy);
  return { from: from ?? globalFrom, ...(replyTo && { replyTo }), source: from ? 'template' : 'global' };
}
