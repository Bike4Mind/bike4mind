import { z } from 'zod';
import {
  CREDITS_PAGE_READ,
  orgAclRowConfersMembership,
  type IOrganizationDocument,
  type IOrganizationEntitlementGrant,
} from '@bike4mind/common';
import { organizationRepository, withTransaction } from '@bike4mind/database';
import { getActiveSubscriptionsForOrganization } from '@bike4mind/server-utils/entitlements/activeSubscriptions';
import { entitlementsForPaidSubscription } from '@bike4mind/server-utils/entitlements/paidStanding';
import {
  applyImpliedEntitlements,
  entitlementsForPriceIds,
  normalizeTag,
  ORGANIZATION_GRANTABLE_ENTITLEMENT_KEYS,
} from '@bike4mind/server-utils/lib/entitlements/registry';
import { BadRequestError, ConflictError, NotFoundError } from '@bike4mind/server-utils/utils/errors';
import { parseAdminActionReason, recordAdminActionFromRequest } from '@bike4mind/server-utils/utils/adminAudit';
import { assertDelegateCanCreditOrganization } from '@server/admin/creditGrants/delegateTargets';
import { adminApi } from '@server/middlewares/adminApi';
import { asyncHandler } from '@server/middlewares/asyncHandler';
import { refreshSeatEntitlements } from '@server/organizations/refreshSeatEntitlements';

const MAX_KEYS = 200;
const REFRESH_BATCH_SIZE = 25;

const keyListSchema = z
  .array(z.string().trim().min(1).max(200))
  .max(MAX_KEYS)
  .transform(keys => [...new Set(keys.map(normalizeTag))].sort());

const bodySchema = z.object({ entitlements: keyListSchema, expectedEntitlements: keyListSchema });

const storedKeys = (grants: readonly IOrganizationEntitlementGrant[]): string[] => grants.map(({ key }) => key).sort();

const sameKeys = (a: readonly string[], b: readonly string[]): boolean =>
  a.length === b.length && a.every((key, index) => key === b[index]);

/** Everyone who holds the organization's products. Must match `findPlanHolderOrgIds`, which resolves them. */
const productHolderIds = (organization: IOrganizationDocument): string[] => [
  ...new Set(
    [
      organization.userId,
      ...(organization.adminUserIds ?? []),
      ...(organization.users ?? []).filter(orgAclRowConfersMembership).map(member => member.userId),
    ].filter(Boolean)
  ),
];

async function findTeamOrganization(id: string | undefined): Promise<IOrganizationDocument> {
  if (!id) throw new BadRequestError('Organization id is required');
  const organization = await organizationRepository.findById(id);
  if (!organization) throw new NotFoundError('Organization not found');
  if (organization.personal) throw new BadRequestError('Personal organizations cannot be given product access');
  return organization;
}

async function refreshProductHolders(organization: IOrganizationDocument): Promise<void> {
  const userIds = productHolderIds(organization);
  for (let start = 0; start < userIds.length; start += REFRESH_BATCH_SIZE) {
    await Promise.all(userIds.slice(start, start + REFRESH_BATCH_SIZE).map(refreshSeatEntitlements));
  }
}

/**
 * GET/PUT /api/admin/organizations/[id]/product-access - the products every member of an organization holds.
 * The PUT is the only writer of `grantedEntitlements`. It confers keys only: no plan, seats or credits, and
 * it works whether or not the organization has a plan.
 */
const handler = adminApi({
  auth: 'jwtOnly',
  adminPermissions: { GET: CREDITS_PAGE_READ, PUT: 'credits:adjust' },
})
  .get(
    asyncHandler<{}, unknown, unknown, { id?: string }>(async (req, res) => {
      const organization = await findTeamOrganization(req.query.id);
      const [grants, subscriptions] = await Promise.all([
        organizationRepository.getEntitlementGrants(organization.id),
        getActiveSubscriptionsForOrganization(organization.id),
      ]);

      return res.status(200).json({
        entitlements: storedKeys(grants),
        grantable: ORGANIZATION_GRANTABLE_ENTITLEMENT_KEYS,
        planEntitlements: applyImpliedEntitlements([
          ...entitlementsForPriceIds(subscriptions.map(({ priceId }) => priceId)),
          ...entitlementsForPaidSubscription(subscriptions),
        ]),
        memberCount: productHolderIds(organization).length,
      });
    })
  )
  .put(
    asyncHandler<{}, unknown, unknown, { id?: string }>(async (req, res) => {
      const parsedBody = bodySchema.safeParse(req.body);
      if (!parsedBody.success) {
        throw new BadRequestError('Invalid request body: expected { entitlements, expectedEntitlements, reason }');
      }
      const { entitlements, expectedEntitlements } = parsedBody.data;
      const reason = parseAdminActionReason((req.body as { reason?: unknown }).reason);

      const organization = await findTeamOrganization(req.query.id);
      await assertDelegateCanCreditOrganization(req.user, organization, 'change product access for');

      const changed = await withTransaction(async () => {
        const grants = await organizationRepository.getEntitlementGrants(organization.id);
        const before = storedKeys(grants);
        if (!sameKeys(before, expectedEntitlements)) {
          throw new ConflictError('Product access changed since you opened this. Reopen it and try again.');
        }

        const added = entitlements.filter(key => !before.includes(key));
        const removed = before.filter(key => !entitlements.includes(key));
        if (added.length === 0 && removed.length === 0) return false;

        const ungrantable = added.filter(key => !ORGANIZATION_GRANTABLE_ENTITLEMENT_KEYS.includes(key));
        if (ungrantable.length > 0) {
          throw new BadRequestError(`These products cannot be granted: ${ungrantable.join(', ')}`);
        }

        const grantedBy = req.user.impersonatedBy ?? req.user.id;
        const grantedAt = new Date();
        await organizationRepository.setEntitlementGrants(organization.id, [
          ...grants.filter(({ key }) => entitlements.includes(key)),
          ...added.map(key => ({ key, grantedBy, grantedAt })),
        ]);

        await recordAdminActionFromRequest(req, {
          action: 'org.product_access.changed',
          target: { kind: 'organization', id: organization.id, displayName: organization.name },
          organizationId: organization.id,
          summary: [
            added.length > 0 && `added product access: ${added.join(', ')}`,
            removed.length > 0 && `removed product access: ${removed.join(', ')}`,
          ]
            .filter(Boolean)
            .join('; '),
          reason,
          changes: [{ field: 'grantedEntitlements', before, after: entitlements }],
        });
        return true;
      });

      if (changed) await refreshProductHolders(organization);

      return res.status(200).json({ entitlements });
    })
  );

export const config = {
  api: {
    externalResolver: true,
  },
};

export default handler;
