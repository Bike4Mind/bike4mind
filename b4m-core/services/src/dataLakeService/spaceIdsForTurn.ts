import { createScopedAsyncMemo } from './scopedAsyncMemo';
import type { LakeSpaceMembership } from './resolveLakeReadAccess';

const spaceIdsByTurn = createScopedAsyncMemo<string[]>();

/**
 * The caller's live Space ids, read at most once per turn. The Space-arm twin of
 * `membershipOrgIdsForTurn`: same turn scope (the shared `ToolContext`), same evict-on-reject rule.
 */
export const spaceIdsForTurn = (
  turnScope: object,
  userId: string,
  spaceMembership: LakeSpaceMembership
): Promise<string[]> => spaceIdsByTurn(turnScope, userId, () => spaceMembership.liveSpaceIdsForUser(userId));
