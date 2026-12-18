import * as z from 'zod';
import { isInternalStaffEmail } from '../utils/internalStaffDomains';

/**
 * Rule-based audiences an email campaign can target, resolved by the email job orchestrator at send
 * time. An enum so later segments are additive. Each segment's rule lives in the shared recipient
 * resolver (packages/server-utils/src/email/emailRecipients.ts).
 * - `internal_staff`: live users on a staff domain.
 * - `logged_in_users`: real users outside the staff domains who got at least one chat answer ("Active
 *   users" in the admin UI; the newsletter audience).
 */
export const EMAIL_AUDIENCE_SEGMENTS = ['internal_staff', 'logged_in_users'] as const;
export const EmailAudienceSegmentSchema = z.enum(EMAIL_AUDIENCE_SEGMENTS);
export type EmailAudienceSegment = z.infer<typeof EmailAudienceSegmentSchema>;

/**
 * Who an email campaign goes to. The one shape the admin email routes, the email job orchestrator
 * and EmailJobModel's `recipientFilter` agree on. `segment` cannot be combined with the "everyone"
 * flags; it may be combined with `specificEmails` / `userIds` (a union, deduped by lowercased email).
 */
export const EmailRecipientFilterSchema = z
  .object({
    /** Legacy alias of `allSubscribers`. */
    all: z.boolean().optional(),
    allUsers: z.boolean().optional(),
    allSubscribers: z.boolean().optional(),
    segment: EmailAudienceSegmentSchema.optional(),
    userIds: z.array(z.string()).optional(),
    subscriberIds: z.array(z.string()).optional(),
    specificEmails: z.array(z.email()).optional(),
    /** Not resolved by anything yet. */
    tags: z.array(z.string()).optional(),
  })
  .refine(filter => !(filter.segment && (filter.all || filter.allUsers || filter.allSubscribers)), {
    message: 'segment cannot be combined with allUsers or allSubscribers',
    path: ['segment'],
  });
export type EmailRecipientFilter = z.infer<typeof EmailRecipientFilterSchema>;

/**
 * True when every address the audience can reach is on a staff domain: the `internal_staff` segment
 * and/or `specificEmails` / `userIds` that all resolve to staff addresses. Anything that can reach
 * people outside the staff domains (the "everyone" flags, subscriber ids, an unconfigured domain list)
 * is not internal-only, and neither is an empty audience.
 *
 * `resolvedEmails` are the addresses `userIds` resolved to; passing every resolved recipient (a
 * superset) is fine, since the segment and staff `specificEmails` only ever add staff addresses.
 */
export function isInternalOnlyAudience(
  filter: EmailRecipientFilter | undefined | null,
  staffDomains: readonly string[],
  resolvedEmails: readonly string[] = []
): boolean {
  if (!filter || staffDomains.length === 0) return false;
  if (filter.all || filter.allUsers || filter.allSubscribers) return false;
  if (filter.subscriberIds?.length || filter.tags?.length) return false;

  const specificEmails = filter.specificEmails ?? [];
  const userIds = filter.userIds ?? [];
  if (!filter.segment && specificEmails.length === 0 && userIds.length === 0) return false;
  if (filter.segment && filter.segment !== 'internal_staff') return false;

  const isStaff = (email: string) => isInternalStaffEmail(email, staffDomains);
  if (!specificEmails.every(isStaff)) return false;
  if (userIds.length > 0 && resolvedEmails.length === 0) return false;
  return resolvedEmails.every(isStaff);
}
