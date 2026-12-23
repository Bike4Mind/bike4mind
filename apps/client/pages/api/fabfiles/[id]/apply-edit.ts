import { Permission, isImageServeable, FAB_FILE_CONTENT_REWRITE_PATCH, isStorageLimitError } from '@bike4mind/common';
import {
  FabFile,
  withTransaction,
  fabFileRepository,
  userRepository,
  organizationRepository,
} from '@bike4mind/database';
import { fabFilesService } from '@bike4mind/services';
import { asyncHandler } from '@server/middlewares/asyncHandler';
import { baseApi } from '@server/middlewares/baseApi';
import { isValidObjectId } from '@bike4mind/server-utils/utils/objectId';
import { BadRequestError, HTTPError, NotFoundError } from '@bike4mind/server-utils/utils/errors';
import { getFilesStorage } from '@bike4mind/server-utils/utils/storage/index';
import { commitAndMarkPassagesStale, queuePassageRebuild } from '@server/files/rebuildPassagesAfterRewrite';
import {
  deleteDroppedVersions,
  deleteReplacedObject,
  getAiEditVersionRetention,
} from '@server/utils/aiEditVersionRetention';
import { TEXT_EDIT_BACKUP_PREFIX } from '@bike4mind/server-utils/utils/textEditBackupPrefix';
import {
  isAiEditableOfficeMime,
  applyEditedText,
  appendEditedVersion,
  MAX_OFFICE_EDIT_BYTES,
  nextVersionNumber,
  versionedFileKey,
} from '@bike4mind/utils';

const rewriteStorageDb = {
  fabFiles: fabFileRepository,
  users: userRepository,
  organizations: organizationRepository,
};

