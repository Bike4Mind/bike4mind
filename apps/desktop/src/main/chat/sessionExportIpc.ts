import { extname, join } from 'node:path';
import type { IpcMain, SaveDialogOptions, WebContents } from 'electron';
import {
  CHAT_SESSION_EXPORT_FORMATS,
  type ChatReplyExportFormat,
  type ChatReplyExportResult,
  type ChatSession,
  type ChatSessionExportFormat,
  type ChatSessionExportResult,
} from '@shared/chat';
import { IPC_CHANNELS } from '@shared/ipc';
import { withSourcesBlock } from '@shared/replySources';
import { numberTurnSources } from '@shared/webSearch';
import { markdownToDocx } from './markdownToDocx';
import { isValidSessionId } from './SessionStore';
import { sanitizeFilename, sessionToFormat, sessionToMarkdown } from './sessionExport';

export interface SessionExportDeps {
  sessions: { get(id: string): Promise<ChatSession | null> };
  /** The chosen path, or null when the user cancelled. */
  pickSavePath(sender: WebContents, options: SaveDialogOptions): Promise<string | null>;
  writeFile(path: string, content: string | Buffer): Promise<void>;
  downloadsDirectory(): string;
  /** Shows the file in the OS file manager. */
  reveal(path: string): void;
  logError(message: string, error: unknown): void;
}

/** The filter name each format's save dialog shows; not the menu labels, which say Word and HTML. */
const FILTER_NAMES: Record<ChatSessionExportFormat, string> = {
  docx: 'Word document',
  html: 'Web page',
  md: 'Markdown',
  txt: 'Plain text',
  json: 'JSON',
};

/** How many saved paths stay revealable; a Show in Finder click follows its save within seconds. */
const REVEALABLE_LIMIT = 20;

/** Message ids are short server or local ids; the cap only bounds what a renderer can send. */
const MESSAGE_ID_MAX_LENGTH = 200;

function isExportFormat(value: unknown): value is ChatSessionExportFormat {
  return CHAT_SESSION_EXPORT_FORMATS.some(format => format === value);
}

/** Saves a conversation in the format the renderer asked for, to the path picked in a save dialog that offers only that format. */
export function registerSessionExportIpc(ipc: Pick<IpcMain, 'handle'>, deps: SessionExportDeps): void {
  // Reveal acts only on a path one of the export handlers wrote, so the renderer cannot point it at an arbitrary file.
  const saved = new Set<string>();
  const remember = (path: string) => {
    saved.delete(path);
    saved.add(path);
    if (saved.size > REVEALABLE_LIMIT) {
      for (const oldest of saved) {
        saved.delete(oldest);
        break;
      }
    }
  };

  ipc.handle(
    IPC_CHANNELS.chatExportSession,
    async (event, sessionId: unknown, format: unknown): Promise<ChatSessionExportResult> => {
      if (typeof sessionId !== 'string' || !isValidSessionId(sessionId)) throw new Error('Not a notebook id.');
      if (!isExportFormat(format)) throw new Error('Not an export format.');
      const session = await deps.sessions.get(sessionId);
      if (!session) throw new Error('That notebook no longer exists.');
      const path = await deps.pickSavePath(event.sender, {
        title: `Export "${session.title}"`,
        defaultPath: join(deps.downloadsDirectory(), `${sanitizeFilename(session.title)}.${format}`),
        filters: [{ name: FILTER_NAMES[format], extensions: [format] }],
      });
      if (!path) return { saved: false };
      await deps.writeFile(path, await sessionToFormat(session, format));
      remember(path);
      return { saved: true, path };
    }
  );

  // Saves one assistant reply, with the same Sources block the reply's Copy button adds.
  const exportReply = async (
    sender: WebContents,
    sessionId: unknown,
    messageId: unknown
  ): Promise<ChatReplyExportResult> => {
    if (typeof sessionId !== 'string' || !isValidSessionId(sessionId)) throw new Error('Not a notebook id.');
    if (typeof messageId !== 'string' || messageId.length === 0 || messageId.length > MESSAGE_ID_MAX_LENGTH) {
      throw new Error('Not a message id.');
    }
    const session = await deps.sessions.get(sessionId);
    if (!session) throw new Error('That notebook no longer exists.');
    const message = session.messages.find(candidate => candidate.id === messageId);
    if (!message || message.role !== 'assistant') throw new Error('Not a reply in this notebook.');
    if (message.content.trim() === '') throw new Error('That reply is empty.');
    const path = await deps.pickSavePath(sender, {
      title: 'Export reply',
      defaultPath: join(deps.downloadsDirectory(), `${sanitizeFilename(session.title)} - reply.md`),
      filters: [
        { name: FILTER_NAMES.md, extensions: ['md'] },
        { name: FILTER_NAMES.docx, extensions: ['docx'] },
      ],
    });
    if (!path) return { saved: false };
    const format: ChatReplyExportFormat = extname(path).toLowerCase() === '.docx' ? 'docx' : 'md';
    try {
      const text = withSourcesBlock(message.content, numberTurnSources(message.toolCalls ?? []));
      await deps.writeFile(path, format === 'docx' ? await markdownToDocx(text) : text);
    } catch (error) {
      deps.logError(`EXPORT: could not save a reply as ${format}`, error);
      return { saved: false, failed: format };
    }
    remember(path);
    return { saved: true, path };
  };

  ipc.handle(IPC_CHANNELS.chatExportReply, async (event, sessionId: unknown, messageId: unknown) => {
    try {
      return await exportReply(event.sender, sessionId, messageId);
    } catch (error) {
      // The renderer shows only a generic failure toast, so the reason goes to the log.
      deps.logError('EXPORT: refused a reply export', error);
      throw error;
    }
  });

  ipc.handle(IPC_CHANNELS.chatSessionMarkdown, async (_event, sessionId: unknown): Promise<string> => {
    if (typeof sessionId !== 'string' || !isValidSessionId(sessionId)) throw new Error('Not a notebook id.');
    const session = await deps.sessions.get(sessionId);
    if (!session) throw new Error('That notebook no longer exists.');
    return sessionToMarkdown(session);
  });

  ipc.handle(IPC_CHANNELS.chatRevealExport, (_event, path: unknown): void => {
    if (typeof path !== 'string' || !saved.has(path)) throw new Error('Not an exported file.');
    deps.reveal(path);
  });
}
