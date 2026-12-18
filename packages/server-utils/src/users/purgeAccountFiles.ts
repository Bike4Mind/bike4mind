import { type IFabFileDocument } from '@bike4mind/common';
import {
  AppFile,
  FabFile,
  DataLakeModel,
  Organization,
  fabFileChunkRepository,
  fabFileRepository,
  importHistoryJobRepository,
  mongoose,
} from '@bike4mind/database';
import { selfHostOpenSearchEnabled } from '@bike4mind/db-core';
import { FabFileChunkSearchIndex, S3Storage } from '@bike4mind/fab-pipeline';
import { dataLakeService, fabFilesService } from '@bike4mind/services';
import type { Logger } from '@bike4mind/observability';
import { getAppFilesStorage, getFilesStorage, getGeneratedImageStorage } from '../utils/storage/index';
import { getGeneratedCopyStore } from '../files/generatedCopyStore';
import {
  type CdnInvalidationBatch,
  appFileCdnPath,
  createCdnInvalidationBatch,
} from '../services/cdn/invalidateRouterCdn';
import { NOTEBOOK_DOWNLOAD_KEY_PREFIX } from '../notebooks/downloadCopyKeys';
import { TEXT_EDIT_BACKUP_PREFIX } from '../utils/textEditBackupPrefix';
import { escapeRegex } from '@bike4mind/utils/escapeRegex';
import { Resource } from 'sst';
import { z } from 'zod';
import { OrganizationAuditEventModel } from '@bike4mind/database/infra';
import { claimAccountFilePurgeLease, type AccountFilePurgeLease } from './accountFilePurgeLease';
import { AccountPurgeAwaitingModerationError } from './accountPurgeAwaitingModeration';
import { purgeCallableFunctionDataForUser } from '../callableFunctions/dataPins';
import { erasableStoragePrefixes } from '../dataSubject/storagePrefixes';
import {
  legacyOrganizationExportKey,
  legacyOrganizationExportLocator,
  organizationExportPrefix,
} from '../utils/organizationDataExport';

const hasPrefixTag = (file: IFabFileDocument) => (file.tags ?? []).some(tag => tag?.name?.includes(':'));

type PurgeOptions = { logger: Pick<Logger, 'info' | 'warn' | 'error'>; assertLease: () => Promise<void> };
const BATCH_SIZE = 50;

// SigV4 caps a presigned URL at 7 days, so a row older than that whose object is missing will
// never receive its bytes, whatever lifetime its upload URL was signed with.
const ABANDONED_UPLOAD_AGE_MS = 7 * 24 * 60 * 60_000;

const isMissingObject = (error: unknown) =>
  error instanceof Error && (error.name === 'NotFound' || error.name === 'NoSuchKey');

/**
 * A presigned upload whose bytes never arrived stays 'pending' forever: the moderation rescue sweep
 * never selects it (apps/workers/src/s3/moderationRescueSweep.ts), so waiting on it would block the
 * account's deletion for good. With no bytes there is nothing to moderate or retain.
 */
async function hasNothingToModerate(file: IFabFileDocument, now: number): Promise<boolean> {
  if (!file.createdAt || now - new Date(file.createdAt).getTime() < ABANDONED_UPLOAD_AGE_MS) return false;
  if ((file.versions ?? []).some(version => version.filePath && version.filePath !== file.filePath)) return false;
  if (!file.filePath) return true;
  try {
    await getFilesStorage().getMetadata(file.filePath);
    return false;
  } catch (error) {
    if (isMissingObject(error)) return true;
    throw error;
  }
}

/**
 * Preserve legacy org uploads which predate the organizationId ownership stamp. Also decides what
 * the data subject walks treat as a personal file (`dataSubject/subjectMatcher.ts`).
 */
export async function isOrganizationFile(file: IFabFileDocument, userId: string): Promise<boolean> {
  return (await findOrganizationFileIds([file], userId)).has(file.id);
}

type LakeLookup = Parameters<typeof dataLakeService.findMemberLakesForFile>[1];
type MemberLake = Awaited<ReturnType<typeof dataLakeService.findMemberLakesForFile>>[number];

const findLakes = async (filter: Parameters<LakeLookup['find']>[0]): Promise<MemberLake[]> =>
  (await DataLakeModel.find(filter).setOptions({ includeDeleted: true })).map(lake => lake.toObject());

/**
 * The ids of the files an organization or a platform lake keeps (`isOrganizationFile`), with the lakes
 * and personal workspaces the whole batch needs read up front instead of up to three queries per file.
 * `creatorLakes` are `userId`'s own lakes as read before an erasure cleared their creator: only the
 * platform ones count, because the prefix arm anchors on the creator and a cleared one matches nothing.
 */
