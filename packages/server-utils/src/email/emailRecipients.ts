import { randomUUID } from 'crypto';
import {
  type EmailCategory,
  type EmailRecipientFilter,
  internalStaffEmailRegex,
  INCLUDE_TEMPORARY_SESSIONS_OPTION,
  isInternalStaffEmail,
  parseInternalStaffDomains,
} from '@bike4mind/common';
import { userRepository } from '@bike4mind/database/models/auth/UserModel';
import { Session } from '@bike4mind/database/models/auth/SessionModel';
import { Quest } from '@bike4mind/database/models/content/QuestModel';
import { subscriberRepository } from '@bike4mind/database/models/auth/SubscriberModel';
import { emailPreferencesRepository } from '@bike4mind/database/models/infra/email/EmailPreferencesModel';
import { BadRequestError } from '../utils/errors';
import { FIRST_VALUE_LAUNCH_AT } from '../analytics/firstValueLaunch';

/**
 * Recipient resolution for email campaigns, shared by the email job orchestrator (which sends to
 * what it resolves) and the admin routes that count or preview the same audience. Keeping one copy
 * is what lets a send route compare an admin's typed recipient count with what will actually go out.
 */

export type EmailRecipient = {
  id: string;
  type: 'user' | 'subscriber' | 'direct';
  email: string;
  /** Display name for previews; the send path does not read it. */
  name?: string;
  originalRecipient?: string;
  isTestEmail?: boolean;
};

type InfoLogger = { info: (message: string) => void };

const silentLogger: InfoLogger = { info: () => {} };
const PAGE_SIZE = 1000;

/** The staff domains from NEXT_PUBLIC_INTERNAL_STAFF_DOMAINS, read by literal name. */
export function configuredInternalStaffDomains(): string[] {
  return parseInternalStaffDomains(process.env.NEXT_PUBLIC_INTERNAL_STAFF_DOMAINS);
}

export class InternalStaffDomainsNotConfiguredError extends BadRequestError {
  constructor() {
    super('No internal staff domains configured: NEXT_PUBLIC_INTERNAL_STAFF_DOMAINS is empty.');
  }
}

/** Adds recipients in order, skipping any address already added (compared lowercased). */
class RecipientList {
  readonly recipients: EmailRecipient[] = [];
  private readonly seenEmails = new Set<string>();

  has(email: string): boolean {
    return this.seenEmails.has(email.toLowerCase());
  }

  add(recipient: EmailRecipient): boolean {
    const key = recipient.email.toLowerCase();
    if (this.seenEmails.has(key)) return false;
    this.seenEmails.add(key);
    this.recipients.push(recipient);
    return true;
  }
}

async function forEachPage<T>(
  fetchPage: (options: { skip: number; limit: number }) => Promise<T[]>,
  visit: (item: T) => void
): Promise<void> {
  for (let page = 0; ; page++) {
    const items = await fetchPage({ skip: page * PAGE_SIZE, limit: PAGE_SIZE });
    items.forEach(visit);
    if (items.length < PAGE_SIZE) return;
  }
}

const displayName = (name: string | null | undefined, email: string) => name || email.split('@')[0];

/**
 * Every live, non-synthetic user whose email is on a staff domain. Throws when no staff domain is
 * configured: an empty list must fail the send loudly, never widen it.
 */
async function addInternalStaff(list: RecipientList, staffDomains: readonly string[], logger: InfoLogger) {
  const staffRegex = internalStaffEmailRegex([...staffDomains]);
  if (!staffRegex) throw new InternalStaffDomainsNotConfiguredError();

  let added = 0;
  await forEachPage(
    options =>
      userRepository.find({ deletedAt: null, isSynthetic: { $ne: true }, email: { $regex: staffRegex } }, options),
    user => {
      // The query and the predicate share internalStaffEmailRegex; re-checking keeps them from drifting.
      if (!user.email || !isInternalStaffEmail(user.email, staffDomains)) return;
      if (list.add({ id: user.id, type: 'user', email: user.email, name: displayName(user.name, user.email) })) added++;
    }
  );
  logger.info(`Found ${added} internal staff users`);
}