const handler = baseApi()
  .use((req, res, next) => {
    if (!req.ability?.can(Permission.update, FabFile)) {
      throw new BadRequestError('Unauthorized');
    }
    next();
  })
  .post(
    asyncHandler<{}, unknown, unknown, { id: string }>(async (req, res) => {
      const { user } = req;
      const { id } = req.query;
      const { newContent } = req.body as {
        newContent: string;
      };

      if (!id || typeof id !== 'string') {
        throw new BadRequestError('Invalid file ID');
      }

      if (!newContent || typeof newContent !== 'string') {
        throw new BadRequestError('New content is required');
      }

      // Check content size - limit to 100KB
      const contentSize = Buffer.byteLength(newContent, 'utf8');
      if (contentSize > 100000) {
        throw new BadRequestError(`Content is too large (${Math.round(contentSize / 1024)}KB). Maximum size is 100KB.`);
      }

      // Check if user has access to this file
      const file = await withTransaction(async () => {
        return isValidObjectId(id) ? FabFile.findById(id).where({ userId: user.id }) : null;
      });

      if (!file) {
        throw new NotFoundError('File not found or access denied');
      }

      // A held/blocked uploaded image must not have its bytes read/overwritten.
      if (!isImageServeable(file)) {
        throw new BadRequestError('File is not available for editing');
      }

      try {
        // Get current content for backup
        if (!file.filePath) {
          throw new BadRequestError('File has no content');
        }

        // Use filePath directly as the S3 key
        const s3Key = file.filePath;

        // Office documents (docx/xlsx): `newContent` is the edited text representation. Re-fetch
        // the original binary, merge the edit back into it, and store the result as a NEW
        // version (non-destructive - the original key is left untouched).
        if (isAiEditableOfficeMime(file.mimeType)) {
          const signedUrl = await getFilesStorage().getSignedUrl(s3Key, 'get', { expiresIn: 60 });
          const contentResponse = await fetch(signedUrl);
          // Surface an S3 fetch failure as such, rather than letting a 4xx/5xx body flow into
          // applyEditedText and misreport as "not a valid .docx/.xlsx" (mirrors edit.ts).
          if (!contentResponse.ok) {
            throw new BadRequestError('Failed to fetch file content from storage');
          }
          const originalBuffer = Buffer.from(await contentResponse.arrayBuffer());
          if (originalBuffer.length > MAX_OFFICE_EDIT_BYTES) {
            throw new BadRequestError(
              `File is too large for AI editing (${Math.round(originalBuffer.length / (1024 * 1024))}MB). Maximum is ${Math.round(MAX_OFFICE_EDIT_BYTES / (1024 * 1024))}MB.`
            );
          }
          const newBuffer = await applyEditedText(originalBuffer, newContent, file.mimeType || '');

          const now = new Date();
          const maxEditedVersions = await getAiEditVersionRetention();
          const { newFilePath, versions, droppedVersions } = appendEditedVersion({
            userId: user.id,
            fabFileId: String(file._id),
            fileName: file.fileName,
            currentFilePath: s3Key,
            currentFileSize: file.fileSize ?? 0,
            mimeType: file.mimeType || '',
            existingVersions: file.versions,
            newFileSize: newBuffer.length,
            now,
            nonce: crypto.randomUUID(),
            maxEditedVersions,
          });

          await fabFilesService.assertRewriteFits(file, newBuffer.length, rewriteStorageDb, user);
          // The nonce-keyed upload can never collide with a concurrent edit's bytes.
          await getFilesStorage().upload(newBuffer, newFilePath, {
            ContentType: file.mimeType || 'application/octet-stream',
          });

          // Atomic version claim: only repoint if filePath still matches what we edited, so a
          // concurrent edit can't silently clobber this one (its bytes are just orphaned, uncharged).
          const { committed: claimed, stale } = await commitAndMarkPassagesStale(String(file._id), () =>
            fabFilesService.commitContentRewrite(
              {
                fabFileId: String(file._id),
                newSize: newBuffer.length,
                filter: { filePath: s3Key },
                set: {
                  filePath: newFilePath,
                  versions,
                  updatedAt: now,
                  ...FAB_FILE_CONTENT_REWRITE_PATCH,
                },
              },
              rewriteStorageDb
            )
          );
          if (!claimed) {
            throw new BadRequestError('File was modified by another edit. Please reload and try again.');
          }
          // Only once the trimmed history is committed: a lost claim must leave history intact.
          await deleteDroppedVersions(droppedVersions);
          if (stale) await queuePassageRebuild({ id: String(file._id), userId: String(file.userId) }, req.logger);

          return res.json({
            success: true,
            fileId: id,
            fileName: file.fileName,
            version: versions[versions.length - 1].version,
            updatedAt: now,
          });
        }

        // Text files: a single backup, no version history. The quota check runs first so a refused
        // edit writes nothing, not even the backup.
        await fabFilesService.assertRewriteFits(file, contentSize, rewriteStorageDb, user);
        const backupId = crypto.randomUUID();
        const backupPath = `${TEXT_EDIT_BACKUP_PREFIX}${user.id}/${backupId}_${file.fileName}`;

        const signedUrl = await getFilesStorage().getSignedUrl(s3Key, 'get', {
          expiresIn: 60,
        });
        const contentResponse = await fetch(signedUrl);
        if (!contentResponse.ok) {
          throw new BadRequestError('Failed to fetch file content from storage');
        }
        const currentContent = await contentResponse.text();

        // Upload backup
        await getFilesStorage().upload(currentContent, backupPath, {
          ContentType: file.mimeType || 'text/plain',
          Metadata: {
            originalFileId: id,
            backupDate: new Date().toISOString(),
          },
        });

        // A new key, never the live one: a rolled-back commit cannot undo a storage overwrite.
        const newFilePath = versionedFileKey({
          userId: String(file.userId),
          fabFileId: String(file._id),
          fileName: file.fileName,
          version: nextVersionNumber(file.versions),
          nonce: crypto.randomUUID(),
        });
        await getFilesStorage().upload(newContent, newFilePath, {
          ContentType: file.mimeType || 'text/plain',
        });

        const { committed, stale } = await commitAndMarkPassagesStale(String(file._id), () =>
          fabFilesService.commitContentRewrite(
            {
              fabFileId: String(file._id),
              newSize: contentSize,
              filter: { filePath: s3Key },
              set: { filePath: newFilePath, updatedAt: new Date(), ...FAB_FILE_CONTENT_REWRITE_PATCH },
            },
            rewriteStorageDb
          )
        );
        if (!committed) {
          throw new BadRequestError('File was modified by another edit. Please reload and try again.');
        }
        await deleteReplacedObject(file);
        if (stale) await queuePassageRebuild({ id: String(file._id), userId: String(file.userId) }, req.logger);

        return res.json({
          success: true,
          fileId: id,
          fileName: file.fileName,
          backupId,
          updatedAt: new Date(),
        });
      } catch (error) {
        req.logger.error('Apply edit error', { error });
        // The storage gate and a missing owner already carry their own status code; rethrow them
        // instead of flattening every error to a 400.
        if (isStorageLimitError(error) || error instanceof HTTPError) throw error;
        throw new BadRequestError(error instanceof Error ? error.message : 'Failed to apply edit');
      }
    })
  );

export const config = {
  api: {
    externalResolver: true,
  },
};

export default handler;
