import type { IOrganizationDocument } from '../types/entities/OrganizationTypes';
import { canAdministerOrganization, canViewOrgMemberCredits, canViewOrgRoleDetails } from '../constants/organization';
import { orgCustomRoleOf, orgMemberHasPermission } from '../constants/orgRoles';
import { Permission } from '../types/entities/ShareableDocumentTypes';

/**
 * Response-boundary serializer for organization documents.
 *
 * SECURITY: sanitize at the response boundary, never at the model layer. BaseModel
 * repo methods return the raw doc and internal readers (billing flows, Stripe sync,
 * credit accounting) need the full record, so a model-level strip would break them.
 * Every handler that returns an organization to a client MUST route it through here.
 *
 * Shape by viewer:
 * - Everyone loses ORGANIZATION_SECRET_FIELDS.
 * - Whoever holds `manageMembers` (`canAdministerOrganization`) and site admins get every other field,
 *   minus what the two rules below withhold.
 * - A member whose `users[]` row holds `update` may edit the team profile (canEditOrgProfile in
 *   the client's orgTabAccess.ts), so they also get the settings fields.
 * - Any other viewer gets only ORGANIZATION_MEMBER_VISIBLE_FIELDS, plus whatever the two rules
 *   below grant them.
 * - `billingContact` goes only to a viewer whose role holds `manageBilling`, or a site admin.
 * - `budgetAlerts` and colleagues' credit fields go only to viewers `canViewOrgMemberCredits`
 *   admits (managePolicies or viewUsage, or a site admin); everyone keeps their own row's.
 * - Everyone on the team reads the custom roles' names (the Members tab shows them); their descriptions,
 *   permissions and holders go only to viewers `canViewOrgRoleDetails` admits (manageMembers or
 *   manageRoles, or a site admin). A holder also gets their own role's permissions and their own entry
 *   on it, which the client's permission checks read.
 * - Colleagues' contact fields go only to the owner, current managers and site admins: a plain
 *   member sees colleagues' names, not their emails.
 *
 * The websocket data-subscribe projection (apps/client/server/websocket/dataSubscribeFieldLimits.ts)
 * applies the same rules per group: canAdministerOrganization for ORGANIZATION_ADMINISTRATOR_ONLY_FIELDS
 * and ORGANIZATION_MEMBER_CONTACT_FIELDS, canViewOrgMemberCredits for `budgetAlerts` and
 * ORGANIZATION_MEMBER_CREDIT_FIELDS, canViewOrgRoleDetails for ORGANIZATION_CUSTOM_ROLE_DETAIL_FIELDS;
 * keep the lists and that projection in sync.
 *
 * Callers pass a hydrated Mongoose doc (normalized via toJSON here) or a plain object.
 */

export const ORGANIZATION_SECRET_FIELDS = [
  'stripeCustomerId',
  'signupGrantUnlockCount',
  'signupInviteBonusCount',
] as const;
/** Withheld over REST from everyone without `manageBilling` (owner, billing managers) or platform admin. */
export const ORGANIZATION_OWNER_ONLY_FIELDS = ['billingContact'] as const;
/** Per-member credit paths withheld from everyone `canViewOrgMemberCredits` refuses. */
export const ORGANIZATION_MEMBER_CREDIT_FIELDS = [
  'userDetails.usedCredits',
  'userDetails.maxCredits',
  'userDetails.lastCreditUsedAt',
  'userDetails.periodStart',
] as const;
/**
 * Per-member contact paths: a viewer who is not an owner, current manager or site admin sees them on
 * their own row only (the websocket projection, which cannot keep one row, drops them on every row).
 * The roster route applies the same rule through `organizationRosterScope` (serializers/toSafeUser.ts).
 */
export const ORGANIZATION_MEMBER_CONTACT_FIELDS = ['userDetails.email'] as const;

