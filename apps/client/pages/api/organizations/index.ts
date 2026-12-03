// GET /api/organizations
// Index route to get all organizations

import { ApiKeyScope } from '@bike4mind/common';
import { refuseExchangeKey } from '@server/auth/refuseExchangeKey';
import { assertApiKeyScope } from '@bike4mind/server-utils/middlewares/apiKeyScopeGate';
import { baseApi } from '@server/middlewares/baseApi';
import { Request } from 'express';
import qs from 'qs';
import { organizationRepository } from '@bike4mind/database/models/infra/admin/OrganizationModel';
import { userRepository } from '@bike4mind/database/models/auth/UserModel';
import { search as searchOrganizations } from '@bike4mind/services/organizationService/search';
import { create as createOrganization } from '@bike4mind/services/organizationService/create';
import { toSafeOrganization, toSafeOrganizations } from '@bike4mind/common';
import { ensureAdmin } from '@bike4mind/server-utils/utils/errors';
import { recordAdminActionFromRequest } from '@bike4mind/server-utils/utils/adminAudit';
import { attachOrganizationLogos } from '@server/organizations/attachOrganizationLogos';
import { recordOrganizationRead } from '@server/utils/orgReadAudit';

const handler = baseApi({
  requiredScopes: [ApiKeyScope.ME_READ, ApiKeyScope.ADMIN],
  grandfatherLegacyKeys: true,
})
  .get<Request<{}, {}, {}, Record<string, string>>>(async (req, res) => {
    if (refuseExchangeKey(req, res)) return;
    const user = req.user;

    const params = qs.parse(req.query) as any;
    // Scope non-admins to their own organizations so this search cannot enumerate
    // other tenants. Admin org-management UIs may still query across tenants.
    if (!user.isAdmin) {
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
      data: await attachOrganizationLogos(toSafeOrganizations(result.data, { userId: user.id, isAdmin: user.isAdmin })),
    });
  })
  .post(async (req, res) => {
    if (refuseExchangeKey(req, res)) return;
    assertApiKeyScope(req, [ApiKeyScope.ADMIN], 'This API key cannot create organizations; admin:* is required', {
      grandfatherLegacyKeys: true,
    });
    // Admin-only: creating an org also re-points the caller's own billing/scope to it when they
    // have none (#1405), and this org starts at 0 credits (#1428). The only caller today is the
    // admin panel's Create Organization action; gate the route so a stray authenticated caller
    // can't create an org and silently move their own spend onto an unfunded balance.
    ensureAdmin(req.user?.isAdmin);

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

    return res.status(201).json(toSafeOrganization(organization, { userId: req.user.id, isAdmin: req.user.isAdmin }));
  });

export const config = {
  api: {
    externalResolver: true,
  },
};

export default handler;
