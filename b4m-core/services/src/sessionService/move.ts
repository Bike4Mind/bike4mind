import {
  ISessionRepository,
  surfaceOwnedFields,
  userSetSessionFields,
  type WorkspaceSessionSettingsTable,
  type WorkspaceSurfaceTable,
  NotFoundError,
  secureParameters,
  assertSessionNotTemporary,
} from '@bike4mind/common';
import { z } from 'zod';
import { assertSurfaceTransition, type ResolveSurfaceAccess } from './surfaceTransition';

const moveSessionSchema = z.object({
  id: z.string(),
  targetSurface: z.string().nullable(),
});

type MoveSessionParameters = z.infer<typeof moveSessionSchema>;

type MoveSessionAdapters = {
  db: {
    sessions: Pick<ISessionRepository, 'findByIdAndUserId' | 'update'>;
  };
  resolveSurfaceAccess?: ResolveSurfaceAccess;
  /** The registered workspaces, so a targeted copy or move is checked against this build's table. */
  workspaceSurfaces: WorkspaceSurfaceTable;
  /** Fields the source workspace owns, unset on the way out. */
  workspaceSessionSettings: WorkspaceSessionSettingsTable;
};

/**
 * Moves the caller's own session into another registered workspace by rewriting `surface` and
 * unsetting the fields the source workspace owns (`workspaceSessionSettings`). Owner only: a share grant
 * does not let you relocate someone else's notebook.
 */
export const moveSession = async (userId: string, parameters: MoveSessionParameters, adapters: MoveSessionAdapters) => {
  const { db } = adapters;
  const { id, targetSurface } = secureParameters(parameters, moveSessionSchema);

  const session = await db.sessions.findByIdAndUserId(id, userId);
  if (!session) throw new NotFoundError('Session not found');
  assertSessionNotTemporary(session, 'move');

  const target = await assertSurfaceTransition(
    session.surface,
    targetSurface,
    adapters.resolveSurfaceAccess,
    adapters.workspaceSurfaces
  );
  if (target === (session.surface || null)) return session;

  // The main list is "no surface": unset rather than store null, matching sessions that never had one.
  const ownedFields = surfaceOwnedFields(session, adapters.workspaceSessionSettings);
  if (target === null) {
    const updated = await db.sessions.update({ id }, { unset: ['surface', ...ownedFields] });
    if (!updated) throw new NotFoundError('Session not found');
    return updated;
  }

  // A session created before userSetFields existed carries none, so record what the source surface leaves
  // to the user before entering a workspace; otherwise the move back out would unset those values as owned.
  const userSetFields = userSetSessionFields(session, adapters.workspaceSessionSettings, session.userSetFields);
  // A core tutorial marker sits only on main-surface sessions.
  const clearTutorial = session.tutorial ? { tutorial: null } : {};
  const recordUserSet = userSetFields.some(field => !session.userSetFields?.includes(field));
  const updated =
    ownedFields.length > 0
      ? await db.sessions.update(
          { id, surface: target, ...clearTutorial, ...(recordUserSet ? { userSetFields } : {}) },
          { unset: ownedFields }
        )
      : await db.sessions.update({
          id,
          surface: target,
          ...clearTutorial,
          ...(recordUserSet ? { userSetFields } : {}),
        });
  if (!updated) throw new NotFoundError('Session not found');
  return updated;
};
