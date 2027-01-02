import {
  NotFoundError,
  type IChatHistoryItem,
  type IFabFileDocument,
  type ISessionDocument,
  type IUserDocument,
} from '@bike4mind/common';
import type { Logger } from '@bike4mind/observability';
import { canonicalId } from '../utils/objectIds';
import { generateSignedUrl, getFabFile, GetFabFileAdapter } from './get';

/** The user the notebook lookup runs as; carries Space reach when the route attached it. Never used per file. */
export type NotebookReader = IUserDocument;

export type NotebookFilesAdapter = GetFabFileAdapter & { logger?: Pick<Logger, 'warn'> };

/**
 * The files a notebook's readers may open through it: the owner's own live file, on a message the owner
 * sent it with or, with `includeOwnerPins`, one still pinned that the owner pinned. The caller must already have
 * established that the reader can read `session`.
 */
export const notebookOpenedFileIds = (
  session: Pick<ISessionDocument, 'userId' | 'knowledgeIds' | 'ownerPinnedFileIds'>,
  messages: Pick<IChatHistoryItem, 'fabFileIds' | 'attachmentsSentBy'>[],
  files: Pick<IFabFileDocument, 'id' | 'userId' | 'deletedAt'>[],
  { includeOwnerPins = false }: { includeOwnerPins?: boolean } = {}
): Set<string> => {
  const sentByOwner = new Set(
    messages.filter(m => m.attachmentsSentBy === session.userId).flatMap(m => m.fabFileIds ?? [])
  );
  const marks = new Set(includeOwnerPins ? (session.ownerPinnedFileIds ?? []).map(canonicalId) : []);
  const pinnedByOwner = new Set((session.knowledgeIds ?? []).map(canonicalId).filter(id => marks.has(id)));
  return new Set(
    files
      .filter(f => (sentByOwner.has(f.id) || pinnedByOwner.has(f.id)) && f.userId === session.userId && !f.deletedAt)
      .map(f => f.id)
  );
};

// An allowlist: the full record carries the owner's share lists, tags and lake details.
const toNotebookFile = (file: IFabFileDocument) => ({
  id: file.id,
  fileName: file.fileName,
  mimeType: file.mimeType,
  type: file.type,
  fileSize: file.fileSize,
  moderationStatus: file.moderationStatus,
  createdAt: file.createdAt,
  fileUrl: file.fileUrl,
  fileUrlExpireAt: file.fileUrlExpireAt,
});

/**
 * Signs the files of a notebook read: in full where the caller passes the per-file check, reduced where only
 * the notebook opens them. `omittedCount` is the linked (attached or pinned) files the caller may not open;
 * a file that fails for any other reason is logged and left out uncounted.
 */
export const readNotebookFiles = async (
  userId: string,
  {
    session,
    messages,
    linkedFiles,
    otherFiles = [],
    includeOwnerPins,
  }: {
    session: Pick<ISessionDocument, 'userId' | 'knowledgeIds' | 'ownerPinnedFileIds'>;
    includeOwnerPins?: boolean;
    messages: Pick<IChatHistoryItem, 'fabFileIds' | 'attachmentsSentBy'>[];
    linkedFiles: IFabFileDocument[];
    /** Listed when the per-file check allows them, but not attachments: never opened or counted. */
    otherFiles?: IFabFileDocument[];
  },
  adapters: NotebookFilesAdapter
) => {
  const opened = notebookOpenedFileIds(session, messages, linkedFiles, { includeOwnerPins });

  const requested = [...linkedFiles, ...otherFiles];
  const results = await Promise.allSettled(
    requested.map(file =>
      getFabFile(userId, { id: file.id }, adapters).catch(async error => {
        if (!(error instanceof NotFoundError) || !opened.has(file.id)) throw error;
        return toNotebookFile(await generateSignedUrl(file, adapters));
      })
    )
  );

  results.forEach((result, i) => {
    if (result.status === 'rejected' && !(result.reason instanceof NotFoundError)) {
      adapters.logger?.warn('Could not read a notebook file', { fileId: requested[i].id, error: result.reason });
    }
  });

  const files = results.filter(r => r.status === 'fulfilled').map(r => r.value);
  // `results` starts with the linked files, in order.
  const omittedCount = results
    .slice(0, linkedFiles.length)
    .filter(r => r.status === 'rejected' && r.reason instanceof NotFoundError).length;
  return { files, omittedCount };
};
