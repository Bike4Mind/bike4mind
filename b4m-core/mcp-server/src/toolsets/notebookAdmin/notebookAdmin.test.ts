import { describe, expect, it } from 'vitest';
import { connectClient, json, makeCtx, mockTransport, resultText } from '../../testUtils';

const ID = '64b7f0c2a1b2c3d4e5f60718';
const call = async (transport: ReturnType<typeof mockTransport>, name: string, args: Record<string, unknown>) =>
  (await connectClient(makeCtx({ transport }))).callTool({ name, arguments: args });

const TOOLS = ['clone_notebook', 'create_notebook', 'rename_notebook'];

describe('notebook_admin toolset', () => {
  it('lists its tools only with notebooks:write', async () => {
    const names = async (scopes: string[]) =>
      (await (await connectClient(makeCtx({ scopes }))).listTools()).tools.map(t => t.name);
    expect(await names(['notebooks:write'])).toEqual(expect.arrayContaining(TOOLS));
    const without = await names(['notebooks:read']);
    expect(without.filter(n => TOOLS.includes(n))).toEqual([]);
  });

  it('create_notebook sends the session names and returns the new id', async () => {
    const transport = mockTransport(async () => json(200, { id: ID, name: 'Plans' }));
    const res = await call(transport, 'create_notebook', { name: 'Plans', project_id: ID });
    expect(transport.call).toHaveBeenCalledWith('createSession', { body: { name: 'Plans', projectId: ID } });
    expect(res.structuredContent).toMatchObject({ result: { id: ID, untrusted_name: 'Plans' } });
  });

  it('rename_notebook and clone_notebook call their routes, return the notebook and map 404', async () => {
    const CLONE = '74b7f0c2a1b2c3d4e5f60719';
    const renamed = mockTransport(async () => json(200, { id: ID, name: 'New' }));
    expect((await call(renamed, 'rename_notebook', { notebook_id: ID, name: 'New' })).structuredContent).toEqual({
      status: 'done',
      result: { id: ID, untrusted_name: 'New' },
    });
    expect(renamed.call).toHaveBeenCalledWith('updateSession', { params: { id: ID }, body: { name: 'New' } });
    const cloned = mockTransport(async () => json(200, { _id: CLONE, name: 'New (copy)' }));
    expect((await call(cloned, 'clone_notebook', { notebook_id: ID })).structuredContent).toEqual({
      status: 'done',
      result: { id: CLONE, untrusted_name: 'New (copy)' },
    });
    expect(cloned.call).toHaveBeenCalledWith('cloneSession', { params: { id: ID } });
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
