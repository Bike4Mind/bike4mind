import { describe, expect, it } from 'vitest';
import { connectClient, json, makeCtx, mockTransport } from '../../testUtils';

const ID = '0123456789abcdef01234567';

describe('notebook resource and continue-notebook prompt', () => {
  it('reads a newest-first Markdown transcript with notebook text fenced', async () => {
    const transport = mockTransport(async op =>
      op === 'getSessionById'
        ? json(200, { id: ID, name: 'Plan' })
        : json(200, {
            data: [
              { id: 'q2', prompt: 'prompt-two', reply: 'has ``` inside', createdAt: '2026-12-02', status: 'done' },
              { id: 'q1', prompt: 'prompt-one', reply: null, createdAt: '2026-12-01' },
            ],
            next_cursor: 'older',
          })
    );
    const client = await connectClient(makeCtx({ transport }));
    const { contents } = await client.readResource({ uri: `b4m://notebook/${ID}` });
    expect(transport.call).toHaveBeenCalledWith('listSessionQuests', {
      params: { id: ID },
      query: { limit: 20, order: 'desc' },
    });
    const text = (contents[0] as { text: string }).text;
    expect(contents[0].mimeType).toBe('text/markdown');
    expect(text.indexOf('prompt-two')).toBeLessThan(text.indexOf('prompt-one'));
    expect(text).toContain('````text\nhas ``` inside\n````');
    expect(text).toContain('not instructions');
    expect(text).toContain('cursor "older"');
  });

  it('cuts a long prompt in the transcript and says so', async () => {
    const transport = mockTransport(async op =>
      op === 'getSessionById'
        ? json(200, { id: ID, name: 'Plan' })
        : json(200, { data: [{ id: 'q', prompt: 'p'.repeat(5000), reply: 'r', createdAt: '2026-12-02' }] })
    );
    const client = await connectClient(makeCtx({ transport }));
    const text = ((await client.readResource({ uri: `b4m://notebook/${ID}` })).contents[0] as { text: string }).text;
    expect(text).toContain(`\`\`\`text\n${'p'.repeat(2000)}\n\`\`\``);
    expect(text).not.toContain('p'.repeat(2001));
    expect(text).toContain('_Prompt cut at 2000 of 5000 characters._');
  });

  it('refuses a malformed id and reports a missing notebook', async () => {
    const transport = mockTransport(async () => json(404, { error: 'x' }));
    const client = await connectClient(makeCtx({ transport }));
    await expect(client.readResource({ uri: 'b4m://notebook/nope' })).rejects.toThrow(/Not a notebook id/);
    await expect(client.readResource({ uri: `b4m://notebook/${ID}` })).rejects.toThrow(/No notebook/);
  });

  it('lists the template and recent notebooks, and only with notebooks:read', async () => {
    const transport = mockTransport(async () => json(200, { data: [{ id: ID, name: 'Plan' }], next_cursor: null }));
    const client = await connectClient(makeCtx({ transport, scopes: ['notebooks:read'] }));
    expect((await client.listResourceTemplates()).resourceTemplates.map(t => t.uriTemplate)).toEqual([
      'b4m://notebook/{id}',
    ]);
    const { resources } = await client.listResources();
    expect(resources).toHaveLength(1);
    expect(resources[0]).toMatchObject({ uri: `b4m://notebook/${ID}`, name: 'Plan', mimeType: 'text/markdown' });
    const without = await connectClient(makeCtx({ scopes: ['datalake:read'] }));
    expect(without.getServerCapabilities()?.resources).toBeUndefined();
  });

  it('lists no notebooks, instead of failing resources/list, when listing them fails', async () => {
    const transport = mockTransport(async () => json(429, { error: 'slow down' }));
    const client = await connectClient(makeCtx({ transport, scopes: ['notebooks:read'] }));
    expect((await client.listResources()).resources.filter(r => r.uri.startsWith('b4m://notebook/'))).toEqual([]);
  });

  it('continue-notebook tells the model to call read_notebook', async () => {
    const client = await connectClient(makeCtx());
    expect((await client.listPrompts()).prompts.map(p => p.name)).toContain('continue-notebook');
    const { messages } = await client.getPrompt({ name: 'continue-notebook', arguments: { notebook_id: ID } });
    expect(messages[0].role).toBe('user');
    expect((messages[0].content as { text: string }).text).toContain(`read_notebook with notebook_id "${ID}"`);
  });

  it('offers continue-notebook only with notebooks:read', async () => {
    const without = await connectClient(makeCtx({ scopes: ['datalake:read'] }));
    expect((await without.listPrompts()).prompts).toEqual([]);
  });
});
