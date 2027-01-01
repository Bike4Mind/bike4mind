import type { IChatHistoryItem, IFabFileDocument, ISessionDocument, IUserDocument } from '@bike4mind/common';
import { generateSignedUrl, getFabFile, GetFabFileAdapter } from './get';

/** The user the notebook lookup runs as; carries Space reach when the route attached it. Never used per file. */
export type NotebookReader = IUserDocument;

/**
 * The files a notebook's readers may open through it: the owner's own live file, on a message the owner
 * sent it with. The caller must already have established that the reader can read `session`.
 */
export const notebookOpenedFileIds = (
  session: Pick<ISessionDocument, 'userId'>,
  messages: Pick<IChatHistoryItem, 'fabFileIds' | 'attachmentsSentBy'>[],
  files: Pick<IFabFileDocument, 'id' | 'userId' | 'deletedAt'>[]
): Set<string> => {
  const sentByOwner = new Set(
    messages.filter(m => m.attachmentsSentBy === session.userId).flatMap(m => m.fabFileIds ?? [])
  );
  return new Set(
    files.filter(f => sentByOwner.has(f.id) && f.userId === session.userId && !f.deletedAt).map(f => f.id)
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
 * the notebook opens them. `omittedCount` is the linked (attached or pinned) files left out.
 */
export const readNotebookFiles = async (
  userId: string,
  {
    session,
    messages,
    linkedFiles,
    otherFiles = [],
  }: {
    session: Pick<ISessionDocument, 'userId'>;
    messages: Pick<IChatHistoryItem, 'fabFileIds' | 'attachmentsSentBy'>[];
    linkedFiles: IFabFileDocument[];
    /** Listed when the per-file check allows them, but not attachments: never opened or counted. */
    otherFiles?: IFabFileDocument[];
  },
  adapters: GetFabFileAdapter
) => {
  const opened = notebookOpenedFileIds(session, messages, linkedFiles);

  const results = await Promise.allSettled(
    [...linkedFiles, ...otherFiles].map(file =>
      getFabFile(userId, { id: file.id }, adapters).catch(async error => {
        if (!opened.has(file.id)) throw error;
        return toNotebookFile(await generateSignedUrl(file, adapters));
      })
    )
  );

  const files = results.filter(r => r.status === 'fulfilled').map(r => r.value);
  const given = new Set(files.map(f => f.id));
  return { files, omittedCount: linkedFiles.filter(f => !given.has(f.id)).length };
};
