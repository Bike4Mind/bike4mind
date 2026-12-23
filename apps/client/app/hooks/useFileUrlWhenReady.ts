import { useEffect, useState } from 'react';
import type { IFabFileDocument } from '@bike4mind/common';
import { getFabFileByIdFromServer } from '@client/app/utils/filesAPICalls';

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

  useEffect(() => {
    // Dropped as soon as a newer link arrives: an edit moves the file, so an older link is dead.
    setSettled(undefined);
    if (!fileId || fileUrl || blocked) return;

    let cancelled = false;
    let timeoutId: ReturnType<typeof setTimeout>;
    const giveUpAt = Date.now() + FILE_URL_POLL_WINDOW_MS;
    const poll = async () => {
      try {
        const fresh = await getFabFileByIdFromServer(fileId);
        if (cancelled) return;
        if (fresh.fileUrl) {
          setSettled({ fileId, url: fresh.fileUrl });
          return;
        }
        // Only a 'clean' file gets a link (see isImageServeable), so a blocked file, or a clean one the
        // server still sends without a link (nothing stored), will never get one.
        if (fresh.moderationStatus === 'blocked' || fresh.moderationStatus === 'clean') {
          setSettled({ fileId });
          return;
        }
      } catch (error) {
        console.warn('File link check failed; will retry:', error);
      }
      if (cancelled) return;
      if (Date.now() < giveUpAt) timeoutId = setTimeout(poll, FILE_URL_POLL_INTERVAL_MS);
      else setSettled({ fileId });
    };
    timeoutId = setTimeout(poll, FILE_URL_POLL_INTERVAL_MS);

    return () => {
      cancelled = true;
      clearTimeout(timeoutId);
    };
  }, [fileId, fileUrl, blocked]);

  const mine = settled?.fileId === fileId ? settled : undefined;
  return {
    fileUrl: fileUrl || mine?.url,
    waiting: !!fileId && !fileUrl && !blocked && !mine,
  };
}
