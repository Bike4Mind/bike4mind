export const STORED_FILE_RETRY_INTERVAL_MS = 1_000;
export const STORED_FILE_MAX_RETRIES = 10;

/**
 * Downloads a file's bytes from its link. The link answers 404 while a new version is being scanned and
 * works again afterwards, so a 404 is retried for a few seconds.
 */
export async function fetchStoredFile(fileUrl: string, signal: AbortSignal): Promise<ArrayBuffer> {
  for (let retry = 0; ; retry++) {
    const response = await fetch(fileUrl, { signal });
    if (response.ok) return response.arrayBuffer();
    if (response.status !== 404 || retry >= STORED_FILE_MAX_RETRIES) throw new Error('Failed to fetch file');
    await new Promise(resolve => setTimeout(resolve, STORED_FILE_RETRY_INTERVAL_MS));
    signal.throwIfAborted();
  }
}
