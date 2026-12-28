/**
 * Lists the accounts behind the new-account API key alarm and what they share. The accounts come from the
 * same key filter and clock hour as the metric (../cron/newAccountKeyStages.ts), so the list explains the
 * number the alarm measured. Slack gets usernames, email domains and counts, never an email address or an IP;
 * a row leaves the domain out when the username is the rest of the address.
 * Every failure, a slow database included, degrades to a one-line note so the alarm itself still posts.
 */
import { emailDomainOf } from '@bike4mind/common';
import { UserApiKey } from '@bike4mind/database';
import { Logger } from '@bike4mind/observability';
import { listAiAbuseAdvisories } from '@bike4mind/server-utils/admin/aiAdvisory/aiAbuseAdvisories';
import { accountLinkKeys, privateMailDomain } from '@bike4mind/server-utils/security/accountLinkSignals';
import { groupByDomain, sharedUsernamePattern } from '@bike4mind/server-utils/security/campaignFacts/campaignFacts';

import { HOUR_MS, newAccountKeyStages } from '../cron/newAccountKeyStages';

import { formatClock, parseReason, parseStateChangeTime } from './alarmSlackMessage';
import type { CloudWatchAlarmPayload } from './cloudwatchAlarmTypes';
import { withinTriageBudget } from './dlqTriageBudget';
import { inlineCode } from './refusedRequestBurstDetail';
import { connectRelayDb } from './relayDb';
import { adminUserUrl, formatAccountAge } from './youngAccountSpendDetail';

export const SECTION_TITLE = '*Accounts that made the keys*';
export const ACCOUNT_LIMIT = 10;
/** Accounts read for the counts and shared traits; only ACCOUNT_LIMIT are listed. */
export const ACCOUNTS_READ_MAX = 500;
const DOMAIN_LIMIT = 3;
const NETWORK_LIMIT = 3;
const PATTERN_EXAMPLES = 2;
const NAME_MAX = 40;
/** The whole lookup; well inside the relay's 60-second timeout. */
const LOOKUP_BUDGET_MS = 8_000;
const DB_TIMEOUT_MS = 3_000;
/** Slack caps a section's text at 3000 characters. */
const SECTION_TEXT_MAX = 2_900;
const TIMED_OUT = 'timed out';

export type NewKeyAccount = {
  userId: string;
  keys: number;
  username: string | null;
  email: string | null;
  createdAt: Date;
  suspended: boolean;
  /** Waiting in the signup risk review queue. */
  inRiskReview: boolean;
  signupIp: string | null;
};

export type CensusWindow = { since: Date; until: Date };

/** User ids the AI advisory flags; `truncated` means it did not read every open detection. */
export type AiFlags = { userIds: ReadonlySet<string>; truncated: boolean };

export interface NewAccountKeysOptions {
  appUrl?: string;
  loadAccounts?: (window: CensusWindow) => Promise<NewKeyAccount[]>;
  loadAiFlags?: () => Promise<AiFlags>;
  budgetMs?: number;
}

/**
 * The clock hour the census counted. Its datapoint is stamped with that hour's start, and CloudWatch reports
 * an evaluation window that starts minutes past the hour, so the counted hour is the one starting inside it.
 * Without a usable datapoint it is the last hour that had closed when the alarm changed state.
 */
export function censusWindow(alarm: CloudWatchAlarmPayload): CensusWindow | undefined {
  const changedAt = parseStateChangeTime(alarm.StateChangeTime)?.getTime();
  const windowOf = (since: number): CensusWindow => ({ since: new Date(since), until: new Date(since + HOUR_MS) });
  const parsed = parseReason(alarm);
  if (parsed.kind === 'threshold') {
    const since = Math.ceil(parsed.latestStart / HOUR_MS) * HOUR_MS;
    if (changedAt === undefined || since + HOUR_MS <= changedAt) return windowOf(since);
  }
  return changedAt === undefined ? undefined : windowOf(Math.floor(changedAt / HOUR_MS) * HOUR_MS - HOUR_MS);
}

