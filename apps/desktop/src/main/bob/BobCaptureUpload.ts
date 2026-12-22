import { BobApiError, type BobApiClient, type BobCaptureUpload } from './BobApiClient';
import type { BobCaptureBundle, BobCaptureScreenshots } from './BobSignedInCapture';

export type BobPut = (
  url: string,
  init: { method: 'PUT'; headers: Record<string, string>; body: Uint8Array; signal: AbortSignal }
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
  put: BobPut = fetchPut
): Promise<string> {
  const bundleBody = new Uint8Array(Buffer.from(JSON.stringify(bundle), 'utf8'));
  const { captureId, uploads } = await client.startCapture({
    bundleBytes: bundleBody.length,
    pages: screenshots.map(({ desktop, phone }) => ({ desktop: desktop.length, phone: phone.length })),
  });
  const objects: [BobCaptureUpload, Uint8Array][] = [
    [uploads.bundle, bundleBody],
    ...screenshots.flatMap((shots, i): [BobCaptureUpload, Uint8Array][] => [
      [uploads.pages[i].desktop, new Uint8Array(shots.desktop)],
      [uploads.pages[i].phone, new Uint8Array(shots.phone)],
    ]),
  ];
  await Promise.all(
    objects.map(async ([upload, body]) => {
      let answer: { ok: boolean; status: number };
      try {
        answer = await put(upload.url, {
          method: 'PUT',
          headers: upload.headers,
          body,
          signal: AbortSignal.timeout(PUT_TIMEOUT_MS),
        });
      } catch {
        throw new BobApiError('failed', 'Uploading the pages failed: the storage could not be reached.');
      }
      if (!answer.ok) throw new BobApiError('failed', `Uploading the pages failed with HTTP ${answer.status}.`);
    })
  );
  return captureId;
}
