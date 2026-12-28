import { Logger } from '@bike4mind/observability';
import type mongoose from 'mongoose';
import {
  chargedBytes,
  IDataLakeRepository,
  IFabFileChunkRepository,
  IFabFileDocument,
  IFabFileRepository,
  ISessionRepository,
  IUserRepository,
  LakeMembershipChangeOrigin,
  secureParameters,
  UnauthorizedError,
} from '@bike4mind/common';
import { z } from 'zod';
import { findMemberLakesForFile } from '../dataLakeService/chunkPolicyConflict';
import { satisfiesMembershipScope, type MembershipLake } from '../dataLakeService/lakeMembership';
import { registryMembershipScope } from '../dataLakeService/lakeMembershipScope';
import type { ManageActor } from '../dataLakeService/manageRule';
import { registryCandidateLakes } from '../dataLakeService/registryCandidateLakes';
import { deleteStoredObjectsAfterCommit, type GeneratedCopyStore, type ObjectStorage } from './deleteStoredObjects';
import { deletedFileReferences, type DeletedFileReferences } from './cleanUpDeletedFileReferences';
import {
  recordLakeMembershipChange,
  type LakeMembershipAuditAdapters,
} from '../dataLakeService/recordLakeMembershipChange';

const deleteFabFileSchema = z.object({
  id: z.string(),
});

type DeleteFabFileParameters = z.infer<typeof deleteFabFileSchema>;

export type DeleteFabFileAction = 'deleted' | 'unshared' | 'not_found' | 'denied';

export interface DeleteFabFileResult {
  action: DeleteFabFileAction;
  fabFile: IFabFileDocument | null;
  /**
   * The system-file/project references this delete or unshare leaves behind, set for 'deleted' and
   * 'unshared'. deleteFabFile does not write them: the caller passes them to
   * cleanUpDeletedFileReferences once its transaction has committed (see that helper for why).
   *
   * Optional only for the connector and generated-asset callers that delete a file they themselves
   * created and hold no project or system-file reference to; the turn-time scrub covers those if a
   * reference ever exists. The user-facing doors (deleteFileForUser, bulk-delete, delete-all) must
   * pass it on.
   */
  references?: DeletedFileReferences;
}

export type PublicDeleteFabFileAction = Exclude<DeleteFabFileAction, 'denied'>;

/**
 * Maps deleteFabFile's action to what's safe to expose to a caller. Collapses 'denied' into
 * 'not_found' so a response can never be used to tell "doesn't exist" apart from "exists but you
 * can't access it" - the same no-enumeration convention as get.ts, edit.ts, addFavorite.ts, et al.
 * Every consumer that returns deleteFabFile's action to a client must go through this, rather than
 * re-deriving the fold inline, so a future action value can't slip through unmapped.
 */
export const toPublicDeleteAction = (action: DeleteFabFileAction): PublicDeleteFabFileAction =>
  action === 'denied' ? 'not_found' : action;

export interface DeleteFabFileAdapter extends LakeMembershipAuditAdapters {
  db: LakeMembershipAuditAdapters['db'] & {
    fabFiles: Pick<
      IFabFileRepository,
      'findByIdAndUserId' | 'findById' | 'findAllInIds' | 'update' | 'deleteManyInIds' | 'shareable'
    >;
    fabFileChunks: Pick<IFabFileChunkRepository, 'deleteManyByFabFileId' | 'distinctRetrievalIndexModelsByFabFileIds'>;
    users: Pick<IUserRepository, 'findById' | 'update'>;
    sessions: Pick<ISessionRepository, 'findAllWithKnowledgeId' | 'update'>;
    // Optional, matching every other membership-write door: absent -> the removed-event recording
    // below is skipped entirely rather than failing to compile (see LakeMembershipAuditAdapters).
    dataLakes?: Pick<IDataLakeRepository, 'find' | 'findByDatalakeTag'>;
  };
  storage: ObjectStorage;
  /** The owning withTransaction session; stored objects are deleted after it commits. */
  session?: mongoose.mongo.ClientSession;
  /**
   * Where an in-chat generated asset's inline-playback copy lives. Optional so the doors that never delete
   * generated files need not wire it; a door that can must, or the copy outlives the file.
   */
  generatedCopies?: GeneratedCopyStore;
  /** `sizeToDeduct` is the charged bytes (`chargedBytes`), not the raw `fileSize`; 0 when never charged. */
  onDeleteComplete?: (fabFile: IFabFileDocument, sizeToDeduct: number) => Promise<void>;
  /**
   * Self-host OpenSearch only (undefined elsewhere) - without this, a deleted file's chunks
   * would survive as permanent orphans in its embeddingModel's OpenSearch index.
   */
  searchIndex?: { deleteByFabFileId: (fabFileId: string, embeddingModel: string) => Promise<void> };
  /**
   * Who drove this delete - forwarded to the membership `removed` events below (see
   * `LakeMembershipChangeOrigin`'s own doc comment). Defaults to `'person'`; the connector ingests
   * (driveLakeIngest.ts and githubLakeSlice.ts, through apps/workers/src/queueHandlers/lakeIngestShared.ts) pass `'connector'`.
   */
  origin?: LakeMembershipChangeOrigin;
  /**
   * Rides on the actor handed to `recordLakeMembershipChange` so a key-driven delete attributes
   * the resulting `removed` rows to the key, not the human it acts for - see `ManageActor.auditPrincipal`.
   */
  auditPrincipal?: ManageActor['auditPrincipal'];
}

