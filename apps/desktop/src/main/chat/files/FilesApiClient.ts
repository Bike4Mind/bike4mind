import axios, { isAxiosError } from 'axios';
import { z } from 'zod';
import type { AuthenticatedApiClient } from '@bike4mind/client-auth';
import {
  CreateFileUploadResponseSchema,
  FileResponseSchema,
  type CreateFileUploadResponse,
  type FileResponse,
  type FileUploadPurpose,
} from '@bike4mind/common';
import { toMediaError } from '../media/MediaApiClient';

/** ms. Same split as MediaApiClient's TIMEOUT_MS: small JSON calls vs the byte transfer. */
const TIMEOUT_MS = {
  /** Register and moderation-poll calls: small JSON both ways. */
  api: 60_000,
  /** The PUT carries the whole file (a cut runs to megabytes); this bounds a stalled transfer, not a slow one. */
  transfer: 300_000,
} as const;

const DEFAULT_POLL_MS = 2_000;
/** Hard ceiling on moderation polls, so a file that never turns clean cannot hold a caller forever. */
const DEFAULT_MAX_POLLS = 30;

const BYTES_PER_MB = 1024 * 1024;

const formatMegabytes = (bytes: number): string => `${Number((bytes / BYTES_PER_MB).toFixed(1))} MB`;

/** The create refused the file for its size. The limit is the server's, read from its reply. */
export class FileTooLargeError extends Error {
  constructor(
    fileName: string,
    readonly limitBytes: number,
    readonly requestedBytes: number
  ) {
    super(
      `${fileName} is ${formatMegabytes(requestedBytes)}; this server accepts files under ${formatMegabytes(limitBytes)}.`
    );
    this.name = 'FileTooLargeError';
  }
}

const FileTooLargeBodySchema = z.object({
  errorCode: z.literal('file_too_large'),
  limit_bytes: z.number().positive(),
  requested_bytes: z.number().nonnegative().optional(),
});

export interface FileUploadOptions {
  action: string;
  /** Opts in to a purpose-only type: a finished video cut is `studio_deliverable`, or the server refuses mp4. */
  purpose?: FileUploadPurpose;
  signal?: AbortSignal;
  /** ms between moderation polls. */
  pollMs?: number;
  maxPolls?: number;
}

class UploadAbortedError extends Error {
  constructor(action: string) {
    super(`${action} was cancelled.`);
    this.name = 'UploadAbortedError';
  }
}

/** Resolves after `ms`, or rejects the moment the signal fires. */
function sleep(ms: number, signal: AbortSignal | undefined, action: string): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new UploadAbortedError(action));
    const onAbort = () => {
      clearTimeout(timer);
      reject(new UploadAbortedError(action));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * The public Files routes over the app's authenticated session: register a file, PUT its bytes to
 * the URL that answers, then wait for moderation to clear it.
 */
export class FilesApiClient {
  constructor(private readonly api: AuthenticatedApiClient) {}

  /** Register a file of the user's. Throws FileTooLargeError when the server's size cap refuses it. */
  async create(
    fileName: string,
    mimeType: string,
    bytes: Buffer,
    action: string,
    purpose?: FileUploadPurpose
  ): Promise<CreateFileUploadResponse> {
    try {
      return CreateFileUploadResponseSchema.parse(
        await this.api.post<unknown>(
          '/api/v1/files',
          { file_name: fileName, mime_type: mimeType, file_size: bytes.length, ...(purpose && { purpose }) },
          { timeout: TIMEOUT_MS.api }
        )
      );
    } catch (error) {
      if (isAxiosError(error) && error.response?.status === 400) {
        const refusal = FileTooLargeBodySchema.safeParse(error.response.data);
        if (refusal.success) {
          throw new FileTooLargeError(fileName, refusal.data.limit_bytes, refusal.data.requested_bytes ?? bytes.length);
        }
      }
      throw toMediaError(error, action);
    }
  }

  /**
   * PUT the bytes. The request carries no app credential - the URL is the capability - and a
   * self-hosted server answers with a same-origin path, resolved here against the backend.
   */
  async put(
    upload: CreateFileUploadResponse,
    mimeType: string,
    bytes: Buffer,
    action: string,
    signal?: AbortSignal
  ): Promise<void> {
    try {
      const target = new URL(upload.upload_url, this.api.getAxiosInstance().defaults.baseURL ?? undefined);
      // Create-only: upload_url names a freshly minted key, so the PUT must never overwrite one.
      await axios.put(target.toString(), bytes, {
        headers: { 'Content-Type': mimeType, 'If-None-Match': '*' },
        timeout: TIMEOUT_MS.transfer,
        maxBodyLength: Infinity,
        signal,
      });
    } catch (error) {
      throw toMediaError(error, action);
    }
  }

  async get(fileId: string, action: string, signal?: AbortSignal): Promise<FileResponse> {
    try {
      return FileResponseSchema.parse(
        await this.api.get<unknown>(`/api/v1/files/${encodeURIComponent(fileId)}`, { timeout: TIMEOUT_MS.api, signal })
      );
    } catch (error) {
      throw toMediaError(error, action);
    }
  }

  /** Create, PUT, then poll at most `maxPolls` times for the file to clear moderation. */
  async upload(fileName: string, mimeType: string, bytes: Buffer, options: FileUploadOptions): Promise<{ id: string }> {
    const { action, purpose, signal, pollMs = DEFAULT_POLL_MS, maxPolls = DEFAULT_MAX_POLLS } = options;
    const upload = await this.create(fileName, mimeType, bytes, action, purpose);
    await this.put(upload, mimeType, bytes, action, signal);
    for (let poll = 1; poll <= maxPolls; poll++) {
      const file = await this.get(upload.id, action, signal);
      if (file.moderation_status === 'clean') return { id: upload.id };
      if (file.moderation_status === 'blocked') throw new Error(`${action} failed: ${fileName} was blocked.`);
      if (poll < maxPolls) await sleep(pollMs, signal, action);
    }
    throw new Error(`${action} failed: ${fileName} is still being checked after ${maxPolls} attempts.`);
  }
}
