import { describe, expect, it } from 'vitest';
import { connectClient, json, makeCtx, mockTransport, resultText } from '../../testUtils';

const ID = '64b7f0c2a1b2c3d4e5f60718';
const call = async (transport: ReturnType<typeof mockTransport>, name: string, args: Record<string, unknown>) =>
  (await connectClient(makeCtx({ transport }))).callTool({ name, arguments: args });

describe('notebook_admin toolset', () => {
  it('create_notebook sends the session names and returns the new id', async () => {
    const transport = mockTransport(async () => json(200, { id: ID, name: 'Plans' }));
    const res = await call(transport, 'create_notebook', { name: 'Plans', project_id: ID });
    expect(transport.call).toHaveBeenCalledWith('createSession', { body: { name: 'Plans', projectId: ID } });
    expect(res.structuredContent).toMatchObject({ result: { id: ID, untrusted_name: 'Plans' } });
  });

  it('rename_notebook and clone_notebook call their routes and map 404', async () => {
    const transport = mockTransport(async () => json(200, { id: ID, name: 'New' }));
    await call(transport, 'rename_notebook', { notebook_id: ID, name: 'New' });
    expect(transport.call).toHaveBeenCalledWith('updateSession', { params: { id: ID }, body: { name: 'New' } });
    await call(transport, 'clone_notebook', { notebook_id: ID });
    expect(transport.call).toHaveBeenCalledWith('cloneSession', { params: { id: ID } });
    const missing = await call(
      mockTransport(async () => json(404, {})),
      'clone_notebook',
      { notebook_id: ID }
    );
    expect(resultText(missing)).toMatch(/search_notebooks/);
  });

  it('reports the clone rate limit', async () => {
    const res = await call(
      mockTransport(async () => json(429, {})),
      'clone_notebook',
      { notebook_id: ID }
    );
    expect(resultText(res)).toMatch(/Rate limited/);
  });
});
