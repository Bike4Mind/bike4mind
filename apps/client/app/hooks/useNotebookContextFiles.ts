import { useCallback, useState } from 'react';
import { toast } from 'sonner';
import { isImageAttachment, isImageServeable, type IFabFileDocument } from '@bike4mind/common';
import { useSessions, useWorkBenchStore } from '@client/app/contexts/SessionsContext';
import { useUpdateSession } from '@client/app/hooks/data/sessions';
import { isOptimisticId } from '@client/app/utils/llm';

/**
 * The only write path for a notebook's context files (`session.knowledgeIds`).
 *
 * Every write is a delta (`knowledgeIdsMode`), never the whole list, so overlapping writes cannot undo
 * each other whichever finishes first. updateSessionToServer drops a `knowledgeIds` sent without a mode.
 *
 * Callers pass the target session id; this hook does not resolve it.
 *
 * `propagateToProjects` is threaded to the server deliberately. An upload that lands
 * in notebook context by DEFAULT has consented to this notebook, not to every project
 * that contains it - see sessionService/update.ts.
 */
export interface AddToNotebookContextOptions {
  /**
   * False for automatic promotion (an upload that was never explicitly marked for the
   * whole notebook). Defaults to true, matching every deliberate user gesture.
   */
  propagateToProjects?: boolean;
  /**
   * Replaces the default failure toast. Receives the files that were not attached, already rolled back:
   * all of them when the write fails, or only those the server refused.
   */
  onFilesFailed?: (files: IFabFileDocument[]) => void;
}

/**
 * True (after toasting) when `file` is an image whose moderation scan has not cleared. Every
 * path that writes `knowledgeIds` must check this: an entry propagates into clones, exports and
 * projects, and a blocked image must never reach any of those.
 */
export function rejectUnscannedImage(file: IFabFileDocument): boolean {
  if (!isImageAttachment(file.mimeType) || isImageServeable(file)) return false;
  toast.error('That image is still being scanned - try again in a moment');
  return true;
}

// The newest write per session and file, shared by every hook instance.
const latestWrites = new Map<string, Promise<unknown>>();
const writeKey = (sessionId: string, fileId: string) => `${sessionId}:${fileId}`;

/**
 * Runs `write` once earlier writes of the same files have settled: deltas for different files commute,
 * but an add and a remove of one file must reach the server in the order the user made them.
 * `settle` receives the ids no newer write has claimed, so an old outcome never overrides a newer one.
 */
async function writeInFileOrder(
  sessionId: string,
  fileIds: string[],
  write: () => Promise<unknown>,
  settle: (outcome: 'saved' | 'failed', unclaimedIds: string[]) => void
): Promise<void> {
  const earlier = fileIds.flatMap(id => latestWrites.get(writeKey(sessionId, id)) ?? []);
  const run = earlier.length > 0 ? Promise.allSettled(earlier).then(write) : write();
  fileIds.forEach(id => latestWrites.set(writeKey(sessionId, id), run));

  const release = () =>
    fileIds.filter(id => {
      const key = writeKey(sessionId, id);
      return latestWrites.get(key) === run && latestWrites.delete(key);
    });
  try {
    await run;
  } catch (error) {
    settle('failed', release());
    throw error;
  }
  settle('saved', release());
}

