import { describe, expect, it } from 'vitest';
import { connectClient, json, makeCtx, mockTransport, resultText } from '../../testUtils';

const ID = '64b7f0c2a1b2c3d4e5f60718';
const file = {
  id: ID,
  file_name: 'notes.pdf',
  mime_type: 'application/pdf',
  file_size: 10,
  moderation_status: 'clean',
  created_at: '2026-01-01T00:00:00.000Z',
};
const call = async (transport: ReturnType<typeof mockTransport>, name: string, args: Record<string, unknown>) =>
  (await connectClient(makeCtx({ transport }))).callTool({ name, arguments: args });

describe('files toolset', () => {
  it('lists upload_file with files:write and the reads with files:read', async () => {
    const names = async (scopes: string[]) =>
      (await (await connectClient(makeCtx({ scopes }))).listTools()).tools.map(t => t.name);
    const write = await names(['files:write']);
    expect(write).toContain('upload_file');
    expect(write).not.toContain('list_files');
    const read = await names(['files:read']);
    expect(read).toEqual(expect.arrayContaining(['get_file', 'list_files']));
    expect(read).not.toContain('upload_file');
  });

  it('list_files passes search and the cursor', async () => {
    const transport = mockTransport(async () => json(200, { data: [file], next_cursor: null }));
    const res = await call(transport, 'list_files', { search: 'notes' });
    expect(transport.call).toHaveBeenCalledWith('listFiles', {
      query: { limit: 20, cursor: undefined, search: 'notes' },
    });
    expect(res.structuredContent).toMatchObject({
      result: { files: [{ id: ID, untrusted_file_name: 'notes.pdf', moderation_status: 'clean' }] },
    });
  });

  it('get_file returns the download URL and maps 404', async () => {
    const transport = mockTransport(async () =>
      json(200, { ...file, download_url: 'https://app.example.com/x', download_url_expires_at: 'soon' })
    );
    const res = await call(transport, 'get_file', { file_id: ID });
    expect(transport.call).toHaveBeenCalledWith('getFile', { params: { id: ID } });
    expect(res.structuredContent).toEqual({
      status: 'done',
      result: {
        id: ID,
        untrusted_file_name: 'notes.pdf',
        mime_type: 'application/pdf',
        file_size: 10,
        moderation_status: 'clean',
        created_at: '2026-01-01T00:00:00.000Z',
        download_url: 'https://app.example.com/x',
        download_url_expires_at: 'soon',
      },
    });
    const missing = await call(
      mockTransport(async () => json(404, {})),
      'get_file',
      { file_id: ID }
    );
    expect(resultText(missing)).toMatch(/list_files/);
  });

  it('upload_file returns the URL, the headers storage requires and a shell-safe curl line', async () => {
    const transport = mockTransport(async () =>
      json(201, { id: ID, upload_url: "https://s3.example.com/k?sig='x", upload_url_expires_at: 'soon' })
    );
    const res = await call(transport, 'upload_file', {
      file_name: "a'b.pdf",
      mime_type: 'application/pdf',
      file_size: 10,
    });
    expect(transport.call).toHaveBeenCalledWith('createFileUpload', {
      body: { file_name: "a'b.pdf", mime_type: 'application/pdf', file_size: 10 },
    });
    const result = (res.structuredContent as { result: { headers: object; curl: string } }).result;
    expect(result.headers).toEqual({ 'Content-Type': 'application/pdf', 'If-None-Match': '*' });
    expect(result.curl).toContain(`--data-binary @'a'\\''b.pdf'`);
    expect(result.curl).toContain(`'https://s3.example.com/k?sig='\\''x'`);
  });

  it('upload_file surfaces a quota refusal', async () => {
    const transport = mockTransport(async () => json(400, { error: 'Storage quota exceeded' }));
    const res = await call(transport, 'upload_file', {
      file_name: 'a.pdf',
      mime_type: 'application/pdf',
      file_size: 10,
    });
    expect(resultText(res)).toMatch(/Storage quota exceeded/);
  });
});