export async function findOrganizationFileIds(
  files: readonly IFabFileDocument[],
  userId: string,
  creatorLakes: readonly MemberLake[] = []
): Promise<Set<string>> {
  const unowned = files.filter(file => !file.organizationId);
  const rawTags = unowned.flatMap(file => (file.tags ?? []).flatMap(tag => (tag?.name ? [tag.name] : [])));
  // Meta tags are looked up lowercased (`findMemberLakesForFile`), so both forms are prefetched.
  const tagNames = [...new Set(rawTags.flatMap(name => [name, name.toLowerCase()]))];
  const uploaders = [...new Set(unowned.filter(hasPrefixTag).map(file => file.userId))];
  // This helper also runs inside a file-family transaction; one session cannot run parallel queries.
  const tagged = tagNames.length > 0 ? await findLakes({ datalakeTag: { $in: tagNames } }) : [];
  const owned = uploaders.length > 0 ? await findLakes({ createdByUserId: { $in: uploaders } }) : [];
  const byTag = new Map<string, MemberLake>();
  for (const lake of tagged) if (lake.datalakeTag && !byTag.has(lake.datalakeTag)) byTag.set(lake.datalakeTag, lake);
  const byCreator = new Map<string, MemberLake[]>();
  const seen = new Set(owned.map(lake => lake.id));
  const prior = creatorLakes.filter(lake => lake.ownerKind === 'platform' && !seen.has(lake.id));
  for (const lake of [...owned, ...prior]) {
    const creator = String(lake.createdByUserId);
    byCreator.set(creator, [...(byCreator.get(creator) ?? []), lake]);
  }
  const prefetchedTags = new Set(tagNames);
  // Anything the prefetch did not cover is read as before, so a change to the member-lake rule
  // costs queries rather than misclassifying a file.
  const prefetched: LakeLookup = {
    find: async filter => {
      const { createdByUserId, ...rest } = filter as { createdByUserId?: unknown };
      if (typeof createdByUserId !== 'string' || Object.keys(rest).length > 0 || !uploaders.includes(createdByUserId)) {
        return findLakes(filter);
      }
      return byCreator.get(createdByUserId) ?? [];
    },
    findByDatalakeTag: async datalakeTag => {
      if (prefetchedTags.has(datalakeTag)) return byTag.get(datalakeTag) ?? null;
      const lake = await DataLakeModel.findOne({ datalakeTag }).setOptions({ includeDeleted: true });
      return lake?.toObject() ?? null;
    },
  };

  const owners = new Map<string, string>();
  // A platform lake is org-less and its files stay where they are, so membership alone keeps one.
  const platformFileIds = new Set<string>();
  for (const file of files) {
    const lakes = file.organizationId ? [] : await dataLakeService.findMemberLakesForFile(file, prefetched);
    const organizationId = file.organizationId || fabFilesService.pickOwnerOrganizationId(lakes, file.sourceLakeId);
    if (organizationId) owners.set(file.id, organizationId);
    if (lakes.some(lake => lake.ownerKind === 'platform')) platformFileIds.add(file.id);
  }
  // An id that is not an ObjectId names no workspace, so it can only be an organization's.
  const workspaceIds = [...new Set(owners.values())].filter(id => mongoose.isObjectIdOrHexString(id));
  // A personal workspace is owned by this account and is removed by the purge's final
  // transaction. Its files must go too; genuine organizations retain their own content.
  const personalWorkspaces =
    workspaceIds.length === 0
      ? []
      : await Organization.find({ _id: { $in: workspaceIds }, userId, personal: true })
          .setOptions({ includeDeleted: true })
          .select('_id');
  const personal = new Set(personalWorkspaces.map(workspace => String(workspace._id)));
  const kept = [...owners].filter(([, organizationId]) => !personal.has(organizationId)).map(([id]) => id);
  return new Set([...kept, ...platformFileIds]);
}

