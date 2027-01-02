import { trackExploreListingHandover } from '@bike4mind/server-utils/services/publish/exploreListingLog';
import { outboundActionGate } from '@server/auth/assertOutboundActionAllowed';
import { publishedArtifactRepository } from '@bike4mind/database/models/content/PublishedArtifactModel';
import { orgArtifactRoleRepository } from '@bike4mind/database/models/content/OrgArtifactRoleModel';
import { z } from 'zod';
import { getRoster } from '@bike4mind/services/organizationService/getUsers';
import { addMember } from '@bike4mind/services/organizationService/addMember';
import { leave as leaveOrganization } from '@bike4mind/services/organizationService/leave';
import { baseApi } from '@server/middlewares/baseApi';
import { assertDataLakeShareScope } from '@bike4mind/server-utils/dataLakes/dataLakeScopes';
import { lakeConfigAuditPrincipal } from '@server/dataLakes/lakeConfigAuditPrincipal';
import { withTransaction } from '@bike4mind/db-core';
import { dataLakeRepository } from '@bike4mind/database/models/ai/DataLakeModel';
import { dataLakeAccessGrantRepository } from '@bike4mind/database/models/ai/DataLakeAccessGrantModel';
import { dataLakeGrantOfferRepository } from '@bike4mind/database/models/ai/DataLakeGrantOfferModel';
import { lakeConfigAuditDb } from '@bike4mind/server-utils/dataLakes/lakeConfigAuditDb';
import { BadRequestError, ForbiddenError } from '@bike4mind/server-utils/utils/errors';
import { logEvent } from '@bike4mind/server-utils/utils/analyticsLog';
import { reportAndNotifyKeptPersonalLakeShares } from '@server/utils/keptPersonalLakeSharesNotifier';
import { refreshSeatEntitlements } from '@server/organizations/refreshSeatEntitlements';
import { rescopeUserSubscriptions } from '@server/websocket/rescopeUserSubscriptions';
import {
  hasAdminPermission,
  OrganizationEvents,
  organizationRosterScope,
  toSafeUser,
  toSafeUsers,
  orgViewerOf,
  toSafeOrganization,
  safeUserResponseSchema,
  organizationRosterResponseSchema,
  orgCustomRoleOf,
} from '@bike4mind/common';
import { respond } from '@server/utils/respond';
import { recordOrganizationRead } from '@server/utils/orgReadAudit';
import { Request } from 'express';
import { organizationRepository } from '@bike4mind/database/models/infra/admin/OrganizationModel';
import { userApiKeyRepository } from '@bike4mind/database/models/auth/UserApiKeyModel';
import { userRepository } from '@bike4mind/database/models/auth/UserModel';
import { groupRepository } from '@bike4mind/database/models/social/GroupModel';

// No `force` here, deliberately. The service still accepts a seat-ceiling override for the
// platform-admin migration path, but a client must never be able to set it and enroll past the
// seats the org has paid for. Zod strips unknown keys, so a request body carrying `force` has it
// dropped here and it never reaches the service.
//
// Not `.strict()`: this route's declared body type is `{name, email, level}`, so rejecting unknown
// keys would 400 callers sending fields the route has always ignored. Stripping is what closes the
// bypass; rejecting would only change who else breaks.
const addMemberBodySchema = z.object({
  userId: z.string().optional(),
  email: z.string().optional(),
});

