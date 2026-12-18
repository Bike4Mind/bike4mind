import { Session } from '@bike4mind/database';
import { assertSessionNotTemporary, type TemporarySessionGuardedAction } from '@bike4mind/common';
import { isValidObjectId } from '../utils/objectId';

/**
 * True when any of `sessionIds` is a temporary session, deleted or not. For writers that hold
 * session ids rather than a loaded session (memento routes, publish sources). See sessionRetention.ts.
 */
export async function anyTemporarySession(sessionIds: ReadonlyArray<string | null | undefined>): Promise<boolean> {
  const ids = [...new Set(sessionIds.filter(isValidObjectId))];
  if (ids.length === 0) return false;
  const hit = await Session.exists({ _id: { $in: ids }, retentionMode: 'temporary' }).setOptions({
    includeDeleted: true,
  });
  return hit !== null;
}

/** Throws the temporary-session ForbiddenError when any of `sessionIds` is temporary. */
export async function assertNoTemporarySession(
  sessionIds: ReadonlyArray<string | null | undefined>,
  action: TemporarySessionGuardedAction
): Promise<void> {
  if (await anyTemporarySession(sessionIds)) assertSessionNotTemporary({ retentionMode: 'temporary' }, action);
}
