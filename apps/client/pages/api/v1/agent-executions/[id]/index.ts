/**
 * GET /api/v1/agent-executions/{id} - poll a run started by POST /api/v1/agent-executions.
 *
 * The job resource for the async start (CONVENTIONS.md section 4). Loading and
 * authorization are shared with the SPA-internal route via `loadAgentExecutionTrace`;
 * the snake_case projection is shared with the cancel route via `toAgentExecutionStatusResponse`.
 */

import { NotFoundError } from '@bike4mind/server-utils/utils/errors';
import { getAgentExecutionContract } from '@bike4mind/common';
import { nextRouteForContract } from '@server/middlewares/defineNextRoute';
import { loadAgentExecutionTrace } from '@bike4mind/server-utils/utils/loadAgentExecutionTrace';
import { toAgentExecutionStatusResponse } from '@server/utils/agentExecutionStatusResponse';

const handler = nextRouteForContract(getAgentExecutionContract, {
  // Polling a single run should cost one daily slot, not one per poll. Only safe
  // methods are exempted, and the per-minute burst limit still applies.
  exemptReadsFromDailyRateLimit: true,
}).get(async (req, res) => {
  const trace = await loadAgentExecutionTrace(req.validatedParams.id, req.user.id);
  if (!trace) {
    throw new NotFoundError('Execution not found');
  }
  return res.json(toAgentExecutionStatusResponse(trace));
});

export default handler;
