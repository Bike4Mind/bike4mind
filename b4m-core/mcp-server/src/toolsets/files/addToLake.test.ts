import { describe, expect, it } from 'vitest';
import { connectClient, json, makeCtx, mockBlobs, mockTransport, resultText } from '../../testUtils';
import type { ToolContext } from '../../context';
import type { OperationName } from '../../transport/operations';
import type { TransportResponse } from '../../transport/types';

const LAKE = '65a0000000000000000000aa';
const FILE = '65a0000000000000000000bb';
const file = (ingestion_status: string) => ({
  lake_id: LAKE,
  file_id: FILE,
  file_name: 'notes.md',
  ingestion_status,
  chunk_count: 3,
  vectorized_chunk_count: 3,
});
const routed = (routes: Partial<Record<OperationName, () => TransportResponse>>) =>
  mockTransport(async op => routes[op]?.() ?? json(500, {}));
const call = async (args: Record<string, unknown>, over: Partial<ToolContext>) =>
  (await connectClient(makeCtx(over))).callTool({ name: 'add_to_lake', arguments: args });

describe('add_to_lake', () => {
  it('adds an uploaded file and settles inline once ingest is ready', async () => {
    const transport = routed({
      addDataLakeFile: () => json(200, { lake_id: LAKE, file_count: 1 }),
      getDataLakeFile: () => json(200, file('ready')),
    });
    const signal = new AbortController().signal;
    const res = await call({ lake_id: LAKE, file_id: FILE }, { transport, signal });
    expect(transport.call).toHaveBeenCalledWith('addDataLakeFile', { params: { id: LAKE, file_id: FILE }, signal });
    expect(res.structuredContent).toMatchObject({
      status: 'done',
      result: { lake_id: LAKE, file_id: FILE, ingestion_status: 'ready', chunk_count: 3 },
    });
  });

  it('returns a lake_file job while ingest is still running', async () => {
    const transport = routed({
      addDataLakeFile: () => json(200, {}),
      getDataLakeFile: () => json(200, file('indexing')),
    });
    const res = await call({ lake_id: LAKE, file_id: FILE, wait_seconds: 0 }, { transport });
    expect(res.structuredContent).toMatchObject({ status: 'pending', job: `lake_file:${LAKE}.${FILE}` });
  });

  it('a shared lake returns needs_confirmation with the ids', async () => {
    const transport = routed({
      addDataLakeFile: () => json(202, { confirmation_id: 'c1', confirm_url: 'https://app/confirm/c1' }),
    });
    const res = await call({ lake_id: LAKE, file_id: FILE }, { transport });
    expect(res.structuredContent).toEqual({
      status: 'needs_confirmation',
      job: 'confirmation:c1',
      confirm_url: 'https://app/confirm/c1',
      result: { lake_id: LAKE, file_id: FILE },
    });
  });

  it('a lake the caller does not own is refused with the server text', async () => {
    const transport = routed({ addDataLakeFile: () => json(403, { error: 'Only its owner can add to this lake' }) });
    const res = await call({ lake_id: LAKE, file_id: FILE }, { transport });
    expect(res.isError).toBe(true);
    expect(resultText(res)).toMatch(/Only its owner/);
  });

  it('uploads inline content with the create-only headers, then adds it', async () => {
    const blobs = mockBlobs();
    const signal = new AbortController().signal;
    const transport = routed({
      createFileUpload: () => json(201, { id: FILE, upload_url: 'https://storage.example.com/k?sig=1' }),
      addDataLakeFile: () => json(200, {}),
      getDataLakeFile: () => json(200, file('ready')),
    });
    const res = await call(
      { lake_id: LAKE, content: '# hi', file_name: 'notes.md', mime_type: 'text/markdown' },
      { transport, blobs, signal }
    );
    expect(transport.call).toHaveBeenCalledWith('createFileUpload', {
      body: { file_name: 'notes.md', mime_type: 'text/markdown', file_size: 4 },
      signal,
    });
    expect(transport.call).toHaveBeenCalledWith('addDataLakeFile', { params: { id: LAKE, file_id: FILE }, signal });
    expect(blobs.puts).toEqual([
      {
        url: 'https://storage.example.com/k?sig=1',
        headers: { 'Content-Type': 'text/markdown', 'If-None-Match': '*' },
        body: new TextEncoder().encode('# hi'),
      },
    ]);
    expect(res.structuredContent).toMatchObject({ status: 'done', result: { file_id: FILE } });
  });

  it('decodes base64 content', async () => {
    const blobs = mockBlobs();
    const transport = routed({
      createFileUpload: () => json(201, { id: FILE, upload_url: 'https://storage.example.com/k' }),
      addDataLakeFile: () => json(200, {}),
      getDataLakeFile: () => json(200, file('ready')),
    });
    await call(
      {
        lake_id: LAKE,
        content: Buffer.from('abc').toString('base64'),
        encoding: 'base64',
        file_name: 'a.txt',
        mime_type: 'text/plain',
      },
      { transport, blobs }
    );
    expect(new TextDecoder().decode(blobs.puts[0].body)).toBe('abc');
  });

  it.each([
    [{ lake_id: LAKE }, /exactly one of file_id or content/],
    [{ lake_id: LAKE, file_id: FILE, content: 'x' }, /exactly one of file_id or content/],
    [{ lake_id: LAKE, content: 'x' }, /file_name and mime_type/],
  ])('refuses %j before any call', async (args, message) => {
    const transport = mockTransport();
    const res = await call(args, { transport });
    expect(resultText(res)).toMatch(message);
    expect(transport.call).not.toHaveBeenCalled();
  });

  it('refuses content without files:write', async () => {
    const transport = mockTransport();
    const res = await call(
      { lake_id: LAKE, content: 'x', file_name: 'a.txt', mime_type: 'text/plain' },
      { transport, scopes: ['datalake:write'] }
    );
    expect(resultText(res)).toMatch(/files:write/);
    expect(transport.call).not.toHaveBeenCalled();
  });

  it('reports a failed PUT with the reserved file id', async () => {
    const blobs = mockBlobs();
    blobs.put.mockResolvedValueOnce({ status: 412 });
    const transport = routed({
      createFileUpload: () => json(201, { id: FILE, upload_url: 'https://storage.example.com/k' }),
    });
    const res = await call(
      { lake_id: LAKE, content: 'x', file_name: 'a.txt', mime_type: 'text/plain' },
      { transport, blobs }
    );
    expect(resultText(res)).toMatch(new RegExp(`${FILE}.*upload_file.*HTTP 412`));
    expect(transport.call).not.toHaveBeenCalledWith('addDataLakeFile', expect.anything());
  });
});
