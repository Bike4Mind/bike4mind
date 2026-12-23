import type { NewsletterIssue, NewsletterProblem } from '@bike4mind/common';
import { CAMPAIGN_FROM_NAME_MAX_LENGTH, parseMailSender, type CampaignSenderFields } from '../../utils/mailer/sender';
import { plainField } from './markdown';

/** The signed-in admin a newsletter goes out as. */
export interface NewsletterAuthor {
  name?: string | null;
  email?: string | null;
}

export interface AuthoredNewsletter<T extends NewsletterIssue> {
  /** The issue, signed off with the author's name when it named nobody. */
  issue: T;
  sender: Pick<CampaignSenderFields, 'fromName' | 'replyTo'>;
  problems: NewsletterProblem[];
}

// The characters campaignSenderProblem refuses in a from name.
const FROM_NAME_FORBIDDEN = /[<>@\r\n]/;

const usableFromName = (name: string) =>
  name !== '' && name.length <= CAMPAIGN_FROM_NAME_MAX_LENGTH && !FROM_NAME_FORBIDDEN.test(name);

const comparable = (name: string) => plainField(name).normalize('NFC').trim().replace(/\s+/g, ' ').toLowerCase();

/**
 * Makes the sender and the sign-off name the same person. The sender comes only from the author's account;
 * whatever it cannot supply falls back to the global sender with a warning. An issue already signed by
 * someone else is an error, since it would arrive from one name and close with another.
 */
export function authorNewsletter<T extends NewsletterIssue>(
  issue: T,
  author: NewsletterAuthor,
  appName: string | undefined
): AuthoredNewsletter<T> {
  const problems: NewsletterProblem[] = [];
  const name = author.name?.trim() ?? '';
  const app = appName?.trim() ?? '';
  const email = author.email?.trim() ?? '';
  const signedBy = issue.signoff?.name?.trim() ?? '';

  const fromName = app ? `${name} at ${app}` : name;
  const nameUsable = name !== '' && usableFromName(fromName);
  if (!nameUsable)
    problems.push({
      severity: 'warning',
      code: 'sender_name_unavailable',
      message: 'Your account name cannot be used as a sender name, so the global sender name is used',
      where: 'sender',
    });

  const replyToUsable = email !== '' && parseMailSender(email) === email;
  if (!replyToUsable)
    problems.push({
      severity: 'warning',
      code: 'reply_to_unavailable',
      message: 'Your account has no usable email address, so replies go to the global sender',
      where: 'sender',
    });

  if (signedBy && (!name || comparable(signedBy) !== comparable(name)))
    problems.push({
      severity: 'error',
      code: 'signoff_mismatch',
      message: name
        ? `The issue is signed by "${signedBy}" but would be sent by "${name}"; sign it with your own name or leave the name out`
        : 'Your account has no name. Leave the sign-off name out or add a name to your account first.',
      where: 'signoff.name',
    });

  return {
    issue: !signedBy && nameUsable ? { ...issue, signoff: { ...issue.signoff, name } } : issue,
    sender: { ...(nameUsable && { fromName }), ...(replyToUsable && { replyTo: email }) },
    problems,
  };
}