/** One aggregate: the UserApiKey createdAt index bounds the keys, and each account is joined by _id. */
export async function loadNewKeyAccounts({ since, until }: CensusWindow): Promise<NewKeyAccount[]> {
  await connectRelayDb(DB_TIMEOUT_MS);
  const rows = await UserApiKey.aggregate<Omit<NewKeyAccount, 'userId'> & { _id: unknown }>([
    ...newAccountKeyStages(since, until),
    {
      $group: {
        _id: '$ownerId',
        keys: { $sum: 1 },
        username: { $first: { $ifNull: ['$owner.username', null] } },
        email: { $first: { $ifNull: ['$owner.email', null] } },
        createdAt: { $first: '$owner.createdAt' },
        suspended: { $first: { $eq: ['$owner.isBanned', true] } },
        inRiskReview: { $first: { $eq: ['$owner.riskScore.reviewState', 'pending'] } },
        signupIp: { $first: { $ifNull: ['$owner.signupMeta.ip', null] } },
      },
    },
    { $sort: { keys: -1, _id: 1 } },
    { $limit: ACCOUNTS_READ_MAX + 1 },
  ]).option({ maxTimeMS: DB_TIMEOUT_MS });
  return rows.map(({ _id, ...row }) => ({ ...row, userId: String(_id) }));
}

async function loadAiFlagsFromDb(): Promise<AiFlags> {
  const { advisories, truncated } = await listAiAbuseAdvisories();
  return { userIds: new Set(advisories.map(advisory => advisory.userId)), truncated };
}

const plural = (count: number, noun: string) => `${count} ${noun}${count === 1 ? '' : 's'}`;

const visibleText = (value: string) =>
  value
    .replace(/\s+/g, ' ')
    .replace(/[\p{Cc}\p{Cf}]/gu, '')
    .trim();

/** Text an account holder chose: one line, no invisible characters, short, and inert inside a code span. */
function chosenText(value: string): string {
  const clean = visibleText(value);
  const letters = [...clean];
  return inlineCode(letters.length > NAME_MAX ? `${letters.slice(0, NAME_MAX).join('')}...` : clean);
}

/** The username, or the account id when there is none or it is itself an email address. */
function accountName({ username, userId }: NewKeyAccount): string {
  return username && visibleText(username) && !username.includes('@') ? chosenText(username) : inlineCode(userId);
}

const lettersAndDigits = (value: string) => value.toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');

/**
 * Whether the username is the part of the email before the '@', so that showing it beside the domain would
 * spell out the address. Punctuation is ignored, since signup cleans it out of a derived username. So are a
 * plus tag, and the ` 2` to ` 5` or `-<6 hex>` suffix createOAuthUser.ts adds to a taken username.
 */
function usernameIsMailbox({ username, email }: NewKeyAccount): boolean {
  if (!username || !email) return false;
  const local = email.trim().split('@')[0];
  const mailboxes = [local, local.replace(/\+.*$/, '')].map(lettersAndDigits);
  const names = [username, username.replace(/(?: [2-5]|-[0-9a-f]{6})$/i, '')].map(lettersAndDigits);
  return names.some(name => mailboxes.includes(name));
}

/** How many accounts share each signup address, largest first; the address itself is never returned. */
function sharedNetworkSizes(accounts: readonly NewKeyAccount[]): number[] {
  const byIp = new Map<string, number>();
  for (const { signupIp } of accounts) {
    const key = accountLinkKeys({ email: null, signupIp, signupJa4: null }).signupIp;
    if (key) byIp.set(key, (byIp.get(key) ?? 0) + 1);
  }
  return [...byIp.values()].filter(size => size >= 2).sort((a, b) => b - a);
}

const listed = (parts: string[], limit: number) =>
  `${parts.slice(0, limit).join(', ')}${parts.length > limit ? ` (+${parts.length - limit} more)` : ''}`;

