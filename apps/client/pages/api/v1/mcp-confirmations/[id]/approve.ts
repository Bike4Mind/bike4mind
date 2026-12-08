/**
 * POST /api/v1/mcp-confirmations/{id}/approve - the owner runs a publish action their API key asked for.
 * JWT only: the approver is `req.user`, and the action runs as the key (executeMcpConfirmation.ts).
 */

import { approveMcpConfirmationContract } from '@bike4mind/common';
import { nextRouteForContract } from '@server/middlewares/defineNextRoute';
import { perUserRateLimit } from '@server/middlewares/perUserRateLimit';
import { approveMcpConfirmation, toMcpConfirmationResource } from '@server/services/publish/executeMcpConfirmation';

export default nextRouteForContract(approveMcpConfirmationContract, {
  rateLimit: perUserRateLimit('POST /api/v1/mcp-confirmations/[id]/approve'),
}).post(async (req, res) => {
  const doc = await approveMcpConfirmation(req.validatedParams.id, String(req.user.id), req.logger);
  return res.status(200).json(toMcpConfirmationResource(doc));
});

export const config = {
  api: { externalResolver: true },
};
