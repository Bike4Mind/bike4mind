import {
  chargedBytes,
  FabFileSourceType,
  storageOwnerOf,
  TEMPORARY_SESSION_CLOSE_GRACE_HOURS,
  TEMPORARY_SESSION_IDLE_HOURS,
  TEMPORARY_SESSION_RETENTION_DAYS,
} from '@bike4mind/common';
import {
  Artifact,
  ArtifactContent,
  ArtifactVersion,
  FabFile,
  Quest,
  Session,
  dataLakeRepository,
  fabFileChunkRepository,
  fabFileRepository,
  organizationRepository,
  projectRepository,
  sessionAgentConfigRepository,
  sessionRepository,
  userRepository,
  withTransaction,
} from '@bike4mind/database';
import { fabFilesService, sessionService } from '@bike4mind/services';
import { FabFileChunkSearchIndex } from '@bike4mind/fab-pipeline';
import { selfHostOpenSearchEnabled } from '@bike4mind/db-core';
import { Logger } from '@bike4mind/observability';
import { lakeMembershipAuditDb } from '@bike4mind/server-utils/dataLakes/lakeMembershipAuditDb';
import { getGeneratedCopyStore } from '@bike4mind/server-utils/files/generatedCopyStore';
import { getFilesStorage } from '@bike4mind/server-utils/utils/storage/index';
import { runGeneratedMediaPurge } from '@bike4mind/server-utils/sessions/purgeDeletedNotebookMedia';
import { retireInstallsOfDeletedArtifacts } from '@bike4mind/server-utils/installedApps/installedAppAdapters';

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
export const TEMPORARY_SESSION_CLEANUP_BATCH = 50;

type CleanupOptions = { now?: Date; deadline?: number; logger?: Logger };

/**
 * Hard-deletes temporary sessions (see b4m-core/common/src/sessionRetention.ts) with their messages,
 * uploaded attachments and generated media: a user's TEMPORARY_SESSION_CLOSE_GRACE_HOURS after it is
 * closed (the web client's DELETE has soft-deleted it) or TEMPORARY_SESSION_IDLE_HOURS after its last
 * activity, and the admin assistant's and the no-close channels' TEMPORARY_SESSION_RETENTION_DAYS
 * after creation, so reuse never keeps one past that. Pages through batches until the deadline,
 * skipping a session it could not erase this run, so stuck sessions never starve newer ones.
 * Tool-generated files (linked by `sourceMetadata.sessionId`) and artifacts (linked by
 * `Artifact.sessionId`) go with it. A legal hold on the session, or on any of its messages or files,
 * keeps the whole session; the sweep skips it. AdminAuditLog rows are a separate collection and are
 * kept. Runs inside the organization retention cron (organizationRetention.ts), which carries its
 * dead-letter queue.
 */
export async function cleanupExpiredTemporarySessions({
  now = new Date(),
  deadline = Date.now() + 60_000,
  logger = Logger.globalInstance,
}: CleanupOptions = {}): Promise<{ deleted: number; failed: number }> {
  const cutoffs = {
    createdBefore: new Date(now.getTime() - TEMPORARY_SESSION_RETENTION_DAYS * DAY_MS),
    idleBefore: new Date(now.getTime() - TEMPORARY_SESSION_IDLE_HOURS * HOUR_MS),
    closedBefore: new Date(now.getTime() - TEMPORARY_SESSION_CLOSE_GRACE_HOURS * HOUR_MS),
  };
  const kept: string[] = [];
  let deleted = 0;
  let failed = 0;
  while (Date.now() < deadline) {
    const ids = await sessionRepository.findExpiredTemporarySessionIds(
      { ...cutoffs, excludeIds: kept },
      TEMPORARY_SESSION_CLEANUP_BATCH
    );
    if (ids.length === 0) break;
    for (const id of ids) {
      if (Date.now() >= deadline) break;
      try {
        if (await deleteTemporarySession(id, { deadline, logger })) deleted++;
        else kept.push(id);
      } catch (error) {
        failed++;
        kept.push(id);
        logger.error('Temporary session cleanup failed', { sessionId: id, error });
      }
    }
  }
  return { deleted, failed };
}

