import { createHash } from 'node:crypto';
import { open, readFile, stat } from 'node:fs/promises';
import { basename } from 'node:path';
import { ZodError } from 'zod';
import type {
  AttachmentUploadFile,
  AttachmentUploadProgress,
  AttachmentUploadResult,
  ChatAttachmentInput,
} from '@shared/chat';
import type { HostBridgeResponse } from '@shared/hostBridge';
import {
  ATTACHMENT_UPLOAD_CHUNK_BYTES,
  HOST_ERROR_CODES,
  MAX_OPEN_ATTACHMENT_UPLOADS,
  hostErrorData,
  hostMethods,
  type HostError,
  type HostParams,
  type HostResult,
} from '@shared/hostProtocol';
import { MAX_UPLOAD_BYTES } from '../../host/attachments/AttachmentUploads';
import {
  IMAGE_INPUT_MAX,
  IMAGE_MAX_EDGE,
  MAX_ATTACHMENTS_PER_TURN,
  PDF_INPUT_MAX,
  TEXT_BYTE_CAP,
  formatBytes,
  imageMediaTypeForName,
  isImageMediaType,
  looksLikePdf,
  type ShrinkImage,
} from '../chat/attachments';

/** One request over the window's own connection to the host; never rejects (see ConnectionManager.request). */
export type AttachmentHostRequest = (method: string, params: unknown) => Promise<HostBridgeResponse>;

export type AttachmentBatch = {
  /** The window that asked; batch ids and the open-upload budget are per window and host. */
  owner: number;
  hostId: string;
  batchId: string;
  sessionId: string;
  inputs: readonly ChatAttachmentInput[];
  request: AttachmentHostRequest;
  /**
   * Whether the host serves attachment/uploadBeginTruncated (protocol 1.5). Without it a text
   * file over the largest upload is refused here, since the host could not know its real size.
   */
  servesTruncatedUploads: boolean;
  onProgress(progress: AttachmentUploadProgress): void;
};

/** A file ready to send: its label for the host and a way to read it a slice at a time. */
type Payload = {
  name: string;
  mediaType?: string;
  byteSize: number;
  /** Set when only the head of the file is sent: the size of the whole file. */
  sourceBytes?: number;
  read(offset: number, length: number): Promise<Buffer>;
  close(): Promise<void>;
};

type Prepared = { ok: true; payload: Payload } | { ok: false; reason: string };

type FileOutcome =
  | { kind: 'attached'; attachment: AttachmentUploadResult['attachments'][number] }
  | { kind: 'rejected'; reason: string }
  | { kind: 'failed'; reason: string }
  | { kind: 'cancelled' };

type UploadMethod = 'attachment/uploadBegin' | 'attachment/uploadChunk' | 'attachment/uploadCommit';

/** The attachmentRefused reasons that judge the file itself, so trying it again cannot help. */
const FINAL_REFUSALS: ReadonlySet<string> = new Set(['tooLarge', 'draftDiscarded', 'notReadable']);

/** Enough to see the `%PDF-` signature looksLikePdf checks. */
const PDF_SIGNATURE_BYTES = 8;

class Cancelled extends Error {}

class HostCallFailed extends Error {
  constructor(readonly error: HostError) {
    super(error.message);
  }
}

/**
 * The one way Desktop sends attachment bytes to a host, the local one included (it is a host
 * like any other; see registerHostConnections). It reads a picked, dropped or pasted file here,
 * shrinks an image the way the local store always has, and sends it with the attachment/upload*
 * methods over the asking window's connection, chunk by chunk, each chunk awaited before the
 * next so one upload never crowds out a session's live events. The host classifies and caps the
 * file on commit; nothing here decides what it may hold beyond not sending more than it takes.
 *
 * Files of a batch go one after another, in order. A file can be cancelled on its own (see
 * cancel); one that fails for a passing reason comes back in `failed` with the input to retry.
 */
const UNREADABLE_ANSWER = 'The host sent an answer this version of Desktop cannot read.';

const uploadIdOf = (result: unknown): string | null =>
  typeof result === 'object' && result !== null && 'uploadId' in result && typeof result.uploadId === 'string'
    ? result.uploadId
    : null;

/** Frees the host's upload; a failure only means the host's idle timeout will, so it is logged, not raised. */
function abort(batch: AttachmentBatch, uploadId: string): void {
  void batch.request('attachment/uploadAbort', { uploadId }).then(
    response => {
      if (!response.ok) console.warn(`Could not abort upload ${uploadId}: ${response.error.message}`);
    },
    (error: unknown) => console.warn(`Could not abort upload ${uploadId}`, error)
  );
}

