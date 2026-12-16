/* eslint @typescript-eslint/no-explicit-any: "error" */
import { describeImportFailure, InboxType, isImageServeable } from '@bike4mind/common';
import type { ArtifactType } from '@bike4mind/common';
import { artifactService, notebookImportService } from '@bike4mind/services';
import { Logger } from '@bike4mind/observability';
import { S3Storage } from '@bike4mind/fab-pipeline';
import {
  inboxRepository,
  sessionRepository,
  Quest,
  FabFile,
  Artifact,
  ArtifactContent,
  ArtifactVersion,
  Agent,
  Tool,
  User,
  withTransaction,
  importHistoryJobRepository,
  adminSettingsRepository,
} from '@bike4mind/database';
import { getSettingsMap, getSettingsValue } from '@bike4mind/utils';
import { moderateImportedKnowledgeFiles } from './moderateImportedKnowledgeFiles';
import { chargeStampedKnowledgeStorage, stampImportedKnowledgeRows } from './storageCharge';
import { buildKnowledgeModerationDeps } from './knowledgeModerationDeps';
import { withContext } from './utils';
import { createOwnedArtifactSourceRefsGuard } from '../utils/artifactSourceRefsGuards';
import type { ClientSession, CreateOptions, QueryFilter } from 'mongoose';
import type {
  IArtifactContentDocument,
  IArtifactDocument,
  IArtifactVersionDocument,
  IChatHistoryItem,
  IChatHistoryItemDocument,
} from '@bike4mind/common';
import { parseNotebookImportKey } from '../utils/notebookImportKeys';
import { Resource } from 'sst';
import { getFilesStorage } from '../utils/storage/index';
import { updateImportProgress, markImportComplete, markImportFailed } from '../utils/importHistoryProgress';
import { findImportableMediaKeys } from '../sessions/findImportableMediaKeys';

const { NotebookImportService } = notebookImportService;

/**
 * The notebook-metadata writes an import performs. Exported for the same reason as the message
 * writes below: a test that re-implements these cannot catch them regressing.
 *
 * No `ctx` is assigned on the repository: transactionAsyncLocalStorage already carries the session
 * into these queries, and assigning it would strand a finished session on the shared instance -
 * the next caller to read it fails with "Use of expired sessions".
 */
export const createSessionWrites = () => ({
  // The service hands over a plain literal; the repository wants a session document. Casting here
  // keeps that boundary in one visible place instead of widening either side.
  create: async (data: Record<string, unknown>) =>
    sessionRepository.create(data as Parameters<typeof sessionRepository.create>[0]),
  // `ISession`'s four attachment-id arrays are typed optional, but SessionModel.ts declares them
  // as Mongoose array paths, so a real document always carries them, hydrated to `[]`. Cast to the
  // port's own `find` return type instead of respelling it, so the two cannot drift apart.
  find: async (query: Record<string, unknown>) =>
    sessionRepository.find(query) as unknown as ReturnType<
      notebookImportService.NotebookImportAdapters['sessionRepository']['find']
    >,
  // `update` identifies the row by `id` and throws without it - `_id` here silently made every
  // overwrite and merge import fail.
  updateById: async (id: string, data: Record<string, unknown>) => sessionRepository.update({ id, ...data }),
});

/**
 * The message writes an import performs. Exported so the invariant below is testable against a
 * real database rather than a copy of it - see notebookImportOverwrite.e2e.test.ts.
 */
export const createChatHistoryWrites = (session?: ClientSession) => {
  // The key must be absent, not present-and-undefined: the session guards are presence checks, so
  // `{ session: undefined }` makes the write escape the caller's transaction. See BaseModel.delete.
  const txn = session ? { session } : {};
  return {
    bulkCreate: async (items: IChatHistoryItem[]) => {
      // Insert, never upsert: an upsert on the incoming id re-pointed the *source* documents at
      // the new notebook when an export was imported back into its own database, emptying the
      // original.
      //
      // skipValidation keeps this as lenient as the update it replaces. Inserts validate where
      // updates do not, and ChatHistoryItemSchema marks `prompt` required (QuestModel.ts) while
      // the system writes empty ones - an assistant-first turn has no prompt - so validating here
      // would fail imports that currently work. Note it waives every validator on the schema, not
      // just that one; bulkWrite has no per-field opt-out.
      const ops = items.map(({ id, ...rest }) => ({
        insertOne: { document: id ? { _id: id, ...rest } : rest },
      }));
      return Quest.bulkWrite(ops, { ...txn, skipValidation: true });
    },
    deleteMany: async (filter: QueryFilter<IChatHistoryItemDocument>) => {
      // Hard delete: the soft-delete default leaves the rows with their ids, so the replacement
      // insert in bulkCreate collides with the documents it supersedes.
      return Quest.deleteMany(filter, { ...txn, hardDelete: true });
    },
  };
};

