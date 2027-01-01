import { isAxiosError } from 'axios';
import { FILE_URL_POLL_INTERVAL_MS, FILE_URL_POLL_WINDOW_MS } from '@client/app/hooks/useFileUrlWhenReady';
import { getContentFromFabfile } from './fabFileUtils';
import { getFabFileByIdFromServer } from './filesAPICalls';

// A link the server keeps handing out but that never works points at a missing file.
const MAX_LINK_RETRIES = 5;

const isLinkUnavailable = (error: unknown) =>
  isAxiosError(error) && (error.response?.status === 404 || error.response?.status === 403);

const pause = (ms: number, signal: AbortSignal) =>
  new Promise<void>(resolve => {
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener('abort', done);
  });

/**
 * Reads a file's text. A save can retire a link that has not expired, and the new link is not
 * ready for a moment after it, so an unavailable link is looked up again until it works, the
 * server says none is coming, or the poll window (shared with useFileUrlWhenReady) runs out.
 * Rejects when the text cannot be read; `signal` ends the wait early.
 */
export async function readFabFileText({
  id,
  fileUrl,
  mimeType,
  bustCache,
  signal,
  listingOnly,
}: {
  id: string;
  fileUrl?: string;
  mimeType?: string;
  bustCache?: boolean;
  signal?: AbortSignal;
  /** No fresh link can be asked for; `fileUrl` is all there is. */
  listingOnly?: boolean;
}) {
  let unavailable: unknown = new Error('File link is not available');
  if (fileUrl) {
    try {
      return await getContentFromFabfile({ fileUrl, mimeType, bustCache, strict: true });
    } catch (error) {
      if (!isLinkUnavailable(error)) throw error;
      unavailable = error;
    }
  }
  if (listingOnly || signal?.aborted) throw unavailable;

  const wait = new AbortController();
  const stop = () => wait.abort();
  signal?.addEventListener('abort', stop);
  const deadline = setTimeout(stop, FILE_URL_POLL_WINDOW_MS);
  try {
    let retries = 0;
    while (!wait.signal.aborted) {
      const fresh = await getFabFileByIdFromServer(id, wait.signal);
      if (wait.signal.aborted) break;
      if (fresh.fileUrl) {
        try {
          return await getContentFromFabfile({
            fileUrl: fresh.fileUrl,
            mimeType: fresh.mimeType,
            bustCache,
            strict: true,
          });
        } catch (error) {
          if (!isLinkUnavailable(error)) throw error;
          unavailable = error;
          if (++retries >= MAX_LINK_RETRIES) break;
        }
      } else if (fresh.moderationStatus !== 'pending' && fresh.moderationStatus !== 'scanning') {
        break;
      }
      await pause(FILE_URL_POLL_INTERVAL_MS, wait.signal);
    }
  } catch (error) {
    // Ending the wait cancels the lookup in flight; report why the text is missing, not the cancel.
    if (!wait.signal.aborted) throw error;
  } finally {
    clearTimeout(deadline);
    signal?.removeEventListener('abort', stop);
  }
  throw unavailable;
}
