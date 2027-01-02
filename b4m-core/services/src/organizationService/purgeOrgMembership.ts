import {
  IGroupRepository,
  IUserApiKeyRepository,
  IUserRepository,
  withoutOrgCustomRoleHolders,
  type OrgCustomRole,
} from '@bike4mind/common';
import {
  lapseDepartedMemberLakeAccess,
  type LakeAccessLapseTrigger,
  type LapseDepartedMemberLakeAccessAdapters,
  type LapsingOrganization,
} from '../dataLakeService/lapseDepartedMemberLakeAccess';

export interface OrgArtifactRoleDepartureAdapter {
  deleteForDepartedMember(organizationId: string, userId: string): Promise<number>;
}

export interface PurgeOrgMembershipAdapters extends LapseDepartedMemberLakeAccessAdapters {
  db: LapseDepartedMemberLakeAccessAdapters['db'] & {
    groups: Pick<IGroupRepository, 'findByOrganization'>;
    users: Pick<IUserRepository, 'removeGroupsFromUser'>;
    userApiKeys: Pick<IUserApiKeyRepository, 'revokeLiveOrgBilledByUserId'>;
    publishedArtifacts: {
      transferOrgTierOwnership(organizationId: string, fromUserId: string, toUserId: string): Promise<number>;
    };
    orgArtifactRoles: OrgArtifactRoleDepartureAdapter;
  };
  /**
   * Who the audit trail should name when the caller is an API key rather than a browser session.
   * Rides on the adapters alongside `logger` for the same reason: it is a request-scoped fact the
   * route resolves (`lakeConfigAuditPrincipal(req.user, req.apiKeyInfo)`) and the service must not
   * infer. Omitted for a session caller, where `recordLakeConfigChange`'s own derivation is right.
   * Without it a key-driven departure records `principalKind: 'user'` and the key id is lost, so a
   * scripted access change reads as a direct human action.
   */
  auditPrincipal?: LakeAccessLapseTrigger['auditPrincipal'];
}

/**
 * The org fields a purge prunes. Callers persist them via `organizations.removeMember`, which
 * computes the same pull atomically; assign these onto the in-memory org only for the returned value.
 */
export interface PurgedOrgMembershipFields {
  coOwnerUserIds: string[];
  adminUserIds: string[];
  billingManagerUserIds: string[];
  customRoles: OrgCustomRole[];
  publisherUserIds: string[];
  /** Keys billed to this org that the purge disabled; the member's personal keys are never touched. */
  revokedOrgBilledApiKeyIds: string[];
  /** Pages in the org's namespace that passed to the successor. */
  transferredPageCount: number;
}

export const ORG_MEMBERSHIP_ENDED_REVOKE_REASON = 'org-membership-ended';