/**
 * Binds one model's `create` to a transaction, for a service that only knows how to call `create`.
 *
 * `T` is named by the caller rather than inferred from a `Model<T>`: @bike4mind/database types these
 * models on documents whose `_id`/`contentId` are ObjectIds, while the ports the services want
 * declare them strings, so the cast is load-bearing and no signature can tie the two together.
 */
const withSession = <T>(
  session: ClientSession | undefined,
  // Method syntax: each model's create takes its own document type, which this port does not name.
  model: { create(docs: unknown[], options: CreateOptions): Promise<unknown[]> }
) => ({
  // Same presence-check hazard as createChatHistoryWrites: `{ session: undefined }` escapes the
  // transaction rather than being ignored, so the key has to be absent.
  create: async (data: unknown) => {
    const [created] = await model.create([data], session ? { session } : {});
    return created as T;
  },
});

/**
 * The artifact writes an import performs. Exported for the same reason as the message writes above:
 * an artifact is three linked documents, and a test that re-implements that link cannot catch it
 * regressing - see notebookImportArtifact.e2e.test.ts.
 */
export const createArtifactWrites = (session?: ClientSession) => ({
  // Both collections: `create` writes the content row FIRST, so an interrupted create leaves an
  // orphaned `artifact_contents` row with no `artifacts` row to find it by - the state
  // `persistAgentArtifacts.clearPartialArtifact` exists to repair. Checking only `artifacts` lets
  // that orphan reach a server-side E11000 on (artifactId, version), aborting the transaction the
  // whole import runs inside.
  //
  // Refused rather than repaired, deliberately: this id comes from a user-uploaded file, so
  // repairing means hard-deleting rows on the strength of it. Known dead end - an account holding
  // an orphan can never import that artifact, and no UI clears one.
  //
  // Session-bound, so it sees rows written earlier in this same import. Sequential, so the
  // ordinary already-imported case answers on the first query.
  artifactIdTaken: async (id: string) => {
    const artifactQuery = Artifact.exists({ id });
    if ((await (session ? artifactQuery.session(session) : artifactQuery)) !== null) return true;

    const contentQuery = ArtifactContent.exists({ artifactId: id });
    return (await (session ? contentQuery.session(session) : contentQuery)) !== null;
  },
  // Delegates to the same creation path the artifacts API uses rather than hand-building a
  // payload that drifts from the schema; see NotebookImportAdapters.createArtifact for why.
  // The service's adapter seam is what lets its three writes join this transaction.
  createArtifact: async ({
    userId,
    ...params
  }: {
    userId: string;
    id?: string;
    sessionId: string;
    type: ArtifactType;
    title: string;
    content: string;
    metadata?: Record<string, unknown>;
  }): Promise<{ id: unknown }> => {
    const written = await artifactService.create(
      userId,
      {
        ...params,
        metadata: params.metadata ?? {},
        // Private regardless of what the source artifact was: an import must not publish
        // anything on the importer's behalf. Tags are not carried by the export format.
        visibility: 'private',
        tags: [],
      },
      {
        assertSourceRefsAccessible: createOwnedArtifactSourceRefsGuard(),
        db: {
          artifacts: withSession<IArtifactDocument>(session, Artifact),
          artifactContents: withSession<IArtifactContentDocument>(session, ArtifactContent),
          artifactVersions: withSession<IArtifactVersionDocument>(session, ArtifactVersion),
        },
      }
    );
    // The stored row, not the payload's id: when no id was supplied the creation path minted one,
    // and that is the id readers resolve the artifact by. The service's `takeStoreId` reads it -
    // the same seam every other attachment kind goes through.
    return written.artifact as { id: unknown };
  },
});

/**
 * Best-effort removal of every object the failed import attempt uploaded. Uploads cannot join the
 * transaction (`getFilesStorage()` is not session-bound), so a rollback leaves the objects behind
 * unless the caller removes them explicitly.
 *
 * Exported so the best-effort behaviour is directly testable. Never throws: a failed delete is the
 * orphan that would exist anyway, and a cleanup error escaping here would replace the failure being
 * unwound, hiding the real reason from the caller's report.
 */
export const discardUploadedKnowledgeFiles = async (paths: string[], logger: Logger): Promise<void> => {
  await Promise.all(
    paths.map(async path => {
      try {
        await getFilesStorage().delete(path);
      } catch (error) {
        logger.warn('Failed to delete uploaded knowledge file after import rollback', { path, error });
      }
    })
  );
};

