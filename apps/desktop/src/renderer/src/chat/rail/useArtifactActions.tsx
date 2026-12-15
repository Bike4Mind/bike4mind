import { useCallback, useMemo, useState, type ReactNode } from 'react';
import Button from '@mui/joy/Button';
import Snackbar from '@mui/joy/Snackbar';
import type { ChatArtifactLive, ChatArtifactSummary } from '@shared/chat';
import { ArtifactDeleteDialog, ArtifactRenameDialog, ArtifactUnpublishDialog } from './ArtifactDialogs';
import type { ArtifactsApi } from './useArtifactsFeed';

/** What an action needs to know about one artifact; built from a list row. */
export interface ArtifactTarget {
  id: string;
  title: string;
  versionCount: number;
  live: ChatArtifactLive | null;
}

export function toTarget(summary: ChatArtifactSummary): ArtifactTarget {
  return {
    id: summary.id,
    title: summary.title,
    versionCount: Math.max(1, summary.currentVersion ?? 1),
    live: summary.live ?? null,
  };
}

type Pending = { kind: 'rename' | 'unpublish' | 'delete'; target: ArtifactTarget };
type Notice = { kind: 'success' | 'danger'; text: string; retry?: () => void };

export interface ArtifactActionsOptions {
  api: Pick<ArtifactsApi, 'renameArtifact' | 'deleteArtifact' | 'unpublishArtifact' | 'downloadArtifact'>;
  /** A row changed in place (a new title, no live page); the place patches what it shows. */
  onPatched: (id: string, patch: Partial<ChatArtifactSummary>) => void;
  /** Something the list and the counts show has changed, so re-read them. */
  onChanged: () => void;
  /** The artifact is gone; the place closes its pane. */
  onDeleted: (id: string) => void;
}

export interface ArtifactActions {
  copyLiveLink: (target: ArtifactTarget) => void;
  openLivePage: (target: ArtifactTarget) => void;
  download: (target: ArtifactTarget) => void;
  requestRename: (target: ArtifactTarget) => void;
  requestUnpublish: (target: ArtifactTarget) => void;
  requestDelete: (target: ArtifactTarget) => void;
  /** Shows a toast, for an action that lives outside this hook. */
  notify: (kind: Notice['kind'], text: string) => void;
}

/**
 * Every action on a library artifact except Publish and Manage access (the pane's control owns
 * those). Failures come back from the bridge as values, so each lands next to what the user did:
 * inside the dialog that is still open (its button retries), or in a toast for the rest.
 */
export function useArtifactActions({ api, onPatched, onChanged, onDeleted }: ArtifactActionsOptions): {
  actions: ArtifactActions;
  overlay: ReactNode;
} {
  const [pending, setPending] = useState<Pending | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<Notice | null>(null);

  const close = useCallback(() => {
    setPending(null);
    setError(null);
  }, []);
  const request = useCallback((kind: Pending['kind'], target: ArtifactTarget) => {
    setError(null);
    setPending({ kind, target });
  }, []);
  const notify = useCallback((kind: Notice['kind'], text: string) => setNotice({ kind, text }), []);

  const copyLiveLink = useCallback((target: ArtifactTarget) => {
    if (!target.live) return;
    navigator.clipboard.writeText(target.live.url).then(
      () => setNotice({ kind: 'success', text: 'Link copied' }),
      () => setNotice({ kind: 'danger', text: 'Could not copy the link' })
    );
  }, []);

  const openLivePage = useCallback((target: ArtifactTarget) => {
    if (target.live) void window.b4m.shell.openExternal(target.live.url);
  }, []);

  const download = useCallback(
    (target: ArtifactTarget) => {
      const run = () =>
        api.downloadArtifact(target.id).then(
          result => {
            if (result.status === 'saved') setNotice({ kind: 'success', text: 'Saved' });
            else if (result.status === 'failed') setNotice({ kind: 'danger', text: result.error, retry: run });
          },
          () => setNotice({ kind: 'danger', text: 'Could not download this artifact', retry: run })
        );
      void run();
    },
    [api]
  );

  /** Runs one confirmed action; a failure keeps the dialog open with the reason. */
  const settle = useCallback(
    async (attempt: () => Promise<{ ok: true } | { ok: false; error: string }>, done: () => void) => {
      setBusy(true);
      setError(null);
      const result = await attempt().catch(() => ({
        ok: false as const,
        error: 'The app lost track of that request.',
      }));
      setBusy(false);
      if (!result.ok) {
        setError(result.error);
        return;
      }
      done();
      close();
    },
    [close]
  );

  let dialog: ReactNode = null;
  if (pending?.kind === 'rename') {
    const { target } = pending;
    dialog = (
      <ArtifactRenameDialog
        currentTitle={target.title}
        pending={busy}
        error={error}
        onCancel={close}
        onSave={title =>
          void settle(
            () => api.renameArtifact(target.id, title),
            () => {
              onPatched(target.id, { title });
              onChanged();
              setNotice({ kind: 'success', text: 'Renamed' });
            }
          )
        }
      />
    );
  } else if (pending?.kind === 'unpublish') {
    const { target } = pending;
    dialog = (
      <ArtifactUnpublishDialog
        title={target.title}
        pending={busy}
        error={error}
        onCancel={close}
        onConfirm={() =>
          void settle(
            async () => {
              const result = await api.unpublishArtifact(target.id);
              return result.ok ? { ok: true as const } : result;
            },
            () => {
              onPatched(target.id, { live: null });
              onChanged();
              setNotice({ kind: 'success', text: 'Unpublished. The live link no longer works.' });
            }
          )
        }
      />
    );
  } else if (pending?.kind === 'delete') {
    const { target } = pending;
    dialog = (
      <ArtifactDeleteDialog
        title={target.title}
        versionCount={target.versionCount}
        liveViewCount={target.live ? target.live.viewCount : null}
        liveCount={target.live?.liveCount ?? 1}
        pending={busy}
        error={error}
        onCancel={close}
        onConfirm={({ unpublish }) =>
          void settle(
            () => api.deleteArtifact(target.id, unpublish),
            () => {
              onDeleted(target.id);
              onChanged();
              setNotice({ kind: 'success', text: `Deleted "${target.title}"` });
            }
          )
        }
      />
    );
  }

  const overlay = (
    <>
      {dialog}
      <Snackbar
        open={notice !== null}
        onClose={(_event, reason) => reason !== 'clickaway' && setNotice(null)}
        autoHideDuration={notice?.retry ? 6000 : 2500}
        size="sm"
        variant="soft"
        color={notice?.kind === 'danger' ? 'danger' : 'success'}
        anchorOrigin={{ vertical: 'bottom', horizontal: 'center' }}
        endDecorator={
          notice?.retry ? (
            <Button
              size="sm"
              variant="plain"
              color="danger"
              onClick={() => {
                const retry = notice.retry;
                setNotice(null);
                retry?.();
              }}
              data-testid="artifacts-place-toast-retry-btn"
            >
              Retry
            </Button>
          ) : undefined
        }
        data-testid="artifacts-place-toast"
      >
        {notice?.text}
      </Snackbar>
    </>
  );

  const actions = useMemo<ArtifactActions>(
    () => ({
      copyLiveLink,
      openLivePage,
      download,
      requestRename: target => request('rename', target),
      requestUnpublish: target => request('unpublish', target),
      requestDelete: target => request('delete', target),
      notify,
    }),
    [copyLiveLink, openLivePage, download, request, notify]
  );

  return { actions, overlay };
}
