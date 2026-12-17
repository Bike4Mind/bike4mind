import { join } from 'node:path';
import type { IpcMain, SaveDialogOptions, WebContents } from 'electron';
import {
  CHAT_SESSION_EXPORT_FORMATS,
  type ChatSession,
  type ChatSessionExportFormat,
  type ChatSessionExportResult,
} from '@shared/chat';
import { IPC_CHANNELS } from '@shared/ipc';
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

function isExportFormat(value: unknown): value is ChatSessionExportFormat {
  return CHAT_SESSION_EXPORT_FORMATS.some(format => format === value);
}

/** Saves a conversation in the format the renderer asked for, to the path picked in a save dialog that offers only that format. */
export function registerSessionExportIpc(ipc: Pick<IpcMain, 'handle'>, deps: SessionExportDeps): void {
  // Reveal acts only on a path this handler wrote, so the renderer cannot point it at an arbitrary file.
  const saved = new Set<string>();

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
      saved.delete(path);
      saved.add(path);
      if (saved.size > REVEALABLE_LIMIT) {
        for (const oldest of saved) {
          saved.delete(oldest);
          break;
        }
      }
      return { saved: true, path };
    }
  );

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
