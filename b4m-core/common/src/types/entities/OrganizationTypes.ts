import { IAppFileDocument, IShareableDocument, IShareableStaticMethods } from '.';
import { IBaseRepository } from './BaseTypes';
import {
  ICreditHolder,
  ICreditHolderCappedIncrement,
  ICreditHolderFlooredDebit,
  ICreditHolderMethods,
} from './CreditHolderTypes';
import { IModelConfig } from './ModelConfigTypes';
import type { OrgRoleRef } from '../../constants/organization';
import type { OrgCustomRole } from '../../constants/orgCustomRoles';
import type { OrgPermission } from '../../constants/orgRoles';
import type { OrganizationRetentionPolicy } from './OrganizationRetention';
import type { OrganizationSharingPolicy } from '../../organizationSharingPolicy';
import type { IOrgBudgetAlerts } from './OrgAlertTypes';
import type { AccountSegment } from './SpendExplorerTypes';

export interface IUserDetails {
  id: string;
  email?: string;
  name: string;
  /** Credits spent in the period starting at `periodStart`. */
  usedCredits: number;
  lastCreditUsedAt: Date | null;
  /** Start of the UTC calendar month `usedCredits` belongs to; missing or older reads as 0 spent. */
  periodStart?: Date | null;
  /** Per-member monthly cap overriding the org's `maxCreditsPerMember`; null/absent inherits it. */
  maxCredits?: number | null;
}

export interface IOrganization extends ICreditHolder, IModelConfig {
  name: string;
  personal: boolean; // True if this is a personal organization

  /**
   * Group-type keys (GROUP_TYPE_CATALOG) this org is allowed to have. Platform-admin writes
   * only; defaults to empty = fail-closed. An org starts with no group types (org-groups #1172).
   */
  allowedGroupTypes: string[];

  /** Set by an admin; absent reads as `customer`. Spend explorer splits cost by it. */
  accountSegment?: AccountSegment;
  /**
   * User ids appointed as org admins by the billing owner or a platform admin. NOT a `Permission`
   * verb and NOT on the shared `users[]` ACL. The billing owner (`userId`) is implicitly an admin
   * and need not appear here.
   */
  adminUserIds: string[];
  /**
   * User ids holding the Co-owner role (constants/orgRoles.ts): every permission, but not the owner's own
   * acts. Like `adminUserIds`, an entry counts only with a `users[]` row; the role lists are disjoint.
   */
  coOwnerUserIds?: string[];
  /**
   * User ids holding the Billing manager role (constants/orgRoles.ts): billing and usage, no roster
   * control. Like `adminUserIds`, an entry counts only with a `users[]` row; Manager wins on overlap.
   */
  billingManagerUserIds?: string[];
  /** The team's own roles (constants/orgCustomRoles.ts), at most ORG_CUSTOM_ROLE_LIMIT. */
  customRoles?: OrgCustomRole[];
  /** URL address of the org's official feed (/o/{slug}); unique across orgs, absent until first enabled. */
  slug?: string;
  /** Set by a platform admin. Turning it off hides official posts without deleting them. */
  officialPublishing?: { enabled: boolean; verifiedAt: Date | null };
  /**
   * User ids granted publishing as the org, on top of the owner (who holds it implicitly). Like
   * `adminUserIds`, an entry counts only with a `users[]` row.
   */
  publisherUserIds?: string[];
  /**
   * Users an administrator removed from the roster. Self-service joins (verified-domain, partner
   * rule, share link) refuse them; an administrator's add or a named invite lifts the entry.
   */
  removedUserIds?: string[];
  description: string;
  billingContact: string;
  seats: number;
  /**
   * The user ID of the owner of the organization
   */
  userId: string;
  userDetails: Array<IUserDetails> | null;
  logoFileId?: string | null; // File ID of the organization's logo

  /** Virtual field to the organization's logo (AppFile) */
  logo?: IAppFileDocument | null;
  stripeCustomerId?: string | null;

  /** Effective flat-pool storage ceiling in decimal MB, mirrored for legacy consumers. */
  storageLimit?: number | null;
  storageLimitOverride?: number | null;
  planStorageLimit?: number | null;

  /**
   * Bytes held by files this org OWNS (FabFile.organizationId), whoever uploaded them. Unset reads
   * as 0. Mirrors IUser.currentStorageSize for personal files.
   */
  currentStorageSize?: number;