const handler = baseApi()
  .get(async (req, res) => {
    const { id: organizationId } = req.query;

    const { organization, users } = await getRoster(
      req.user,
      { id: organizationId as string },
      { db: { organizations: organizationRepository, users: userRepository } }
    );
    await recordOrganizationRead(req, [organization], { view: 'roster' });

    const roster = toSafeUsers(users, organizationRosterScope(req.user, organization)).map(user => {
      const role = orgCustomRoleOf(organization, user.id);
      return { ...user, customRole: role && { id: role.id, name: role.name } };
    });
    return respond(res, organizationRosterResponseSchema, roster);
  })
  .post(
    outboundActionGate(),
    async (req: Request<{}, {}, { name: string; email: string; level: string }, { id?: string }>, res) => {
      const { id: userId } = req.user;
      const { id: organizationId } = req.query;

      if (!organizationId) {
        throw new BadRequestError('Organization ID is required');
      }

      // Adding an existing account directly, without an invite it accepts, needs a full admin or an
      // orgs:manage delegate. Org owners and managers add people through invitations (sharingService).
      // Checked before any lookup. Keep in sync with addUser.ts, which applies the same rule.
      if (!hasAdminPermission(req.user, 'orgs:manage')) {
        throw new ForbiddenError('Members join an organization by accepting an invitation');
      }

      const body = addMemberBodySchema.parse(req.body);
      const { user: newMember } = await withTransaction(async () =>
        addMember(
          req.user,
          { organizationId, ...body },
          {
            db: {
              organizations: organizationRepository,
              users: userRepository,
            },
            logger: req.logger,
          }
        )
      );

      await logEvent(
        {
          userId,
          type: OrganizationEvents.ADD_ORG_MEMBER,
          metadata: {
            organizationId,
            userId: newMember.id,
            memberEmail: newMember.email || '',
            memberLevel: newMember.level,
          },
        },
        { ability: req.ability, organizationAuditActorUserId: req.user.impersonatedBy ?? req.user.id }
      );

      return respond(res, safeUserResponseSchema, toSafeUser(newMember, 'same-org'));
    }
  )
  .delete(async (req, res) => {
    // In-handler rather than on `baseApi()`, so GET and POST above keep their current scope
    // behaviour: only this method changes who can reach a data lake. Leaving an org expires the
    // departing member's grants on its lakes and can pass ownership of lakes they created to the
    // billing owner, which is what `datalake:share` is defined for. A scope-less route is
    // fail-OPEN, so any valid key satisfied it before. No-ops for a session caller.
    assertDataLakeShareScope(req);

    // Transaction: org-membership removal, lapsing the member's data-lake grants on this org's
    // lakes, and clearing the user's organizationId must commit atomically, or a failure between
    // them leaves a stale organizationId or live grants on an org the user has left. Mirrors
    // addMember above.
    const recordExploreHandover = await trackExploreListingHandover(String(req.query.id), req.user.id, req.logger);
    const organization = await withTransaction(() =>
      leaveOrganization(
        req.user,
        { ...(req.query as any) },
        {
          db: {
            organizations: organizationRepository,
            users: userRepository,
            groups: groupRepository,
            dataLakes: dataLakeRepository,
            dataLakeAccessGrants: dataLakeAccessGrantRepository,
            grantOffers: dataLakeGrantOfferRepository,
            userApiKeys: userApiKeyRepository,
            publishedArtifacts: publishedArtifactRepository,
            orgArtifactRoles: orgArtifactRoleRepository,
            ...lakeConfigAuditDb,
          },
          // See the sibling removal route: a key-driven departure must be attributed to the KEY,
          // with the human kept findable, not recorded as a direct user action.
          auditPrincipal: lakeConfigAuditPrincipal(req.user, req.apiKeyInfo),
          logger: req.logger,
        }
      )
    );

    // After the commit, as on the removal route. The leaver gets no count back: they already know
    // what they were shared.
    await refreshSeatEntitlements(req.user.id);
    await rescopeUserSubscriptions([req.user.id], req.logger);
    await recordExploreHandover();
    await reportAndNotifyKeptPersonalLakeShares(req.user.id, organization, req.logger);

    await logEvent(
      {
        userId: req.user.id,
        type: OrganizationEvents.LEAVE_ORG,
        metadata: {
          userId: req.user.id,
          organizationId: organization.id,
        },
      },
      { ability: req.ability, organizationAuditActorUserId: req.user.impersonatedBy ?? req.user.id }
    );

    return res.json(toSafeOrganization(organization, orgViewerOf(req.user)));
  });

export const config = {
  api: {
    externalResolver: true,
  },
};

export default handler;
