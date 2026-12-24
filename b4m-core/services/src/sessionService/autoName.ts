import {
  IChatHistoryItemRepository,
  IFabFileRepository,
  ISessionRepository,
  IUserDocument,
  sanitizeSessionTitle,
  NotFoundError,
  secureParameters,
} from '@bike4mind/common';
import { Logger } from '@bike4mind/observability';
import { stripToolOutputMarker } from '@bike4mind/utils/artifactParser';
import { z } from 'zod';

const autoNameParameterSchema = z.object({
  sessionId: z.string(),
  /** The maximum number of words to include in the title */
  maxWords: z.number().optional(),
});
type AutoNameParameters = z.infer<typeof autoNameParameterSchema>;

// `sanitizeSessionTitle` is the canonical sanitizer in `@bike4mind/common`,
// shared with the client-side display formatter. Re-exported so existing
// importers of this module keep working.
export { sanitizeSessionTitle };

interface AutoNameAdapters {
  db: {
    sessions: ISessionRepository;
    quests: IChatHistoryItemRepository;
    /** Resolves attachment names into the input. Optional: without it, attachments are listed without a name. */
    files?: Pick<IFabFileRepository, 'findAccessibleInIds'>;
    fileAccess?: { userId: string; userGroups?: string[] };
  };
  createCompletion: (prompt: string) => Promise<string>;
  logger: Logger;
}

/**
 * @param writer - the user a request-driven rename acts for. When set, the write re-checks their
 *   update access (global-write included, matching the route's 'write' gate) and not-deleted, so a
 *   revoke or delete during the LLM call makes it a NotFoundError. Omitted for the system rename.
 */
export async function autoName(
  params: AutoNameParameters,
  adapters: AutoNameAdapters,
  writer?: Pick<IUserDocument, 'id' | 'groups'>
) {
  const { db, createCompletion, logger } = adapters;
  const { sessionId, maxWords = 5 } = secureParameters(params, autoNameParameterSchema);

  const session = await db.sessions.findById(sessionId);
  if (!session) throw new NotFoundError('Session not found');

  const recentHistory = await db.quests.getMostRecentChatHistory(sessionId, 10);
  if (recentHistory.length < 1) {
    logger.info(`No chat history found for session ${sessionId}. Skipping auto-naming.`);
    return session;
  }

  const hasFiles =
    recentHistory.some(quest => (quest.fabFileIds ?? []).length > 0) || (session.knowledgeIds ?? []).length > 0;
  const fileNames = await resolveAttachmentNames(recentHistory, db.files, db.fileAccess, logger);

  const content = recentHistory
    .map(quest => {
      const reply = stripToolOutputMarker(quest.reply || quest.replies?.join('\n') || '');
      const hasReply = reply.trim().length > 0;
      const fileIds = quest.fabFileIds ?? [];
      const attachments = fileIds.map(id => fileNames.get(id)).filter(Boolean);
      const attachmentLine =
        fileIds.length > 0 ? `\nAttachments: ${attachments.join(', ') || 'a file (name not available)'}` : '';

      // A turn with no reply yet: named at turn start, or a media request (e.g. image generation)
      if (!hasReply) {
        return `Request: ${quest.prompt}${attachmentLine}`;
      }

      // For queries with replies, show both question and answer
      return [`Question: ${quest.prompt}${attachmentLine}`, `Answer: ${reply}`].join('\n');
    })
    .join('\n\n');

  // The namer never sees file contents. Unexplained, it titles the chat "No file attached".
  const fileNote = hasFiles
    ? `Files are attached to this chat. Their contents are left out here on purpose. Title the user's topic. Never say that a file is missing, and never title this naming request. The chat is between <chat> and </chat>.\n\n`
    : '';
  const chat = hasFiles ? `<chat>\n${content}\n</chat>` : content;

  const prompt = `Give a title to this session of messages in ${maxWords} words or less.

Note: Some entries may be requests without a response yet (for example a just-asked question or an image generation).

IMPORTANT: Respond with ONLY the title text. Do not include quotes, asterisks, bold formatting, or phrases like "The title is". Just output the plain title text directly.

${fileNote}${chat}`;

  const rawTitle = await createCompletion(prompt);
  const title = sanitizeSessionTitle(rawTitle);

  if (writer) {
    const updated = await db.sessions.updateWithUpdateAccess(
      writer,
      { id: sessionId, name: title, isAutoNamed: true },
      { includeGlobalWrite: true }
    );
    if (!updated) throw new NotFoundError('Session not found');
    return updated;
  }

  await db.sessions.update({ id: sessionId, name: title, isAutoNamed: true });
  const updatedSession = await db.sessions.findById(sessionId);

  return updatedSession;
}

async function resolveAttachmentNames(
  quests: { fabFileIds?: string[] }[],
  files: Pick<IFabFileRepository, 'findAccessibleInIds'> | undefined,
  fileAccess: AutoNameAdapters['db']['fileAccess'],
  logger: Logger
): Promise<Map<string, string>> {
  const ids = [...new Set(quests.flatMap(quest => quest.fabFileIds ?? []))];
  if (!files || !fileAccess || ids.length === 0) return new Map();
  try {
    const found = await files.findAccessibleInIds(ids, fileAccess);
    return new Map(found.map(file => [file.id, file.fileName]));
  } catch (error) {
    // The title can still come from the prompts; a failed lookup only drops the names.
    logger.warn('Auto-naming could not resolve attachment names; naming without them', { error });
    return new Map();
  }
}