async function purgeFile(
  file: IFabFileDocument,
  { logger, assertLease }: PurgeOptions,
  cdn: CdnInvalidationBatch
): Promise<void> {
  const storage = getFilesStorage();
  const generated = getGeneratedCopyStore();
  const files = {
    delete: async (key: string) => {
      await assertLease();
      // Imports and copied rows can point at the same object. The last surviving row owns
      // deletion, including when the other reference is a tombstone or an org-owned file.
      const other = await FabFile.findOne({
        _id: { $ne: file.id },
        $or: [{ filePath: key }, { 'versions.filePath': key }],
      })
        .setOptions({ includeDeleted: true })
        .select('_id');
      if (!other) await storage.deletePermanently(key);
    },
  };
  // The ordinary delete helper treats revision failures as best-effort. A purge must keep
  // the row as its retry locator until every retained revision has been removed.
  const versions = new Set((file.versions ?? []).map(version => version.filePath));
  for (const key of versions) {
    if (key && key !== file.filePath) await files.delete(key);
  }
  await fabFilesService.deleteStoredObjects(
    [
      {
        id: file.id,
        filePath: file.filePath,
        sourceMetadata: file.sourceMetadata,
        moderationStatus: file.moderationStatus,
        blockReason: file.blockReason,
        versions: [],
      },
    ],
    {
      files,
      generated: {
        ...generated,
        storage: {
          delete: async key => {
            await assertLease();
            const other = await FabFile.findOne({
              _id: { $ne: file.id },
              'sourceMetadata.generatedCopyKey': key,
            })
              .setOptions({ includeDeleted: true })
              .select('_id');
            if (!other) {
              await getGeneratedImageStorage().deletePermanently(key);
            }
          },
        },
      },
    },
    logger
  );
  if (selfHostOpenSearchEnabled()) {
    const models = await fabFileChunkRepository.distinctRetrievalIndexModelsByFabFileIds([file.id]);
    for (const model of models) {
      await assertLease();
      await FabFileChunkSearchIndex.deleteByFabFileIdOrThrow(file.id, model);
    }
  }
  await assertLease();
  await fabFileRepository.hardDeleteWithChunks(file.id, BATCH_SIZE, assertLease);
}

async function purgeKnowledgeFiles(userId: string, options: PurgeOptions, cdn: CdnInvalidationBatch): Promise<void> {
  const personalWorkspaces = await Organization.find({ userId, personal: true })
    .setOptions({ includeDeleted: true })
    .select('_id');
  const personalWorkspaceIds = personalWorkspaces.map(workspace => String(workspace._id));
  const awaitingModeration: string[] = [];
  let afterId: string | undefined;
  while (true) {
    await options.assertLease();
    const batch = await FabFile.find({
      $or: [{ userId }, { organizationId: { $in: personalWorkspaceIds } }],
      ...(afterId ? { _id: { $gt: afterId } } : {}),
    })
      .setOptions({ includeDeleted: true })
      .sort({ _id: 1 })
      .limit(BATCH_SIZE);
    if (batch.length === 0) break;
    for (const file of batch) {
      if (file.moderationStatus === 'blocked' || (await isOrganizationFile(file, userId))) {
        options.logger.info('Account purge retained organization or moderation-held file', { fileId: file.id });
        continue;
      }
      if (file.moderationStatus === 'pending') {
        if (!(await hasNothingToModerate(file, Date.now()))) {
          awaitingModeration.push(file.id);
          continue;
        }
        options.logger.info('Account purge removing an upload whose bytes never arrived', { fileId: file.id });
      }
      await purgeFile(file, options, cdn);
    }
    afterId = batch[batch.length - 1].id;
  }
  if (awaitingModeration.length > 0) throw new AccountPurgeAwaitingModerationError(awaitingModeration);
}

const storedFileSchema = z.object({ path: z.string().min(1) });
const importFileSchema = z.object({ s3Bucket: z.string().min(1), s3Key: z.string().min(1) });

async function purgeAppFiles(
  userId: string,
  assertLease: () => Promise<void>,
  cdn: CdnInvalidationBatch
): Promise<void> {
  while (true) {
    await assertLease();
    const batch = await AppFile.collection.find({ userId }).limit(BATCH_SIZE).toArray();
    if (batch.length === 0) return;
    for (const row of batch) {
      const { path } = storedFileSchema.parse(row);
      await assertLease();
      await getAppFilesStorage().deletePermanently(path);
      cdn.add(appFileCdnPath(path));
      await assertLease();
      await AppFile.collection.deleteOne({ _id: row._id, userId });
    }
  }
}

async function purgeImportArchives(userId: string, assertLease: () => Promise<void>): Promise<void> {
  // Raw collection includes completed and soft-deleted imports; the repository's normal
  // find hook hides tombstones while their original uploaded ZIP can still contain all chats.
  const database = mongoose.connection.db;
  if (!database) throw new Error('Account purge requires a connected database');
  const model = mongoose.model('ImportHistoryJob');
  const collection = database.collection(model.collection.name);
  while (true) {
    await assertLease();
    const batch = await collection.find({ userId }).limit(BATCH_SIZE).toArray();
    if (batch.length === 0) return;
    for (const row of batch) {
      const { s3Bucket, s3Key } = importFileSchema.parse(row);
      if (s3Bucket !== Resource.historyImportBucket.name) throw new Error('Import archive has an unexpected bucket');
      await assertLease();
      await new S3Storage(s3Bucket).deletePermanently(s3Key);
      await assertLease();
      await collection.deleteOne({ _id: row._id, userId });
    }
  }
}

