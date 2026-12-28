/**
 * Parse the shared, comma-separated NEXT_PUBLIC_INTERNAL_STAFF_DOMAINS list —
 * the single source of truth for the entitlement layer and analytics (#172).
 * Empty/unset -> [] (no brand fallback). Callers pass the env value by literal
 * name so Next inlines it client-side (see requireEnv.ts bundling note).
 */
export function parseInternalStaffDomains(raw: string | undefined): string[] {
  return [
    ...new Set(
      (raw ?? '')
        .split(',')
        .map(domain => domain.trim().toLowerCase())
        .filter(Boolean)
    ),
  ];
}

/**
 * Parse NEXT_PUBLIC_INTERNAL_ORG_DISPLAY_NAMES (comma-separated `domain:Label` pairs) into a
 * `{ domain -> label }` map — the curated-label companion to NEXT_PUBLIC_INTERNAL_STAFF_DOMAINS
 * (e.g. `acme.com:Acme Corp` -> `{ 'acme.com': 'Acme Corp' }`). Domain lowercased; label kept
 * verbatim after the first `:`. Empty -> {} (no brand fallback, so no brand literal ships).
 */
export function parseInternalOrgDisplayNames(raw: string | undefined): Record<string, string> {
  const map: Record<string, string> = {};
  for (const entry of (raw ?? '').split(',')) {
    const separator = entry.indexOf(':');
    if (separator === -1) continue;
    const domain = entry.slice(0, separator).trim().toLowerCase();
    const label = entry.slice(separator + 1).trim();
    if (domain && label) map[domain] = label;
  }
  return map;
}

/** Escape a literal string for safe interpolation into a RegExp. */
function escapeRegExp(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Case-insensitive regex matching any email ending in one of the given internal
 * staff domains, e.g. `/@(bike4mind\.com|milliononmars\.com)$/i`. Returns `null`
 * for an empty list (an empty alternation would match every email).
 */
export function internalStaffEmailRegex(domains: string[]): RegExp | null {
  if (domains.length === 0) return null;
  return new RegExp(`@(${domains.map(escapeRegExp).join('|')})$`, 'i');
}

/**
 * Whether an email address is on one of the staff domains, matched whole and case-insensitively. The one
 * definition of "internal" for email campaign audiences: the internal_staff segment query, its admin
 * count and isInternalOnlyAudience all go through it. An empty domain list matches nothing.
 */
export function isInternalStaffEmail(email: string | null | undefined, staffDomains: readonly string[]): boolean {
  const staffRegex = internalStaffEmailRegex([...staffDomains]);
  return !!staffRegex && typeof email === 'string' && staffRegex.test(email);
}

/**
 * Whether an account is the team's own by what it is, for setting `User.isInternal`: an admin, or
 * an email on one of `staffDomains`. The domain is matched whole and case-insensitively, as
 * internalStaffEmailRegex matches it, so `x@notstaff.example` is not staff of `staff.example`.
 * An empty domain list marks admins only.
 */
export function isInternalIdentity(
  identity: { email?: string | null; isAdmin?: boolean | null },
  staffDomains: readonly string[]
): boolean {
  if (identity.isAdmin === true) return true;
  return isInternalStaffEmail(identity.email, staffDomains);
}

/** A send outside the staff domains to this many recipients or more must be confirmed by typing the count. */
export const TYPED_CONFIRM_RECIPIENT_THRESHOLD = 50;

/**
 * User flags that mark an account as staff, a service identity or a test fixture rather than a customer.
 * Not `isInternal` yet: event marks read it (server-utils analytics/lane.ts), reports using this list do not.
 */
export const INTERNAL_ACCOUNT_FLAGS = ['isAdmin', 'isSystem', 'isSynthetic'] as const;

/**
 * Mongo match condition for "this joined user is staff or a test account": any of
 * INTERNAL_ACCOUNT_FLAGS is true, or the email is on a staff domain. `userPath` is where the
 * user document sits in the pipeline (e.g. `user` after a `$lookup ... as: 'user'`). A missing
 * user matches nothing, so negating this (`$nor`) keeps orphaned or non-ObjectId ids.
 *
 * The analytics report and the User Activity grid both use this, so the two never disagree on
 * who counts as internal.
 */
export function internalAccountCondition(userPath: string, staffRegex: RegExp | null): Record<string, unknown> {
  return {
    $or: [
      ...INTERNAL_ACCOUNT_FLAGS.map(flag => ({ [`${userPath}.${flag}`]: true })),
      ...(staffRegex ? [{ [`${userPath}.email`]: { $regex: staffRegex } }] : []),
    ],
  };
}

/** The user fields isInternalActor reads. */
export type InternalActorFields = {
  email?: string | null;
  isAdmin?: boolean | null;
  isSystem?: boolean | null;
  isSynthetic?: boolean | null;
  isInternal?: boolean | null;
  emailVerified?: boolean | null;
  serviceAccountOrganizationId?: string | null;
};

/**
 * True when the account is the team's own rather than a customer: staff (admin or a verified staff-domain email),
 * an account flagged Internal for analytics, a test account, or any system or org service account.
 * Abuse detectors use this to leave out patterns made up only of such accounts; keep it the one place
 * that decides, so a new detector does not repeat the miss.
 */
export function isInternalActor(account: InternalActorFields, staffDomains: readonly string[]): boolean {
  if (INTERNAL_ACCOUNT_FLAGS.some(flag => account[flag] === true)) return true;
  if (account.isInternal === true || !!account.serviceAccountOrganizationId) return true;
  return account.emailVerified === true && isInternalIdentity({ email: account.email }, staffDomains);
}

/** The user fields isNonPersonAccount reads. */
export type NonPersonAccountFields = Pick<
  InternalActorFields,
  'isSynthetic' | 'isSystem' | 'serviceAccountOrganizationId'
> & { isPersona?: boolean | null };

/**
 * True when no person is behind the account: a test, system, service or persona account. Unlike
 * isInternalActor, staff are people here, so admins and staff-domain emails are not matched.
 */
export function isNonPersonAccount(account: NonPersonAccountFields): boolean {
  return (
    account.isSynthetic === true ||
    account.isSystem === true ||
    account.isPersona === true ||
    !!account.serviceAccountOrganizationId
  );
}
