import { describe, expect, it } from 'vitest';
import { selectTools } from '../../register';
import { connectClient, json, makeCtx, mockTransport, resultText } from '../../testUtils';

const ID = '64b7f0c2a1b2c3d4e5f60718';
const CONFIRMATION = '0b7c2f6e-3a1d-4f5e-9c8b-7a6d5e4f3a2b';
const call = async (transport: ReturnType<typeof mockTransport>) =>
  (await connectClient(makeCtx({ transport }))).callTool({ name: 'delete_notebook', arguments: { notebook_id: ID } });

describe('delete_notebook', () => {
  it('returns the owner confirmation the route asks for, and nothing more', async () => {
    const transport = mockTransport(async () =>
      json(202, {
        status: 'needs_confirmation',
        confirmation_id: CONFIRMATION,
        confirm_url: 'https://app.example.com/confirm/agent-action/x',
        expires_at: '2026-12-14T08:00:00.000Z',
      })
    );
    const res = await call(transport);
    expect(transport.call).toHaveBeenCalledWith('deleteSession', { params: { id: ID } });
    expect(res.structuredContent).toEqual({
      status: 'needs_confirmation',
      job: `confirmation:${CONFIRMATION}`,
      confirm_url: 'https://app.example.com/confirm/agent-action/x',
    });
  });

  it('reports a direct delete (a key without an exposure ceiling)', async () => {
    const res = await call(mockTransport(async () => json(200, { newLastNotebookId: null })));
    expect(res.structuredContent).toEqual({ status: 'done', result: { notebook_id: ID, deleted: true } });
  });

  it('maps 404, 409 and a missing scope', async () => {
    expect(resultText(await call(mockTransport(async () => json(404, {}))))).toMatch(/search_notebooks/);
    expect(resultText(await call(mockTransport(async () => json(409, {}))))).toMatch(/nothing was deleted/);
    const refused = await call(mockTransport(async () => json(403, { required_scopes: ['notebooks:write'] })));
    expect(resultText(refused)).toMatch(/needs notebooks:write/);
  });

  it('is listed only with notebooks:write in notebook_admin', () => {
    const names = (scopes: string[]) => selectTools({ toolsets: new Set(['notebook_admin']), scopes }).map(t => t.name);
    expect(names(['notebooks:write'])).toContain('delete_notebook');
    expect(names(['notebooks:read'])).not.toContain('delete_notebook');
    expect(selectTools({ toolsets: new Set(['notebooks']), scopes: 'all' }).map(t => t.name)).not.toContain(
      'delete_notebook'
    );
  });
});
