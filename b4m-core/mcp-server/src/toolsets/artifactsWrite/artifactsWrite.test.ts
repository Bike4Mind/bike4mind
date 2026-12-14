import { describe, expect, it } from 'vitest';
import { connectClient, json, makeCtx, mockTransport, resultText } from '../../testUtils';

const ID = '64b7f0c2a1b2c3d4e5f60718';
const artifact = { id: ID, type: 'html', title: 'T', description: null, version: 2, status: 'draft', session_id: ID };
const call = async (transport: ReturnType<typeof mockTransport>, name: string, args: Record<string, unknown>) =>
  (await connectClient(makeCtx({ transport }))).callTool({ name, arguments: args });

describe('artifacts_write toolset', () => {
  it('lists its tools only with notebooks:write', async () => {
    const names = async (scopes: string[]) =>
      (await (await connectClient(makeCtx({ scopes }))).listTools()).tools.map(t => t.name);
    expect(await names(['notebooks:read'])).not.toContain('create_artifact');
    expect(await names(['notebooks:write'])).toEqual(expect.arrayContaining(['create_artifact', 'update_artifact']));
  });

  it('create_artifact renames notebook_id to session_id', async () => {
    const transport = mockTransport(async () => json(201, artifact));
    const res = await call(transport, 'create_artifact', { type: 'html', title: 'T', content: '<p>', notebook_id: ID });
    expect(transport.call).toHaveBeenCalledWith('createArtifact', {
      body: { type: 'html', title: 'T', content: '<p>', session_id: ID },
    });
    expect(res.structuredContent).toMatchObject({ result: { id: ID, untrusted_title: 'T', notebook_id: ID } });
  });

  it('update_artifact refuses an empty patch before any call and maps 404', async () => {
    const transport = mockTransport();
    expect((await call(transport, 'update_artifact', { artifact_id: ID })).isError).toBe(true);
    expect(transport.call).not.toHaveBeenCalled();
    const missing = await call(
      mockTransport(async () => json(404, {})),
      'update_artifact',
      { artifact_id: ID, title: 'x' }
    );
    expect(resultText(missing)).toMatch(/list_artifacts/);
  });
});
