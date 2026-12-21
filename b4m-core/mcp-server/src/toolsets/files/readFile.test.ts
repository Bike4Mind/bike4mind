import { describe, expect, it } from 'vitest';
import { connectClient, json, makeCtx, mockBlobs, mockTransport, resultText } from '../../testUtils';
import { BlobHostError } from '../../transport/blobs';
import { isTextMime, READ_FILE_MAX_BYTES } from './readFile';

const ID = '64b7f0c2a1b2c3d4e5f60718';
const URL_ = 'https://storage.example.com/files/notes.md?sig=1';
const file = (over: Record<string, unknown> = {}) => ({
  id: ID,
  file_name: 'notes.md',
  mime_type: 'text/markdown',
  file_size: 11,
  moderation_status: 'clean',
  created_at: '2026-01-01T00:00:00.000Z',
  download_url: URL_,
  download_url_expires_at: 'soon',
  ...over,
});
const call = async (
  transport: ReturnType<typeof mockTransport>,
  blobs: ReturnType<typeof mockBlobs> = mockBlobs({ [URL_]: 'hello world' })
) => (await connectClient(makeCtx({ transport, blobs }))).callTool({ name: 'read_file', arguments: { file_id: ID } });

describe('read_file', () => {
  it('reads the file metadata, fetches the bytes with a capped Range and returns the text', async () => {
    const transport = mockTransport(async () => json(200, file()));
    const blobs = mockBlobs({ [URL_]: 'hello world' });
    const res = await call(transport, blobs);
    expect(transport.call).toHaveBeenCalledWith('getFile', { params: { id: ID } });
    expect(blobs.get).toHaveBeenCalledWith(URL_, undefined, { Range: `bytes=0-${READ_FILE_MAX_BYTES - 1}` });
    expect(res.structuredContent).toEqual({
      status: 'done',
      result: {
        id: ID,
        untrusted_file_name: 'notes.md',
        mime_type: 'text/markdown',
        file_size: 11,
        untrusted_text: 'hello world',
        bytes_read: 11,
        truncated: false,
      },
    });
  });

  it('refuses a non-text type without fetching', async () => {
    const blobs = mockBlobs();
    const res = await call(
      mockTransport(async () => json(200, file({ mime_type: 'application/pdf' }))),
      blobs
    );
    expect(res.isError).toBe(true);
    expect(resultText(res)).toMatch(/text files only.*application\/pdf/);
    expect(blobs.get).not.toHaveBeenCalled();
  });

  it('refuses a file that has not passed scanning', async () => {
    const blobs = mockBlobs();
    const res = await call(
      mockTransport(async () => json(200, file({ moderation_status: 'scanning', download_url: null }))),
      blobs
    );
    expect(resultText(res)).toMatch(/not passed scanning/);
    expect(blobs.get).not.toHaveBeenCalled();
  });

  it('cuts an oversize body to the cap and marks it truncated', async () => {
    const big = 'a'.repeat(READ_FILE_MAX_BYTES + 10);
    const res = await call(
      mockTransport(async () => json(200, file({ file_size: big.length }))),
      mockBlobs({ [URL_]: big })
    );
    expect(res.structuredContent).toMatchObject({
      result: { bytes_read: READ_FILE_MAX_BYTES, truncated: true, file_size: big.length },
    });
    const text = (res.structuredContent as { result: { untrusted_text: string } }).result.untrusted_text;
    expect(text.length).toBe(READ_FILE_MAX_BYTES);
  });

  it('takes the length from a 206 Content-Range when file_size is stale', async () => {
    const blobs = mockBlobs();
    blobs.get.mockResolvedValue({
      status: 206,
      headers: { 'content-range': `bytes 0-${READ_FILE_MAX_BYTES - 1}/${READ_FILE_MAX_BYTES + 500}` },
      bytes: new TextEncoder().encode('a'.repeat(READ_FILE_MAX_BYTES)),
    });
    const res = await call(
      mockTransport(async () => json(200, file({ file_size: 0 }))),
      blobs
    );
    expect(res.structuredContent).toMatchObject({ result: { bytes_read: READ_FILE_MAX_BYTES, truncated: true } });
  });

  it('drops a multi-byte character split by the cut', async () => {
    const body = 'a'.repeat(READ_FILE_MAX_BYTES - 1) + '\u00e9';
    const res = await call(
      mockTransport(async () => json(200, file({ file_size: READ_FILE_MAX_BYTES + 1 }))),
      mockBlobs({ [URL_]: body })
    );
    const text = (res.structuredContent as { result: { untrusted_text: string } }).result.untrusted_text;
    expect(text).toBe('a'.repeat(READ_FILE_MAX_BYTES - 1));
  });

  it('refuses binary content behind a text type', async () => {
    const res = await call(
      mockTransport(async () => json(200, file())),
      mockBlobs({ [URL_]: new Uint8Array([104, 0, 105]) })
    );
    expect(resultText(res)).toMatch(/binary/);
  });

  it('maps 404 to the files not-found text', async () => {
    const res = await call(mockTransport(async () => json(404, {})));
    expect(resultText(res)).toMatch(/list_files/);
  });

  it('reports a storage error status and a refused transfer', async () => {
    const missing = await call(
      mockTransport(async () => json(200, file())),
      mockBlobs()
    );
    expect(resultText(missing)).toBe('Downloading the file failed with HTTP 404.');

    const blobs = mockBlobs();
    blobs.get.mockRejectedValueOnce(new BlobHostError('Refused a transfer to x: not this deployment or its storage.'));
    const refused = await call(
      mockTransport(async () => json(200, file())),
      blobs
    );
    expect(resultText(refused)).toMatch(/^Downloading the file failed: Refused a transfer/);
  });

  it('is listed with files:read and hidden without it', async () => {
    const list = async (scopes: string[]) =>
      (await (await connectClient(makeCtx({ scopes }))).listTools()).tools.map(t => t.name);
    expect(await list(['files:read'])).toContain('read_file');
    expect(await list(['files:write'])).not.toContain('read_file');
  });
});

describe('isTextMime', () => {
  it.each(['text/plain', 'text/csv; charset=utf-8', 'application/json', 'application/ld+json', 'application/x-yaml'])(
    'accepts %s',
    mime => expect(isTextMime(mime)).toBe(true)
  );
  it.each(['application/pdf', 'image/png', 'application/octet-stream', 'application/zip', ''])('refuses %s', mime =>
    expect(isTextMime(mime)).toBe(false)
  );
});