  /**
   * Organization-wide system prompt that applies to all conversations for team members.
   * This allows enterprise customers to set domain-specific context that overrides
   * model training biases (e.g., Lift Port focusing on lunar space elevators).
   */
  systemPrompt?: string;

  /**
   * Optional default monthly per-member credit budget. When set, a member cannot spend more
   * than this many credits from the org pool per UTC calendar month, unless their
   * `userDetails[].maxCredits` override says otherwise. Observability-only if unset.
   * Known TOCTOU: pre-check and atomic increment are separate operations;
   * concurrent requests can exceed the limit by one. Accepted: window is tiny, stakes are low.
   */
  maxCreditsPerMember?: number | null;

  /**
   * Id of this org's service account (constants/orgServiceAccount.ts), set when it is created. Not a
   * member, so the per-member credit cap never applies to it (creditService/memberCreditCap.ts).
   */
  serviceAccountUserId?: string | null;

  /**
   * When true, push notifications to members' first-party native clients carry category-generic
   * text instead of session names or message content (applied at delivery, apps/workers/src/events/sendPush.ts).
   * Applies to pushes for users whose active organization is this one.
   */
  redactPushContent?: boolean;

  /**
   * Allowlist of providers, models and built-in tools for this org's members (OrgModelPolicySchema).
   * Absent or null is unrestricted; read it through readOrgModelPolicy, which fails closed on a bad row.
   */
  modelPolicy?: unknown;

  sharingPolicy?: OrganizationSharingPolicy;
  mfaPolicy?: {
    required: boolean;
    graceEndsAt: Date | null;
  };

  /** Pool budget and balance alerting for the org's owner and opted-in managers (OrgAlertTypes.ts). */
  budgetAlerts?: IOrgBudgetAlerts | null;
  retentionPolicy?: OrganizationRetentionPolicy;
  retentionVersion?: number;
}
export interface IOrganizationDocument extends IOrganization, IShareableDocument {}

/**
 * Who counts as a member for org-scoped reporting over user-authored content, and where the two
 * populations that answer that question disagree.
 *
 * The org ACL - billing owner plus `users[]` rows granting read/write, the predicate behind
 * `findMembershipOrgIds` - is who the ORG says its members are. The stamp population is who
 * org-stamped content actually names: `Feedback.organizationId` is copied from the author's own
 * `User.organizationId` pointer at write time, never from `users[]`. A manager without a member row
 * or a seat whose ACL row lags therefore authors org-stamped
 * rows while matching no ACL row, and an ACL-derived `$in` drops those rows with nothing to show
 * for it. Callers scope on the union and surface the two one-sided lists rather than quietly
 * picking a population.
 */
export interface OrgMemberPopulation {
  /** Both populations unioned and deduplicated. Suitable for an `$in` filter. */
  userIds: string[];
  /** In the org's ACL, but with no `User.organizationId` pointing at this org. */
  aclOnly: string[];
  /** Pointed at this org by `User.organizationId`, but absent from the org's ACL. */
  stampOnly: string[];
}