/**
 * The fields the `logged_in_users` rule reads. Projected by its query and checked by
 * isLoggedInUsersAudienceMember, so the query and the predicate read the same thing.
 */
export type LoggedInAudienceCandidate = {
  email?: string | null;
  emailVerified?: boolean | null;
  deletedAt?: Date | null;
  createdAt?: Date | null;
  firstValueAt?: Date | null;
  isBanned?: boolean | null;
  disputePending?: boolean | null;
  isSynthetic?: boolean | null;
  isSystem?: boolean | null;
  isPersona?: boolean | null;
  isInternal?: boolean | null;
  accountSegment?: string | null;
  moderation?: { status?: string | null } | null;
  deletion?: { scheduledFor?: Date | null } | null;
};

const LOGGED_IN_AUDIENCE_PROJECTION = {
  name: 1,
  email: 1,
  emailVerified: 1,
  deletedAt: 1,
  createdAt: 1,
  firstValueAt: 1,
  isBanned: 1,
  disputePending: 1,
  isSynthetic: 1,
  isSystem: 1,
  isPersona: 1,
  isInternal: 1,
  accountSegment: 1,
  'moderation.status': 1,
  'deletion.scheduledFor': 1,
} as const;

/**
 * Whether a user is in the `logged_in_users` segment ("Active users" in the admin UI): a real person
 * outside the team who has actually used the product. Unsubscribes are applied afterwards by
 * filterUnsubscribed, like every audience.
 *
 * "Used the product" means at least one completed chat answer: `firstValueAt`, stamped on the first
 * one (apps/client/server/analytics/funnel.ts), or, for accounts older than FIRST_VALUE_LAUNCH_AT that
 * never get the stamp, `hasCompletedAnswer` read from chat history by addLoggedInUsers. Signing in
 * alone is not enough: `lastActiveAt` is also set for accounts that signed up and never got further,
 * and `loginRecords` is written only by the email-code route and some sign-ups, so OAuth users never
 * get one. Every sign-in path that stores an email also sets `emailVerified`, so an unverified address
 * was never confirmed by its owner.
 */
export function isLoggedInUsersAudienceMember(
  user: LoggedInAudienceCandidate,
  staffDomains: readonly string[],
  hasCompletedAnswer = false
): boolean {
  if (!user.email || !user.emailVerified || isInternalStaffEmail(user.email, staffDomains)) return false;
  if (user.deletedAt || !(user.firstValueAt || hasCompletedAnswer)) return false;
  if (user.isBanned || user.disputePending || user.moderation?.status === 'suspended') return false;
  if (user.isSynthetic || user.isSystem || user.isPersona || user.isInternal) return false;
  if (user.accountSegment === 'partner') return false;
  // An account with a deletion scheduled has asked to leave.
  if (user.deletion?.scheduledFor) return false;
  return true;
}

/**
 * Every user isLoggedInUsersAudienceMember accepts. Throws when no staff domain is configured, since
 * the rule cannot then keep staff out of a customer send.
 */
async function addLoggedInUsers(list: RecipientList, staffDomains: readonly string[], logger: InfoLogger) {
  const staffRegex = internalStaffEmailRegex([...staffDomains]);
  if (!staffRegex) throw new InternalStaffDomainsNotConfiguredError();

  const query = {
    $and: [
      { email: { $nin: [null, ''] } },
      { email: { $not: staffRegex } },
      // Accounts older than the stamp may have answered without one; addLoggedInUsers checks their chats.
      { $or: [{ firstValueAt: { $ne: null } }, { createdAt: { $lt: FIRST_VALUE_LAUNCH_AT } }, { createdAt: null }] },
    ],
    emailVerified: true,
    deletedAt: null,
    isBanned: { $ne: true },
    disputePending: { $ne: true },
    'moderation.status': { $ne: 'suspended' },
    isSynthetic: { $ne: true },
    isSystem: { $ne: true },
    isPersona: { $ne: true },
    isInternal: { $ne: true },
    accountSegment: { $ne: 'partner' },
    'deletion.scheduledFor': { $not: { $type: 'date' } },
  };

  let added = 0;
  for (let page = 0; ; page++) {
    const users = await userRepository.find(query, {
      skip: page * PAGE_SIZE,
      limit: PAGE_SIZE,
      sort: { _id: 1 },
      ...LOGGED_IN_AUDIENCE_PROJECTION,
    });
    const answered = await userIdsWithCompletedAnswer(users.filter(user => !user.firstValueAt).map(user => user.id));
    for (const user of users) {
      // The query narrows; the predicate decides, so the two cannot drift apart.
      if (!user.email || !isLoggedInUsersAudienceMember(user, staffDomains, answered.has(user.id))) continue;
      if (list.add({ id: user.id, type: 'user', email: user.email, name: displayName(user.name, user.email) })) added++;
    }
    if (users.length < PAGE_SIZE) break;
  }
  logger.info(`Found ${added} active users`);
}

