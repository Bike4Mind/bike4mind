import { isAxiosError, type AxiosInstance } from 'axios';
import { TranscriptionResponseSchema, TranscriptionUploadResponseSchema } from '@bike4mind/common';
import type { AuthenticatedApiClient } from '@bike4mind/client-auth';
import { DICTATION_MIME_TYPE, type TranscribeResult } from '@shared/dictation';

/**
 * The public transcription contract (@bike4mind/common api-contract/contracts/transcription.contract.ts):
 * mint an upload, POST the audio straight to storage, then transcribe it. The audio is deleted
 * server-side when the transcription call returns, so it is held in memory here and nowhere else.
 */
const UPLOADS_PATH = '/api/v1/transcriptions/uploads';
const TRANSCRIBE_PATH = '/api/v1/transcriptions';

/** The server stops waiting on the speech provider at 45 s and answers by 60 s; this outlasts both. */
const TRANSCRIBE_TIMEOUT_MS = 65_000;
const UPLOAD_TIMEOUT_MS = 60_000;

type TranscribeApi = Pick<AuthenticatedApiClient, 'post' | 'getAxiosInstance'>;

export interface TranscribeOptions {
  fetchImpl?: typeof fetch;
}

function failure(err: unknown): TranscribeResult {
  if (isAxiosError(err) && err.response?.status === 422) {
    const body: unknown = err.response.data;
    const code = typeof body === 'object' && body !== null && 'errorCode' in body ? body.errorCode : undefined;
    if (code === 'insufficient_credits') return { ok: false, reason: 'no-credits' };
  }
  return { ok: false, reason: 'failed' };
}

/** The upload URL, resolved against the API base: a self-hosted server answers with a same-origin path. */
function uploadTarget(axios: AxiosInstance, uploadUrl: string): URL | null {
  const base = axios.defaults.baseURL ?? undefined;
  let target: URL;
  try {
    target = new URL(uploadUrl, base);
  } catch {
    return null;
  }
  // Never a downgrade: plain http only when the API itself is on http.
  const apiProtocol = base ? new URL(base).protocol : 'https:';
  if (target.protocol === 'https:' || (target.protocol === 'http:' && apiProtocol === 'http:')) return target;
  return null;
}

export async function transcribeAudio(
  api: TranscribeApi,
  audio: Uint8Array,
  opts: TranscribeOptions = {}
): Promise<TranscribeResult> {
  const fetchImpl = opts.fetchImpl ?? fetch;
  try {
    const minted = TranscriptionUploadResponseSchema.safeParse(
      await api.post<unknown>(
        UPLOADS_PATH,
        { mime_type: DICTATION_MIME_TYPE, file_size: audio.byteLength },
        { timeout: UPLOAD_TIMEOUT_MS }
      )
    );
    if (!minted.success) return { ok: false, reason: 'failed' };
    const { upload_url, upload_fields, file_key } = minted.data;

    const target = uploadTarget(api.getAxiosInstance(), upload_url);
    if (!target) return { ok: false, reason: 'failed' };

    // Every field first and the file last, with no Authorization: the signature is the credential.
    const form = new FormData();
    for (const [name, value] of Object.entries(upload_fields)) form.append(name, value);
    form.append('file', new Blob([audio], { type: DICTATION_MIME_TYPE }), 'dictation.webm');
    const stored = await fetchImpl(target, {
      method: 'POST',
      body: form,
      signal: AbortSignal.timeout(UPLOAD_TIMEOUT_MS),
    });
    if (!stored.ok) return { ok: false, reason: 'failed' };

    const transcript = TranscriptionResponseSchema.safeParse(
      await api.post<unknown>(TRANSCRIBE_PATH, { file_key }, { timeout: TRANSCRIBE_TIMEOUT_MS })
    );
    return transcript.success ? { ok: true, text: transcript.data.text } : { ok: false, reason: 'failed' };
  } catch (err) {
    return failure(err);
  }
}