/**
 * Strip an org's footprint from a member who is leaving or being removed. Shared by the two
 * single-member departure paths - `leave` (voluntary) and `revokeAccess` (involuntary) - so those
 * two cannot drift apart. Whole-org teardown does NOT route through here: `deleteOrganization`
 * ends every membership at once and lapses lake access through `lapseDissolvedOrganizationLakeAccess`
 * instead, which must stay consistent with the lake step below.
 * What it does, for one departing member:
 *   - pull the org's live group ids from the member's `user.groups[]` (a real DB write),
 *   - end the member's data-lake access on this org's lakes, passing on ownership of any lake they
 *     created so it does not fall back to them (a real DB write),
 *   - disable the member's API keys billed to this org, which would otherwise keep spending the
 *     org's credits after the membership ended (a real DB write; not undoable),
 *   - pass the pages they published into the org's namespace to `pageSuccessorUserId` (the billing
 *     owner unless the caller names a current member), since page management is authorized by
 *     `ownerId` alone (a real DB write),
 *   - delete their roles on the organization's artifacts, so rejoining does not bring them back (a real DB
 *     write; `adminUpdateUser` and `deleteOrganization` do the same on their own paths), AND
 *   - compute `coOwnerUserIds`, `adminUserIds`, `billingManagerUserIds`, `customRoles` and
 *     `publisherUserIds` with the member removed and RETURN them.
 *
 * Neither `user.groups[]` nor `adminUserIds` carries an org qualifier, so a member who keeps them
 * after removal retains both group-shared data access and org-admin authority. (`assertCanManageOrgGroups`
 * also requires current org membership, not just `adminUserIds` - but that check reads
 * `organization.users`, which THIS purge doesn't touch, so it is not a substitute for pruning
 * `adminUserIds` here.)
 *
 * The same goes for lake authority: `findIdsWithAdminRights` (an `adminUserIds` entry with a `users[]`
 * row) feeds `administeredOrgIds` and therefore `canManageLake`'s org rung; dropping the row already
 * revokes that, so pruning the entry here is defence in depth.
 *
 * Lake access belongs here for the same reason: grants carry no membership qualifier either, so a
 * role held on one of this org's lakes outlived the membership it was issued for. Putting the step
 * in this shared place (rather than in each caller) is what stops the two departure paths from
 * drifting apart, exactly as for the group purge. The lake adapters are REQUIRED, not optional, so
 * a future caller cannot silently opt out of the revocation half.
 *
 * Takes the whole `organization` rather than its id because the lake step needs the billing owner
 * (`organization.userId`) as the successor for a lake the departing member created.
 *
 * Returns the pruned fields rather than mutating in place and returning void. The caller MUST pair
 * this with `organizations.removeMember` (which persists the admin half), so a future caller
 * cannot silently get the unsafe half (group access dropped, admin authority retained). Idempotent - safe under a withTransaction
 * retry, including both halves of the lake step - by two different mechanisms, so both are worth
 * stating: a retry's `listByPrincipal(..., { activeAsOf })` no longer matches the row phase 1 just
 * expired, so it re-stamps nothing; and the successor grant phase 2 wrote makes phase 2's "another
 * active owner already exists" guard true, so ownership passes on exactly once. Neither half
 * records a duplicate audit event.
 *
 * NOTE: clearing the departing member's selected `organizationId` is NOT part of this shared
 * step - `leave` and `revokeAccess` each do it themselves, because they hold the member's document
 * at different points (leave has the acting user, revoke must fetch the target).
 */
export async function purgeOrgMembershipArtifacts(
  targetUserId: string,
  organization: LapsingOrganization & {
    coOwnerUserIds?: string[];
    adminUserIds?: string[];
    billingManagerUserIds?: string[];
    customRoles?: OrgCustomRole[];
    publisherUserIds?: string[];
  },
  triggeredBy: LakeAccessLapseTrigger,
  adapters: PurgeOrgMembershipAdapters,
  pageSuccessorUserId: string = organization.userId
): Promise<PurgedOrgMembershipFields> {
  const orgGroups = await adapters.db.groups.findByOrganization(organization.id);
  await adapters.db.users.removeGroupsFromUser(
    targetUserId,
    orgGroups.map(group => group.id)
  );
  await lapseDepartedMemberLakeAccess(
    targetUserId,
    organization,
    { ...triggeredBy, auditPrincipal: triggeredBy.auditPrincipal ?? adapters.auditPrincipal },
    adapters
  );
  const revokedOrgBilledApiKeyIds = await adapters.db.userApiKeys.revokeLiveOrgBilledByUserId(
    targetUserId,
    organization.id,
    { revokedBy: triggeredBy.userId, revokedReason: ORG_MEMBERSHIP_ENDED_REVOKE_REASON }
  );
  await adapters.db.orgArtifactRoles.deleteForDepartedMember(organization.id, targetUserId);
  const transferredPageCount = await adapters.db.publishedArtifacts.transferOrgTierOwnership(
    organization.id,
    targetUserId,
    pageSuccessorUserId
  );
  return {
    coOwnerUserIds: (organization.coOwnerUserIds ?? []).filter(id => id !== targetUserId),
    adminUserIds: (organization.adminUserIds ?? []).filter(id => id !== targetUserId),
    billingManagerUserIds: (organization.billingManagerUserIds ?? []).filter(id => id !== targetUserId),
    customRoles: withoutOrgCustomRoleHolders(organization.customRoles, [targetUserId]),
    publisherUserIds: (organization.publisherUserIds ?? []).filter(id => id !== targetUserId),
    revokedOrgBilledApiKeyIds,
    transferredPageCount,
  };
}
