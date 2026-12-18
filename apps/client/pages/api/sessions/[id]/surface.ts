import { premiumWorkspaceSurfaces } from '@bike4mind/server-utils/premium-generated/premiumWorkspaceSurfaces.generated';
import { sessionService } from '@bike4mind/services';
import { sessionRepository } from '@bike4mind/database';
import { ApiKeyScope, redactSessionForClient } from '@bike4mind/common';
import { baseApi } from '@server/middlewares/baseApi';
import { surfaceAccessForRequest } from '@server/entitlements/surfaceAccess';
import { BadRequestError } from '@bike4mind/server-utils/utils/errors';
import { parseTargetSurface } from '@server/utils/parseTargetSurface';
import { Request } from 'express';
import { premiumWorkspaceSessionSettings } from '@bike4mind/server-utils/premium-generated/premiumWorkspaceSessionSettings.generated';

/**
 * PATCH /api/sessions/[id]/surface - move the caller's own session into another registered
 * workspace (`{ targetSurface: string | null }`, null = the main notebook list). Internal web route,
 * not a public contract; the registry and entitlement rules live in @bike4mind/common's surfaces.ts.
 */
const handler = baseApi({ requiredScopes: [ApiKeyScope.WRITE_NOTEBOOKS] }).patch(
  async (req: Request<{}, {}, { targetSurface?: unknown }, { id?: string }>, res) => {
    const sessionId = req.query.id;
    if (!sessionId) throw new BadRequestError('Session ID is required');

    // Unlike clone/fork there is no "inherit" here: a move must name its destination.
    const targetSurface = parseTargetSurface(req.body);
    if (targetSurface === undefined) throw new BadRequestError('targetSurface is required');

    const session = await sessionService.moveSession(
      req.user.id,
      { id: sessionId, targetSurface },
      {
        db: { sessions: sessionRepository },
        resolveSurfaceAccess: surfaceAccessForRequest(req),
        workspaceSurfaces: premiumWorkspaceSurfaces,
        workspaceSessionSettings: premiumWorkspaceSessionSettings,
      }
    );

    return res.json(redactSessionForClient(session));
  }
);

export const config = {
  api: {
    externalResolver: true,
  },
};

export default handler;
