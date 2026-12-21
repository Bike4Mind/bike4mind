import { premiumWorkspaceSurfaces } from '@bike4mind/server-utils/premium-generated/premiumWorkspaceSurfaces.generated';
import { sessionService } from '@bike4mind/services';
import { nextRouteForContract } from '@server/middlewares/defineNextRoute';
import { rateLimit } from '@bike4mind/server-utils/middlewares/rateLimit';
import {
  agentRepository,
  fabFileRepository,
  organizationRepository,
  projectRepository,
  questRepository,
  Session,
  sessionRepository,
  userRepository,
  withTransaction,
} from '@bike4mind/database';
import { ForbiddenError } from '@bike4mind/server-utils/utils/errors';
import { logEvent } from '@bike4mind/server-utils/utils/analyticsLog';
import { SessionEvents, redactSessionForClient, sessionCloneContract } from '@bike4mind/common';
import { copySurfaceAccessForRequest } from '@server/entitlements/surfaceAccess';
import { premiumWorkspaceSessionSettings } from '@bike4mind/server-utils/premium-generated/premiumWorkspaceSessionSettings.generated';

const handler = nextRouteForContract(sessionCloneContract, {
  rateLimit: rateLimit({ limit: 10, windowMs: 60_000, bucket: 'sessions/clone' }),
}).post(async (req, res) => {
  const { id } = req.user;
  const { id: sessionId } = req.validatedParams;

  if (!req.ability!.can('clone', Session)) {
    throw new ForbiddenError('User does not have permission to clone sessions');
  }

  const { targetSurface } = req.validated;

  const newSession = await withTransaction(async () =>
    sessionService.cloneSession(
      id,
      {
        id: sessionId,
        targetSurface,
      },
      {
        db: {
          sessions: sessionRepository,
          chatHistories: questRepository,
          users: userRepository,
          projects: projectRepository,
          fabFiles: fabFileRepository,
          organizations: organizationRepository,
          agents: agentRepository,
        },
        // Lets the lake-tag derivation intersect against the CALLER's reachable lakes, instead of
        // persisting a tag scraped off a merely-readable file for a lake they cannot use. The case that
        // motivated it is a non-owner cloning a shared, lake-scoped session, but it applies to any
        // caller - the ownership arm matches shares, so a foreign tag can reach anyone's derivation.
        //
        // Lazy import so a route that never derives pays no import cost. The thunk itself fires whenever
        // the derivation runs (files attached AND no scope inherited), which is NOT rare: a plain
        // fork/snip/clone of a notebook that holds files but names no lake reaches it, and then costs a
        // handful of reads inside the transaction this route opens. That is the intended trade - the
        // alternative is persisting an unreachable scope, which is permanent once non-empty.
        resolveLakeAccess: async () =>
          (await import('@bike4mind/server-utils/dataLakes/resolveRetrievalLakeScope')).resolveRetrievalLakeScope(req),
        resolveSurfaceAccess: copySurfaceAccessForRequest(req),
        workspaceSurfaces: premiumWorkspaceSurfaces,
        workspaceSessionSettings: premiumWorkspaceSessionSettings,
      }
    )
  );

  await logEvent(
    {
      userId: id,
      type: SessionEvents.CLONE_SESSION,
      metadata: {
        sessionId: sessionId,
        newSessionId: newSession.id,
        sessionName: newSession.name,
        knowledgeIds: newSession.knowledgeIds ?? [],
        agentIds: newSession.agentIds ?? [],
      },
    },
    { ability: req.ability }
  );

  return res.json(redactSessionForClient(newSession));
});

export const config = {
  api: {
    externalResolver: true,
  },
};

export default handler;