export interface IOrganizationRepository
  extends
    IBaseRepository<IOrganizationDocument>,
    ICreditHolderMethods,
    ICreditHolderFlooredDebit,
    ICreditHolderCappedIncrement {
  shareable: IShareableStaticMethods<IOrganizationDocument>;

  /**
   * Search for organizations with filtering, sorting, and pagination
   *
   * @param query - Search query
   * @param filters - Filters for the search
   * @param pagination - Pagination options
   * @param orderBy - Sorting options
   */
  search: (
    query: string,
    filters: { personal?: boolean; name?: string; userId?: string },
    pagination: { page: number; limit: number },
    orderBy: { field: keyof IOrganizationDocument; direction: 'asc' | 'desc' }
  ) => Promise<{
    data: IOrganizationDocument[];
    hasMore: boolean;
    total: number;
  }>;
  /**
   * Find an organization by its Stripe customer ID
   *
   * @param stripeCustomerId - Stripe customer ID
   * @returns Organization document or null if not found
   */
  findByStripeCustomerId(stripeCustomerId: string): Promise<IOrganizationDocument | null>;

  /** Seat counts keyed by Stripe customer id, in one query. */
  findSeatsByStripeCustomerIds(stripeCustomerIds: string[]): Promise<Map<string, number>>;

  setPlanStorageLimit(organizationId: string, limitMb: number): Promise<boolean>;
  setStorageLimitOverride(organizationId: string, limitMb: number | null): Promise<IOrganizationDocument | null>;

  /**
   * Atomically add `bytes` (negative to refund) to the org's storage counter, floored at 0.
   * Same contract as IUserRepository.incrementCurrentStorage.
   */
  incrementCurrentStorage(organizationId: string, bytes: number): Promise<void>;

  /** Same contract as IUserRepository.setCurrentStorageIfUnchanged, for the org counter. */
  setCurrentStorageIfUnchanged(organizationId: string, expected: number, next: number): Promise<boolean>;

  /** The org's `currentStorageSize` (missing counts as 0), or null when the org does not exist. */
  findCurrentStorageSize(organizationId: string): Promise<number | null>;

  /** One keyset page of organization ids in `_id` order, starting after `afterId` (null = first page). */
  listOrganizationIdsAfter(afterId: string | null, limit: number): Promise<string[]>;

  /**
   * Atomically add a member and raise the seat ceiling to fit, in a single update (#1239).
   * Race-safe: idempotent on a duplicate add, and raises `seats` only to the post-add owner-inclusive
   * team size (owner + members, #1423; never a double-raise). The raise is clamped so that size stays
   * <= `ORGANIZATION_SUBSCRIPTION_MAX_SEATS` (#1424), so
   * a full org matches no doc and returns null - the caller routes that to 'at-capacity' rather than
   * growing a seat floor no `setSeats` value can satisfy. Returns the PRE-image (before/after seats are
   * derived from it), or null if the user is already a member, the org is gone, OR the org is at the
   * ceiling. Domain-signup auto-add path for orgs NOT billed through Stripe - it does not sync Stripe's
   * billed quantity (see `addMemberIfUnderCeiling`).
   */
  addMemberRaisingSeats(
    organizationId: string,
    member: IOrganizationDocument['users'][number],
    /** The resolved `teamPlanMaxSeats` setting; defaults to ORGANIZATION_SUBSCRIPTION_MAX_SEATS. */
    maxSeats?: number
  ): Promise<IOrganizationDocument | null>;

  /**
   * Atomically add a member only if it fits under the current seat ceiling, never raising it - the
   * domain-signup auto-add path for Stripe-billed orgs (#1239), where an out-of-band raise would
   * desync Stripe's billed quantity. Returns the PRE-image, or null if the user is already a member,
   * the org is gone, OR the org is at capacity (the caller re-reads to distinguish those).
   */
  addMemberIfUnderCeiling(
    organizationId: string,
    member: IOrganizationDocument['users'][number],
    /** Seats held back for outstanding named invites, so a link join cannot take one. Defaults to 0. */
    reservedSeats?: number
  ): Promise<IOrganizationDocument | null>;

  /**
   * IDs of every organization where the user's own role grants `permission` - the set
   * `orgMemberHasPermission` admits. Name the permission of the resource being listed.
   *
   * @param userId - The user ID
   * @param permission - What the caller needs to be allowed to manage
   * @returns Bare list of organization IDs, suitable for an `$in` filter
   */
  findIdsAdministeredBy(userId: string, permission: OrgPermission): Promise<string[]>;

  /**
   * IDs of every organization the user is a MEMBER of: the org's owner (`userId`) or a
   * `users[]` ACL row with read/write permission - the same membership arms
   * `shareable.findAllAccessible` grants on (groups deliberately excluded: org membership
   * is direct). Normalized strings, suitable for an `$in` filter. This is the authoritative
   * set lake authorization consumes (see AccessContext.organizationIds, #1674) - NOT
   * `user.organizationId`, which is a display preference.
   */
  findMembershipOrgIds(userId: string): Promise<string[]>;

  /**
   * IDs of every organization whose plan applies to the user: everything `findMembershipOrgIds`
   * returns PLUS orgs where the user is a manager (`adminUserIds`) without a member row. For plan/entitlement resolution ONLY - never feed it
   * into data access (lake scope, `AccessContext.organizationIds`).
   */
  findPlanHolderOrgIds(userId: string): Promise<string[]>;

  /**
   * Every user id whose org-stamped content belongs in this org's reports, plus the disagreement
   * between the two populations that define "belongs". See `OrgMemberPopulation`.
   */
  findMemberUserIds(organizationId: string): Promise<OrgMemberPopulation>;

  /**
   * IDs of every organization where the user holds admin RIGHTS over content:
   * `findIdsAdministeredBy(userId, 'manageContent')`, kept as a separate name for its data-lake callers. This is the org-admin set data-lake management
   * consults: an org admin may manage any lake scoped to that org (see `canManageLake`). Returns a
   * bare id list, suitable for an `$in` filter or membership test.
   */
  findIdsWithAdminRights(userId: string): Promise<string[]>;

  /**
   * Find an organization by its ID and user ID
   * @param id - The ID of the organization
   * @param userId - The ID of the user
   * @returns The organization document or null if not found
   */
  findByIdAndUserId(id: string, userId: string): Promise<IOrganizationDocument | null>;

  /**
   * Seed a zero-usage `userDetails` row for a member if absent (idempotent). Must be called wherever
   * membership is granted so `userDetails[]` stays in sync with `users[]`: `updateUserDetails` uses a
   * positional update that cannot create the row it positions on, so a member with no row tracks no
   * usage and escapes `maxCreditsPerMember` entirely.
   *
   * @param organizationId - The ID of the organization
   * @param member - The member identity to seed (id + email/name for the row's display fields)
   */
  ensureUserDetails(organizationId: string, member: { id: string; email: string; name: string }): Promise<void>;

  /**
   * Remove a member from users/userDetails and every role list (one targeted, idempotent update).
   * `block` also records them in `removedUserIds`.
   */
  removeMember(organizationId: string, userId: string, options?: { block?: boolean }): Promise<void>;
  /** Writes the official-publishing state and feed address; a duplicate address rejects with Mongo code 11000. */
  setOfficialPublishing(
    organizationId: string,
    state: { enabled: boolean; slug: string; verifiedAt: Date | null }
  ): Promise<void>;

  /** Drop the user from `removedUserIds` (idempotent). */
  clearRemovedMember(organizationId: string, userId: string): Promise<void>;

  /**
   * Give one member one role, a built-in or a custom role's id, keeping every role's holder list disjoint
   * (one atomic update; idempotent). Roles above Member match only while the user holds a
   * `users[]` row that confers membership, and a custom role only while it exists. Returns false when
   * nothing matched.
   */
  setMemberRole(organizationId: string, userId: string, role: OrgRoleRef): Promise<boolean>;

  /** Append a custom role. Returns false when the org already has ORG_CUSTOM_ROLE_LIMIT of them, or is gone. */
  addCustomRole(organizationId: string, role: OrgCustomRole): Promise<boolean>;

  /** Replace a custom role's name, description and permissions, leaving its holders. False when it is gone. */
  updateCustomRole(
    organizationId: string,
    role: Pick<OrgCustomRole, 'id' | 'name' | 'description' | 'permissions'>
  ): Promise<boolean>;

  /** Delete a custom role. False when it is gone or someone on the roster still holds it. */
  deleteCustomRole(organizationId: string, roleId: string): Promise<boolean>;

  /**
   * Set one member's monthly credit budget override (`userDetails[].maxCredits`; null inherits the
   * org default). Targeted positional `$set`; returns false when the member has no row to update or is no longer a member (owner, manager or a
   * `users[]` row). The repository's Mongo `$or` must stay in sync with `isCurrentOrgMember`.
   */
  setMemberMaxCredits(organizationId: string, userId: string, maxCredits: number | null): Promise<boolean>;

  /**
   * Record spend against a member's monthly budget within an organization, atomically resetting
   * the row first when its `periodStart` belongs to an earlier month.
   * The caller must ensure the row exists first (see `ensureUserDetails`); the positional update
   * cannot create a missing row and no-ops if one is absent.
   *
   * @param organizationId - The ID of the organization
   * @param userId - The ID of the user within the organization
   * @param updates - creditsDelta is added to the current period's usage; lastCreditUsedAt is set
   * @param now - clock for the period boundary (defaults to the current time)
   */
  updateUserDetails(
    organizationId: string,
    userId: string,
    updates: { creditsDelta?: number; lastCreditUsedAt?: Date },
    now?: Date
  ): Promise<void>;
}