/** Strict, resumable storage erasure. Row locators survive every failed object/index deletion. */
async function purgeLegacyOrganizationExports(userId: string, lease: AccountFilePurgeLease): Promise<void> {
  let progress = await lease.initialize();
  while (!progress.complete) {
    await lease.assertActive();
    if (!progress.throughAuditId) throw new Error('Organization export purge boundary is missing');
    const batch = await OrganizationAuditEventModel.find({
      actorUserId: userId,
      action: 'export.requested',
      _id: { $lte: progress.throughAuditId, ...(progress.afterAuditId ? { $gt: progress.afterAuditId } : {}) },
    })
      .sort({ _id: 1 })
      .limit(BATCH_SIZE)
      .lean();
    if (batch.length === 0) {
      progress = await lease.advance(progress, progress.afterAuditId, true);
      continue;
    }
    for (const row of batch) {
      // Audit rows outlive ownership transfers and organization deletion. Validate the exact
      // original locator; malformed metadata fails visibly without advancing the retry cursor.
      const locator = legacyOrganizationExportLocator.parse(row);
      if (locator.actorUserId !== userId) throw new Error('Organization export purge subject mismatch');
      await lease.assertActive();
      await getFilesStorage().deletePermanently(
        legacyOrganizationExportKey(locator.organizationId, userId, locator.targetId)
      );
      progress = await lease.advance(progress, String(row._id), false);
    }
  }
}

export async function purgeAccountFiles(userId: string, options: PurgeOptions): Promise<void> {
  const lease = await claimAccountFilePurgeLease(userId, options.assertLease, options.logger);
  let failed = false;
  const release = async () => {
    try {
      await lease.release();
    } catch (error) {
      if (!failed) throw error;
      options.logger.error('Failed to release account file purge lease', { error });
    }
  };
  try {
    await purgeAccountFilesWithLease(userId, { ...options, assertLease: lease.assertActive });
    await lease.assertActive();
    await getFilesStorage().deletePrefixPermanently(organizationExportPrefix(userId));
    await purgeLegacyOrganizationExports(userId, lease);
    await lease.assertActive();
  } catch (error) {
    failed = true;
    throw error;
  } finally {
    await release();
  }
}

async function purgeAccountFilesWithLease(userId: string, options: PurgeOptions): Promise<void> {
  // Importing the repository registers its Mongoose model before the raw tombstone-inclusive read.
  void importHistoryJobRepository;
  // One CDN invalidation for everything erased, flushed even when a step throws: the bytes are gone either way.
  const cdn = createCdnInvalidationBatch('account-files', options.logger);
  try {
    await purgeKnowledgeFiles(userId, options, cdn);
    await purgeAppFiles(userId, options.assertLease, cdn);
  } finally {
    await cdn.flush();
  }
  await purgeImportArchives(userId, options.assertLease);
  const owner = encodeURIComponent(userId);
  const filesPrefixes = [
    `exports/account-data/${owner}/`,
    // Notebook download copies: the current exports/ location plus the legacy one no lifecycle rule reaps.
    // Safe only while durable curated files stay at curated-notebooks/<uuid> (fabFileService create.ts)
    // and curated-notebooks/jobs/<sha> (workers queueHandlers/notebookCuration.ts), never under a user id.
    `${NOTEBOOK_DOWNLOAD_KEY_PREFIX}/${owner}/`,
    `curated-notebooks/${owner}/`,
    `${TEXT_EDIT_BACKUP_PREFIX}${owner}/`,
    // Must match SHARED_EMAIL_FILES_PREFIX in apps/client/server/utils/mailer/emailAttachments.ts.
    `shared-email-files/${owner}/`,
  ];
  for (const prefix of filesPrefixes) {
    await options.assertLease();
    await getFilesStorage().deletePrefixPermanently(prefix);
  }
  await purgeLegacyEditBackups(owner, options);
  await options.assertLease();
  await new S3Storage(Resource.historyImportBucket.name).deletePrefixPermanently(`notebooks/${owner}/`);
  for (const prefix of erasableStoragePrefixes(userId)) {
    await options.assertLease();
    await getAppFilesStorage().deletePrefixPermanently(prefix);
  }
  await options.assertLease();
  await purgeCallableFunctionDataForUser(userId);
}

/** Pre-edit copies written before `text-edit-backups/` existed; no lifecycle rule reaches them. */
async function purgeLegacyEditBackups(owner: string, { logger, assertLease }: PurgeOptions): Promise<void> {
  const prefix = `files/${owner}/backups/`;
  await assertLease();
  // No row is created for a backup key, so a surviving (organization or moderation-held) file
  // pointing under it means the key layout changed; leave its bytes rather than guess.
  const referenced = await FabFile.exists({ filePath: { $regex: `^${escapeRegex(prefix)}` } }).setOptions({
    includeDeleted: true,
  });
  if (referenced) {
    logger.warn('Account purge kept legacy edit backups a surviving file references', { prefix });
    return;
  }
  await getFilesStorage().deletePrefixPermanently(prefix);
}