export function useNotebookContextFiles() {
  const { setCurrentSession } = useSessions();
  const { mutateAsync: updateSession } = useUpdateSession();

  // Drives a spinner / disabled control while a write runs. NOT the de-duplication
  // guard: the optimistic append below is a synchronous store write, so a second
  // concurrent call already sees the file present and returns on the contents check.
  const [pendingIds, setPendingIds] = useState<ReadonlySet<string>>(new Set());

  const markPending = useCallback((fileIds: string[], pending: boolean) => {
    setPendingIds(prev => {
      const next = new Set(prev);
      fileIds.forEach(id => (pending ? next.add(id) : next.delete(id)));
      return next;
    });
  }, []);

  // The session copy moves with the workbench: SessionsContext rehydrates the workbench from it, so a
  // copy missing a pending add would drop that file from view when another write settles.
  const patchSessionCopy = useCallback(
    (sessionId: string, mode: 'add' | 'remove', fileIds: string[]) => {
      if (fileIds.length === 0) return;
      setCurrentSession(prev => {
        // No list means a partial copy: writing one here would pass it off as the full list.
        if (!prev || prev.id !== sessionId || !prev.knowledgeIds) return prev;
        const current = prev.knowledgeIds;
        const next =
          mode === 'add' ? [...new Set([...current, ...fileIds])] : current.filter(id => !fileIds.includes(id));
        return next.length === current.length ? prev : { ...prev, knowledgeIds: next };
      });
    },
    [setCurrentSession]
  );

  /**
   * Attaches files, resolving true when any was added. Shows its own failure toast unless given
   * `onFilesFailed`. Does not check image scans: use addToNotebookContext unless the caller's flow
   * already accepts the file.
   */
  const addFilesToNotebookContext = useCallback(
    async (
      sessionId: string | null | undefined,
      fabFiles: IFabFileDocument[],
      options?: AddToNotebookContextOptions
    ): Promise<boolean> => {
      const sid = sessionId ?? '';
      // A client-generated id cannot be written, and migrateSession does not carry the
      // tmp workbench bucket to the real id - so an add now would report success, then vanish.
      if (isOptimisticId(sid)) {
        toast.info('This notebook is still saving, so the file was not pinned to it. Pin it once saving finishes.');
        return false;
      }
      const { getWorkBenchFiles, setWorkBenchFiles, isWorkBenchHydrated } = useWorkBenchStore.getState();
      // Already present: a no-op, and the caller must not report success for it.
      const held = new Set(getWorkBenchFiles(sid).map(f => f.id));
      const added = fabFiles.filter(f => !held.has(f.id));
      if (added.length === 0) return false;
      const ids = added.map(f => f.id);

      setWorkBenchFiles(sid, prev => [...prev, ...added]);
      // An unsaved notebook has no server row yet. Its files ride along in the
      // create call (generateNewSession -> sessionCrud writes knowledgeIds).
      if (!sid) return true;

      markPending(ids, true);
      // Before hydration the workbench cannot tell a new file from a stored one, so a failed write
      // could not be rolled back safely; the copy is then patched only once the write lands.
      const patchedEarly = isWorkBenchHydrated(sid);
      if (patchedEarly) patchSessionCopy(sid, 'add', ids);
      const rollBack = (fileIds: string[]) => {
        setWorkBenchFiles(sid, prev => prev.filter(f => !fileIds.includes(f.id)));
        if (patchedEarly) patchSessionCopy(sid, 'remove', fileIds);
      };
      const reportFailed = (files: IFabFileDocument[]) => {
        if (options?.onFilesFailed) return options.onFilesFailed(files);
        const label = files.length === 1 ? `"${files[0].fileName}"` : `${files.length} files`;
        toast.error(`Could not add ${label} to this notebook`);
      };
      // The server drops files the user may not attach and still answers 200, so read what it stored.
      const refused = new Set<string>();
      try {
        await writeInFileOrder(
          sid,
          ids,
          async () => {
            const session = await updateSession({
              id: sid,
              knowledgeIds: ids,
              knowledgeIdsMode: 'add',
              propagateToProjects: options?.propagateToProjects ?? true,
            });
            if (!session?.knowledgeIds) return;
            const stored = new Set(session.knowledgeIds.map(id => id.toLowerCase()));
            ids.filter(id => !stored.has(id.toLowerCase())).forEach(id => refused.add(id));
          },
          (outcome, unclaimed) => {
            if (outcome === 'failed') {
              rollBack(unclaimed);
              return;
            }
            patchSessionCopy(
              sid,
              'add',
              unclaimed.filter(id => !refused.has(id))
            );
            const refusedUnclaimed = unclaimed.filter(id => refused.has(id));
            if (refusedUnclaimed.length > 0) rollBack(refusedUnclaimed);
          }
        );
      } catch (error) {
        reportFailed(added);
        throw error;
      } finally {
        markPending(ids, false);
      }
      const failed = added.filter(f => refused.has(f.id));
      if (failed.length > 0) reportFailed(failed);
      return failed.length < added.length;
    },
    [markPending, patchSessionCopy, updateSession]
  );

  const addToNotebookContext = useCallback(
    async (
      sessionId: string | null | undefined,
      fabFile: IFabFileDocument,
      options?: AddToNotebookContextOptions
    ): Promise<boolean> =>
      rejectUnscannedImage(fabFile) ? false : addFilesToNotebookContext(sessionId, [fabFile], options),
    [addFilesToNotebookContext]
  );

  const removeFromNotebookContext = useCallback(
    async (sessionId: string | null | undefined, fabFileId: string): Promise<boolean> => {
      const sid = sessionId ?? '';
      const { getWorkBenchFiles, setWorkBenchFiles } = useWorkBenchStore.getState();
      const removed = getWorkBenchFiles(sid).find(f => f.id === fabFileId);
      if (!removed) return false;

      setWorkBenchFiles(sid, prev => prev.filter(f => f.id !== fabFileId));
      if (!sid || isOptimisticId(sid)) return true;

      markPending([fabFileId], true);
      patchSessionCopy(sid, 'remove', [fabFileId]);
      try {
        await writeInFileOrder(
          sid,
          [fabFileId],
          () => updateSession({ id: sid, knowledgeIds: [fabFileId], knowledgeIdsMode: 'remove' }),
          (outcome, unclaimed) => {
            if (unclaimed.length === 0) return;
            if (outcome === 'saved') {
              patchSessionCopy(sid, 'remove', unclaimed);
              return;
            }
            // Re-insert via an updater, not by restoring the pre-remove snapshot: an add
            // that landed while this write was in flight would be erased by the snapshot.
            setWorkBenchFiles(sid, prev => (prev.some(f => f.id === fabFileId) ? prev : [...prev, removed]));
            patchSessionCopy(sid, 'add', unclaimed);
          }
        );
      } catch (error) {
        toast.error('Could not remove that file from this notebook');
        throw error;
      } finally {
        markPending([fabFileId], false);
      }
      return true;
    },
    [markPending, patchSessionCopy, updateSession]
  );

  const isPending = useCallback((fabFileId: string) => pendingIds.has(fabFileId), [pendingIds]);

  return { addToNotebookContext, addFilesToNotebookContext, removeFromNotebookContext, isPending };
}
