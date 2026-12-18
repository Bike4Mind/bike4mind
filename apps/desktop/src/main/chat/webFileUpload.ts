import { isAxiosError, type AxiosInstance } from 'axios';
import { z } from 'zod';
import { FILE_MODERATION_STATUSES, STORAGE_ERROR_CODES } from '@bike4mind/common';

/**
 * Upload one attachment to the user's Bike4Mind web files so a synced web turn can reference it by
 * id. The three-step flow (register, PUT to the presigned URL, poll until scanned) is the public
 * contract in @bike4mind/common api-contract/contracts/files.contract.ts.
 */

export const WEB_FILES_PATH = '/api/v1/files';

export type WebUploadRefusal =
  'unsupported' | 'too-large' | 'quota' | 'rate-limited' | 'blocked' | 'offline' | 'timeout' | 'cancelled' | 'failed';

export type WebUploadState = 'registering' | 'uploading' | 'scanning' | 'done';

/** A refusal carries `id` when the bytes had already landed, so the caller can reuse or delete that file. */
export type WebUploadResult =
  { ok: true; id: string } | { ok: false; refusal: WebUploadRefusal; detail: string; id?: string };

export interface WebUploadFile {
  name: string;
  mediaType: string;
  bytes: Buffer;
}

export interface WebUploadOptions {
  signal: AbortSignal;
  onState?: (state: WebUploadState) => void;
  fetchImpl?: typeof fetch;
  /** ms between moderation polls. */
  pollMs?: number;
  /** ms from the PUT until a still-unscanned file counts as a timeout. */
  timeoutMs?: number;
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
  /** A file an earlier attempt already uploaded: skip straight to waiting for its scan. */
  existingId?: string;
}

const REFUSAL_DETAIL: Record<WebUploadRefusal, string> = {
  unsupported: 'The web chat does not accept this file type.',
  'too-large': 'The file is larger than the web upload limit.',
  quota: 'Your Bike4Mind storage is full.',
  'rate-limited': 'Too many uploads right now. Try again in a moment.',
  blocked: 'The file did not pass the safety scan.',
  offline: 'Bike4Mind could not be reached.',
  timeout: 'The upload took too long to finish scanning.',
  cancelled: 'The upload was cancelled.',
  failed: 'The file could not be uploaded.',
};

const MAX_RETRY_AFTER_MS = 5_000;

const RegisterResponseSchema = z.object({ id: z.string().min(1), upload_url: z.string().min(1) });
const FileStatusSchema = z.object({ moderation_status: z.enum(FILE_MODERATION_STATUSES).nullable() });
const ErrorBodySchema = z.object({ error: z.string().optional(), errorCode: z.string().optional() });

class UploadCancelled extends Error {}

function refuse(refusal: WebUploadRefusal): WebUploadResult {
  return { ok: false, refusal, detail: REFUSAL_DETAIL[refusal] };
}

function defaultSleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(new UploadCancelled());
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new UploadCancelled());
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

function retryAfterMs(header: unknown): number | null {
  if (typeof header !== 'string' && typeof header !== 'number') return null;
  const seconds = Number(header);
  return Number.isFinite(seconds) && seconds >= 0 ? seconds * 1000 : null;
}

function classifyBadRequest(body: unknown): WebUploadRefusal {
  const parsed = ErrorBodySchema.safeParse(body);
  const code = parsed.success ? parsed.data.errorCode : undefined;
  if (code === 'file_too_large') return 'too-large';
  if (code && (STORAGE_ERROR_CODES as readonly string[]).includes(code)) return 'quota';
  const message = parsed.success ? (parsed.data.error ?? '').toLowerCase() : '';
  if (/quota|storage limit/.test(message)) return 'quota';
  if (/too large|exceeds maximum|file size/.test(message)) return 'too-large';
  return 'unsupported';
}

function classifyRequestError(err: unknown, signal: AbortSignal): WebUploadRefusal {
  if (signal.aborted || err instanceof UploadCancelled) return 'cancelled';
  if (isAxiosError(err)) {
    if (err.code === 'ERR_CANCELED') return 'cancelled';
    const status = err.response?.status;
    if (status === undefined) return 'offline';
    // 422 is a request body that failed schema validation (api-contract CONVENTIONS.md status table).
    if (status === 400 || status === 422) return classifyBadRequest(err.response?.data);
    if (status === 413) return 'too-large';
    if (status === 429) return 'rate-limited';
  }
  return 'failed';
}

