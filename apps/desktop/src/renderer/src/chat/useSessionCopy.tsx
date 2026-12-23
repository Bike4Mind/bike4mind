import Button from '@mui/joy/Button';
import Snackbar from '@mui/joy/Snackbar';
import { useCallback, useState } from 'react';
import {
  CHAT_SESSION_EXPORT_FORMAT_NOUNS,
  type ChatModelOption,
  type ChatReplyExportFormat,
  type ChatSessionExportFormat,
} from '@shared/chat';
import { isMac } from './platform';
import { formatSessionDebugInfo } from './sessionDebugInfo';

export type SessionCopyKind = 'id' | 'debug' | 'markdown';

export type CopyableSession = { id: string; model: string; engine?: string; lastModel?: string };

type CopyNotice = { kind: 'copied' | 'failed'; text: string } | { kind: 'saved'; text: string; path: string };

const COPIED_TEXT: Record<SessionCopyKind, string> = {
  id: 'Session ID copied',
  debug: 'Debug info copied',
  markdown: 'Markdown copied',
};

export const revealLabel = (mac: boolean) => (mac ? 'Show in Finder' : 'Show in folder');

/** The file name of a saved path, whichever separator the OS uses. */
export function baseName(path: string): string {
  return path.split(/[\\/]/).pop() || path;
}

export async function readAppInfo() {
  try {
    return await window.b4m.getAppInfo();
  } catch {
    // The block still carries the session and model; the app lines read "unknown".
    return null;
  }
}

/**
 * Copies a session's ID, debug-info block or Markdown, and exports it to a file, for the sidebar row menu, the
 * chat header menu and the Agent View's details menu alike, and owns the one toast they all show. `models` is the catalog,
 * read for the provider of the model that ran when the session names no engine.
 */
export function useSessionCopy(models: readonly ChatModelOption[]) {
  const [notice, setNotice] = useState<CopyNotice | null>(null);

  const copyText = useCallback(async (text: string | (() => Promise<string>), copiedText: string) => {
    try {
      await navigator.clipboard.writeText(typeof text === 'string' ? text : await text());
      setNotice({ kind: 'copied', text: copiedText });
    } catch {
      setNotice({ kind: 'failed', text: "Couldn't copy to the clipboard" });
    }
  }, []);

  const notifyFailure = useCallback((text: string) => setNotice({ kind: 'failed', text }), []);

  const engineOf = useCallback((model: string) => models.find(option => option.id === model)?.backend, [models]);

  const copy = useCallback(
    (session: CopyableSession, kind: SessionCopyKind) =>
      copyText(
        kind === 'id'
          ? session.id
          : kind === 'markdown'
            ? () => window.b4m.chat.sessionMarkdown(session.id)
            : async () =>
                formatSessionDebugInfo({
                  sessionId: session.id,
                  model: session.model,
                  ranModel: session.lastModel,
                  engine: session.engine ?? engineOf(session.lastModel || session.model),
                  appInfo: await readAppInfo(),
                }),
        COPIED_TEXT[kind]
      ),
    [copyText, engineOf]
  );

  /** A cancelled save dialog says nothing; a saved file offers to be shown, a failed write says so. */
  const exportSession = useCallback(async (session: { id: string; title: string }, format: ChatSessionExportFormat) => {
    try {
      const result = await window.b4m.chat.exportSession(session.id, format);
      if (result.saved && result.path) {
        setNotice({ kind: 'saved', text: `Saved "${baseName(result.path)}"`, path: result.path });
      }
    } catch {
      setNotice({
        kind: 'failed',
        text: `Could not export "${session.title || 'Untitled'}" as ${CHAT_SESSION_EXPORT_FORMAT_NOUNS[format]}.`,
      });
    }
  }, []);

  /** As exportSession, for one reply; the main process reports a failed write instead of throwing it. */
  const exportReply = useCallback(async (sessionId: string, messageId: string) => {
    let failed: ChatReplyExportFormat = 'md';
    try {
      const result = await window.b4m.chat.exportReply(sessionId, messageId);
      if (result.saved && result.path) {
        setNotice({ kind: 'saved', text: `Saved "${baseName(result.path)}"`, path: result.path });
        return;
      }
      if (!result.failed) return;
      failed = result.failed;
    } catch {
      // The handler rejects before a file is picked (bad ids, a missing reply), so name the default format.
    }
    setNotice({ kind: 'failed', text: `Could not export the reply as ${CHAT_SESSION_EXPORT_FORMAT_NOUNS[failed]}.` });
  }, []);

  const revealSaved = useCallback((path: string) => {
    setNotice(null);
    window.b4m.chat.revealExport(path).catch(() => setNotice({ kind: 'failed', text: "Couldn't show the file" }));
  }, []);

  const toast = (
    <Snackbar
      open={notice !== null}
      onClose={() => setNotice(null)}
      autoHideDuration={notice?.kind === 'saved' ? 6000 : 2500}
      size="sm"
      variant="soft"
      color={notice?.kind === 'failed' ? 'danger' : 'success'}
      anchorOrigin={{ vertical: 'bottom', horizontal: 'center' }}
      endDecorator={
        notice?.kind === 'saved' ? (
          <Button
            size="sm"
            variant="plain"
            color="success"
            onClick={() => revealSaved(notice.path)}
            data-testid="session-export-reveal-btn"
          >
            {revealLabel(isMac)}
          </Button>
        ) : undefined
      }
      data-testid="session-copy-toast"
    >
      {notice?.text}
    </Snackbar>
  );

  return { copy, copyText, exportSession, exportReply, notifyFailure, engineOf, toast };
}
