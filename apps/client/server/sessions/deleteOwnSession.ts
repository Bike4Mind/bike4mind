import { SessionEvents } from '@bike4mind/common';
import { projectRepository } from '@bike4mind/database/models/content/ProjectModel';
import { sessionRepository } from '@bike4mind/database/models/auth/SessionModel';
import { userRepository } from '@bike4mind/database/models/auth/UserModel';
import { organizationRepository } from '@bike4mind/database/models/infra/admin/OrganizationModel';
import { spaceRepository } from '@bike4mind/database/models/infra/admin/SpaceModel';
import { fabFileRepository } from '@bike4mind/database/models/content/FabFileModel';
import { sessionAgentConfigRepository } from '@bike4mind/database/models/ai/SessionAgentConfigModel';
import { withTransaction } from '@bike4mind/db-core';
import type { Logger } from '@bike4mind/observability';
import { logEvent } from '@bike4mind/server-utils/utils/analyticsLog';
import type { Ability } from '@bike4mind/server-utils/auth/ability';

/**
 * Deletes one of `userId`'s sessions with its cleanup: DELETE /api/sessions/{id} and the replay of an MCP key's
 * confirmed `deleteSession` (server/services/publish/executeMcpConfirmation.ts) both run it. Throws the service's
 * 404 for a session the user does not own and its 409 for a concurrent file change (nothing deleted).
 */
export async function deleteOwnSession(
  userId: string,
  id: string,
  { logger, ability }: { logger: Logger; ability?: Ability }
): Promise<{ newLastNotebookId: string | null }> {
  // Loaded before the delete commits, so the cleanup after it cannot fail to load. The write path loads the S3,
  // SQS, CloudFront, EventBridge and WebSocket clients, so a GET on the route never does.
  const [
    sessionService,
    { rescopeUserSubscriptions },
    { unpublishUserArtifactsBySource },
    { purgeDeletedNotebookMedia },
  ] = await Promise.all([
    import('@bike4mind/services/sessionService'),
    import('@server/websocket/rescopeUserSubscriptions'),
    import('@bike4mind/server-utils/services/publish/purgeUserPublishedArtifacts'),
    import('@bike4mind/server-utils/sessions/purgeDeletedNotebookMedia'),
  ]);
  // deleteSession rewrites grant rows across every file this session touched before it tombstones
  // anything, and takes a version-guarded write on each. Without a transaction a
  // ConcurrencyConflictError partway through leaves some files rewritten and some not, with the
  // session still live. Matches the revokeSharing route, which wraps the sibling cascade for the
  // same reason; the service's own ordering comment already assumes a retry sees an all-or-nothing
  // state. That all-or-nothing is what sessionDeleteContract's 409 promises.
  const { newLastNotebook, affectedUserIds } = await withTransaction(async () => {
    const affected = new Set<string>();
    const newLastNotebook = await sessionService.deleteSession(
      userId,
      { id },
      {
        db: {
          sessions: sessionRepository,
          projects: projectRepository,
          fabFiles: fabFileRepository,
          users: userRepository,
          organizations: organizationRepository,
          sessionAgentConfigs: sessionAgentConfigRepository,
          spaces: spaceRepository,
        },
        logger,
        onAccessRemoved: ids => ids.forEach(id => affected.add(id)),
      }
    );
    return { newLastNotebook, affectedUserIds: [...affected] };
  });
  await rescopeUserSubscriptions(affectedUserIds, logger);

  // Published replies are snapshots that outlive their notebook; take the owner's down with it, as
  // the bulk DELETE /api/sessions does. After the delete, so a refused or conflicting one keeps them.
  // The delete is already committed, so a failure is logged rather than failing the request.
  try {
    await unpublishUserArtifactsBySource(userId, { kind: 'reply', sessionIds: [id] }, { logger });
  } catch (error) {
    logger.error('Error unpublishing replies after session delete:', {
      error: error instanceof Error ? error.message : 'Unknown error',
      sessionId: id,
      userId,
    });
  }

  await purgeDeletedNotebookMedia([id], { logger });

  await logEvent({ userId, type: SessionEvents.DELETE_SESSION, metadata: { sessionId: id } }, { ability });

  return { newLastNotebookId: newLastNotebook?.id ?? null };
}