/** Custom-role paths withheld from everyone `canViewOrgRoleDetails` refuses, who see `id` and `name` only. */
export const ORGANIZATION_CUSTOM_ROLE_DETAIL_FIELDS = [
  'customRoles.description',
  'customRoles.permissions',
  'customRoles.memberUserIds',
] as const;

type OrganizationField = keyof IOrganizationDocument;

/**
 * What a plain member receives. The client computes role and membership checks from `userId`,
 * the role lists and `users`, so those stay; the rest backs the Overview,
 * Members tab, account switcher, the member's own budget notice and the model-catalog refresh in
 * OrgModelCatalogSync.
 */
export const ORGANIZATION_MEMBER_VISIBLE_FIELDS = [
  'id',
  'createdAt',
  'updatedAt',
  'name',
  'description',
  'personal',
  'logo',
  'logoFileId',
  'userId',
  'users',
  'coOwnerUserIds',
  'adminUserIds',
  'billingManagerUserIds',
  'customRoles',
  'slug',
  'officialPublishing',
  'publisherUserIds',
  'userDetails',
  'seats',
  'currentCredits',
  'maxCreditsPerMember',
  'mfaPolicy',
  'retentionPolicy',
  'modelPolicy',
] as const satisfies readonly OrganizationField[];

/** Withheld from plain members; the websocket projection excludes these by name. */
export const ORGANIZATION_ADMINISTRATOR_ONLY_FIELDS = [
  'allowedGroupTypes',
  'removedUserIds',
  'accountSegment',
  'systemPrompt',
  'storageLimit',
  'storageLimitOverride',
  'planStorageLimit',
  'currentStorageSize',
  'serviceAccountUserId',
  'redactPushContent',
  'sharingPolicy',
  'budgetAlerts',
  'retentionVersion',
  'lastCreditsPurchasedAt',
  'preferredModel',
  'preferredImageModel',
  'temperature',
  'maxTokens',
  'isGlobalRead',
  'isGlobalWrite',
  'groups',
] as const satisfies readonly OrganizationField[];

// Fails to compile when an organization field is added without deciding who may read it.
type UnclassifiedOrganizationField = Exclude<
  OrganizationField,
  | (typeof ORGANIZATION_MEMBER_VISIBLE_FIELDS)[number]
  | (typeof ORGANIZATION_ADMINISTRATOR_ONLY_FIELDS)[number]
  | (typeof ORGANIZATION_SECRET_FIELDS)[number]
  | (typeof ORGANIZATION_OWNER_ONLY_FIELDS)[number]
>;
const organizationFieldsAreClassified: [UnclassifiedOrganizationField] extends [never] ? true : never = true;
void organizationFieldsAreClassified;

const MEMBER_VISIBLE_FIELD_SET: ReadonlySet<string> = new Set([...ORGANIZATION_MEMBER_VISIBLE_FIELDS, '_id']);

/**
 * The admin grants are optional; pass them (orgViewerOf) where an `orgs:manage` delegate should see what
 * an org manager sees. Without them a delegate sees the member view.
 */
export type OrgViewer = {
  userId?: string | null;
  isAdmin?: boolean | null;
  adminPermissions?: readonly string[] | null;
  roleAdminPermissions?: readonly string[] | null;
};

export const orgViewerOf = (user: {
  id: string;
  isAdmin?: boolean | null;
  adminPermissions?: readonly string[] | null;
  roleAdminPermissions?: readonly string[] | null;
}): OrgViewer => ({
  userId: user.id,
  isAdmin: user.isAdmin,
  adminPermissions: user.adminPermissions,
  roleAdminPermissions: user.roleAdminPermissions,
});

type OrgLike = (Partial<IOrganizationDocument> & { _id?: unknown; toJSON?: () => unknown }) | null | undefined;

