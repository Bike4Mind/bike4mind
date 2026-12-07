// GET /api/organizations
// Index route to get all organizations

import { ApiKeyScope, ForbiddenError, hasAdminPermission, isFullAdmin } from '@bike4mind/common';
import { refuseExchangeKey } from '@server/auth/refuseExchangeKey';
import { assertApiKeyScope } from '@bike4mind/server-utils/middlewares/apiKeyScopeGate';
import { baseApi } from '@server/middlewares/baseApi';
import { Request } from 'express';
import qs from 'qs';
import { organizationRepository } from '@bike4mind/database/models/infra/admin/OrganizationModel';
import { userRepository } from '@bike4mind/database/models/auth/UserModel';
import { search as searchOrganizations } from '@bike4mind/services/organizationService/search';
import { create as createOrganization } from '@bike4mind/services/organizationService/create';
import { orgViewerOf, toSafeOrganization, toSafeOrganizations } from '@bike4mind/common';
import { requireAdminPermission } from '@server/middlewares/adminApi';
import { recordAdminActionFromRequest } from '@bike4mind/server-utils/utils/adminAudit';
import { attachOrganizationLogos } from '@server/organizations/attachOrganizationLogos';
import { recordOrganizationRead } from '@server/utils/orgReadAudit';

const FULL_ADMIN_CREATE_FIELDS = ['seats', 'billingOwnerId', 'personal'] as const;

const handler = baseApi({
  requiredScopes: [ApiKeyScope.ME_READ, ApiKeyScope.ADMIN],
  grandfatherLegacyKeys: true,
})
  .get<Request<{}, {}, {}, Record<string, string>>>(async (req, res) => {
    if (refuseExchangeKey(req, res)) return;
    const user = req.user;

    const params = qs.parse(req.query) as any;
    // Scope callers without orgs:manage to their own organizations so this search cannot enumerate
    // other tenants. The admin Organizations tab (full admins and orgs:manage delegates) lists across tenants.
    if (!hasAdminPermission(user, 'orgs:manage')) {
      params.filters = { ...(params.filters ?? {}), userId: user.id };
    }

    const result = await searchOrganizations(user, params, {
      db: {
        organizations: organizationRepository,
      },
    });
    await recordOrganizationRead(req, result.data, { view: 'list' });

    return res.json({
      ...result,
      data: await attachOrganizationLogos(toSafeOrganizations(result.data, orgViewerOf(user))),
    });
  })
  .post(async (req, res) => {
    if (refuseExchangeKey(req, res)) return;
    assertApiKeyScope(req, [ApiKeyScope.ADMIN], 'This API key cannot create organizations; admin:* is required', {
      grandfatherLegacyKeys: true,
    });
    // orgs:manage only: creating an org also re-points the caller's own billing/scope to it when they
    // have none (#1405), and this org starts at 0 credits (#1428). The only caller today is the
    // admin panel's Create Organization action; gate the route so a stray authenticated caller
    // can't create an org and silently move their own spend onto an unfunded balance.
    requireAdminPermission(req, 'orgs:manage');
    // Seats are a credits:adjust decision, and a billing owner or personal org re-points another
    // account's billing, so a delegate creates a plain organization it owns.
    if (!isFullAdmin(req.user) && FULL_ADMIN_CREATE_FIELDS.some(field => req.body?.[field] !== undefined)) {
      throw new ForbiddenError(`Only full administrators can set ${FULL_ADMIN_CREATE_FIELDS.join(', ')}`);
    }

    const organization = await createOrganization(
      req.user,
      {
        ...req.body,
        stripeCustomerId: null,
      },
      {
        db: {
          organizations: organizationRepository,
          users: userRepository,
        },
        logger: req.logger,
      }
    );

    await recordAdminActionFromRequest(req, {
      action: 'org.created',
      target: { kind: 'organization', id: organization.id, displayName: organization.name },
      summary: `created organization ${organization.name}`,
    });

    return res.status(201).json(toSafeOrganization(organization, orgViewerOf(req.user)));
  });

export const config = {
  api: {
    externalResolver: true,
  },
};

export default handler;
