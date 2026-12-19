import { randomUUID } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { access, mkdir, readFile, rm, stat } from 'node:fs/promises';
import { extname, join } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { ReadableStream as WebReadableStream } from 'node:stream/web';
import { isAxiosError, type AxiosInstance } from 'axios';
import {
  BulkDeleteFilesResponseSchema,
  FileResponseSchema,
  FileSummarySchema,
  ListFilesResponseSchema,
} from '@bike4mind/common';
import type { FileSummary } from '@bike4mind/common';
import {
  ACCOUNT_FILES_PAGE_SIZE,
  MAX_ACCOUNT_FILE_UPLOAD_BYTES,
  type AccountFile,
  type AccountFilePreview,
  type AccountFileRename,
  type AccountFilesFailure,
  type AccountFilesListRequest,
  type AccountFilesResult,
  type AccountFileUploadInput,
  type AccountFileUploadProgress,
} from '@shared/accountFiles';
import { TEXT_BYTE_CAP } from '../attachments';
import { isSupportedMediaType, MAX_MEDIA_BYTES, type MediaStore } from '../media/MediaStore';
import { uploadWebFile, WEB_FILES_PATH, type WebUploadOptions, type WebUploadResult } from '../webFileUpload';
import { markDownloaded } from './markDownloaded';

/** The MediaStore bucket previews download into. Cleared at start and on an account change. */
export const FILES_BUCKET = 'files-cache';

/** Signed URLs remembered from reads, so a second download needs no second read of the file. */
const MAX_REMEMBERED_URLS = 500;

/** A URL this close to expiry is re-read rather than fetched. */
const URL_EXPIRY_MARGIN_MS = 30_000;

const MAX_CONCURRENT_DOWNLOADS = 4;
const MAX_CONCURRENT_UPLOADS = 3;

/** Paths this run saved, the only ones reveal() will show. */
const MAX_REVEALABLE_PATHS = 500;

type OpenKind = 'pdf' | 'word' | 'sheet' | 'slides' | 'text' | 'image' | 'audio' | 'video';

const OPEN_KIND_BY_EXTENSION: Record<string, OpenKind> = {
  '.pdf': 'pdf',
  '.docx': 'word',
  '.xlsx': 'sheet',
  '.pptx': 'slides',
  '.txt': 'text',
  '.md': 'text',
  '.csv': 'text',
  '.png': 'image',
  '.jpg': 'image',
  '.jpeg': 'image',
  '.gif': 'image',
  '.webp': 'image',
  '.mp3': 'audio',
  '.wav': 'audio',
  '.m4a': 'audio',
  '.ogg': 'audio',
  '.mp4': 'video',
  '.mov': 'video',
  '.webm': 'video',
};

const OPEN_KIND_BY_MIME: Record<string, OpenKind> = {
  'application/pdf': 'pdf',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'word',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': 'sheet',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation': 'slides',
  'text/plain': 'text',
  'text/markdown': 'text',
  'text/x-markdown': 'text',
  'text/csv': 'text',
};

/** Upload media types by extension; anything else goes up as octet-stream and the server decides. */
const UPLOAD_MIME_BY_EXTENSION: Record<string, string> = {
  '.pdf': 'application/pdf',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  '.txt': 'text/plain',
  '.md': 'text/markdown',
  '.csv': 'text/csv',
  '.json': 'application/json',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.m4a': 'audio/mp4',
  '.ogg': 'audio/ogg',
  '.mp4': 'video/mp4',
  '.mov': 'video/quicktime',
  '.webm': 'video/webm',
};

const own = <T>(table: Record<string, T>, key: string): T | undefined =>
  Object.prototype.hasOwnProperty.call(table, key) ? table[key] : undefined;

const normalizeMime = (mime: string) => mime.split(';')[0].trim().toLowerCase();

function mimeKind(mime: string): OpenKind | undefined {
  const normalized = normalizeMime(mime);
  const exact = own(OPEN_KIND_BY_MIME, normalized);
  if (exact) return exact;
  // SVG is an image that can carry script, so it is not handed to the OS viewer.
  if (normalized.startsWith('image/') && normalized !== 'image/svg+xml') return 'image';
  if (normalized.startsWith('audio/')) return 'audio';
  if (normalized.startsWith('video/')) return 'video';
  return undefined;
}