export type DeleteAuthorizedFabFileAdapter = Omit<DeleteFabFileAdapter, 'db'> & {
  db: Omit<DeleteFabFileAdapter['db'], 'users'>;
};

/** Internal: caller owns current file authorization and the deletion transaction scope. */
export const deleteAuthorizedFabFile = async (
  ownedFile: IFabFileDocument,
  adapter: DeleteAuthorizedFabFileAdapter
): Promise<DeleteFabFileResult> => {
  const {
    db,
    storage,
    generatedCopies,
    onDeleteComplete,
    searchIndex,
    origin = 'person',
    auditPrincipal,
    logger,
    session,
  } = adapter;
  const userId = ownedFile.userId;
  // User owns this file - soft-delete it
  Logger.globalInstance.log(
    `[deleteFabFile] Deleting owned file - fileId: ${ownedFile.id}, fileName: ${ownedFile.fileName}, userId: ${userId}`
  );
  await db.fabFiles.update({ id: ownedFile.id, deletedAt: new Date() });

  // A soft delete evicts the file from every lake it belonged to without going through
  // removeFileFromLake (the tags are left in place, not pulled), so that path's `removed` event
  // never fires. Record one here per member lake, best-effort, so a reader reconstructing
  // membership from the change log does not see the file as still present. Resolved from the
  // file's own tags, which a soft delete leaves untouched - only `dataLakes` and the audit repo
  // gate this; a caller that wires neither records nothing.
  //
  // The lake-level restore door (`restoreDeletedDataLake`) records the matching `added` for a
  // file it revives, so the two sides of a lake teardown/restore cycle stay consistent.
  if (db.dataLakes && db.lakeMembershipChangeEvents) {
    const memberLakes: MembershipLake[] = await findMemberLakesForFile(ownedFile, db.dataLakes).catch(err => {
      Logger.globalInstance.error('[deleteFabFile] failed to resolve member lakes for removed event', {
        fileId: ownedFile.id,
        err,
      });
      return [];
    });
    // `findMemberLakesForFile` resolves DB-backed lakes only - it exists for chunk policy, which a
    // document-less registry lake cannot declare. A file under a registry lake's open prefix arm
    // is still a member of it, and this delete still costs it that membership.
    memberLakes.push(
      ...registryCandidateLakes().filter(lake => satisfiesMembershipScope(registryMembershipScope(lake), ownedFile))
    );
    const actor: ManageActor = { userId, isAdmin: false, auditPrincipal };
    // One at a time: MongoDB does not support parallel operations in a transaction.
    for (const lake of memberLakes) {
      await recordLakeMembershipChange(
        { actor, lake, fabFileId: ownedFile.id, action: 'removed', origin },
        { db, logger }
      );
    }
  }

  let sizeToDeduct = 0;
  if (ownedFile.filePath) {
    sizeToDeduct += chargedBytes(ownedFile);
  }

  // Resolve BEFORE the Mongo chunks are deleted below - the chunk rows are the only place this
  // survives once they're gone. A re-embedded file's chunks can span more than one model (see
  // IFabFileChunk.embeddingModel), so ownedFile.embeddingModel alone - the file's CURRENT model
  // only - would miss an OpenSearch index left by an earlier embed.
  const chunkEmbeddingModels = searchIndex
    ? await db.fabFileChunks.distinctRetrievalIndexModelsByFabFileIds([ownedFile.id])
    : [];

  // Handle deletion of new FabFileChunks
  await db.fabFileChunks.deleteManyByFabFileId(ownedFile.id);
  if (searchIndex) {
    await Promise.all(chunkEmbeddingModels.map(model => searchIndex.deleteByFabFileId(ownedFile.id, model)));
  }

  // Unlink the deleted fabFile from all associated sessions
  const sessions = await db.sessions.findAllWithKnowledgeId(ownedFile.id);
  for (const notebook of sessions) {
    const updatedKnowledgeIds = (notebook.knowledgeIds || []).filter(knowledgeId => knowledgeId !== ownedFile.id);
    await db.sessions.update({ id: notebook.id, knowledgeIds: updatedKnowledgeIds });
  }

  await deleteStoredObjectsAfterCommit(
    [ownedFile],
    { files: storage, generated: generatedCopies },
    { session, key: `storedObjects|${ownedFile.id}`, logger }
  );

  // sizeToDeduct is the bytes this row was charged (see chargedBytes), so 0 for a never-charged row
  if (onDeleteComplete) {
    await onDeleteComplete(ownedFile, sizeToDeduct);
  }

  // The file is gone for everyone: its owner's and direct-share recipients' system files and
  // projects are unlinked by the caller after commit. Group- or lake-held references are left to
  // the turn-time scrub.
  return {
    action: 'deleted',
    fabFile: ownedFile,
    references: deletedFileReferences(ownedFile),
  };
};

