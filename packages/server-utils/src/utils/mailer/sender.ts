import addressparser from 'nodemailer/lib/addressparser';
import { MAIL_FROM_SETTING_MAX_LENGTH } from '@bike4mind/common';
import { adminSettingsRepository } from '@bike4mind/database';
import { Logger } from '@bike4mind/observability';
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
  return { from: Config.MAIL_FROM, source: 'secret' };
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

/**
 * Why a template's sender fields cannot be saved, or undefined when they can. The from-address must use the
 * domain of `sendingFrom` (the global sender, see resolveMailSender), so a campaign cannot claim another domain;
 * the reply-to may be any single address, since replies do not speak for the sending domain.
 */
export function campaignSenderProblem(fields: CampaignSenderFields, sendingFrom: string): string | undefined {
  const fromName = fields.fromName?.trim() ?? '';
  const fromAddress = fields.fromAddress?.trim() ?? '';
  const replyTo = fields.replyTo?.trim() ?? '';
  if (fromName.length > CAMPAIGN_FROM_NAME_MAX_LENGTH) {
    return `The from name must be at most ${CAMPAIGN_FROM_NAME_MAX_LENGTH} characters.`;
  }
  if (/[\r\n<>@]/.test(fromName)) return 'The from name cannot contain line breaks, <, > or @.';
  if (fromAddress) {
    if (parseMailSender(fromAddress) !== fromAddress) return 'Enter the from address as one plain address.';
    const sendingAddress = addressOf(sendingFrom);
    if (!sendingAddress) return 'The global sender is not configured, so a campaign cannot set its own address.';
    if (domainOf(fromAddress) !== domainOf(sendingAddress)) {
      return `The from address must use the sending domain (${domainOf(sendingAddress)}).`;
    }
  }
  if (replyTo && parseMailSender(replyTo) !== replyTo) return 'Enter the reply-to as one plain address.';
  return undefined;
}

/**
 * The From and Reply-To for a campaign email: the template's fields where they are set and valid, the global
 * sender otherwise. A name alone keeps the global address under the new name. Invalid fields (saved before a
 * domain change, say) are ignored with a warning rather than failing the send.
 */
export function resolveCampaignSender(
  fields: CampaignSenderFields,
  sendingFrom: string
): { from?: string; replyTo?: string } {
  const fromName = fields.fromName?.trim() || undefined;
  const fromAddress = fields.fromAddress?.trim() || undefined;
  const replyTo = fields.replyTo?.trim() || undefined;
  if (!fromName && !fromAddress && !replyTo) return {};
  const problem = campaignSenderProblem(fields, sendingFrom);
  if (problem) {
    Logger.warn(`Campaign sender ignored, sending from the global sender: ${problem}`);
    return {};
  }
  const address = fromAddress ?? addressOf(sendingFrom);
  return {
    ...((fromName || fromAddress) && address && { from: formatMailbox(fromName, address) }),
    ...(replyTo && { replyTo }),
  };
}

/**
 * The From a send uses: `requested` when it is one mailbox on the global sender's domain, `globalFrom` otherwise.
 * The last check before the transport, so a queued event cannot send as another domain whatever its producer did.
 */
export function enforceSendingDomain(requested: string | undefined, globalFrom: string): string {
  if (requested === undefined) return globalFrom;
  const address = parseMailSender(requested);
  const globalAddress = parseMailSender(globalFrom);
  if (address && globalAddress && domainOf(address) === domainOf(globalAddress)) return requested;
  Logger.warn('A requested From is not one mailbox on the sending domain; sending from the global sender instead.');
  return globalFrom;
}

/** campaignSenderProblem against the global sender as it stands now, for the template save routes. */
export async function campaignSenderSaveProblem(fields: CampaignSenderFields): Promise<string | undefined> {
  const sendingFrom = fields.fromAddress?.trim() ? (await resolveMailSender()).from : '';
  return campaignSenderProblem(fields, sendingFrom);
}
