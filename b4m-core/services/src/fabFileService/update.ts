import { Logger } from '@bike4mind/observability';
import {
  FAB_FILE_CONTENT_REWRITE_PATCH,
  IAdminSettingsRepository,
  IDataLakeAccessGrantRepository,
  IDataLakeRepository,
  IFabFileDocument,
  IFabFileRepository,
  IOrganizationRepository,
  IScopedSettingsRepository,
  IUserDocument,
  IUserRepository,
  KnowledgeType,
  LakeAuditPrincipal,
  isImageServeable,
} from '@bike4mind/common';
import { nextVersionNumber, NotFoundError, secureParameters, versionedFileKey } from '@bike4mind/utils';
import type mongoose from 'mongoose';
import { deleteStoredObjectsAfterCommit } from './deleteStoredObjects';
import { reconcileLakeTags } from './reconcileLakeTags';
import { signedUrlExpiresAt } from './get';
import { assertRewriteFits, commitContentRewrite } from './rewriteStorage';
import { assertStorageOwnerTransferFits, reassignStorageOwner } from './reassignStorageOwner';
import { storedTagNames } from '../tagService/bulkTagNames';
import type { LakeConfigAuditAdapters } from '../dataLakeService/recordLakeConfigChange';
import type { LakeMembershipAuditAdapters } from '../dataLakeService/recordLakeMembershipChange';

import { z } from 'zod';

const updateFabFileSchema = z.object({
  id: z.string(),
  fileName: z.string().optional(),
  mimeType: z.string().optional(),
  fileContent: z.string().optional(),
  type: z.enum(KnowledgeType).optional(),
  system: z.boolean().optional(),
  systemPriority: z.number().min(0).max(999).optional(),
  sessionId: z.string().optional(),
  notes: z.string().optional(),
  primaryTag: z.string().nullable().optional(),
  tags: z
    .array(
      z.object({
        name: z.string(),
        strength: z.number(),
      })
    )
    .optional(),
  error: z.string().nullable().optional(),
});

const EXPIRE_IN_SECONDS = 3600;

type UpdateFabFileParameters = z.infer<typeof updateFabFileSchema>;

interface UpdateFabFileAdapters extends LakeConfigAuditAdapters, LakeMembershipAuditAdapters {
  db: LakeConfigAuditAdapters['db'] &
    LakeMembershipAuditAdapters['db'] & {
      fabFiles: Pick<
        IFabFileRepository,
        | 'shareable'
        | 'update'
        | 'findById'
        | 'pullTagsByFabFileId'
        | 'computeDataLakeStats'
        | 'commitContentRewrite'
        | 'findChargeState'
        | 'setOwnerOrganizationIfUnchanged'
      >;
      /** Charges a content rewrite to the file's OWNER, who may not be `user` (an update share). */
      users: Pick<IUserRepository, 'findById' | 'incrementCurrentStorage'>;
      organizations: Pick<IOrganizationRepository, 'findById' | 'incrementCurrentStorage'>;
      dataLakes: Pick<
        IDataLakeRepository,
        'findByDatalakeTag' | 'findByDatalakeTags' | 'setStats' | 'activateIfDraft' | 'find'
      >;
      // Optional: forwarded to reconcileLakeTags; absent -> createdByUserId + org-rung fallback there.
      dataLakeAccessGrants?: Pick<IDataLakeAccessGrantRepository, 'listByLake' | 'listActiveByLakes'>;
      // Forwarded to reconcileLakeTags for the admission contract's lever (#1680). Required for the
      // same reason it is there: a door that could omit it would silently skip the contract.
      adminSettings: Pick<IAdminSettingsRepository, 'findAll' | 'findBySettingNames'>;
      scopedSettings?: Pick<IScopedSettingsRepository, 'findOverrides'>;
    };
  /** Forwarded to `reconcileLakeTags`; see its own adapter for what this is for. */
  logger?: { warn?: (msg: string, ...args: unknown[]) => void };
  storage: {
    upload: (filePath: string, content: string, metadata?: Record<string, unknown>) => Promise<unknown>;
    /** Removes the object a content rewrite replaced. */
    delete: (filePath: string) => Promise<unknown>;
    generateSignedUrl: (path: string, expireInSeconds: number) => Promise<string>;
    getMetadata?: (path: string) => Promise<{
      size?: number;
      contentType?: string;
      lastModified?: Date;
      etag?: string;
    }>;
  };
  /**
   * The caller's withTransaction session, so a replaced object is deleted only once that commits.
   * Required (though nullable): omitting it inside a transaction would delete bytes a rollback still needs.
   */
  session: mongoose.mongo.ClientSession | undefined;
  /**
   * The acting principal's org-admin set, when the caller has already resolved it (toAccessContext
   * does). It cannot be read off the user document, so omitting it drops the two org rungs of
   * `canManageLake` from `reconcileLakeTags`' join gate - making this write strictly narrower than
   * the route gate in front of it. Same adapter, for the same reason, as `createFabFile`'s.
   */
  administeredOrgIds?: string[];
  /**
   * The resolved audit principal for an API-key caller (undefined for a session caller) - see
   * `lakeConfigAuditPrincipal`. Rides on the actor into `reconcileLakeTags`' stats recompute, so a
   * key-driven tag write that flips a draft lake to active attributes the config-change row to the
   * key rather than to the human it acts for, matching every other audited config-write door
   * (#1917).
   */
  auditPrincipal?: LakeAuditPrincipal;
  /** Forwarded to `reconcileLakeTags`; see its own adapter for what this is for. */
  assertWriteScope?: () => void;
  /** Forwarded to `reconcileLakeTags`; see its own adapter for what this is for. */
  dropRefusedPrefixArmJoins?: boolean;
}