export class AttachmentUploader {
  private readonly cancels = new Map<string, Map<number, AbortController>>();
  private readonly slots = new Map<string, Semaphore>();

  constructor(private readonly shrink: ShrinkImage | null) {}

  async upload(batch: AttachmentBatch): Promise<AttachmentUploadResult> {
    const key = batchKey(batch.owner, batch.batchId);
    if (this.cancels.has(key)) throw new Error(`Batch ${batch.batchId} is already uploading`);
    const accepted = batch.inputs.slice(0, MAX_ATTACHMENTS_PER_TURN);
    const controllers = new Map(accepted.map((_, index) => [index, new AbortController()]));
    this.cancels.set(key, controllers);

    const result: AttachmentUploadResult = { attachments: [], rejected: [], failed: [] };
    const files: AttachmentUploadFile[] = accepted.map(input => ({
      name: displayName(input),
      totalBytes: input.source === 'bytes' ? input.data.byteLength : 0,
      sentBytes: 0,
      state: 'queued',
    }));
    const report = () => batch.onProgress({ batchId: batch.batchId, files: files.map(file => ({ ...file })) });
    report();

    try {
      for (const [index, input] of accepted.entries()) {
        // A settled file is reported `done` whatever became of it, cancelled included: the window
        // rebuilds its chips from each report, so one left `queued` would come back.
        const settle = () => {
          files[index] = { ...files[index], state: 'done' };
          report();
        };
        const signal = controllers.get(index)?.signal;
        if (!signal || signal.aborted) {
          settle();
          continue;
        }
        const outcome = await this.uploadOne(batch, input, signal, (sentBytes, totalBytes) => {
          files[index] = { ...files[index], sentBytes, totalBytes, state: 'uploading' };
          report();
        });
        settle();
        const name = files[index].name;
        if (outcome.kind === 'attached') result.attachments.push(outcome.attachment);
        else if (outcome.kind === 'rejected') result.rejected.push({ name, reason: outcome.reason });
        else if (outcome.kind === 'failed') result.failed.push({ name, reason: outcome.reason, input });
      }
    } finally {
      this.cancels.delete(key);
    }

    if (batch.inputs.length > MAX_ATTACHMENTS_PER_TURN) {
      result.rejected.push({
        name: `${batch.inputs.length - MAX_ATTACHMENTS_PER_TURN} more file(s)`,
        reason: `Only ${MAX_ATTACHMENTS_PER_TURN} attachments fit in one message.`,
      });
    }
    return result;
  }

  /** Stops one file of a batch (`fileIndex`), or every file of it not yet sent; a no-op once it settled. */
  cancel(owner: number, batchId: string, fileIndex?: number): void {
    const controllers = this.cancels.get(batchKey(owner, batchId));
    if (!controllers) return;
    for (const [index, controller] of controllers) {
      if (fileIndex === undefined || fileIndex === index) controller.abort();
    }
  }

  /** The window is gone: everything it was sending stops. */
  cancelOwner(owner: number): void {
    for (const [key, controllers] of this.cancels) {
      if (!key.startsWith(`${owner}:`)) continue;
      for (const controller of controllers.values()) controller.abort();
    }
  }

  private async uploadOne(
    batch: AttachmentBatch,
    input: ChatAttachmentInput,
    signal: AbortSignal,
    progress: (sentBytes: number, totalBytes: number) => void
  ): Promise<FileOutcome> {
    let prepared: Prepared;
    try {
      prepared = await this.prepare(input);
    } catch {
      return { kind: 'rejected', reason: 'That file could not be read.' };
    }
    if (!prepared.ok) return { kind: 'rejected', reason: prepared.reason };
    const { payload } = prepared;
    if (payload.sourceBytes !== undefined && !batch.servesTruncatedUploads) {
      await payload.close();
      return { kind: 'rejected', reason: tooBig('file', payload.sourceBytes, MAX_UPLOAD_BYTES) };
    }
    const slots = this.slotsFor(batch.owner, batch.hostId);
    try {
      await slots.acquire(signal);
    } catch {
      await payload.close();
      return { kind: 'cancelled' };
    }
    try {
      progress(0, payload.byteSize);
      return await this.send(batch, payload, signal, progress);
    } finally {
      slots.release();
      await payload.close();
    }
  }

