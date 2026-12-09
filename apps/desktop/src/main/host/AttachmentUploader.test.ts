import { createHash } from 'node:crypto';
import { mkdtemp, truncate, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { AttachmentUploadProgress, ChatAttachmentInput } from '@shared/chat';
import type { HostBridgeResponse } from '@shared/hostBridge';
import { HOST_ERROR_CODES, MAX_OPEN_ATTACHMENT_UPLOADS, type HostError } from '@shared/hostProtocol';
import { MAX_UPLOAD_BYTES } from '../../host/attachments/AttachmentUploads';
import { IMAGE_INPUT_MAX, TEXT_BYTE_CAP } from '../chat/attachments';
import { AttachmentUploader, type AttachmentBatch } from './AttachmentUploader';

type Upload = {
  name: string;
  mediaType?: string;
  byteSize: number;
  sourceBytes?: number;
  chunks: Buffer[];
  receivedBytes: number;
};

const CHUNK = 4;
// The truncated text head (TEXT_BYTE_CAP + 1) at CHUNK bytes would be ~32k chunk calls, which
// runs near the test timeout; this still splits it across several chunks.
const LARGE_CHUNK = 16 * 1024;

/**
 * A host's attachment/upload* methods kept in memory, checking what a real host checks: chunks
 * in order, the declared size and the hash. `onChunk` runs before each chunk is answered, so a
 * test can cancel or cut the connection mid-upload; its HostError, when it returns one, is the
 * answer. `chunkBytes` is the chunk size the host offers (CHUNK unless set).
 */
function fakeHost(
  options: {
    onChunk?: (index: number) => HostError | void;
    refuse?: HostError;
    refuseCommit?: HostError;
    chunkBytes?: number;
  } = {}
) {
  const uploads = new Map<string, Upload>();
  const committed: Upload[] = [];
  const aborted: string[] = [];
  const calls: string[] = [];
  let next = 0;
  const ok = (result: unknown): HostBridgeResponse => ({ ok: true, result });
  const fail = (error: HostError): HostBridgeResponse => ({ ok: false, error });

  const request = vi.fn(async (method: string, raw: unknown): Promise<HostBridgeResponse> => {
    calls.push(method);
    const params = raw as Record<string, unknown>;
    switch (method) {
      case 'attachment/uploadBegin':
      case 'attachment/uploadBeginTruncated': {
        if (options.refuse) return fail(options.refuse);
        const uploadId = `u${++next}`;
        uploads.set(uploadId, {
          name: params.name as string,
          mediaType: params.mediaType as string | undefined,
          byteSize: params.byteSize as number,
          ...(method === 'attachment/uploadBeginTruncated' ? { sourceBytes: params.sourceBytes as number } : {}),
          chunks: [],
          receivedBytes: 0,
        });
        return ok({ uploadId, chunkBytes: options.chunkBytes ?? CHUNK });
      }
      case 'attachment/uploadChunk': {
        const upload = uploads.get(params.uploadId as string);
        if (!upload) return fail({ code: HOST_ERROR_CODES.attachmentRefused, message: 'gone' });
        const index = params.index as number;
        if (index !== upload.chunks.length) {
          return fail({
            code: HOST_ERROR_CODES.attachmentRefused,
            message: 'out of order',
            data: { reason: 'outOfOrder' },
          });
        }
        const refusal = options.onChunk?.(index);
        if (refusal) return fail(refusal);
        const chunk = Buffer.from(params.data as string, 'base64');
        upload.chunks.push(chunk);
        upload.receivedBytes += chunk.length;
        return ok({ receivedBytes: upload.receivedBytes });
      }
      case 'attachment/uploadCommit': {
        const upload = uploads.get(params.uploadId as string);
        if (!upload) return fail({ code: HOST_ERROR_CODES.attachmentRefused, message: 'gone' });
        uploads.delete(params.uploadId as string);
        // Like the real host, a refused commit has already closed the upload.
        if (options.refuseCommit) return fail(options.refuseCommit);
        const bytes = Buffer.concat(upload.chunks);
        expect(bytes.length).toBe(upload.byteSize);
        expect(createHash('sha256').update(bytes).digest('hex')).toBe(params.sha256);
        committed.push(upload);
        return ok({
          attachment: {
            id: `a${committed.length}`,
            kind: upload.mediaType?.startsWith('image/') ? 'image' : 'text',
            name: upload.name,
            mediaType: upload.mediaType ?? 'text/plain',
            byteSize: bytes.length,
            sourceBytes: upload.sourceBytes ?? bytes.length,
          },
        });
      }
      case 'attachment/uploadAbort':
        aborted.push(params.uploadId as string);
        if (!uploads.delete(params.uploadId as string)) {
          return fail({ code: HOST_ERROR_CODES.attachmentRefused, message: 'No open upload' });
        }
        return ok({});
      default:
        return fail({ code: HOST_ERROR_CODES.methodNotFound, message: method });
    }
  });
  return { request, committed, aborted, calls, open: () => uploads.size };
}

const text = (name: string, body: string): ChatAttachmentInput => ({
  source: 'bytes',
  name,
  mediaType: 'text/plain',
  data: new TextEncoder().encode(body),
});

function batchOf(
  host: ReturnType<typeof fakeHost>,
  inputs: ChatAttachmentInput[],
  overrides: Partial<AttachmentBatch> = {}
): AttachmentBatch & { progress: AttachmentUploadProgress[] } {
  const progress: AttachmentUploadProgress[] = [];
  return {
    owner: 1,
    hostId: 'devbox',
    batchId: 'b1',
    sessionId: 's1',
    inputs,
    request: host.request,
    servesTruncatedUploads: true,
    onProgress: update => progress.push(update),
    progress,
    ...overrides,
  };
}

describe('AttachmentUploader', () => {
  it('sends a file chunk by chunk, reporting progress, and returns what the host attached', async () => {
    const host = fakeHost();
    const batch = batchOf(host, [text('notes.txt', 'hello world')]);

    const result = await new AttachmentUploader(null).upload(batch);

    expect(result.failed).toEqual([]);
    expect(result.rejected).toEqual([]);
    expect(result.attachments).toEqual([expect.objectContaining({ name: 'notes.txt', byteSize: 11 })]);
    expect(host.committed[0].chunks.map(chunk => chunk.toString())).toEqual(['hell', 'o wo', 'rld']);
    expect(batch.progress.map(update => update.files[0].sentBytes)).toEqual([0, 0, 4, 8, 11, 11]);
    expect(batch.progress.at(-1)?.files[0].state).toBe('done');
  });

  it('stops a file cancelled mid-upload, aborts it on the host and returns nothing for it', async () => {
    const uploader = new AttachmentUploader(null);
    const host = fakeHost({
      onChunk: index => {
        if (index === 1) uploader.cancel(1, 'b1', 0);
      },
    });

    const result = await uploader.upload(batchOf(host, [text('big.txt', 'abcdefghijklmnop'), text('next.txt', 'ok')]));

    expect(result).toEqual({
      attachments: [expect.objectContaining({ name: 'next.txt' })],
      rejected: [],
      failed: [],
    });
    expect(host.aborted).toEqual(['u1']);
    expect(host.open()).toBe(0);
  });

  // The window rebuilds a batch's chips from each report, so a cancelled file must not stay queued.
  it('reports a cancelled file as settled, whether it was sending or still waiting', async () => {
    const uploader = new AttachmentUploader(null);
    const host = fakeHost({
      onChunk: index => {
        if (index === 1) {
          uploader.cancel(1, 'b1', 0);
          uploader.cancel(1, 'b1', 2);
        }
      },
    });
    const batch = batchOf(host, [text('a.txt', 'abcdefghijkl'), text('b.txt', 'ok'), text('c.txt', 'later')]);

    const result = await uploader.upload(batch);

    expect(result.attachments).toEqual([expect.objectContaining({ name: 'b.txt' })]);
    const afterCancel = batch.progress.filter(update => update.files[1].state !== 'queued');
    expect(afterCancel.length).toBeGreaterThan(0);
    for (const update of afterCancel) {
      expect(update.files[0].state).toBe('done');
    }
    expect(batch.progress.at(-1)?.files.map(file => file.state)).toEqual(['done', 'done', 'done']);
  });

  it('aborts an upload the host opened with an answer this client cannot read', async () => {
    const host = fakeHost();
    const request: AttachmentBatch['request'] = async (method, params) =>
      method === 'attachment/uploadBegin'
        ? { ok: true, result: { uploadId: 'u9', chunkBytes: 'many' } }
        : host.request(method, params);

    const result = await new AttachmentUploader(null).upload(batchOf(host, [text('a.txt', 'x')], { request }));

    expect(result.failed).toEqual([
      expect.objectContaining({ reason: 'The host sent an answer this version of Desktop cannot read.' }),
    ]);
    await vi.waitFor(() => expect(host.aborted).toEqual(['u9']));
  });

  it("sends no abort after a refused commit, and shows the host's reason on the file", async () => {
    const reason = 'The file changed while it was being sent.';
    const host = fakeHost({
      refuseCommit: { code: HOST_ERROR_CODES.attachmentRefused, message: reason, data: { reason: 'hashMismatch' } },
    });
    const input = text('notes.txt', 'hello world');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    const result = await new AttachmentUploader(null).upload(batchOf(host, [input]));

    expect(result.failed).toEqual([{ name: 'notes.txt', reason, input }]);
    expect(host.calls).not.toContain('attachment/uploadAbort');
    expect(warn).not.toHaveBeenCalled();
    warn.mockRestore();
  });

  // The window connection maps a lost link to capabilityUnavailable (ConnectionManager.request).
  it('settles a file whose host dropped mid-upload as failed, with the input to retry', async () => {
    const host = fakeHost({
      onChunk: index =>
        index === 1
          ? { code: HOST_ERROR_CODES.capabilityUnavailable, message: 'Host connection lost: EPIPE' }
          : undefined,
    });
    const input = text('notes.txt', 'hello world');
    const batch = batchOf(host, [input]);

    const result = await new AttachmentUploader(null).upload(batch);

    expect(result.attachments).toEqual([]);
    expect(result.failed).toEqual([
      { name: 'notes.txt', reason: 'The connection to the host was lost before the file was sent.', input },
    ]);
    expect(batch.progress.at(-1)?.files[0].state).toBe('done');
    expect(host.calls).toContain('attachment/uploadAbort');
  });

  it('sends only the head of pasted text over the largest upload, telling the host its real size', async () => {
    const host = fakeHost({ chunkBytes: LARGE_CHUNK });
    const big = new Uint8Array(MAX_UPLOAD_BYTES + 10).fill(0x61);
    const input: ChatAttachmentInput = { source: 'bytes', name: 'big.log', mediaType: 'text/plain', data: big };

    const result = await new AttachmentUploader(null).upload(batchOf(host, [input]));

    expect(host.calls[0]).toBe('attachment/uploadBeginTruncated');
    expect(host.committed[0]).toMatchObject({ byteSize: TEXT_BYTE_CAP + 1, sourceBytes: big.length });
    expect(host.committed[0].chunks.length).toBeGreaterThan(1);
    expect(result.attachments).toEqual([expect.objectContaining({ sourceBytes: big.length })]);
  });

  it('sends only the head of a picked text file over the largest upload, with its real size', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'uploader-'));
    const path = join(directory, 'huge.log');
    await writeFile(path, 'line\n');
    await truncate(path, MAX_UPLOAD_BYTES + 5);
    const host = fakeHost({ chunkBytes: LARGE_CHUNK });

    await new AttachmentUploader(null).upload(batchOf(host, [{ source: 'path', path }]));

    expect(host.calls[0]).toBe('attachment/uploadBeginTruncated');
    expect(host.committed[0]).toMatchObject({ byteSize: TEXT_BYTE_CAP + 1, sourceBytes: MAX_UPLOAD_BYTES + 5 });
    expect(host.committed[0].chunks.length).toBeGreaterThan(1);
  });

  it('refuses text over the largest upload up front on a host without truncated uploads (1.4)', async () => {
    const host = fakeHost();
    const big = new Uint8Array(MAX_UPLOAD_BYTES + 10).fill(0x61);
    const input: ChatAttachmentInput = { source: 'bytes', name: 'big.log', mediaType: 'text/plain', data: big };

    const result = await new AttachmentUploader(null).upload(
      batchOf(host, [input, text('small.txt', 'hi')], { servesTruncatedUploads: false })
    );

    expect(result.rejected).toEqual([
      { name: 'big.log', reason: expect.stringMatching(/^That file is .*; the limit is .*\.$/) },
    ]);
    expect(result.attachments).toEqual([expect.objectContaining({ name: 'small.txt' })]);
    expect(host.calls).not.toContain('attachment/uploadBeginTruncated');
  });

  it('shrinks an image before it is sent, and sends the shrunk bytes and type', async () => {
    const shrink = vi.fn(() => ({ bytes: Buffer.from('tiny'), mediaType: 'image/jpeg' }));
    const host = fakeHost();
    const image: ChatAttachmentInput = {
      source: 'bytes',
      name: 'shot.png',
      mediaType: 'image/png',
      data: new Uint8Array(64),
    };

    const result = await new AttachmentUploader(shrink).upload(batchOf(host, [image]));

    expect(shrink).toHaveBeenCalledWith(expect.any(Buffer), 'image/png', expect.any(Number));
    expect(host.committed[0]).toMatchObject({ mediaType: 'image/jpeg', byteSize: 4 });
    expect(host.committed[0]).not.toHaveProperty('sourceBytes');
    expect(result.attachments).toEqual([expect.objectContaining({ mediaType: 'image/jpeg', byteSize: 4 })]);
  });

  it('refuses an image too large to shrink without calling the host', async () => {
    const host = fakeHost();
    const image: ChatAttachmentInput = {
      source: 'bytes',
      name: 'huge.png',
      mediaType: 'image/png',
      data: new Uint8Array(IMAGE_INPUT_MAX + 1),
    };

    const result = await new AttachmentUploader(() => null).upload(batchOf(host, [image]));

    expect(result.rejected).toEqual([
      { name: 'huge.png', reason: expect.stringMatching(/^That image is .*; the limit is /) },
    ]);
    expect(host.request).not.toHaveBeenCalled();
  });

  it('reads a picked path from disk and sends it', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'uploader-'));
    const path = join(dir, 'log.txt');
    await writeFile(path, 'line one\nline two\n');
    const host = fakeHost();

    const result = await new AttachmentUploader(null).upload(batchOf(host, [{ source: 'path', path }]));

    expect(result.attachments).toEqual([expect.objectContaining({ name: 'log.txt', byteSize: 18 })]);
    expect(Buffer.concat(host.committed[0].chunks).toString()).toBe('line one\nline two\n');
  });

  it('rejects a refusal about the file itself and lets a passing one be retried', async () => {
    const tooLarge = fakeHost({
      refuse: { code: HOST_ERROR_CODES.attachmentRefused, message: 'Too large', data: { reason: 'tooLarge' } },
    });
    const busy = fakeHost({
      refuse: {
        code: HOST_ERROR_CODES.attachmentRefused,
        message: 'Too many uploads',
        data: { reason: 'tooManyUploads' },
      },
    });
    const uploader = new AttachmentUploader(null);

    const final = await uploader.upload(batchOf(tooLarge, [text('a.txt', 'x')]));
    const passing = await uploader.upload(batchOf(busy, [text('a.txt', 'x')], { batchId: 'b2' }));

    expect(final.rejected).toEqual([{ name: 'a.txt', reason: 'Too large' }]);
    expect(final.failed).toEqual([]);
    expect(passing.failed).toEqual([expect.objectContaining({ name: 'a.txt', reason: 'Too many uploads' })]);
  });

  it('stops everything a closed window was sending', async () => {
    const uploader = new AttachmentUploader(null);
    const host = fakeHost({
      onChunk: () => uploader.cancelOwner(1),
    });

    const result = await uploader.upload(batchOf(host, [text('a.txt', 'abcdefgh'), text('b.txt', 'abcdefgh')]));

    expect(result).toEqual({ attachments: [], rejected: [], failed: [] });
    expect(host.committed).toEqual([]);
  });

  it('holds no more uploads open at once on one host than a connection may', async () => {
    let release!: () => void;
    const gate = new Promise<void>(resolve => (release = resolve));
    const host = fakeHost();
    let peak = 0;
    const request: AttachmentBatch['request'] = async (method, params) => {
      if (method === 'attachment/uploadChunk') {
        peak = Math.max(peak, host.open());
        await gate;
      }
      return host.request(method, params);
    };
    const uploader = new AttachmentUploader(null);
    const batches = Array.from({ length: MAX_OPEN_ATTACHMENT_UPLOADS + 2 }, (_, index) =>
      uploader.upload(batchOf(host, [text(`f${index}.txt`, 'abc')], { batchId: `b${index}`, request }))
    );
    await vi.waitFor(() => expect(host.open()).toBe(MAX_OPEN_ATTACHMENT_UPLOADS));
    release();
    const results = await Promise.all(batches);

    expect(peak).toBe(MAX_OPEN_ATTACHMENT_UPLOADS);
    expect(results.flatMap(result => result.attachments)).toHaveLength(MAX_OPEN_ATTACHMENT_UPLOADS + 2);
  });
});
