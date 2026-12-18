import { baseApi } from '@server/middlewares/baseApi';
import { isFeatureEnabled, requireFeatureEnabled } from '@bike4mind/server-utils/middlewares/featureFlag';
import { DATA_LAKE_SHARE_SCOPES } from '@bike4mind/server-utils/dataLakes/dataLakeScopes';
import { dataLakeService } from '@bike4mind/services';
import { DATA_LAKE_ACCESS_ROLES, DATA_LAKE_PRINCIPAL_TYPES } from '@bike4mind/common';
import {
  withTransaction,
  dataLakeRepository,
  dataLakeAccessGrantRepository,
  userRepository,
} from '@bike4mind/database';
import { spaceRepository } from '@bike4mind/database/models/infra/admin/SpaceModel';
import { Request } from 'express';
import { z } from 'zod';
import { toAccessContext } from '@bike4mind/server-utils/dataLakes/toAccessContext';
import { lakeConfigAuditDb } from '@bike4mind/server-utils/dataLakes/lakeConfigAuditDb';
import { lakeConfigAuditPrincipal } from '@server/dataLakes/lakeConfigAuditPrincipal';
import { firstQueryValue } from '@bike4mind/server-utils/dataLakes/firstQueryValue';
import { lakeGrantOfferDb } from '@server/dataLakes/lakeGrantOfferDb';
import { sendLakeGrantOfferEmail } from '@server/utils/dataLakeGrantOfferNotifier';

const GrantInput = z.object({
  principalType: z.enum(DATA_LAKE_PRINCIPAL_TYPES),
  /** An `organization` principal only; a `user` is named by email. Trimmed because this string is
   *  half of a grant's natural key, so a padded variant would address a second row. */
  principalId: z.string().trim().min(1).optional(),
  /** A `user` principal named by email - the only usable input for the cross-tenant sharing case,
   *  and the only one the service can resolve to a real account before writing. */
  principalEmail: z.string().email().optional(),
  // `owner` is accepted by the schema and refused by the service, deliberately: its refusal names
  // transfer-ownership as the way through, which a bare enum-validation error could not.
  role: z.enum(DATA_LAKE_ACCESS_ROLES),
  expiresAt: z.coerce.date().nullish(),
});

const RevokeInput = z.object({
  principalType: z.enum(DATA_LAKE_PRINCIPAL_TYPES),
  principalId: z.string().trim().min(1),
});

/** Next merges the [id] route param into req.query alongside any real query string. */
interface GrantsQuery {
  id: string;
  principalType?: string | string[];
  principalId?: string | string[];
}

/**
 * POST   /api/data-lakes/:id/grants  { principalType, principalId | principalEmail, role, expiresAt? }
 * DELETE /api/data-lakes/:id/grants?principalType=&principalId=
 *
 * The routine access-sharing door for one lake: the sole producer of `reader` and organization
 * grants. A sibling resource to `transfer-ownership` rather than more verbs on `/access`, which is
 * a read-only compliance artifact with a CSV representation.
 *
 * Access-gated first with `assertLakeAccess`, so a caller who cannot even see the lake gets the
 * not-found-style denial and learns nothing; the service then applies the manage gate and the
 * grant-write rules (no `owner` role here, an organization principal must be the lake's own, and it
 * can only be a reader; a Space principal is a reader, live, joined by the granter and, on an org
 * lake, inside that org).
 *
 * DELETE takes the principal in the query rather than a body: the pair is an identifier, and a
 * request body on DELETE is unevenly supported by intermediaries.
 */
const handler = baseApi({ requiredScopes: DATA_LAKE_SHARE_SCOPES })
  .use(requireFeatureEnabled('EnableDataLakes'))
  .post(async (req: Request<{}, unknown, unknown, GrantsQuery>, res) => {
    const { id } = req.query;
    const input = GrantInput.parse(req.body);
    const spacesEnabled = input.principalType === 'space' && (await isFeatureEnabled('EnableSpaces'));
    const ctx = await toAccessContext(req);
    const actor = { ...ctx, auditPrincipal: lakeConfigAuditPrincipal(req.user!, req.apiKeyInfo) };

    // The gate has to be INSIDE the callback: a revoke that commits mid-request collides with this
    // write on the lake doc, and the retry must re-read the grants rather than reuse the stale set.
    const data = await withTransaction(async () => {
      const { lake, grants } = await dataLakeService.assertLakeAccessWithGrantsById(id, ctx, {
        db: { dataLakes: dataLakeRepository, dataLakeAccessGrants: dataLakeAccessGrantRepository },
      });

      return dataLakeService.grantLakeAccess(actor, lake, grants, input, {
        db: {
          dataLakes: dataLakeRepository,
          dataLakeAccessGrants: dataLakeAccessGrantRepository,
          users: userRepository,
          organizations: lakeGrantOfferDb.organizations,
          grantOffers: lakeGrantOfferDb.grantOffers,
          ...(spacesEnabled ? { spaces: spaceRepository } : {}),
          ...lakeConfigAuditDb,
        },
        logger: req.logger,
      });
    });

    // After commit: a recipient outside the lake's organization was sent an offer, not a grant.
    if (data.pendingOffer && data.role !== 'owner') {
      const offererName = req.user?.name || req.user?.username;
      await sendLakeGrantOfferEmail(
        {
          kind: 'offered',
          toUserId: data.principalId,
          dataLakeId: id,
          role: data.role,
          expiresAt: data.pendingOffer.expiresAt,
          ...(offererName ? { counterpartName: offererName } : {}),
        },
        { logger: req.logger }
      );
    }

    return res.json({ data });
  })
  .delete(async (req: Request<{}, unknown, unknown, GrantsQuery>, res) => {
    const { id } = req.query;
    const input = RevokeInput.parse({
      principalType: firstQueryValue(req.query.principalType),
      principalId: firstQueryValue(req.query.principalId),
    });
    const ctx = await toAccessContext(req);
    const actor = { ...ctx, auditPrincipal: lakeConfigAuditPrincipal(req.user!, req.apiKeyInfo) };

    // The gate has to be INSIDE the callback: a revoke that commits mid-request collides with this
    // write on the lake doc, and the retry must re-read the grants rather than reuse the stale set.
    const data = await withTransaction(async () => {
      const { lake, grants } = await dataLakeService.assertLakeAccessWithGrantsById(id, ctx, {
        db: { dataLakes: dataLakeRepository, dataLakeAccessGrants: dataLakeAccessGrantRepository },
      });

      return dataLakeService.revokeLakeAccess(actor, lake, grants, input, {
        db: {
          dataLakes: dataLakeRepository,
          dataLakeAccessGrants: dataLakeAccessGrantRepository,
          users: userRepository,
          organizations: lakeGrantOfferDb.organizations,
          grantOffers: lakeGrantOfferDb.grantOffers,
          ...lakeConfigAuditDb,
        },
        logger: req.logger,
      });
    });

    return res.json({ data });
  });

export const config = {
  api: { externalResolver: true },
};

export default handler;