const SESSION_ID_CHUNK = 1000;

/**
 * The given users who own a chat with a completed answer: a quest that finished (`done`) without
 * failing, the same test recordFirstValue applies (apps/client/server/analytics/funnel.ts). Deleted
 * and temporary chats count; the answer was still given. The quest query is served by the
 * `sessionId_status_type` index (QuestModel).
 */
async function userIdsWithCompletedAnswer(userIds: readonly string[]): Promise<Set<string>> {
  const answered = new Set<string>();
  if (userIds.length === 0) return answered;

  const sessions = await Session.find({ userId: { $in: userIds } }, { _id: 1, userId: 1 })
    .setOptions({ includeDeleted: true, [INCLUDE_TEMPORARY_SESSIONS_OPTION]: true })
    .lean();
  const ownerBySessionId = new Map(sessions.map(session => [String(session._id), session.userId]));

  const sessionIds = [...ownerBySessionId.keys()];
  for (let start = 0; start < sessionIds.length; start += SESSION_ID_CHUNK) {
    const pending = sessionIds
      .slice(start, start + SESSION_ID_CHUNK)
      .filter(sessionId => !answered.has(ownerBySessionId.get(sessionId) ?? ''));
    if (pending.length === 0) continue;
    const hits: unknown[] = await Quest.distinct('sessionId', {
      sessionId: { $in: pending },
      status: 'done',
      type: { $ne: 'error' },
    }).setOptions({ includeDeleted: true });
    for (const sessionId of hits) {
      const owner = ownerBySessionId.get(String(sessionId));
      if (owner) answered.add(owner);
    }
  }
  return answered;
}

async function addUserIds(list: RecipientList, userIds: readonly string[]) {
  for (const userId of userIds) {
    const user = await userRepository.findById(userId);
    if (user?.email)
      list.add({ id: userId, type: 'user', email: user.email, name: displayName(user.name, user.email) });
  }
}

/** Splits pasted entries that hold several addresses (commas, semicolons, newlines) and lowercases them. */
function normalizeSpecificEmails(entries: readonly string[]): string[] {
  return entries.flatMap(entry =>
    entry
      .split(/[\n,;]+/)
      .map(email => email.trim().toLowerCase())
      .filter(email => email.includes('@'))
  );
}

async function addSpecificEmails(list: RecipientList, entries: readonly string[], logger: InfoLogger) {
  const emails = normalizeSpecificEmails(entries);
  logger.info(`Processing ${emails.length} specific email addresses (from ${entries.length} entries)`);

  for (const email of emails) {
    if (list.has(email)) continue;

    // Prefer a matching user or subscriber, for personalization data.
    const matchingUser = await userRepository.findByEmail(email);
    if (matchingUser?.email) {
      list.add({
        id: matchingUser.id,
        type: 'user',
        email: matchingUser.email,
        name: displayName(matchingUser.name, matchingUser.email),
      });
      continue;
    }

    const matchingSubscriber = await subscriberRepository.findByEmail(email);
    if (matchingSubscriber) {
      const fullName = [matchingSubscriber.firstName, matchingSubscriber.lastName].filter(Boolean).join(' ');
      list.add({
        id: matchingSubscriber.id,
        type: 'subscriber',
        email: matchingSubscriber.email,
        name: fullName || email.split('@')[0],
      });
      continue;
    }

    list.add({ id: randomUUID(), type: 'direct', email, name: displayName(undefined, email) });
  }
}