  private async send(
    batch: AttachmentBatch,
    payload: Payload,
    signal: AbortSignal,
    progress: (sentBytes: number, totalBytes: number) => void
  ): Promise<FileOutcome> {
    const call = async <M extends UploadMethod>(method: M, params: HostParams<M>): Promise<HostResult<M>> => {
      const response = await batch.request(method, params);
      if (!response.ok) throw new HostCallFailed(response.error);
      // The bridge hands results on unchecked; this is the one reader of these, so it checks them.
      return hostMethods[method].result.parse(response.result) as HostResult<M>;
    };
    // The upload the host holds open for this file, which a failure must abort; null once nothing is.
    let openUploadId: string | null = null;
    try {
      if (signal.aborted) throw new Cancelled();
      const begin = {
        sessionId: batch.sessionId,
        name: payload.name,
        ...(payload.mediaType ? { mediaType: payload.mediaType } : {}),
        byteSize: payload.byteSize,
      };
      const opened =
        payload.sourceBytes === undefined
          ? await batch.request('attachment/uploadBegin', begin)
          : await batch.request('attachment/uploadBeginTruncated', { ...begin, sourceBytes: payload.sourceBytes });
      if (!opened.ok) throw new HostCallFailed(opened.error);
      // Taken before the result is checked, so an answer this client cannot read still frees the
      // host's upload slot instead of holding it until the host's idle timeout.
      openUploadId = uploadIdOf(opened.result);
      const begun = hostMethods['attachment/uploadBegin'].result.parse(opened.result);
      const { uploadId } = begun;
      openUploadId = uploadId;
      const chunkBytes = Math.min(begun.chunkBytes, ATTACHMENT_UPLOAD_CHUNK_BYTES);
      const hash = createHash('sha256');
      let offset = 0;
      for (let index = 0; offset < payload.byteSize; index++) {
        if (signal.aborted) throw new Cancelled();
        const chunk = await payload.read(offset, Math.min(chunkBytes, payload.byteSize - offset));
        if (chunk.length === 0) throw new Error('The file got shorter while it was being sent.');
        hash.update(chunk);
        await call('attachment/uploadChunk', { uploadId, index, data: chunk.toString('base64') });
        offset += chunk.length;
        progress(offset, payload.byteSize);
      }
      if (signal.aborted) throw new Cancelled();
      // The commit closes the upload on the host whatever it answers, a refusal included.
      openUploadId = null;
      const committed = await call('attachment/uploadCommit', { uploadId, sha256: hash.digest('hex') });
      return 'attachment' in committed
        ? { kind: 'attached', attachment: committed.attachment }
        : { kind: 'rejected', reason: committed.rejected.reason };
    } catch (error) {
      if (openUploadId !== null) abort(batch, openUploadId);
      if (error instanceof Cancelled) return { kind: 'cancelled' };
      if (error instanceof HostCallFailed) return outcomeOf(error.error);
      if (error instanceof ZodError) return { kind: 'failed', reason: UNREADABLE_ANSWER };
      return { kind: 'failed', reason: error instanceof Error ? error.message : String(error) };
    }
  }

  /**
   * Reads what the host will be sent. An image is read whole and shrunk here, since the host has
   * no decoder; anything else is read a chunk at a time as it goes. A file over the largest input
   * the host takes keeps only its head when it would be text, which is all of it the host would
   * keep anyway (see TEXT_BYTE_CAP), so a big log still attaches as a truncated file.
   */
  private async prepare(input: ChatAttachmentInput): Promise<Prepared> {
    if (input.source === 'bytes') {
      const bytes = Buffer.from(input.data.buffer, input.data.byteOffset, input.data.byteLength);
      return this.prepareBytes(input.name, input.mediaType, bytes);
    }
    const info = await stat(input.path);
    if (info.isDirectory())
      return { ok: false, reason: 'That is a folder. Attach a file, or share the folder with the assistant.' };
    if (!info.isFile()) return { ok: false, reason: 'That is not a file.' };
    const name = basename(input.path);
    if (imageMediaTypeForName(name)) {
      if (info.size > IMAGE_INPUT_MAX) return { ok: false, reason: tooBig('image', info.size, IMAGE_INPUT_MAX) };
      return this.prepareBytes(name, undefined, await readFile(input.path));
    }
    const handle = await open(input.path, 'r');
    let isPdf: boolean;
    try {
      const head = Buffer.alloc(Math.min(info.size, PDF_SIGNATURE_BYTES));
      const { bytesRead } = await handle.read(head, 0, head.length, 0);
      isPdf = looksLikePdf(name, undefined, head.subarray(0, bytesRead));
    } catch (error) {
      await handle.close();
      throw error;
    }
    if (isPdf && info.size > PDF_INPUT_MAX) {
      await handle.close();
      return { ok: false, reason: tooBig('PDF', info.size, PDF_INPUT_MAX) };
    }
    const truncated = info.size > MAX_UPLOAD_BYTES;
    return {
      ok: true,
      payload: {
        name,
        byteSize: truncated ? TEXT_BYTE_CAP + 1 : info.size,
        ...(truncated ? { sourceBytes: info.size } : {}),
        read: async (offset, length) => {
          const buffer = Buffer.alloc(length);
          const { bytesRead } = await handle.read(buffer, 0, length, offset);
          return buffer.subarray(0, bytesRead);
        },
        close: () => handle.close().catch(() => undefined),
      },
    };
  }

