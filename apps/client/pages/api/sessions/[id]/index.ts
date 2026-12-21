import {
  SessionEvents,
  redactSessionForClient,
  sessionDeleteContract,
  sessionGetContract,
  sessionUpdateContract,
} from '@bike4mind/common';
import { nextRouteForContract } from '@server/middlewares/defineNextRoute';
import { dispatchByMethod } from '@server/middlewares/dispatchByMethod';
import { logEvent } from '@bike4mind/server-utils/utils/analyticsLog';
import { readSession } from '@server/sessions/readSession';

// The write verbs load the session service and their cleanup here, so a GET never loads the S3, SQS,
// CloudFront, EventBridge and WebSocket clients they reach.

// Each verb's auth mode, required scope, and path/body validation come from its contract
// (sessionGetContract, sessionUpdateContract, sessionDeleteContract), the single source of truth
// that also drives the OpenAPI spec. `req.validated` / `req.validatedParams` are the parsed body/id.
const getHandler = nextRouteForContract(sessionGetContract).get(readSession);

const deleteHandler = nextRouteForContract(sessionDeleteContract).delete(async (req, res) => {
  const { id } = req.validatedParams;
  const userId = req.user!.id;
  // A key with an exposure ceiling (an MCP key or connector) never deletes a notebook on its own: the owner
  // approves it at confirm_url, and executeMcpConfirmation.ts replays it through deleteOwnSession.
  if (req.apiKeyInfo?.exposureCeiling) {
    const { requestSessionDeleteConfirmation } = await import('@server/services/publish/sessionDeleteConfirmation');
    await requestSessionDeleteConfirmation({ userId, sessionId: id, credentialKeyId: req.apiKeyInfo.keyId });
  }
  const { deleteOwnSession } = await import('@server/sessions/deleteOwnSession');
  return res.json(await deleteOwnSession(userId, id, { logger: req.logger, ability: req.ability }));
});

// PUT used to be unscoped: any valid API key could call it (undocumented), including
// narrow-purpose ones like CC_BRIDGE/EMBED_CHAT that were never meant to write to sessions.
// See sessionUpdateContract's `scopes` comment for why that changed.
const putHandler = nextRouteForContract(sessionUpdateContract).put(async (req, res) => {
  const { id } = req.validatedParams;
  const [sessionService, { buildSessionUpdateAdapters }] = await Promise.all([
    import('@bike4mind/services/sessionService'),
    import('@server/sessions/sessionUpdateAdapters'),
  ]);

  const updatedSession = await sessionService.updateSession(
    req.user!,
    { ...req.validated, id },
    buildSessionUpdateAdapters(req, req.user!, req.logger)
  );

  await logEvent(
    {
      userId: req.user.id,
      type: SessionEvents.UPDATE_SESSION,
      metadata: {
        sessionId: id,
        sessionName: updatedSession.name,
        knowledgeIds: updatedSession.knowledgeIds ?? [],
        agentIds: updatedSession.agentIds ?? [],
      },
    },
    { ability: req.ability }
  );

  return res.json(redactSessionForClient(updatedSession));
});

// nextRouteForContract refuses any verb its contract does not declare, so each verb has its own
// router; any other verb gets the path-level 405 the contracts document (see dispatchByMethod).
export default dispatchByMethod({ GET: getHandler, PUT: putHandler, DELETE: deleteHandler });

export const config = {
  api: {
    externalResolver: true,
  },
};
