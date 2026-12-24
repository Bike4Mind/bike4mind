/**
 * GET /api/v1/models - the public, cursor-paginated projection of the caller's model list.
 *
 * Auth mode, the `me:read` / `ai:chat` / `ai:generate` scopes and query validation come from
 * `listModelsContract`. The list itself is the one GET /api/models serves (getCallerModelList),
 * mapped through `toPublicModel` (server/utils/publicModels.ts) so internal catalog fields never
 * reach the wire.
 */

import { listModelsContract } from '@bike4mind/common';
import { nextRouteForContract } from '@server/middlewares/defineNextRoute';
import { paginateById } from '@server/utils/cursorPagination';
import { resolveRequestBillingOrgId as defaultBillingOrgId } from '@bike4mind/server-utils/billing/resolveRequestBillingOrgId';
import { resolveRequestBillingOrgId } from '@bike4mind/server-utils/billing/apiKeyBillingOrg';
import { getCallerModelList } from '@server/utils/callerModelList';
import { callablePublicModels, toPublicModelWithReasoning } from '@server/utils/publicModels';

const CURSOR_SCOPE = 'v1.models';

const handler = nextRouteForContract(listModelsContract, {
  // Integrators re-list before choosing a model; that lookup should not burn the daily
  // budget the generation itself needs - same exemption as GET /api/v1/credits.
  exemptReadsFromDailyRateLimit: true,
}).get(async (req, res) => {
  const { limit, cursor, organization_id: requestedOrgId } = req.validatedQuery;
  // The org a completion naming the same organization_id is admitted under; a named one is
  // membership-checked exactly as the turns route checks it (resolveRequestBillingOrgId).
  const organizationId =
    requestedOrgId === undefined
      ? defaultBillingOrgId(req)
      : ((await resolveRequestBillingOrgId(req, requestedOrgId, { audit: false })) ?? undefined);
  const { models } = await getCallerModelList(req.user, req.logger, {
    organizationId,
    viaApiKey: Boolean(req.apiKeyInfo),
  });
  const page = paginateById(callablePublicModels(models), { limit, cursor, scope: CURSOR_SCOPE });

  // Built from the caller's own provider keys - never cacheable by a shared cache.
  res.setHeader('Cache-Control', 'private, no-store');
  return res.json({ data: page.items.map(toPublicModelWithReasoning), next_cursor: page.nextCursor });
});

export default handler;

export const config = {
  api: {
    externalResolver: true,
  },
};
