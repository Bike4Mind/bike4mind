/**
 * GET    /api/v1/mcp-confirmations/{id} - poll a publish action waiting for its owner.
 * DELETE /api/v1/mcp-confirmations/{id} - withdraw it before anyone answers.
 *
 * An API key sees only the actions it asked for; a signed-in session sees all of its user's.
 */

import { getMcpConfirmationContract, withdrawMcpConfirmationContract } from '@bike4mind/common';
import { nextRouteForContract } from '@server/middlewares/defineNextRoute';
import { dispatchByMethod } from '@server/middlewares/dispatchByMethod';
import { perUserRateLimit } from '@server/middlewares/perUserRateLimit';
import {
  loadMcpConfirmation,
  toMcpConfirmationResource,
  withdrawMcpConfirmation,
} from '@server/services/publish/executeMcpConfirmation';

function access(req: Express.Request) {
  return req.apiKeyInfo ? { credentialKeyId: req.apiKeyInfo.keyId } : { userId: String(req.user.id) };
}

const getRoute = nextRouteForContract(getMcpConfirmationContract, {
  rateLimit: perUserRateLimit('GET /api/v1/mcp-confirmations/[id]'),
}).get(async (req, res) => {
  const doc = await loadMcpConfirmation(req.validatedParams.id, access(req));
  return res.status(200).json(toMcpConfirmationResource(doc));
});

const withdrawRoute = nextRouteForContract(withdrawMcpConfirmationContract, {
  rateLimit: perUserRateLimit('DELETE /api/v1/mcp-confirmations/[id]'),
}).delete(async (req, res) => {
  const doc = await withdrawMcpConfirmation(req.validatedParams.id, access(req));
  return res.status(200).json(toMcpConfirmationResource(doc));
});

export const config = {
  api: { externalResolver: true },
};

export default dispatchByMethod({ GET: getRoute, DELETE: withdrawRoute });