const processNotebookImport = async (
  userId: string,
  dataKey: string,
  optionsKey: string,
  bucket: string,
  logger: Logger,
  importHistoryJobId: string
) => {
  let importStamp: Date | undefined;
  const result = await withTransaction(async session => {
    const s3 = new S3Storage(bucket);
    // Hoisted out of the try so the catch below can reach the paths THIS attempt uploaded. It has
    // to be this callback's own catch and not code after `withTransaction` rejects: a transient
    // error re-runs the whole callback against a fresh service instance, so only the attempt that
    // actually failed knows which objects it left behind.
    let importService: InstanceType<typeof NotebookImportService> | undefined;

    try {
      const [importDataBuffer, optionsBuffer] = await Promise.all([
        s3.getContentAsBuffer(dataKey),
        s3.getContentAsBuffer(optionsKey),
      ]);

      const importData = JSON.parse(importDataBuffer.toString('utf-8'));
      const options = JSON.parse(optionsBuffer.toString('utf-8'));

      logger.info('Processing notebook import', {
        userId,
        dataKey,
        notebookCount: importData.notebooks?.length || 0,
        options,
      });

      // Create service adapters (matching the export service pattern)
      const adapters = {
        sessionRepository: createSessionWrites(),
        chatHistoryRepository: createChatHistoryWrites(session),
        // These three only ever have an id read back off them, which is all the port asks for.
        knowledgeRepository: withSession<{ id: unknown }>(session, FabFile),
        ...createArtifactWrites(session),
        toolRepository: withSession<{ id: unknown }>(session, Tool),
        agentRepository: withSession<{ id: unknown }>(session, Agent),
        userRepository: {
          findById: async (id: string) => User.findById(id).session(session),
        },
        // Read once per import, for the MaxFileSize gate on knowledge files. No `ctx` for the same
        // reason as createSessionWrites above: transactionAsyncLocalStorage carries the session in
        // on its own, so a cache miss here runs inside the import transaction. Safe as it stands -
        // this is a read of a collection the import never writes, and it is near-always served from
        // the process-wide settings cache - but a `skipCache` read or any settings WRITE added here
        // would be joining the transaction, not standing outside it.
        adminSettings: adminSettingsRepository,
        findOwnedMediaKeys: findImportableMediaKeys,
        fileStorageService: {
          getFileContent: async (path: string) => {
            try {
              // This adapter has no live caller today (copyFileFromUrl(), the only call
              // site that would need it, is an unimplemented stub that throws), but it
              // reads raw bytes from a storage path with no
              // moderation check. Gate defensively so a future implementation of
              // copyFileFromUrl() can't leak a held/blocked uploaded image's bytes. No
              // FabFile match (e.g. a non-fabfile asset) falls through unaffected.
              const fabFile = await FabFile.findOne({ filePath: path }).session(session);
              if (fabFile && !isImageServeable(fabFile)) {
                logger.warn('Refusing to read content for unmoderated image', { path });
                return null;
              }
              const buffer = await getFilesStorage().getContentAsBuffer(path);
              return buffer.toString('base64');
            } catch (error) {
              logger.warn('Failed to get file content', { path, error });
              return null;
            }
          },
          uploadFile: async (path: string, content: Buffer) => {
            await getFilesStorage().upload(content, path);
          },
          // Compensating action for uploadFile: the upload sits outside this transaction, so the
          // service deletes it when the row write it belongs to fails. NOT moderation-gated like
          // the two methods below - see the port's doc comment.
          deleteFile: async (path: string) => {
            await getFilesStorage().delete(path);
          },
          getSignedUrl: async (path: string, expiresIn = 3600) => {
            try {
              // Same dead-today, defensive gate as getFileContent above: mirrors
              // fabFileService/get.ts by withholding the signed URL for a held/blocked
              // uploaded image.
              const fabFile = await FabFile.findOne({ filePath: path }).session(session);
              if (fabFile && !isImageServeable(fabFile)) {
                logger.warn('Refusing to mint signed URL for unmoderated image', { path });
                return null;
              }
              return await getFilesStorage().getSignedUrl(path, 'get', { expiresIn });
            } catch (error) {
              logger.warn('Failed to get signed URL', { path, error });
              return null;
            }
          },
        },
        logger,
        generateId: () => crypto.randomUUID(),
        onProgress: async (progress: number, currentStep: string, processed: number, total: number) => {
          await updateImportProgress(importHistoryJobId, userId, {
            progress,
            currentStep,
            processedItems: processed,
            totalItems: total,
          });
        },
      };

      importService = new NotebookImportService(adapters);
      const result = await importService.importNotebooks(userId, importData, options);

      // Any per-notebook failure rolls the whole import back. A failed write usually aborts the
      // transaction server-side already, but a client-side cast error leaves it healthy.
      if (result.errors?.length) {
        throw new Error(`Imported no notebooks: ${result.errors.join('; ')}`);
      }

      importStamp = await stampImportedKnowledgeRows(userId, result.importedKnowledgeFilePaths ?? [], session);

      await markImportComplete(importHistoryJobId, userId, {
        processedItems: result.importedNotebooks + result.importedMessages,
        skippedItems: result.skippedNotebooks,
      });

      // Attachment failures are warnings, not errors, so they do not abort the import - but the
      // user still has to hear about them, or a notebook silently arrives without its files.
      const warnings = result.warnings ?? [];
      const shown = warnings.slice(0, 5);
      // Assembled from parts and joined, so an absent clause cannot leave a double space behind.
      const parts = [
        `Successfully imported ${result.importedNotebooks} notebook(s) with ${result.importedMessages} messages.`,
      ];
      if (result.skippedNotebooks > 0) {
        parts.push(`Skipped ${result.skippedNotebooks} duplicate(s).`);
      }
      if (warnings.length) {
        // Neutral wording on purpose: not every entry is a failure. A file that imported with its
        // type degraded says so itself, and calling that "could not be imported" contradicts the
        // record. Each message states its own outcome.
        const more = warnings.length > shown.length ? `; and ${warnings.length - shown.length} more` : '';
        parts.push(`${warnings.length} import issue(s): ${shown.join('; ')}${more}.`);
      }

      await inboxRepository.createInboxMessage({
        type: InboxType.COMMON,
        title: warnings.length ? '⚠️ Notebook Import Completed With Issues' : '✅ Notebook Import Successful',
        message: parts.join(' '),
        receiverId: userId,
        userId,
      });

      logger.info('Notebook import completed successfully', { userId, result });
      return result;
    } catch (error) {
      // Reporting the failure happens in the caller, not here. A failed write aborts the
      // transaction server-side, and every write in this scope picks that session up from
      // async-local storage, so a status update or inbox message written here would itself fail
      // and the user would hear nothing.
      logger.error('Notebook import failed', { userId, dataKey, error });
      // The transaction rolls back every row this attempt wrote, but the uploads it performed are
      // outside it. Remove them before rethrowing - a delete that fails only leaves the orphan that
      // existed before this cleanup, and must not replace the error the caller reports.
      await discardUploadedKnowledgeFiles(importService?.getImportedKnowledgeFilePaths() ?? [], logger);
      throw error;
    } finally {
      await Promise.all([
        s3.delete(dataKey).catch(err => logger.warn('Failed to delete data file', { dataKey, error: err })),
        s3.delete(optionsKey).catch(err => logger.warn('Failed to delete options file', { optionsKey, error: err })),
      ]);
    }
  });

  // Post-commit: the import stamped every knowledge file 'pending', because the upload-time S3 scan
  // fires before the row exists inside the still-open import transaction and always bails. Now that
  // the rows are committed and their bytes are in storage, scan them the same way objectCreated.ts
  // does. Keyed by filePath. Attacker-supplied bytes, so this is not optional - it is the moderation
  // gate imports would otherwise skip.
  const filePaths = result.importedKnowledgeFilePaths ?? [];
  if (filePaths.length && importStamp) {
    // Best-effort like the scan below: a failure leaves the rows stamped but uncharged, so it is
    // logged rather than thrown, which would flip the committed import to failed.
    try {
      await chargeStampedKnowledgeStorage(userId, filePaths, importStamp);
    } catch (chargeErr) {
      logger.error('Post-commit storage charge failed; quota under-counts this import', {
        userId,
        error: chargeErr,
      });
    }
  }
  if (filePaths.length) {
    // Best-effort and strictly post-commit: the import already succeeded and told the user. A
    // failure here must NOT propagate - the outer dispatch catch would then flip the committed,
    // already-reported-successful import to 'failed' and send a contradictory second inbox message.
    // A file left 'pending' is fail-closed (unservable) and the daily moderation rescue sweep
    // retries it, so swallowing the throw strands nothing.
    try {
      const settings = await getSettingsMap({ adminSettings: adminSettingsRepository });
      await moderateImportedKnowledgeFiles({
        filePaths,
        userId,
        enabled: getSettingsValue('ImageModerationEnabled', settings) ?? true,
        ...buildKnowledgeModerationDeps(logger),
      });
    } catch (moderationErr) {
      logger.error('Post-commit knowledge moderation failed; files left pending for rescue sweep', {
        userId,
        error: moderationErr,
      });
    }
  }

  return result;
};

