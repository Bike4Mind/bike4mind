import { describe, expect, it } from 'vitest';
import { connectClient, json, makeCtx, mockTransport, resultText } from '../../testUtils';

const artifact = (over: Record<string, unknown> = {}) => ({
  id: 'art1',
  type: 'mermaid',
  title: 'Flow',
  description: null,
  version: 2,
  version_tag: null,
  status: 'draft',
  tags: [],
  session_id: 'nb1',
  project_id: null,
  visibility: 'private',
  published: false,
  published_url: null,
  created_at: '2026-12-01T00:00:00.000Z',
  updated_at: '2026-12-02T00:00:00.000Z',
  content: null,
  ...over,
});

describe('artifact tools', () => {
  it('list_artifacts lists without q and searches with q and type', async () => {
    const transport = mockTransport(async () => json(200, { data: [artifact()], next_cursor: null }));
    const client = await connectClient(makeCtx({ transport }));
    const listed = await client.callTool({ name: 'list_artifacts', arguments: {} });
    await client.callTool({ name: 'list_artifacts', arguments: { q: 'flow', type: 'mermaid' } });
    expect(transport.call.mock.calls).toEqual([
      ['listArtifacts', { query: { limit: 20, cursor: undefined } }],
      ['searchArtifacts', { query: { q: 'flow', type: 'mermaid', limit: 20, cursor: undefined } }],
    ]);
    expect((listed.structuredContent as { result: { artifacts: unknown[] } }).result.artifacts).toEqual([
      {
        id: 'art1',
        type: 'mermaid',
        untrusted_title: 'Flow',
        untrusted_description: null,
        version: 2,
        status: 'draft',
        notebook_id: 'nb1',
        published_url: null,
        updated_at: '2026-12-02T00:00:00.000Z',
      },
    ]);
  });

  it('list_artifacts refuses type without q before any call', async () => {
    const transport = mockTransport();
    const client = await connectClient(makeCtx({ transport }));
    const res = await client.callTool({ name: 'list_artifacts', arguments: { type: 'mermaid' } });
    expect(res.isError).toBe(true);
    expect(transport.call).not.toHaveBeenCalled();
  });

  it('get_artifact returns content in untrusted_content, cut at max_chars', async () => {
    const transport = mockTransport(async () => json(200, artifact({ content: 'y'.repeat(300) })));
    const client = await connectClient(makeCtx({ transport }));
    const res = await client.callTool({ name: 'get_artifact', arguments: { artifact_id: 'art1', max_chars: 100 } });
    expect(transport.call).toHaveBeenCalledWith('getArtifact', { params: { id: 'art1' } });
    const result = (res.structuredContent as { result: Record<string, unknown> }).result;
    expect(result).toMatchObject({ id: 'art1', version: 2, content_truncated: true, content_chars: 300 });
    expect(result.untrusted_content).toHaveLength(100);
  });

  it('get_artifact with a version reads that version', async () => {
    const transport = mockTransport(async () =>
      json(200, { version: 1, version_tag: 'v1', change_description: 'first', created_at: 'x', content: 'old' })
    );
    const client = await connectClient(makeCtx({ transport }));
    const res = await client.callTool({ name: 'get_artifact', arguments: { artifact_id: 'art1', version: 1 } });
    expect(transport.call).toHaveBeenCalledWith('getArtifactVersion', { params: { id: 'art1', version: '1' } });
    expect((res.structuredContent as { result: unknown }).result).toEqual({
      id: 'art1',
      version: 1,
      version_tag: 'v1',
      artifact: null,
      untrusted_change_description: 'first',
      untrusted_content: 'old',
      content_truncated: false,
      content_chars: 3,
    });
  });

  it('get_artifact maps a 404', async () => {
    const client = await connectClient(makeCtx({ transport: mockTransport(async () => json(404, { error: 'x' })) }));
    const res = await client.callTool({ name: 'get_artifact', arguments: { artifact_id: 'nope' } });
    expect(resultText(res)).toMatch(/No artifact/);
  });

  it.each(['types', 'search'])('get_artifact answers not-found for the reserved id %s without a call', async id => {
    const transport = mockTransport();
    const client = await connectClient(makeCtx({ transport }));
    const res = await client.callTool({ name: 'get_artifact', arguments: { artifact_id: id } });
    expect(resultText(res)).toMatch(/No artifact/);
    expect(transport.call).not.toHaveBeenCalled();
  });
});