export function toSafeOrganization(org: OrgLike, viewer: OrgViewer): Record<string, unknown> | null {
  if (!org) return null;
  // Match what Express would serialize (toJSON runs virtuals/id), then strip.
  const plain: Partial<IOrganizationDocument> =
    typeof (org as { toJSON?: unknown }).toJSON === 'function'
      ? (org as { toJSON: () => Partial<IOrganizationDocument> }).toJSON()
      : (org as Partial<IOrganizationDocument>);
  const isSiteAdmin = !!viewer?.isAdmin;
  const actor =
    viewer?.userId != null
      ? {
          id: viewer.userId,
          isAdmin: isSiteAdmin,
          adminPermissions: viewer.adminPermissions,
          roleAdminPermissions: viewer.roleAdminPermissions,
        }
      : null;
  const roles =
    plain.userId != null
      ? {
          userId: plain.userId,
          coOwnerUserIds: plain.coOwnerUserIds,
          adminUserIds: plain.adminUserIds,
          billingManagerUserIds: plain.billingManagerUserIds,
          customRoles: plain.customRoles,
          users: plain.users,
        }
      : null;
  const administers = isSiteAdmin || (actor !== null && roles !== null && canAdministerOrganization(actor, roles));
  const canViewBillingContact =
    isSiteAdmin || (actor !== null && roles !== null && orgMemberHasPermission(roles, actor.id, 'manageBilling'));
  const canViewMemberCredits =
    isSiteAdmin || (actor !== null && roles !== null && canViewOrgMemberCredits(actor, roles));

  const editsProfile =
    actor !== null &&
    (plain.users ?? []).some(row => row.userId === actor.id && row.permissions?.includes(Permission.update));

  const o: Record<string, unknown> =
    administers || editsProfile
      ? { ...plain }
      : Object.fromEntries(
          Object.entries(plain).filter(
            ([field]) =>
              MEMBER_VISIBLE_FIELD_SET.has(field) ||
              (field === 'billingContact' && canViewBillingContact) ||
              (field === 'budgetAlerts' && canViewMemberCredits)
          )
        );

  for (const f of ORGANIZATION_SECRET_FIELDS) delete o[f];
  if (!canViewBillingContact) {
    for (const f of ORGANIZATION_OWNER_ONLY_FIELDS) delete o[f];
  }
  if (!canViewMemberCredits) delete o.budgetAlerts;
  if ((!canViewMemberCredits || !administers) && Array.isArray(o.userDetails)) {
    // Credit fields follow canViewOrgMemberCredits; colleagues' emails stay with the administrators.
    const hiddenPaths = [
      ...(canViewMemberCredits ? [] : ORGANIZATION_MEMBER_CREDIT_FIELDS),
      ...(administers ? [] : ORGANIZATION_MEMBER_CONTACT_FIELDS),
    ];
    o.userDetails = o.userDetails.map(details => {
      // A member keeps their own row: the budget warning reads it from this response.
      if (viewer?.userId != null && String(details.id) === viewer.userId) return details;
      const row = { ...details };
      for (const path of hiddenPaths) {
        delete row[path.slice('userDetails.'.length)];
      }
      return row;
    });
  }

  const canViewRoleDetails = isSiteAdmin || (actor !== null && roles !== null && canViewOrgRoleDetails(actor, roles));
  if (!canViewRoleDetails && plain.customRoles) {
    const ownRoleId = actor && roles ? orgCustomRoleOf(roles, actor.id)?.id : undefined;
    // Rebuilt from an allowlist, so a field added to custom roles later is withheld until listed here.
    o.customRoles = plain.customRoles.map(({ id, name, permissions }) =>
      actor && id === ownRoleId ? { id, name, permissions, memberUserIds: [actor.id] } : { id, name }
    );
  }

  return o;
}

/** Array convenience; drops null/undefined entries. */
export function toSafeOrganizations(orgs: OrgLike[] | null | undefined, viewer: OrgViewer): Record<string, unknown>[] {
  return (orgs ?? []).map(o => toSafeOrganization(o, viewer)).filter((o): o is Record<string, unknown> => o !== null);
}
