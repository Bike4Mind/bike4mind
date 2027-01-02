import { BobApiError, type BobApiClient, type BobCaptureUpload } from './BobApiClient';
import { bobCaptureSizes, type BobCaptureBundle, type BobCaptureScreenshots } from './BobSignedInCapture';

export type BobPut = (
  url: string,
  init: { method: 'PUT'; headers: Record<string, string>; body: Uint8Array; signal: AbortSignal; redirect: 'error' }
) => Promise<{ ok: boolean; status: number }>;

const PUT_TIMEOUT_MS = 60_000;

const fetchPut: BobPut = (url, init) => fetch(url, init);

/**
 * Uploads a signed-in capture through the server's capture upload: page content and screenshots only.
 * The bundle is serialised once, so the bytes sent are the bytes the URL was signed for. Answers the capture id.
 */
export async function uploadBobCapture(
  client: Pick<BobApiClient, 'startCapture'>,
  bundle: BobCaptureBundle,
  screenshots: readonly BobCaptureScreenshots[],
  stop: AbortSignal,
  put: BobPut = fetchPut
): Promise<string> {
  const bundleBody = new Uint8Array(Buffer.from(JSON.stringify(bundle), 'utf8'));
  stop.throwIfAborted();
  const { captureId, uploads } = await client.startCapture(bobCaptureSizes(bundleBody, screenshots), stop);
  stop.throwIfAborted();
  const objects: [BobCaptureUpload, Uint8Array][] = [
    [uploads.bundle, bundleBody],
    ...screenshots.flatMap((shots, i): [BobCaptureUpload, Uint8Array][] => [
      [uploads.pages[i].desktop, new Uint8Array(shots.desktop)],
      [uploads.pages[i].phone, new Uint8Array(shots.phone)],
    ]),
  ];
  const pendingUploads = new AbortController();
  const transfer = AbortSignal.any([stop, pendingUploads.signal]);
  try {
    await Promise.all(
      objects.map(async ([upload, body]) => {
        let answer: { ok: boolean; status: number };
        try {
          answer = await put(upload.url, {
            method: 'PUT',
            headers: upload.headers,
            body,
            signal: AbortSignal.any([transfer, AbortSignal.timeout(PUT_TIMEOUT_MS)]),
            redirect: 'error',
          });
        } catch {
          throw new BobApiError('failed', 'Uploading the pages failed: the storage could not be reached.');
        }
        if (!answer.ok) throw new BobApiError('failed', `Uploading the pages failed with HTTP ${answer.status}.`);
      })
    );
  } finally {
    pendingUploads.abort();
  }
  return captureId;
}
