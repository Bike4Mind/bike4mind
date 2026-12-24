import { z } from 'zod';
import type { OrgRoleSubject } from './orgRoles';

/** URL address of an organization's official feed: /o/{slug}. Trimmed and lowercased before the checks. */
export const OrgSlugSchema = z
  .string()
  .trim()
  .toLowerCase()
  .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/, 'Use lowercase letters, numbers and single hyphens')
  .min(3, 'Use at least 3 characters')
  .max(40, 'Use at most 40 characters');

/** Addresses only a full platform admin may assign: they collide with app routes or read as the platform itself. */
export const RESERVED_ORG_SLUGS: ReadonlySet<string> = new Set([
  'admin',
  'api',
  'new',
  'settings',
  'static',
  'assets',
  'login',
  'signup',
  'help',
  'support',
  'blog',
  'about',
  'official',
  'bike4mind',
  'b4m',
  'embed',
]);

export const isReservedOrgSlug = (slug: string): boolean => RESERVED_ORG_SLUGS.has(slug.trim().toLowerCase());

export type OfficialPublishingSubject = Pick<OrgRoleSubject, 'userId' | 'users'> & {
  personal?: boolean | null;
  deletedAt?: Date | string | null;
  officialPublishing?: { enabled?: boolean | null } | null;
  publisherUserIds?: readonly string[] | null;
};

/**
 * Whether a user may publish as the organization: the owner, plus listed publishers who are still on the
 * roster. A grant on top of any role, so it is not an ORG_PERMISSIONS entry, and platform admins get no
 * special arm (the signature takes an id, not an actor).
 */
export const canPublishAsOrganization = (org: OfficialPublishingSubject, userId: string): boolean => {
  if (org.deletedAt) return false;
  if (org.personal === true || org.officialPublishing?.enabled !== true) return false;
  if (org.userId === userId) return true;
  const onRoster = (org.users ?? []).some(member => member.userId === userId);
  return onRoster && (org.publisherUserIds ?? []).includes(userId);
};