/** Resolves a recipient filter to a deduped recipient list. A missing filter resolves to nobody. */
export async function resolveRecipientsFromFilter(
  filter: EmailRecipientFilter | undefined | null,
  options: { staffDomains: readonly string[]; logger?: InfoLogger }
): Promise<EmailRecipient[]> {
  const logger = options.logger ?? silentLogger;
  const list = new RecipientList();

  if (!filter) {
    logger.info('No recipient filter provided, returning empty list');
    return list.recipients;
  }

  if (filter.allUsers) {
    await forEachPage(
      pageOptions => userRepository.find({ deletedAt: null }, pageOptions),
      user => {
        if (user.email)
          list.add({ id: user.id, type: 'user', email: user.email, name: displayName(user.name, user.email) });
      }
    );
    logger.info(`Found ${list.recipients.length} registered users with emails`);
  }

  if (filter.segment === 'internal_staff') {
    await addInternalStaff(list, options.staffDomains, logger);
  }

  if (filter.segment === 'logged_in_users') {
    await addLoggedInUsers(list, options.staffDomains, logger);
  }

  if (filter.userIds?.length) {
    await addUserIds(list, filter.userIds);
  }

  if (filter.allSubscribers || filter.all) {
    await forEachPage(
      pageOptions => subscriberRepository.find({ deletedAt: null }, pageOptions),
      subscriber => {
        if (subscriber.email) {
          list.add({
            id: subscriber.id,
            type: 'subscriber',
            email: subscriber.email,
            name: subscriber.email.split('@')[0],
          });
        }
      }
    );
  }

  if (filter.subscriberIds?.length) {
    for (const subscriberId of filter.subscriberIds) {
      const subscriber = await subscriberRepository.findById(subscriberId);
      if (subscriber?.email) {
        list.add({
          id: subscriberId,
          type: 'subscriber',
          email: subscriber.email,
          name: subscriber.email.split('@')[0],
        });
      }
    }
  }

  if (filter.specificEmails?.length) {
    await addSpecificEmails(list, filter.specificEmails, logger);
  }

  return list.recipients;
}

/** Resolves explicit user ids (a partial send) to a deduped recipient list. */
export async function resolveRecipientsForUserIds(userIds: readonly string[]): Promise<EmailRecipient[]> {
  const list = new RecipientList();
  await addUserIds(list, userIds);
  return list.recipients;
}

/** Drops recipients who unsubscribed globally or from `category`. */
export async function filterUnsubscribed(
  recipients: readonly EmailRecipient[],
  category: EmailCategory | string
): Promise<EmailRecipient[]> {
  const eligible: EmailRecipient[] = [];
  for (const recipient of recipients) {
    const prefs = await emailPreferencesRepository.findByEmail(recipient.email);
    if (prefs?.globalUnsubscribe) continue;
    if (prefs?.unsubscribedCategories.some(unsubscribed => unsubscribed === category)) continue;
    eligible.push(recipient);
  }
  return eligible;
}

/**
 * The recipients a non-test send will email, after unsubscribes: explicit `userIds` when given (a
 * partial send), otherwise the filter. Mirrors the orchestrator's own choice, so a route can confirm
 * the count before enqueueing.
 */
export async function resolveEligibleRecipients(input: {
  filter: EmailRecipientFilter | undefined | null;
  userIds?: readonly string[];
  category: EmailCategory | string;
  staffDomains: readonly string[];
}): Promise<EmailRecipient[]> {
  const recipients = input.userIds?.length
    ? await resolveRecipientsForUserIds(input.userIds)
    : await resolveRecipientsFromFilter(input.filter, { staffDomains: input.staffDomains });
  return filterUnsubscribed(recipients, input.category);
}
