/**
 * POST /api/v1/agent-executions/{id}/cancel - stop a run started by POST /api/v1/agent-executions.
 *
 * The stop itself is `abortAgentExecution`, shared with the WebSocket `abort` command, and
 * who may stop a run matches it: only the user who started it, even if the run's session is
 * gone or no longer shared with them. Someone who can merely read the run (session owner,
 * share holder) gets 403; anyone else gets 404, as on GET.
 */

import { ForbiddenError, NotFoundError } from '@bike4mind/server-utils/utils/errors';
import { ACTIVE_AGENT_EXECUTION_STATUSES, cancelAgentExecutionContract } from '@bike4mind/common';
import { nextRouteForContract } from '@server/middlewares/defineNextRoute';
import {
  loadAgentExecutionTrace,
  loadAgentExecutionWithTrace,
} from '@bike4mind/server-utils/utils/loadAgentExecutionTrace';
import { abortAgentExecution } from '@server/utils/abortAgentExecution';
import { toAgentExecutionStatusResponse } from '@server/utils/agentExecutionStatusResponse';

const handler = nextRouteForContract(cancelAgentExecutionContract).post(async (req, res) => {
  const { id } = req.validatedParams;
  const userId = req.user.id;

  const loadOptions = { starterBypassesSession: true };
  const loaded = await loadAgentExecutionWithTrace(id, userId, loadOptions);
  if (!loaded) {
    throw new NotFoundError('Execution not found');
  }
  const { execution, trace } = loaded;
  if (execution.userId !== userId) {
    throw new ForbiddenError('Only the user who started this execution can cancel it');
  }

  const { alreadyTerminal } = await abortAgentExecution(execution, req.logger);
  const current = alreadyTerminal ? trace : await loadAgentExecutionTrace(id, userId, loadOptions);
  if (!current) {
    throw new NotFoundError('Execution not found');
  }

  // A live executor only sees the abort flag at its next iteration boundary. `pending` is
  // active on purpose: a never-dispatched run stays pending until the abandoned-run sweep ends it.
  const stillStopping = ACTIVE_AGENT_EXECUTION_STATUSES.includes(current.status);
  return res.status(stillStopping ? 202 : 200).json(toAgentExecutionStatusResponse(current));
});

export default handler;