/** One line per trait that at least two accounts share. Public mail providers never count as a shared domain. */
export function formatSharedTraits(accounts: readonly NewKeyAccount[]): string[] {
  const lines: string[] = [];
  const domains = groupByDomain(
    accounts.map(({ userId, email }) => ({ userId, mailDomain: privateMailDomain(email) }))
  ).filter(group => group.userIds.size >= 2);
  if (domains.length > 0) {
    const parts = domains.map(({ domain, userIds }) => `${chosenText(domain)} (${userIds.size} accounts)`);
    lines.push(`- Email domain: ${listed(parts, DOMAIN_LIMIT)}`);
  }
  const pattern = sharedUsernamePattern(accounts);
  if (pattern.size > 0) {
    const examples = accounts.filter(account => pattern.has(account.userId)).slice(0, PATTERN_EXAMPLES);
    lines.push(`- Username pattern: ${pattern.size} accounts, such as ${examples.map(accountName).join(' and ')}`);
  }
  const networks = sharedNetworkSizes(accounts);
  if (networks.length > 0) {
    const parts = networks.map(size => `${size} accounts from one address`);
    lines.push(`- Signup network: ${listed(parts, NETWORK_LIMIT)}`);
  }
  return lines.length > 0
    ? ['Shared by 2 or more of them:', ...lines]
    : ['No shared email domain, username pattern or signup network found.'];
}

const isAiFlagged = (account: NewKeyAccount, flags: AiFlags | null) => flags?.userIds.has(account.userId) ?? false;

function formatStatus(accounts: readonly NewKeyAccount[], flags: AiFlags | null): string {
  const suspended = accounts.filter(account => account.suspended).length;
  // Suspended accounts leave both queues, so they are not counted twice here.
  const open = accounts.filter(account => !account.suspended);
  const flagged = open.filter(account => isAiFlagged(account, flags)).length;
  const inReview = open.filter(account => account.inRiskReview).length;
  const aiPart = flags ? `${flags.truncated ? 'at least ' : ''}${flagged} AI-flagged` : 'AI flags could not be checked';
  return `Already suspended: ${suspended}. Not suspended: ${open.length} (${aiPart}, ${inReview} in signup risk review).`;
}

function formatAccountLine(
  account: NewKeyAccount,
  rank: number,
  options: { window: CensusWindow; flags: AiFlags | null; appUrl?: string }
): string {
  const domain =
    account.email && !usernameIsMailbox(account) ? emailDomainOf(account.email.trim().toLowerCase()) : null;
  const status = account.suspended
    ? ['suspended']
    : [
        ...(isAiFlagged(account, options.flags) ? ['AI-flagged'] : []),
        ...(account.inRiskReview ? ['in risk review'] : []),
      ];
  const facts = [
    plural(account.keys, 'key'),
    formatAccountAge(account.createdAt, options.window.until),
    ...(domain ? [chosenText(domain)] : []),
    ...status,
  ];
  const link = options.appUrl ? `  <${adminUserUrl(options.appUrl, account.userId)}|admin>` : '';
  return `${rank}. ${accountName(account)} ${facts.join(', ')}${link}`;
}

/** Every account young enough to be in this list, and still holding a live key, in the Users table. */
function usersTableUrl(appUrl: string, { since, until }: CensusWindow): string {
  const params = new URLSearchParams({
    tab: 'users',
    keys: 'yes',
    createdFrom: new Date(since.getTime() - 24 * HOUR_MS).toISOString(),
    createdTo: until.toISOString(),
  });
  return `${appUrl.replace(/\/+$/, '')}/admin?${params}`;
}