/** Both the name's extension and the server's media type must name the same openable kind. */
export function canOpenFile(name: string, mimeType: string): boolean {
  const byName = own(OPEN_KIND_BY_EXTENSION, extname(sanitizeFileName(name)).toLowerCase());
  return byName !== undefined && byName === mimeKind(mimeType);
}

// eslint-disable-next-line no-control-regex -- control bytes are exactly what this strips
const UNSAFE_NAME_CHARACTERS = /[\u0000-\u001f\u007f<>:"|?*]/g;

/**
 * Windows drops trailing dots and spaces, so two names differing only there would collide. A scan, not
 * /[.\s]+$/, which backtracks quadratically on a long run of dots that is not at the end.
 */
function trimTrailingDotsAndSpaces(name: string): string {
  let end = name.length;
  while (end > 0 && /[.\s]/.test(name[end - 1])) end--;
  return name.slice(0, end);
}

/** A server-supplied name made safe to write: last path segment only, no separators or control bytes. */
export function sanitizeFileName(name: string): string {
  const last = name.split(/[\\/]/).pop() ?? '';
  const cleaned = trimTrailingDotsAndSpaces(last.replace(UNSAFE_NAME_CHARACTERS, '_').replace(/^[.\s]+/, ''));
  if (!cleaned) return 'file';
  if (cleaned.length <= 200) return cleaned;
  const extension = extname(cleaned).slice(0, 20);
  return cleaned.slice(0, 200 - extension.length) + extension;
}

export function toAccountFile(file: FileSummary): AccountFile {
  return {
    id: file.id,
    name: file.file_name,
    mimeType: file.mime_type,
    size: file.file_size,
    moderation: file.moderation_status,
    createdAt: file.created_at,
  };
}

function failureOf(error: unknown): AccountFilesFailure {
  if (error instanceof FilesError) return error.reason;
  if (isAxiosError(error)) {
    const status = error.response?.status;
    if (status === undefined) return 'offline';
    if (status === 401) return 'signed-out';
    if (status === 404) return 'not-found';
  }
  // fetch rejects with a TypeError when the network is down.
  if (error instanceof TypeError) return 'offline';
  return 'failed';
}

class FilesError extends Error {
  constructor(readonly reason: AccountFilesFailure) {
    super(reason);
  }
}

interface RememberedUrl {
  url: string;
  expiresAt: number | null;
}

interface QueuedUpload {
  uploadId: string;
  name: string;
  input: AccountFileUploadInput;
  controller: AbortController;
}

export interface FilesDeps {
  /** The bearer-bound axios client and the account scope it belongs to, or null when signed out. */
  connection(): { scope: string; axios: AxiosInstance } | null;
  media: Pick<MediaStore, 'save' | 'saveStream' | 'clearReusableBucket'>;
  /** Where open() writes the copy it hands to the OS (userData/files-open). Emptied on an account change. */
  openDirectory: string;
  /** Fetches a signed download URL (no auth header: the URL carries its own signature). */
  fetch(url: string, init?: { signal?: AbortSignal }): Promise<Response>;
  openPath(path: string): Promise<string>;
  showInFolder(path: string): void;
  emitProgress(progress: AccountFileUploadProgress): void;
  upload?: (
    axios: AxiosInstance,
    file: Parameters<typeof uploadWebFile>[1],
    opts: WebUploadOptions
  ) => Promise<WebUploadResult>;
  now?: () => number;
  /** Tags a saved copy as downloaded from the internet; defaults to markDownloaded. */
  markDownloaded?: (path: string) => Promise<void>;
}

/** Picks a save path (one file) or a folder (several); null when the user cancels. */
export type PickPath = (defaultName: string) => Promise<string | null>;

/**
 * The Files place's main-process half: lists the account's files and moves their bytes, keeping
 * each signed download URL here so the renderer only ever sees file metadata.
 */
export class FilesService {
  private scope: string | null = null;
  private readonly urls = new Map<string, RememberedUrl>();
  private readonly previews = new Map<string, Promise<AccountFilePreview>>();
  private readonly saved = new Set<string>();
  private readonly queue: QueuedUpload[] = [];
  private readonly running = new Map<string, QueuedUpload>();
  private active = 0;
  private readonly waiting: (() => void)[] = [];
  private clearing: Promise<void>;

  constructor(private readonly deps: FilesDeps) {
    this.clearing = this.clearCaches();
  }

  private clearCaches(): Promise<void> {
    return Promise.all([
      this.deps.media.clearReusableBucket(FILES_BUCKET).catch(() => {}),
      rm(this.deps.openDirectory, { recursive: true, force: true }).catch(() => {}),
    ]).then(() => {});
  }

  /** The current connection; an account change drops every cache and upload tied to the previous one. */
  private connect(): { scope: string; axios: AxiosInstance } {
    const connection = this.deps.connection();
    this.enterScope(connection?.scope ?? null);
    if (!connection) throw new FilesError('signed-out');
    return connection;
  }

  /** Called on every sign-in change, so the previous account's copies go then, not at the next Files call. */
  syncScope(): void {
    this.enterScope(this.deps.connection()?.scope ?? null);
  }

  private enterScope(scope: string | null): void {
    if (scope === this.scope) return;
    if (this.scope !== null) {
      this.clearing = this.clearing.then(() => this.clearCaches());
      this.abortUploads();
    }
    this.scope = scope;
    this.urls.clear();
    this.previews.clear();
    this.saved.clear();
  }

  private async run<T extends object>(work: () => Promise<T>): Promise<AccountFilesResult<T>> {
    try {
      return { ok: true, ...(await work()) };
    } catch (error) {
      return { ok: false, reason: failureOf(error) };
    }
  }

  list(request: AccountFilesListRequest) {
    return this.run(async () => {
      const { axios } = this.connect();
      const params = {
        limit: ACCOUNT_FILES_PAGE_SIZE,
        ...(request.cursor ? { cursor: request.cursor } : {}),
        ...(request.search ? { search: request.search } : {}),
      };
      const response = ListFilesResponseSchema.parse((await axios.get(WEB_FILES_PATH, { params })).data);
      return { files: response.data.map(toAccountFile), nextCursor: response.next_cursor };
    });
  }

  get(id: string) {
    return this.run(async () => ({ file: toAccountFile(await this.read(id)) }));
  }

  rename(request: AccountFileRename) {
    return this.run(async () => {
      const { axios } = this.connect();
      const response = await axios.patch(`${WEB_FILES_PATH}/${encodeURIComponent(request.id)}`, {
        file_name: request.fileName,
      });
      return { file: toAccountFile(FileSummarySchema.parse(response.data)) };
    });
  }

  delete(id: string) {
    return this.run(async () => {
      const { axios } = this.connect();
      await axios.delete(`${WEB_FILES_PATH}/${encodeURIComponent(id)}`);
      this.forget(id);
      return {};
    });
  }

  bulkDelete(ids: string[]) {
    return this.run(async () => {
      const { axios } = this.connect();
      const response = BulkDeleteFilesResponseSchema.parse(
        (await axios.post(`${WEB_FILES_PATH}/bulk-delete`, { file_ids: ids })).data
      );
      for (const id of [...response.deleted, ...response.unshared]) this.forget(id);
      return {
        deleted: response.deleted,
        unshared: response.unshared,
        notFound: response.not_found,
        failed: response.failed.map(entry => entry.id),
      };
    });
  }

  preview(id: string) {
    return this.run(async () => {
      this.connect();
      const scope = this.scope;
      let pending = this.previews.get(id);
      if (!pending) {
        pending = this.loadPreview(id).catch((error: unknown) => {
          // A failure is not cached, so opening the file again retries it.
          if (this.scope === scope) this.previews.delete(id);
          throw error;
        });
        this.previews.set(id, pending);
      }
      return { preview: await pending };
    });
  }

  download(id: string, pickPath: PickPath) {
    return this.run(async () => {
      const file = await this.read(id);
      const path = await pickPath(sanitizeFileName(file.file_name));
      if (!path) return { path: null };
      await this.saveTo(id, path);
      this.remember(path);
      return { path };
    });
  }

  downloadMany(ids: string[], pickFolder: PickPath) {
    return this.run(async () => {
      this.connect();
      const folder = await pickFolder('');
      if (!folder) return { folder: null, saved: 0, failed: [] as string[] };
      const failed: string[] = [];
      const taken = new Set<string>();
      let saved = 0;
      let next = 0;
      const worker = async () => {
        while (next < ids.length) {
          const id = ids[next++];
          try {
            const file = await this.read(id);
            const path = await uniquePath(folder, sanitizeFileName(file.file_name), taken);
            await this.saveTo(id, path, 'wx');
            saved++;
          } catch {
            failed.push(id);
          }
        }
      };
      await Promise.all(Array.from({ length: Math.min(MAX_CONCURRENT_DOWNLOADS, ids.length) }, worker));
      this.remember(folder);
      return { folder, saved, failed };
    });
  }

  async reveal(path: string): Promise<boolean> {
    if (!this.saved.has(path)) return false;
    this.deps.showInFolder(path);
    return true;
  }

  open(id: string) {
    return this.run(async () => {
      const file = await this.read(id);
      const name = sanitizeFileName(file.file_name);
      if (!canOpenFile(name, file.mime_type)) throw new FilesError('unsupported');
      await this.clearing;
      const folder = join(this.deps.openDirectory, id);
      await mkdir(folder, { recursive: true });
      const path = join(folder, name);
      await this.saveTo(id, path);
      const error = await this.deps.openPath(path);
      if (error) throw new FilesError('failed');
      return {};
    });
  }

  upload(inputs: AccountFileUploadInput[]) {
    return this.run(async () => {
      this.connect();
      const uploads = inputs.map(input => {
        const entry: QueuedUpload = {
          uploadId: randomUUID(),
          name: input.source === 'path' ? sanitizeFileName(input.path) : sanitizeFileName(input.name),
          input,
          controller: new AbortController(),
        };
        this.queue.push(entry);
        this.deps.emitProgress({ uploadId: entry.uploadId, name: entry.name, state: 'queued' });
        return { uploadId: entry.uploadId, name: entry.name };
      });
      this.pump();
      return { uploads };
    });
  }

  async cancelUpload(uploadId: string): Promise<void> {
    const index = this.queue.findIndex(entry => entry.uploadId === uploadId);
    if (index >= 0) {
      const [entry] = this.queue.splice(index, 1);
      this.deps.emitProgress({ uploadId, name: entry.name, state: 'failed', refusal: 'cancelled' });
      return;
    }
    this.running.get(uploadId)?.controller.abort();
  }

  private abortUploads() {
    for (const entry of this.queue.splice(0)) {
      this.deps.emitProgress({ uploadId: entry.uploadId, name: entry.name, state: 'failed', refusal: 'cancelled' });
    }
    for (const entry of this.running.values()) entry.controller.abort();
  }

  private pump() {
    while (this.running.size < MAX_CONCURRENT_UPLOADS && this.queue.length > 0) {
      const entry = this.queue.shift();
      if (!entry) return;
      this.running.set(entry.uploadId, entry);
      void this.runUpload(entry).finally(() => {
        this.running.delete(entry.uploadId);
        this.pump();
      });
    }
  }

  private async runUpload(entry: QueuedUpload): Promise<void> {
    const emit = (progress: Omit<AccountFileUploadProgress, 'uploadId' | 'name'>) =>
      this.deps.emitProgress({ uploadId: entry.uploadId, name: entry.name, ...progress });
    const connection = this.deps.connection();
    if (!connection || connection.scope !== this.scope) return emit({ state: 'failed', refusal: 'signed-out' });
    let bytes: Buffer;
    let mediaType: string;
    const { input } = entry;
    if (input.source === 'path') {
      try {
        const info = await stat(input.path);
        if (info.isDirectory()) return emit({ state: 'failed', refusal: 'folder' });
        if (!info.isFile()) return emit({ state: 'failed', refusal: 'unreadable' });
        if (info.size > MAX_ACCOUNT_FILE_UPLOAD_BYTES) return emit({ state: 'failed', refusal: 'too-large' });
        bytes = await readFile(input.path, { signal: entry.controller.signal });
      } catch {
        if (entry.controller.signal.aborted) return emit({ state: 'failed', refusal: 'cancelled' });
        return emit({ state: 'failed', refusal: 'unreadable' });
      }
      // A file that grew between stat and read.
      if (bytes.byteLength > MAX_ACCOUNT_FILE_UPLOAD_BYTES) return emit({ state: 'failed', refusal: 'too-large' });
      mediaType = own(UPLOAD_MIME_BY_EXTENSION, extname(input.path).toLowerCase()) ?? 'application/octet-stream';
    } else {
      bytes = Buffer.from(input.data);
      mediaType =
        input.mediaType ||
        (own(UPLOAD_MIME_BY_EXTENSION, extname(input.name).toLowerCase()) ?? 'application/octet-stream');
    }
    const upload = this.deps.upload ?? uploadWebFile;
    const result = await upload(
      connection.axios,
      { name: entry.name, mediaType, bytes },
      {
        signal: entry.controller.signal,
        onState: state => {
          if (state !== 'done') emit({ state });
        },
      }
    );
    if (result.ok) return emit({ state: 'done', fileId: result.id });
    // The bytes landed and only the scan outlasted the wait: the file is there, still being checked.
    if (result.refusal === 'timeout' && result.id)
      return emit({ state: 'done', fileId: result.id, stillChecking: true });
    emit({ state: 'failed', refusal: result.refusal, ...(result.id ? { fileId: result.id } : {}) });
  }

  private forget(id: string) {
    this.urls.delete(id);
    this.previews.delete(id);
  }

  private remember(path: string) {
    this.saved.delete(path);
    this.saved.add(path);
    while (this.saved.size > MAX_REVEALABLE_PATHS) {
      const oldest = this.saved.values().next().value;
      if (oldest === undefined) break;
      this.saved.delete(oldest);
    }
  }

  /** GET the file and keep its signed URL here; what leaves this method carries no URL. */
  private async read(id: string): Promise<FileSummary> {
    const { axios } = this.connect();
    const file = FileResponseSchema.parse((await axios.get(`${WEB_FILES_PATH}/${encodeURIComponent(id)}`)).data);
    this.urls.delete(id);
    if (file.download_url) {
      this.urls.set(id, {
        url: file.download_url,
        expiresAt: file.download_url_expires_at ? Date.parse(file.download_url_expires_at) : null,
      });
      while (this.urls.size > MAX_REMEMBERED_URLS) {
        const oldest = this.urls.keys().next().value;
        if (oldest === undefined) break;
        this.urls.delete(oldest);
      }
    }
    return FileSummarySchema.parse(file);
  }

  private async freshUrl(id: string): Promise<string> {
    const now = (this.deps.now ?? Date.now)();
    const known = this.urls.get(id);
    if (known && (known.expiresAt === null || known.expiresAt - URL_EXPIRY_MARGIN_MS > now)) return known.url;
    await this.read(id);
    const fresh = this.urls.get(id);
    if (!fresh) throw new FilesError('not-ready');
    return fresh.url;
  }

  /**
   * Fetch the bytes and hand them to `consume`, holding a download slot until it finishes; a 403
   * (an expired or revoked signature) re-reads the file once and retries.
   */
  private async withBody<T>(id: string, consume: (response: Response) => Promise<T>): Promise<T> {
    await this.acquire();
    try {
      let response = await this.deps.fetch(await this.safeUrl(id));
      if (response.status === 403) {
        await response.body?.cancel().catch(() => {});
        this.urls.delete(id);
        response = await this.deps.fetch(await this.safeUrl(id));
      }
      // net.fetch follows redirects, so the scheme rule applies to where the bytes came from too.
      if (!response.ok || !response.body || (response.redirected && !this.allowedUrl(response.url))) {
        await response.body?.cancel().catch(() => {});
        throw new FilesError('failed');
      }
      return await consume(response);
    } finally {
      this.release();
    }
  }

  /** Never a downgrade or a local scheme: plain http only when the API itself is on http. */
  private async safeUrl(id: string): Promise<string> {
    const url = await this.freshUrl(id);
    if (!this.allowedUrl(url)) throw new FilesError('failed');
    return url;
  }

  private allowedUrl(url: string): boolean {
    const baseURL = this.connect().axios.defaults?.baseURL;
    try {
      const protocol = new URL(url).protocol;
      return protocol === 'https:' || (protocol === 'http:' && !!baseURL && new URL(baseURL).protocol === 'http:');
    } catch {
      return false;
    }
  }

  private async saveTo(id: string, path: string, flags: 'w' | 'wx' = 'w'): Promise<void> {
    await this.withBody(id, async response => {
      try {
        await pipeline(
          Readable.fromWeb(response.body as WebReadableStream<Uint8Array>),
          createWriteStream(path, { flags })
        );
      } catch (error) {
        // A half-written file is worse than none; 'wx' failing means the path was never ours to remove.
        if (!(error instanceof Error && 'code' in error && error.code === 'EEXIST')) await rm(path, { force: true });
        throw error;
      }
    });
    await (this.deps.markDownloaded ?? markDownloaded)(path);
  }

  private async loadPreview(id: string): Promise<AccountFilePreview> {
    const file = await this.read(id);
    const mime = normalizeMime(file.mime_type);
    const kind = mimeKind(mime);
    if (kind === 'image' || kind === 'audio' || kind === 'video') {
      if (!isSupportedMediaType(mime)) return { kind: 'none' };
      await this.clearing;
      const stored = await this.withBody(id, response =>
        this.deps.media.saveStream(
          FILES_BUCKET,
          Readable.fromWeb(response.body as WebReadableStream<Uint8Array>),
          mime,
          MAX_MEDIA_BYTES
        )
      );
      return { kind: 'media', url: stored.url, mimeType: stored.mimeType };
    }
    if (kind === 'text' || mime === 'application/json') {
      const { bytes, truncated } = await this.withBody(id, response => readCapped(response, TEXT_BYTE_CAP));
      return { kind: 'text', text: bytes.toString('utf8'), truncated };
    }
    return { kind: 'none' };
  }

  private async acquire() {
    if (this.active < MAX_CONCURRENT_DOWNLOADS) {
      this.active++;
      return;
    }
    await new Promise<void>(resolve => this.waiting.push(resolve));
  }

  private release() {
    const next = this.waiting.shift();
    if (next) next();
    else this.active--;
  }
}

async function readCapped(response: Response, cap: number): Promise<{ bytes: Buffer; truncated: boolean }> {
  const reader = (response.body as ReadableStream<Uint8Array>).getReader();
  const chunks: Buffer[] = [];
  let length = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return { bytes: Buffer.concat(chunks), truncated: false };
    chunks.push(Buffer.from(value));
    length += value.byteLength;
    if (length > cap) {
      await reader.cancel().catch(() => {});
      return { bytes: Buffer.concat(chunks).subarray(0, cap), truncated: true };
    }
  }
}

/** `name`, or `name (2)` and so on, whichever is free in `folder` and not already taken by this batch. */
async function uniquePath(folder: string, name: string, taken: Set<string>): Promise<string> {
  const extension = extname(name);
  const stem = name.slice(0, name.length - extension.length);
  for (let n = 1; n < 1000; n++) {
    const candidate = join(folder, n === 1 ? name : `${stem} (${n})${extension}`);
    // Case-folded, since the default macOS and Windows volumes treat Report.pdf and report.pdf as one file.
    const key = candidate.toLowerCase();
    if (taken.has(key)) continue;
    // Claimed before the await, so a concurrent worker in the same batch skips it.
    taken.add(key);
    try {
      await access(candidate);
    } catch {
      return candidate;
    }
  }
  throw new FilesError('failed');
}