export const dispatch = withContext(async (event, context, logger) => {
  if (!event.Records || event.Records.length === 0) {
    logger.error('No records found in S3 event');
    return;
  }

  for (const record of event.Records) {
    if (!record.s3) {
      logger.error('No S3 record found');
      continue;
    }

    if (record.s3.bucket.name !== Resource.historyImportBucket.name) {
      logger.error(`Invalid bucket: ${record.s3.bucket.name}`);
      continue;
    }

    const bucket = record.s3.bucket.name;
    const key = decodeURIComponent(record.s3.object.key.replace(/\+/g, ' '));

    const importKeys = parseNotebookImportKey(key);
    if (!importKeys) {
      logger.debug('Skipping non-notebook, options or malformed key', { key });
      continue;
    }
    const { userId, optionsKey } = importKeys;

    try {
      logger.info('Processing notebook import', { key, optionsKey });

      const s3 = new S3Storage(bucket);
      let fileSize: number;
      try {
        const metadata = await s3.getMetadata(key);
        fileSize = metadata.size ?? 0;
      } catch (err: unknown) {
        // Read the name off the value rather than gating on `instanceof Error`: a plain-object or
        // cross-realm rejection would otherwise turn a duplicate S3 event into a failed import.
        // Same form as pages/api/app-files/serve/[...key].ts.
        const name = (err as { name?: string })?.name;
        if (name === 'NoSuchKey' || name === 'NotFound') {
          logger.info(`File ${key} already processed (doesn't exist), skipping duplicate event`);
          continue;
        }
        throw err;
      }

      // Check for existing job by S3 key (idempotency)
      let importJob;
      const existingJob = await importHistoryJobRepository.findByS3Key(key);
      if (existingJob) {
        // Allow reprocessing if the job is pending (indicates a retry)
        if (existingJob.status === 'pending') {
          logger.info(`Job ${existingJob.id} is pending retry, continuing processing`);
          importJob = existingJob;
        } else {
          logger.info(`Job already exists for ${key} with status ${existingJob.status}, skipping duplicate event`);
          continue;
        }
      } else {
        // Check for active imports (concurrency control) - only for new imports
        const hasActiveImport = await importHistoryJobRepository.hasActiveImport(userId);
        if (hasActiveImport) {
          logger.info(`User ${userId} already has an active import, skipping`);
          await inboxRepository.createInboxMessage({
            type: InboxType.COMMON,
            title: 'Import Already in Progress',
            message: `You already have an import in progress. Please wait for it to complete before starting a new one.`,
            receiverId: userId,
            userId,
          });
          continue;
        }

        importJob = await importHistoryJobRepository.create({
          userId,
          source: 'Notebook',
          s3Bucket: bucket,
          s3Key: key,
          fileSize,
          status: 'pending',
          progress: 0,
          currentStep: 'Starting notebook import...',
          totalItems: 0,
          processedItems: 0,
          skippedItems: 0,
          failedItems: 0,
        });

        logger.info(`Created import job ${importJob.id} for user ${userId}`);
      }

      await importHistoryJobRepository.update({
        id: importJob.id,
        status: 'processing',
        startedAt: new Date(),
        currentStep: 'Loading notebook data...',
      });

      await processNotebookImport(userId, key, optionsKey, bucket, logger, importJob.id);
    } catch (error) {
      logger.error('Failed to process notebook import', {
        key,
        userId,
        error,
      });

      // Outside the import's transaction, so these still land when it is the transaction that
      // failed - which is the usual reason to be here.
      try {
        const existingJob = await importHistoryJobRepository.findByS3Key(key);
        if (existingJob && existingJob.status !== 'failed') {
          await markImportFailed(existingJob.id, userId, {
            message: error instanceof Error ? error.message : 'Unknown error',
            stack: error instanceof Error ? error.stack : undefined,
          });
        }
      } catch (markFailedErr) {
        logger.error('Failed to mark import as failed:', markFailedErr);
      }

      // Outside the try above, so a failed job lookup does not swallow the user's notification.
      await inboxRepository
        .createInboxMessage({
          type: InboxType.COMMON,
          title: '❌ Notebook Import Failed',
          message: `Failed to import notebooks. ${
            describeImportFailure(error instanceof Error ? error.message : undefined, 'Notebook').reason
          } Please try again or contact support if the issue persists.`,
          receiverId: userId,
          userId,
        })
        .catch(notifyErr => logger.error('Failed to notify import failure:', notifyErr));
    }
  }
});
