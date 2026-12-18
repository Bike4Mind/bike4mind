/**
 * The optional local image server (SD.Next or another AUTOMATIC1111-compatible API) Direct uses for key frames in
 * local mode, from Settings. Unset, key frames are rendered with HyperFrames instead.
 */
export const LOCAL_IMAGE_ENDPOINT_MAX_LENGTH = 2048;

/** What main answers to a save: the endpoint now in force, and why the new one was refused if it was. */
export interface LocalImageEndpointResult {
  endpoint: string | null;
  error?: string;
}

/** The endpoint without a trailing slash, null for empty; throws a user-facing message for anything else. */
export function parseLocalImageEndpoint(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value !== 'string') throw new Error('The local image server must be a URL.');
  const trimmed = value.trim();
  if (!trimmed) return null;
  if (trimmed.length > LOCAL_IMAGE_ENDPOINT_MAX_LENGTH) throw new Error('That URL is too long.');
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    throw new Error('Enter a full URL, such as http://127.0.0.1:7860.');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error('The URL must start with http or https.');
  if (url.username || url.password || url.search || url.hash)
    throw new Error('Leave credentials, a query and a fragment out of the URL.');
  return `${url.origin}${url.pathname}`.replace(/\/+$/, '');
}
