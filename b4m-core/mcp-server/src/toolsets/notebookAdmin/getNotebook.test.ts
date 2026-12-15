import { describe, expect, it } from 'vitest';
import { connectClient, json, makeCtx, mockTransport, resultText } from '../../testUtils';

const ID = '64b7f0c2a1b2c3d4e5f60718';
const session = {
  id: ID,
  _id: ID,
  name: 'Plans',
  userId: 'u1',
  organizationId: 'o1',
  knowledgeIds: ['f1', 'f2'],
  artifactIds: ['a1'],
  tags: [{ name: 'q3', strength: 1 }],
  lastUsedModel: 'claude-x',
  retentionMode: 'temporary',
  firstCreated: '2026-01-01T00:00:00.000Z',
  lastUpdated: '2026-01-02T00:00:00.000Z',
  updatedAt: '2026-01-03T00:00:00.000Z',
};
const call = async (transport: ReturnType<typeof mockTransport>, args: Record<string, unknown> = { notebook_id: ID }) =>
  (await connectClient(makeCtx({ transport }))).callTool({ name: 'get_notebook', arguments: args });

describe('get_notebook', () => {
  it('reads the session by id and maps its details', async () => {
    const transport = mockTransport(async () => json(200, session));
    const res = await call(transport);
    expect(transport.call).toHaveBeenCalledWith('getSessionById', { params: { id: ID } });
    expect(res.structuredContent).toEqual({
      status: 'done',
      result: {
        id: ID,
        untrusted_name: 'Plans',
        owner_id: 'u1',
        organization_id: 'o1',
        file_ids: ['f1', 'f2'],
        artifact_ids: ['a1'],
        untrusted_tags: ['q3'],
        last_used_model: 'claude-x',
        temporary: true,
        created_at: '2026-01-01T00:00:00.000Z',
        last_activity_at: '2026-01-02T00:00:00.000Z',
        updated_at: '2026-01-03T00:00:00.000Z',
      },
    });
  });

  it('fills absent optional fields with empty values', async () => {
    const res = await call(mockTransport(async () => json(200, { id: ID, name: 'N', userId: 'u1' })));
    expect(res.structuredContent).toMatchObject({
      result: { organization_id: null, file_ids: [], untrusted_tags: [], temporary: false, updated_at: null },
    });
  });

  it('maps 404 to the shared not-found text', async () => {
    const res = await call(mockTransport(async () => json(404, {})));
    expect(res.isError).toBe(true);
    expect(resultText(res)).toMatch(/search_notebooks/);
  });

  it('names the missing scope on a scope refusal', async () => {
    const res = await call(mockTransport(async () => json(403, { required_scopes: ['notebooks:read'] })));
    expect(resultText(res)).toBe('Reading the notebook was refused: the key needs notebooks:read.');
  });

  it('is listed with notebooks:read and hidden without it', async () => {
    const list = async (scopes: string[]) =>
      (await (await connectClient(makeCtx({ scopes }))).listTools()).tools.map(t => t.name);
    expect(await list(['notebooks:read'])).toContain('get_notebook');
    expect(await list(['notebooks:write'])).not.toContain('get_notebook');
  });
});