export const updateFabFile = async (
  user: IUserDocument,
  parameters: UpdateFabFileParameters,
  {
    db,
    logger,
    storage,
    session,
    administeredOrgIds,
    auditPrincipal,
    assertWriteScope,
    dropRefusedPrefixArmJoins,
  }: UpdateFabFileAdapters
) => {
  const { id, fileContent, ...params } = secureParameters(parameters, updateFabFileSchema);

  // Update-level, not read-level: a read share authorizes viewing this file, never rewriting its
  // bytes, tags or metadata. Unlike findAccessibleById this returns a hydrated document, and the
  // `{ ...fabFile }` spread below would copy Mongoose internals instead of the fields - so
  // normalize first, as updateDocumentSharing does for the same reason.
  const found = await db.fabFiles.shareable.findUpdateAccessById(user, id);

  if (!found) throw new NotFoundError('Invalid ID');

  const fabFile = (
    typeof (found as { toJSON?: unknown }).toJSON === 'function'
      ? (found as unknown as { toJSON: () => IFabFileDocument }).toJSON()
      : found
  ) as IFabFileDocument;

  const contentChanges: Partial<IFabFileDocument> = {};
  let freshFileUrl: string | undefined;
  let replacedObject: Pick<IFabFileDocument, 'id' | 'filePath' | 'moderationStatus' | 'blockReason'> | undefined;
  // Measured up front so a joining tag write can be quota-gated against the bytes this rewrite will
  // charge, before anything is uploaded or persisted. Refreshed from storage metadata after upload.
  const rewrite =
    fileContent !== undefined && !fabFile.mimeType.startsWith('image/')
      ? { content: fileContent, size: Buffer.byteLength(fileContent, 'utf8') }
      : undefined;

  // A tag replacement can join a data lake but never leave one (see reconcileLakeTags). Resolved
  // and gated before any write, applied after; the org-admin rungs on this actor are intentional.
  const lakeTags =
    params.tags === undefined
      ? undefined
      : await reconcileLakeTags(
          { userId: user.id, isAdmin: !!user.isAdmin, administeredOrgIds: administeredOrgIds ?? [], auditPrincipal },
          id,
          storedTagNames(fabFile),
          params.tags,
          {
            db,
            logger,
            fileOwnerUserId: fabFile.userId,
            // Already in hand, so the admission contract grades this file on the target its chunks
            // WERE built with instead of re-fetching it or predicting from policy.
            fileChunkedPassageTokenTarget: fabFile.chunkedPassageTokenTarget,
            assertWriteScope,
            dropRefusedPrefixArmJoins,
          }
        );

  // A join moves the file's bytes onto the new owner, so it is gated before any upload or charge,
  // on the rewrite's size when there is one (graded as charged even for a still-pending file).
  const ownerTransfer = lakeTags
    ? await assertStorageOwnerTransferFits(
        rewrite ? { ...fabFile, fileSize: rewrite.size, storageChargedAt: new Date() } : fabFile,
        lakeTags.tagsToPersist.map(t => t.name),
        db
      )
    : null;

  if (rewrite) {
    const { content, size } = rewrite;
    const mimeType = params.mimeType ?? fabFile.mimeType;
    const { filePath: replacedPath, versions } = fabFile;
    // Always a new key, never the live one: a rolled-back transaction cannot undo a storage overwrite.
    const filePath = versionedFileKey({
      userId: fabFile.userId,
      fabFileId: fabFile.id,
      fileName: params.fileName ?? fabFile.fileName,
      version: nextVersionNumber(versions),
      nonce: crypto.randomUUID(),
    });

    let fileSize = size;
    // A transfer moves every byte off the current owner, and the gate above graded the new owner on this size.
    if (!ownerTransfer) await assertRewriteFits(fabFile, fileSize, db, user);

    await storage.upload(filePath, content, {
      ContentType: mimeType,
    });

    // Get actual file size from S3 after upload
    if (storage.getMetadata) {
      try {
        const metadata = await storage.getMetadata(filePath);
        if (metadata.size !== undefined) {
          fileSize = metadata.size;
        }
      } catch (error) {
        Logger.globalInstance.warn('Failed to retrieve file metadata from S3:', error);
      }
    }
    // Persisted only by commitContentRewrite (with the counter move); kept out of the trailing write.
    fabFile.fileSize = fileSize;
    fabFile.filePath = filePath;
    const committed = await commitContentRewrite({ fabFileId: fabFile.id, newSize: fileSize, set: { filePath } }, db);
    if (!committed) {
      // The row vanished after it was read. A signed URL for the staged bytes would claim a save that never landed.
      throw new NotFoundError('Invalid ID');
    }
    if (replacedPath && !versions?.some(v => v.filePath === replacedPath)) {
      replacedObject = {
        id: fabFile.id,
        filePath: replacedPath,
        moderationStatus: fabFile.moderationStatus,
        blockReason: fabFile.blockReason,
      };
    }

    freshFileUrl = await storage.generateSignedUrl(filePath, EXPIRE_IN_SECONDS);

    // The bytes just changed, so any cached extracted length now describes the previous content, and a
    // stale count leaves the pre-send attachment warning silent about a file that no longer fits.
    // Invalidated at the write rather than second-guessed at the read.
    //
    // The shared patch rather than a literal: this is one of several rewrite sites, not "the one place"
    // an earlier version of this comment claimed, and a guard test enumerates them all.
    Object.assign(contentChanges, FAB_FILE_CONTENT_REWRITE_PATCH);
    Object.assign(fabFile, contentChanges);
  }

  const changes: Partial<IFabFileDocument> = {
    ...contentChanges,
    ...params,
    ...(lakeTags ? { tags: lakeTags.tagsToPersist } : {}),
    systemPriority: params.system && params.systemPriority === undefined ? 999 : params.systemPriority,
    updatedAt: new Date(),
  };
  const updatedFabFile: IFabFileDocument = {
    ...fabFile,
    ...changes,
    ...(freshFileUrl && {
      fileUrl: freshFileUrl,
      fileUrlExpireAt: signedUrlExpiresAt(freshFileUrl, EXPIRE_IN_SECONDS),
    }),
  };

  // Withholds the URL from the response for an image that is pending scan or blocked, keeping its metadata
  // so the client can render a placeholder (same pattern as fabFileService/get.ts generateSignedUrl).
  const serveable = isImageServeable(updatedFabFile);
  if (!serveable) {
    updatedFabFile.fileUrl = undefined;
    updatedFabFile.fileUrlExpireAt = undefined;
  }

  await db.fabFiles.update(
    { id: fabFile.id, ...changes },
    serveable ? undefined : { unset: ['fileUrl', 'fileUrlExpireAt'] }
  );

  // A whole-array write can never leave a lake (see reconcileLakeTags), so tagsToPersist - already
  // assigned into updatedFabFile above - is always the true final array; commit() only needs to
  // recompute stats for any new join.
  if (lakeTags) {
    const transfer = await reassignStorageOwner(fabFile.id, db);
    if (transfer) updatedFabFile.organizationId = transfer.nextOrganizationId;
    await lakeTags.commit();
  }

  // Last, so that without a session every write above has already succeeded.
  if (replacedObject) {
    try {
      await deleteStoredObjectsAfterCommit(
        [replacedObject],
        { files: storage },
        { session, key: `replacedObject|${fabFile.id}`, logger }
      );
    } catch (error) {
      Logger.globalInstance.warn(`Failed to delete the replaced object of FabFile ${fabFile.id}`, error);
    }
  }

  return updatedFabFile;
};