  private prepareBytes(name: string, declaredType: string | undefined, bytes: Buffer): Prepared {
    const imageType = declaredType && isImageMediaType(declaredType) ? declaredType : imageMediaTypeForName(name);
    let mediaType = imageType ?? declaredType;
    let body = bytes;
    let sourceBytes: number | undefined;
    if (imageType) {
      if (bytes.length > IMAGE_INPUT_MAX) return { ok: false, reason: tooBig('image', bytes.length, IMAGE_INPUT_MAX) };
      const shrunk = this.shrink?.(bytes, imageType, IMAGE_MAX_EDGE) ?? null;
      if (shrunk) {
        body = shrunk.bytes;
        mediaType = shrunk.mediaType;
      }
    } else if (looksLikePdf(name, declaredType, bytes) && bytes.length > PDF_INPUT_MAX) {
      return { ok: false, reason: tooBig('PDF', bytes.length, PDF_INPUT_MAX) };
    } else if (bytes.length > MAX_UPLOAD_BYTES) {
      body = bytes.subarray(0, TEXT_BYTE_CAP + 1);
      sourceBytes = bytes.length;
    }
    return {
      ok: true,
      payload: {
        name,
        ...(mediaType ? { mediaType } : {}),
        byteSize: body.length,
        ...(sourceBytes === undefined ? {} : { sourceBytes }),
        read: async (offset, length) => body.subarray(offset, offset + length),
        close: async () => undefined,
      },
    };
  }

  private slotsFor(owner: number, hostId: string): Semaphore {
    const key = `${owner}:${hostId}`;
    let slots = this.slots.get(key);
    if (!slots) {
      slots = new Semaphore(MAX_OPEN_ATTACHMENT_UPLOADS, () => this.slots.delete(key));
      this.slots.set(key, slots);
    }
    return slots;
  }
}

function batchKey(owner: number, batchId: string): string {
  return `${owner}:${batchId}`;
}

function displayName(input: ChatAttachmentInput): string {
  return input.source === 'path' ? basename(input.path) : input.name;
}

function tooBig(noun: string, size: number, limit: number): string {
  return `That ${noun} is ${formatBytes(size)}; the limit is ${formatBytes(limit)}.`;
}

/** A host's refusal of the file itself is final; anything else (a dropped connection, a busy host) may pass. */
function outcomeOf(error: HostError): FileOutcome {
  if (error.code === HOST_ERROR_CODES.attachmentRefused) {
    const data = hostErrorData.attachmentRefused.safeParse(error.data);
    if (data.success && FINAL_REFUSALS.has(data.data.reason)) return { kind: 'rejected', reason: error.message };
    return { kind: 'failed', reason: error.message };
  }
  if (error.code === HOST_ERROR_CODES.capabilityUnavailable) {
    return { kind: 'failed', reason: 'The connection to the host was lost before the file was sent.' };
  }
  return { kind: 'failed', reason: error.message };
}

/**
 * Upload slots per window and host, so this window never opens more uploads than the host lets
 * one connection hold. `onIdle` runs when the last holder leaves and nobody waits.
 */
class Semaphore {
  private held = 0;
  private readonly waiting: Array<{ grant(): void; signal: AbortSignal; onAbort(): void }> = [];

  constructor(
    private readonly size: number,
    private readonly onIdle: () => void
  ) {}

  acquire(signal: AbortSignal): Promise<void> {
    if (signal.aborted) return Promise.reject(new Cancelled());
    if (this.held < this.size) {
      this.held += 1;
      return Promise.resolve();
    }
    return new Promise((resolve, reject) => {
      const waiter = {
        signal,
        grant: () => {
          signal.removeEventListener('abort', waiter.onAbort);
          this.held += 1;
          resolve();
        },
        onAbort: () => {
          const at = this.waiting.indexOf(waiter);
          if (at >= 0) this.waiting.splice(at, 1);
          reject(new Cancelled());
        },
      };
      signal.addEventListener('abort', waiter.onAbort, { once: true });
      this.waiting.push(waiter);
    });
  }

  release(): void {
    this.held -= 1;
    const next = this.waiting.shift();
    if (next) next.grant();
    else if (this.held === 0) this.onIdle();
  }
}
