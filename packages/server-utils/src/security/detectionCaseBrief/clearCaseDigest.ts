import {
  adminShadowDetectionsPath,
  confirmedStillActiveText,
  detectionUrgency,
  isPaidFastKeyDetection,
  isPartOfLargerCase,
  type AccountPaidByUserId,
  type DetectionCaseAccount,
  type DetectionCaseConclusion,
} from '@bike4mind/common';
import { isCaseToReview, type UnreviewedCase } from './unreviewedCaseBriefs';

/**
 * The daily Slack digest of clear detection cases (apps/workers/src/cron/detectionClearCaseDigest.ts):
 * one line per ungraded likely_abuse case (isCaseToReview), ranked by the rule the page's "Most urgent"
 * order uses for a detection (detectionUrgency), with its brief headline, its masked emails and a link to
 * the Detections page. Then counts only: the accounts still active in confirmed cases, the accounts on
 * unreviewed detections still being charged credits, and the rest, which includes detections that are only
 * part of a larger case.
 * The only per-account field it carries is the masked email; a headline may name an email domain, which
 * the masked email already shows.
 */

export const CLEAR_CASE_DIGEST_MAX_LINES = 20;
const MAX_EMAILS_PER_LINE = 3;

export type ClearCaseDigestInput = {
  cases: readonly UnreviewedCase[];
  accounts: ReadonlyMap<string, DetectionCaseAccount>;
  /** Whether each account paid; one that is missing could not be read and never lowers a case. */
  accountPaid: AccountPaidByUserId;
  /** Detections with an unsuspended account charged for its own usage since. */
  spendingDetectionIds: ReadonlySet<string>;
  /** True when the window held more ungraded detections than were read. */
  truncated: boolean;
  /** True when larger cases could not be read, so a detection counted as needing review may be part of one. */
  largerCasesReadFailed: boolean;
  windowHours: number;
  /** Accounts still active in confirmed abuse cases, whenever those were detected; not bound to the window. */
  stillActiveCount: number;
  /** Unsuspended accounts on unreviewed detections whose own usage was charged since detection within the window, whoever paid. */
  spendingNow: { accounts: number; credits: number; truncated: boolean };
  /** Absolute app URL for a path, or null when the app URL is unknown (lines then carry no link). */
  toAppUrl: (path: string) => string | null;
};

/** Slack mrkdwn treats these three as control characters in text. */
const escapeSlack = (text: string): string => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

const plural = (count: number, noun: string): string => `${count} ${noun}${count === 1 ? '' : 's'}`;

function maskedEmailsOf(entry: UnreviewedCase, accounts: ClearCaseDigestInput['accounts']): string {
  const emails = entry.item.userIds.flatMap(id => accounts.get(id)?.maskedEmail ?? []);
  if (emails.length === 0) return '';
  // Code-formatted so Slack does not auto-link an attacker-chosen signup domain.
  const shown = emails
    .slice(0, MAX_EMAILS_PER_LINE)
    .map(email => `\`${escapeSlack(email.replace(/`/g, ''))}\``)
    .join(', ');
  const more = emails.length - MAX_EMAILS_PER_LINE;
  return more > 0 ? ` (${shown} +${more})` : ` (${shown})`;
}

/** Most urgent first; equals keep the order they were listed in, newest first. */
function byUrgency(cases: readonly UnreviewedCase[], input: ClearCaseDigestInput): UnreviewedCase[] {
  const urgency = ({ item, brief }: UnreviewedCase) =>
    detectionUrgency(item, {
      conclusion: brief.conclusion,
      spending: input.spendingDetectionIds.has(item.id),
      paid: input.accountPaid,
    });
  return [...cases].sort((left, right) => urgency(left) - urgency(right));
}

function caseLine(entry: UnreviewedCase, input: ClearCaseDigestInput): string {
  const url = input.toAppUrl(adminShadowDetectionsPath(entry.item.detector));
  const label = url ? `<${url}|${entry.item.detector}>` : entry.item.detector;
  const hasPaid = isPaidFastKeyDetection(entry.item, input.accountPaid) ? ', has paid' : '';
  return `- ${label}: ${escapeSlack(entry.brief.headline)}${maskedEmailsOf(entry, input.accounts)}${hasPaid}`;
}

const OTHER_CONCLUSION_TEXT: Record<Exclude<DetectionCaseConclusion, 'likely_abuse'>, string> = {
  needs_review: 'need review',
  likely_legitimate: 'look legitimate',
};

function restSummary({ cases, largerCasesReadFailed }: ClearCaseDigestInput): string | null {
  const parts = (Object.keys(OTHER_CONCLUSION_TEXT) as Array<keyof typeof OTHER_CONCLUSION_TEXT>).flatMap(
    conclusion => {
      const count = cases.filter(entry => entry.brief.conclusion === conclusion).length;
      return count > 0 ? [`${count} ${OTHER_CONCLUSION_TEXT[conclusion]}`] : [];
    }
  );
  const inherited = cases.filter(entry => isPartOfLargerCase(entry.brief)).length;
  if (inherited > 0) parts.push(`${inherited} part of a larger case`);
  if (parts.length === 0) return null;
  const caveat = largerCasesReadFailed ? ' Larger cases could not be checked, so some may be part of one.' : '';
  return `Other ungraded detections: ${parts.join(', ')}.${caveat}`;
}

/**
 * The digest text, or null when no ungraded case is one to review, no confirmed case has an active
 * account and no unsuspended account on an unreviewed detection was charged since detection.
 */
export function buildClearCaseDigest(input: ClearCaseDigestInput): string | null {
  const clear = byUrgency(input.cases.filter(isCaseToReview), input);
  if (clear.length === 0 && input.stillActiveCount === 0 && input.spendingNow.accounts === 0) return null;

  const pageUrl = input.toAppUrl(adminShadowDetectionsPath());
  const title = `*Detections: ${plural(clear.length, 'likely-abuse case')} to review* (last ${input.windowHours}h)`;
  const lines = clear.slice(0, CLEAR_CASE_DIGEST_MAX_LINES).map(entry => caseLine(entry, input));
  const hidden = clear.length - lines.length;
  if (hidden > 0) lines.push(`- ...and ${hidden} more`);

  const stillActive = input.stillActiveCount > 0 ? confirmedStillActiveText(input.stillActiveCount) : null;
  const { spendingNow } = input;
  const roundedCredits = Math.round(spendingNow.credits);
  const spentCredits =
    spendingNow.credits < 1
      ? 'less than 1 credit'
      : `${roundedCredits.toLocaleString('en-US')} ${roundedCredits === 1 ? 'credit' : 'credits'}`;
  const spending =
    spendingNow.accounts > 0
      ? `Still spending: ${plural(spendingNow.accounts, 'account')} on unreviewed detections spent ${spentCredits} since detection (last ${input.windowHours}h).`
      : null;
  const footer = [
    stillActive && (pageUrl ? `<${pageUrl}|${stillActive}>` : stillActive),
    spending,
    spendingNow.truncated ? 'Spending totals cover the newest unreviewed detections only.' : null,
    restSummary(input),
    input.truncated ? 'More detections were recorded than one digest reads; the page has the rest.' : null,
    pageUrl ? `<${pageUrl}|Open Detections>` : null,
  ].filter((line): line is string => line !== null);

  return [...(clear.length > 0 ? [title, ...lines] : []), ...footer].join('\n');
}
