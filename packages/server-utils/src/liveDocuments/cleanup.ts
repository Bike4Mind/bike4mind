import { LiveDocumentModel, type ILiveDocument } from '@bike4mind/database/models/content/LiveDocumentModel';
import { LiveDocumentRoleModel } from '@bike4mind/database/models/content/LiveDocumentRoleModel';
import { withTransaction } from '@bike4mind/db-core';
import { Logger } from '@bike4mind/observability';
import type { ClientSession, QueryFilter } from 'mongoose';
import { liveDocumentEraseCutoff } from './changes';

const BATCH_SIZE = 100;

/** Erase one document and its roles if it still matches, so one restored or edited since is left alone. */
export async function eraseLiveDocument(
  id: string,
  stillMatches: QueryFilter<ILiveDocument>,
  session: ClientSession
): Promise<boolean> {
  const document = await LiveDocumentModel.findOneAndDelete({ $and: [{ _id: id }, stillMatches] }, { session });
  if (!document) return false;
  await LiveDocumentRoleModel.deleteMany({ documentId: id }).session(session);
  return true;
}

/** An organization's documents nobody has edited since `cutoff`, for its retention policy. */
export const expiredLiveDocumentFilter = (organizationId: string, cutoff: Date): QueryFilter<ILiveDocument> => ({
  organizationId,
  deletedAt: null,
  updatedAt: { $lt: cutoff },
});

/** Erase documents deleted over 30 days ago. */
export async function cleanupLiveDocuments({
  now = new Date(),
  deadline = Date.now() + 10_000,
  logger = Logger.globalInstance,
}: { now?: Date; deadline?: number; logger?: Logger } = {}): Promise<{ erased: number; failed: number }> {
  const result = { erased: 0, failed: 0 };
  const pastRestore = { deletedAt: { $lt: liveDocumentEraseCutoff(now), $type: 'date' as const } };
  const rows = await LiveDocumentModel.find(pastRestore).select('_id').sort({ deletedAt: 1 }).limit(BATCH_SIZE).lean();
  for (const { _id } of rows) {
    if (Date.now() >= deadline) break;
    const documentId = String(_id);
    try {
      if (await withTransaction(session => eraseLiveDocument(documentId, pastRestore, session))) result.erased++;
    } catch (error) {
      result.failed++;
      logger.error('Live document cleanup failed', { documentId, error });
    }
  }
  return result;
}
