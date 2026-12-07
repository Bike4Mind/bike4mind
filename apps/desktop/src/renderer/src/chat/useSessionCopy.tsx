import Snackbar from '@mui/joy/Snackbar';
import { useCallback, useState } from 'react';
import type { ChatModelOption } from '@shared/chat';
import { formatSessionDebugInfo } from './sessionDebugInfo';

export type SessionCopyKind = 'id' | 'debug';

export type CopyableSession = { id: string; model: string };

type CopyNotice = { kind: 'copied' | 'failed'; text: string };

const COPIED_TEXT: Record<SessionCopyKind, string> = {
  id: 'Session ID copied',
  debug: 'Debug info copied',
};

async function readAppInfo() {
  try {
    return await window.b4m.getAppInfo();
  } catch {
    // The block still carries the session and model; the app lines read "unknown".
    return null;
  }
}

/**
 * Copies a session's ID or its debug-info block, for the sidebar row menu and the chat header
 * menu alike, and owns the one "Copied" toast both show. `models` is the catalog, read for the
 * session model's provider.
 */
export function useSessionCopy(models: readonly ChatModelOption[]) {
  const [notice, setNotice] = useState<CopyNotice | null>(null);

  const copy = useCallback(
    async (session: CopyableSession, kind: SessionCopyKind) => {
      try {
        const text =
          kind === 'id'
            ? session.id
            : formatSessionDebugInfo({
                sessionId: session.id,
                model: session.model,
                engine: models.find(option => option.id === session.model)?.backend,
                appInfo: await readAppInfo(),
              });
        await navigator.clipboard.writeText(text);
        setNotice({ kind: 'copied', text: COPIED_TEXT[kind] });
      } catch {
        setNotice({ kind: 'failed', text: "Couldn't copy to the clipboard" });
      }
    },
    [models]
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

  return { copy, toast };
}