export function formatNewAccountKeys(
  loaded: readonly NewKeyAccount[],
  options: { window: CensusWindow; flags: AiFlags | null; appUrl?: string; measuredKeys?: number }
): string {
  const { window, measuredKeys } = options;
  const truncated = loaded.length > ACCOUNTS_READ_MAX;
  const accounts = loaded.slice(0, ACCOUNTS_READ_MAX);
  const keys = accounts.reduce((sum, account) => sum + account.keys, 0);
  const hour = `${formatClock(window.since)} to ${formatClock(window.until)} UTC`;
  const found = truncated
    ? `More than ${ACCOUNTS_READ_MAX} accounts, ${hour}; the counts below cover the ${ACCOUNTS_READ_MAX} with the most keys.`
    : `${plural(keys, 'key')} from ${plural(accounts.length, 'account')}, ${hour}.`;
  const differs =
    !truncated && measuredKeys !== undefined && measuredKeys !== keys
      ? `The alarm measured ${measuredKeys}. The list is read after the census, so records deleted or changed in between can differ.`
      : undefined;
  const head = [SECTION_TITLE, found, differs];
  if (accounts.length > 0) head.push(formatStatus(accounts, options.flags), ...formatSharedTraits(accounts));

  const rows = accounts.slice(0, ACCOUNT_LIMIT).map((account, index) => formatAccountLine(account, index + 1, options));
  const table = options.appUrl
    ? `<${usersTableUrl(options.appUrl, window).replace(/&/g, '&amp;')}|Accounts created in the 25 hours to ${formatClock(window.until)} UTC with a live key>`
    : undefined;
  const assemble = () => {
    const rest = accounts.length - rows.length;
    const more = rest > 0 ? `and ${truncated ? 'at least ' : ''}${plural(rest, 'more account')}` : undefined;
    return [...head, ...rows, more, table].filter(Boolean).join('\n');
  };
  // Whole rows are dropped, so a link or an escaped character is never cut in half.
  while (assemble().length > SECTION_TEXT_MAX && rows.length > 1) rows.pop();
  return assemble();
}

const fallback = (reason: string) =>
  `${SECTION_TITLE}\n${reason} Open Accounts with API keys below to find them by hand.`;

const errorReason = (error: unknown) => (error instanceof Error ? error.message : String(error));

/**
 * The section for an alarm, or a note saying why the accounts could not be listed. Never throws and never
 * runs past its budget: a failed or slow lookup must not stop the alarm from posting.
 */
export async function newAccountKeysSection(
  alarm: CloudWatchAlarmPayload,
  options: NewAccountKeysOptions = {}
): Promise<string> {
  try {
    const window = censusWindow(alarm);
    if (!window) return fallback('Not available: the alarm did not say when it changed state.');
    const deadline = Date.now() + (options.budgetMs ?? LOOKUP_BUDGET_MS);
    const accounts = await withinTriageBudget(
      deadline,
      () => (options.loadAccounts ?? loadNewKeyAccounts)(window),
      TIMED_OUT
    );
    // The flags are an extra: without them the accounts are still worth posting.
    const flags =
      accounts.length === 0
        ? null
        : await withinTriageBudget(deadline, options.loadAiFlags ?? loadAiFlagsFromDb, TIMED_OUT).catch(
            (error: unknown) => {
              Logger.warn(`[newAccountKeysDetail] AI flags unavailable for ${alarm.AlarmName}: ${errorReason(error)}`);
              return null;
            }
          );
    const parsed = parseReason(alarm);
    const measured = parsed.kind === 'threshold' ? Number(parsed.value) : NaN;
    return formatNewAccountKeys(accounts, {
      window,
      flags,
      appUrl: options.appUrl,
      measuredKeys: Number.isFinite(measured) ? measured : undefined,
    });
  } catch (error) {
    // The raw error stays in the log: a database error can name hosts.
    Logger.warn(`[newAccountKeysDetail] could not list accounts for ${alarm.AlarmName}: ${errorReason(error)}`);
    return fallback(
      errorReason(error) === TIMED_OUT ? 'Not available: the lookup timed out.' : 'Not available: the lookup failed.'
    );
  }
}
