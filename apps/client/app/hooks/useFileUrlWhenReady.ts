import { useEffect, useState } from 'react';
import type { IFabFileDocument } from '@bike4mind/common';
import { getFabFileByIdFromServer } from '@client/app/utils/filesAPICalls';
import { isListingOnly } from '@client/app/utils/listingOnlyFile';

export const FILE_URL_POLL_INTERVAL_MS = 1_000;
export const FILE_URL_POLL_WINDOW_MS = 60_000;

export type FileUrlWhenReady = {
  /** The file's link, or the one the server hands out once it is ready. */
  fileUrl: string | undefined;
  /** True while there is no link yet and the server is still being asked for one. */
  waiting: boolean;
};

/**
 * An upload or an AI edit is scanned first, and until the scan is done the server returns the file
 * without a link, so this asks again until the link arrives, the server says none is coming, or the
 * poll window runs out.
 */
export function useFileUrlWhenReady(
  file: Pick<IFabFileDocument, 'id' | 'moderationStatus'> | undefined,
  fileUrl: string | undefined
): FileUrlWhenReady {
  const [settled, setSettled] = useState<{ fileId: string; url?: string }>();
  const fileId = file?.id;
  const blocked = file?.moderationStatus === 'blocked';
  const listingOnly = isListingOnly(file);

  useEffect(() => {
    // Dropped as soon as a newer link arrives: an edit moves the file, so an older link is dead.
    setSettled(undefined);
    if (!fileId || fileUrl || blocked || listingOnly) return;

    const controller = new AbortController();
    const { signal } = controller;
    let nextPoll: ReturnType<typeof setTimeout>;
    const deadline = setTimeout(() => {
      clearTimeout(nextPoll);
      controller.abort();
      setSettled({ fileId });
    }, FILE_URL_POLL_WINDOW_MS);

    const poll = async () => {
      try {
        const fresh = await getFabFileByIdFromServer(fileId, signal);
        if (signal.aborted) return;
        // The server only issues a link for clean files. A blocked file, or a clean file
        // with no stored content, has no link to wait for.
        if (fresh.moderationStatus === 'blocked' || fresh.moderationStatus === 'clean' || fresh.fileUrl) {
          clearTimeout(deadline);
          setSettled({ fileId, url: fresh.moderationStatus === 'blocked' ? undefined : fresh.fileUrl });
          return;
        }
      } catch (error) {
        if (signal.aborted) return;
        console.warn('File link check failed; will retry:', error);
      }
      nextPoll = setTimeout(poll, FILE_URL_POLL_INTERVAL_MS);
    };
    nextPoll = setTimeout(poll, FILE_URL_POLL_INTERVAL_MS);

    return () => {
      controller.abort();
      clearTimeout(deadline);
      clearTimeout(nextPoll);
    };
  }, [fileId, fileUrl, blocked, listingOnly]);

  const mine = settled?.fileId === fileId ? settled : undefined;
  return {
    fileUrl: blocked ? undefined : fileUrl || mine?.url,
    waiting: !!fileId && !fileUrl && !blocked && !listingOnly && !mine,
  };
}
