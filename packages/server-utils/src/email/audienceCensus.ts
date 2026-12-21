import { type EmailCategory, internalStaffEmailRegex } from '@bike4mind/common';
import { User } from '@bike4mind/database/models/auth/UserModel';
import {
  filterUnsubscribed,
  InternalStaffDomainsNotConfiguredError,
  resolveRecipientsFromFilter,
} from './emailRecipients';

/** Census buckets, in the first-match order computeAudienceCensus assigns them. */
export const AUDIENCE_CENSUS_BUCKETS = [
  'noEmail',
  'banned',
  'syntheticOrSystem',
  'internal',
  'clientOrg',
  'neverLoggedIn',
  'loggedIn',
] as const;

export type AudienceCensusBucket = (typeof AUDIENCE_CENSUS_BUCKETS)[number];

export type AudienceCensus = {
  /** Users that are not deleted. Every one of them is in exactly one bucket. */
  total: number;
  buckets: Record<AudienceCensusBucket, number>;
  /** The `logged_in_users` segment ("Active users"), before unsubscribes. */
  activeUsers: number;
  /** activeUsers minus those unsubscribed globally or from `category`: what a send to that segment reaches. */
  mailable: number;
  category: EmailCategory | string;
};

const isTrue = (field: string) => ({ $eq: [field, true] });

/**
 * Counts every live user once, in the first bucket that applies. A user with no email lands in
 * `noEmail` even when banned. `clientOrg` is any remaining user who belongs to an organization;
 * `neverLoggedIn` has neither a login record nor any recorded activity, since OAuth and password
 * sign-ins write no login record. `mailable` comes from the same resolver and unsubscribe filter a
 * campaign send uses, so the two cannot disagree. Returns counts only, never addresses or ids.
 */
// Bounds the whole-collection bucket count so a large user base fails fast instead of pinning the DB.
const CENSUS_MAX_TIME_MS = 30_000;

export async function computeAudienceCensus(input: {
  staffDomains: readonly string[];
  category: EmailCategory | string;
}): Promise<AudienceCensus> {
  const staffRegex = internalStaffEmailRegex([...input.staffDomains]);
  if (!staffRegex) throw new InternalStaffDomainsNotConfiguredError();

  const bucket = {
    $switch: {
      branches: [
        { case: { $eq: [{ $ifNull: ['$email', ''] }, ''] }, then: 'noEmail' },
        { case: isTrue('$isBanned'), then: 'banned' },
        {
          case: { $or: [isTrue('$isSynthetic'), isTrue('$isSystem'), isTrue('$isPersona')] },
          then: 'syntheticOrSystem',
        },
        {
          case: { $or: [isTrue('$isInternal'), { $regexMatch: { input: '$email', regex: staffRegex } }] },
          then: 'internal',
        },
        { case: { $ne: [{ $ifNull: ['$organizationId', null] }, null] }, then: 'clientOrg' },
        {
          case: {
            $and: [
              { $eq: [{ $size: { $ifNull: ['$loginRecords', []] } }, 0] },
              { $eq: [{ $ifNull: ['$lastActiveAt', null] }, null] },
            ],
          },
          then: 'neverLoggedIn',
        },
      ],
      default: 'loggedIn',
    },
  };

  const counts = await User.aggregate<{ _id: AudienceCensusBucket; count: number }>([
    { $match: { deletedAt: null } },
    { $group: { _id: bucket, count: { $sum: 1 } } },
  ]).option({ maxTimeMS: CENSUS_MAX_TIME_MS });

  const buckets = Object.fromEntries(AUDIENCE_CENSUS_BUCKETS.map(name => [name, 0])) as Record<
    AudienceCensusBucket,
    number
  >;
  for (const { _id, count } of counts) buckets[_id] = count;
  const total = AUDIENCE_CENSUS_BUCKETS.reduce((sum, name) => sum + buckets[name], 0);

  const active = await resolveRecipientsFromFilter(
    { segment: 'logged_in_users' },
    { staffDomains: input.staffDomains }
  );
  const mailable = await filterUnsubscribed(active, input.category);

  return { total, buckets, activeUsers: active.length, mailable: mailable.length, category: input.category };
}
