/**
 * POST /api/v1/mcp-confirmations/{id}/deny - the owner declines a publish action their API key asked for.
 * JWT only; nothing runs.
 */

import { denyMcpConfirmationContract } from '@bike4mind/common';
import { nextRouteForContract } from '@server/middlewares/defineNextRoute';
import { perUserRateLimit } from '@server/middlewares/perUserRateLimit';
import { denyMcpConfirmation, toMcpConfirmationResource } from '@server/services/publish/executeMcpConfirmation';

export default nextRouteForContract(denyMcpConfirmationContract, {
  rateLimit: perUserRateLimit('POST /api/v1/mcp-confirmations/[id]/deny'),
}).post(async (req, res) => {
  const doc = await denyMcpConfirmation(req.validatedParams.id, String(req.user.id));
  return res.status(200).json(toMcpConfirmationResource(doc));
});

export const config = {
  api: { externalResolver: true },
};