export async function uploadWebFile(
  axios: AxiosInstance,
  file: WebUploadFile,
  opts: WebUploadOptions
): Promise<WebUploadResult> {
  const { signal, onState } = opts;
  const fetchImpl = opts.fetchImpl ?? fetch;
  const pollMs = opts.pollMs ?? 1000;
  const timeoutMs = opts.timeoutMs ?? 90_000;
  const sleep = opts.sleep ?? defaultSleep;

  let landedId = opts.existingId;
  const fail = (refusal: WebUploadRefusal): WebUploadResult =>
    landedId ? { ...refuse(refusal), id: landedId } : refuse(refusal);

  if (!landedId && file.bytes.length === 0) return refuse('unsupported');
  if (signal.aborted) return fail('cancelled');

  try {
    if (!landedId) {
      const put = await registerAndPut(axios, file, signal, fetchImpl, sleep, onState);
      if (typeof put !== 'string') return put;
      landedId = put;
    }
    const id = landedId;

    onState?.('scanning');
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      if (signal.aborted) return fail('cancelled');
      const { data } = await axios.get<unknown>(`${WEB_FILES_PATH}/${encodeURIComponent(id)}`, { signal });
      const status = FileStatusSchema.safeParse(data);
      if (status.success && status.data.moderation_status === 'clean') {
        onState?.('done');
        return { ok: true, id };
      }
      if (status.success && status.data.moderation_status === 'blocked') return fail('blocked');
      if (Date.now() + pollMs > deadline) return fail('timeout');
      await sleep(pollMs, signal);
    }
  } catch (err) {
    return fail(classifyRequestError(err, signal));
  }
}

/** Register the file and PUT its bytes: the new file id, or the refusal that stopped it first. */
async function registerAndPut(
  axios: AxiosInstance,
  file: WebUploadFile,
  signal: AbortSignal,
  fetchImpl: typeof fetch,
  sleep: (ms: number, signal: AbortSignal) => Promise<void>,
  onState: WebUploadOptions['onState']
): Promise<string | WebUploadResult> {
  onState?.('registering');
  const body = { file_name: file.name, mime_type: file.mediaType, file_size: file.bytes.length };
  let registered: unknown;
  try {
    registered = (await axios.post<unknown>(WEB_FILES_PATH, body, { signal })).data;
  } catch (err) {
    const wait =
      isAxiosError(err) && err.response?.status === 429 ? retryAfterMs(err.response.headers?.['retry-after']) : null;
    if (wait === null || wait > MAX_RETRY_AFTER_MS) return refuse(classifyRequestError(err, signal));
    await sleep(wait, signal);
    registered = (await axios.post<unknown>(WEB_FILES_PATH, body, { signal })).data;
  }
  const parsed = RegisterResponseSchema.safeParse(registered);
  if (!parsed.success) return refuse('failed');
  const { id, upload_url } = parsed.data;

  if (signal.aborted) return refuse('cancelled');
  onState?.('uploading');
  // No Authorization: the presigned URL is the credential. A self-hosted server returns a
  // same-origin path, resolved against the API base the same way SharePublisher does.
  const target = new URL(upload_url, axios.defaults.baseURL ?? undefined);
  // Never a downgrade: plain http only when the API itself is on http, as a self-hosted server with
  // its object store on another http port is (S3_PRESIGN_ENDPOINT in SELF_HOST.md).
  const apiProtocol = axios.defaults.baseURL ? new URL(axios.defaults.baseURL).protocol : 'https:';
  if (target.protocol !== 'https:' && !(target.protocol === 'http:' && apiProtocol === 'http:')) {
    return refuse('failed');
  }
  let put: Response;
  try {
    put = await fetchImpl(target, {
      method: 'PUT',
      headers: { 'Content-Type': file.mediaType, 'If-None-Match': '*' },
      body: new Uint8Array(file.bytes),
      signal,
    });
  } catch {
    return refuse(signal.aborted ? 'cancelled' : 'offline');
  }
  // 412: the object already landed (a retried PUT after a dropped response), which is success.
  if (!put.ok && put.status !== 412) return refuse('failed');
  return id;
}

/** Remove a web file this app uploaded but never sent with a turn. */
export async function deleteWebFile(axios: AxiosInstance, id: string): Promise<void> {
  await axios.delete(`${WEB_FILES_PATH}/${encodeURIComponent(id)}`);
}
