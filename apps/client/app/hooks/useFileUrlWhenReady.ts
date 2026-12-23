import { useEffect, useState } from 'react';
import type { IFabFileDocument } from '@bike4mind/common';
import { getFabFileByIdFromServer } from '@client/app/utils/filesAPICalls';

export const FILE_URL_POLL_INTERVAL_MS = 1_000;
export const FILE_URL_POLL_WINDOW_MS = 60_000;

/**
 * The file's link, or the one the server hands out once it is ready. An upload or an AI edit is scanned
 * first, and until the scan is done the server returns the file without a link.
 */
export function useFileUrlWhenReady(
  file: Pick<IFabFileDocument, 'id' | 'moderationStatus'> | undefined,
  fileUrl: string | undefined
): string | undefined {
  const [polled, setPolled] = useState<{ fileId: string; url: string }>();
  const fileId = file?.id;
  const blocked = file?.moderationStatus === 'blocked';

  useEffect(() => {
    // Dropped as soon as a newer link arrives: an edit moves the file, so an older link is dead.
    setPolled(undefined);
    if (!fileId || fileUrl || blocked) return;

    let cancelled = false;
    let timeoutId: ReturnType<typeof setTimeout>;
    const giveUpAt = Date.now() + FILE_URL_POLL_WINDOW_MS;
    const poll = async () => {
      try {
        const fresh = await getFabFileByIdFromServer(fileId);
        if (cancelled || fresh.moderationStatus === 'blocked') return;
        if (fresh.fileUrl) {
          setPolled({ fileId, url: fresh.fileUrl });
          return;
        }
      } catch (error) {
        console.warn('File link check failed; will retry:', error);
      }
      if (!cancelled && Date.now() < giveUpAt) timeoutId = setTimeout(poll, FILE_URL_POLL_INTERVAL_MS);
    };
    timeoutId = setTimeout(poll, FILE_URL_POLL_INTERVAL_MS);

    return () => {
      cancelled = true;
      clearTimeout(timeoutId);
    };
  }, [fileId, fileUrl, blocked]);

  return fileUrl || (polled?.fileId === fileId ? polled?.url : undefined);
}
