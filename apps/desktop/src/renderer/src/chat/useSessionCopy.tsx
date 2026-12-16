import Snackbar from '@mui/joy/Snackbar';
import { useCallback, useState } from 'react';
import type { ChatModelOption } from '@shared/chat';
import { formatSessionDebugInfo } from './sessionDebugInfo';

export type SessionCopyKind = 'id' | 'debug';

export type CopyableSession = { id: string; model: string; engine?: string; lastModel?: string };

type CopyNotice = { kind: 'copied' | 'failed'; text: string };

const COPIED_TEXT: Record<SessionCopyKind, string> = {
  id: 'Session ID copied',
  debug: 'Debug info copied',
};

export async function readAppInfo() {
  try {
    return await window.b4m.getAppInfo();
  } catch {
    // The block still carries the session and model; the app lines read "unknown".
    return null;
  }
}

/**
 * Copies a session's ID or its debug-info block, for the sidebar row menu, the chat header menu and the
 * Agent View's details menu alike, and owns the one "Copied" toast they all show. `models` is the catalog,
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

  const toast = (
    <Snackbar
      open={notice !== null}
      onClose={() => setNotice(null)}
      autoHideDuration={2500}
      size="sm"
      variant="soft"
      color={notice?.kind === 'failed' ? 'danger' : 'success'}
      anchorOrigin={{ vertical: 'bottom', horizontal: 'center' }}
      data-testid="session-copy-toast"
    >
      {notice?.text}
    </Snackbar>
  );

  return { copy, copyText, notifyFailure, engineOf, toast };
}