export const deleteFabFile = async (
  userId: string,
  parameters: DeleteFabFileParameters,
  adapter: DeleteFabFileAdapter
): Promise<DeleteFabFileResult> => {
  const { db } = adapter;
  const { id } = secureParameters(parameters, deleteFabFileSchema);

  const user = await db.users.findById(userId);
  if (!user) throw new UnauthorizedError('User not found');

  // 1. Check if the user owns the file
  const ownedFile = await db.fabFiles.findByIdAndUserId(id, userId);
  if (ownedFile) return deleteAuthorizedFabFile(ownedFile, adapter);

  // 2. User doesn't own the file - check if it's shared to them. A self-unshare (below), a denied
  // removal, and a not-found id all leave the file's own tags untouched, so none of them change
  // lake membership - only the owned soft-delete above does.
  const sharedFile = await db.fabFiles.findById(id);
  if (!sharedFile) {
    Logger.globalInstance.warn(`[deleteFabFile] File not found — fileId: ${id}, userId: ${userId}. Treating as no-op.`);
    return { action: 'not_found', fabFile: null };
  }

  const userShareIndex = sharedFile.users?.findIndex(u => u.userId.toString() === userId);
  if (userShareIndex === undefined || userShareIndex === -1) {
    // File exists but user has no direct share - may be group-shared or data-lake. Distinct from
    // genuine absence: callers must not report this identically to a no-op (see bulk-delete.ts).
    Logger.globalInstance.warn(
      `[deleteFabFile] File exists but user is not in share list — fileId: ${id}, userId: ${userId}. Cannot unshare.`
    );
    return { action: 'denied', fabFile: null };
  }

  // 3. Remove the user from the share list (self-unshare)
  Logger.globalInstance.log(
    `[deleteFabFile] Removing user from shared file — fileId: ${sharedFile.id}, fileName: ${sharedFile.fileName}, userId: ${userId}`
  );
  // Atomic, so a grant to someone else landing between the read above and this write survives.
  await db.fabFiles.shareable.updateUserShares(sharedFile.id, { remove: { userId } });
  sharedFile.users = sharedFile.users.filter(u => u.userId.toString() !== userId);

  // Clean up any sessions owned by this user that reference the now-inaccessible file
  const sessionsWithFile = await db.sessions.findAllWithKnowledgeId(sharedFile.id);
  for (const session of sessionsWithFile) {
    if (session.userId === userId) {
      const updatedKnowledgeIds = (session.knowledgeIds || []).filter(knowledgeId => knowledgeId !== sharedFile.id);
      await db.sessions.update({ id: session.id, knowledgeIds: updatedKnowledgeIds });
    }
  }
  // Projects are shared, so their references stay; only this user's own system files let go.
  return {
    action: 'unshared',
    fabFile: sharedFile,
    references: { fileIds: [sharedFile.id], systemFileUserIds: [userId], projectUserIds: [] },
  };
};