/** Returns false when generated media is left for the next run; the session row stays as its index. */
async function deleteTemporarySession(id: string, { deadline, logger }: { deadline: number; logger: Logger }) {
  const session = await Session.findOne({ _id: id, retentionMode: 'temporary', legalHold: { $ne: true } }).setOptions({
    includeDeleted: true,
  });
  if (!session) return false;
  if (await holdsContent(id, session.userId)) {
    logger.warn('Temporary session cleanup skipped a session with held content', { sessionId: id });
    return false;
  }

  // Closing soft-deletes the owner's attachments (sessionService.deleteSession), so tombstones are
  // read too: their stored objects and chunks are still there.
  const attachments = await FabFile.find({ sessionId: id, userId: session.userId }).setOptions({
    includeDeleted: true,
  });
  const generated = await FabFile.find({
    sourceType: FabFileSourceType.TOOL_GENERATED,
    'sourceMetadata.sessionId': id,
    userId: session.userId,
  }).setOptions({ includeDeleted: true });
  // Generated files go first: a live one keeps its media key retained, which would stall the purge below.
  for (const file of [...generated, ...attachments]) await deleteAttachment(file, logger);

  if (!session.deletedAt) {
    await withTransaction(() =>
      sessionService.deleteSession(
        session.userId,
        { id },
        {
          db: {
            sessions: sessionRepository,
            projects: projectRepository,
            fabFiles: fabFileRepository,
            users: userRepository,
            organizations: organizationRepository,
            sessionAgentConfigs: sessionAgentConfigRepository,
          },
          logger,
        }
      )
    );
  }

  // Media lookups read the session's messages, so they must run before the messages are removed.
  const leftovers = await runGeneratedMediaPurge(
    { sessionIds: [id] },
    { deadline, deletedSessionIds: new Set([id]), logger }
  );
  if (leftovers.leftoverKeys.length > 0 || leftovers.leftoverSessionIds.length > 0) return false;

  await deleteSessionArtifacts(id);
  await Quest.deleteMany({ sessionId: id }, { hardDelete: true });
  await Session.deleteOne({ _id: id }, { hardDelete: true });
  return true;
}

/** Message- and file-level holds; the session-level hold is checked by the selector and the re-read above. */
async function holdsContent(sessionId: string, userId: string): Promise<boolean> {
  const heldMessage = await Quest.exists({ sessionId, legalHold: true }).setOptions({ includeDeleted: true });
  if (heldMessage) return true;
  const heldFile = await FabFile.exists({
    userId,
    legalHold: true,
    $or: [{ sessionId }, { sourceType: FabFileSourceType.TOOL_GENERATED, 'sourceMetadata.sessionId': sessionId }],
  }).setOptions({ includeDeleted: true });
  return Boolean(heldFile);
}

/** Artifact is not a soft-delete model, so these are hard deletes; versions and content key on Artifact.id. */
async function deleteSessionArtifacts(sessionId: string) {
  const artifactIds = (await Artifact.find({ sessionId }, { id: 1 }).lean()).map(row => row.id);
  if (artifactIds.length === 0) return;
  // Marked deleted first, so an install still in progress rolls itself back (install.ts). Throws
  // before any row goes, so the session stays and the next run retries it.
  await Artifact.updateMany({ id: { $in: artifactIds } }, { $set: { deletedAt: new Date() } }, { runValidators: true });
  await retireInstallsOfDeletedArtifacts(artifactIds);
  await ArtifactContent.deleteMany({ artifactId: { $in: artifactIds } });
  await ArtifactVersion.deleteMany({ artifactId: { $in: artifactIds } });
  await Artifact.deleteMany({ id: { $in: artifactIds } });
}

async function deleteAttachment(file: InstanceType<typeof FabFile>, logger: Logger) {
  // A tombstone's bytes were debited when it was soft-deleted.
  const alreadyDebited = Boolean(file.deletedAt);
  const result = await withTransaction(async transaction => {
    const deleted = await fabFilesService.deleteAuthorizedFabFile(file, {
      db: {
        fabFiles: fabFileRepository,
        sessions: sessionRepository,
        fabFileChunks: fabFileChunkRepository,
        dataLakes: dataLakeRepository,
        ...lakeMembershipAuditDb,
      },
      storage: getFilesStorage(),
      session: transaction,
      generatedCopies: getGeneratedCopyStore(),
      searchIndex: selfHostOpenSearchEnabled() ? FabFileChunkSearchIndex : undefined,
      logger,
    });
    if (deleted.action !== 'deleted') throw new Error('Temporary session attachment delete did not complete');
    if (!alreadyDebited) {
      await fabFilesService.adjustOwnerStorage(
        { users: userRepository, organizations: organizationRepository },
        storageOwnerOf(file),
        -chargedBytes(file)
      );
    }
    return deleted;
  });
  if (result.references) {
    await fabFilesService.cleanUpDeletedFileReferences(
      result.references,
      { users: userRepository, projects: projectRepository },
      logger
    );
  }
}
