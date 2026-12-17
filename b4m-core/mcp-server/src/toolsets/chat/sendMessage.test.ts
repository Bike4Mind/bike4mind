import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { connectClient, json, makeCtx, mockTransport, resultText } from '../../testUtils';
import { sendMessage } from './sendMessage';

const QUEST = '65a0000000000000000000aa';
const NOTEBOOK = '65a0000000000000000000bb';
const ack = json(200, { id: QUEST, status: 'queued', message_received: true, model: 'm', sessionId: NOTEBOOK });

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

const run = (args: Record<string, unknown>, transport: ReturnType<typeof mockTransport>) =>
  sendMessage.handler(
    { message: 'hi', enable_tools: false, wait_seconds: 20, ...args },
    makeCtx({ transport, kind: 'http' })
  );

describe('send_message', () => {
  it('starts an async turn in a new notebook and returns the reply', async () => {
    const transport = mockTransport(async op =>
      op === 'sendChatMessage'
        ? ack
        : json(200, { id: QUEST, status: 'done', type: 'message', reply: 'Hello.', sessionId: NOTEBOOK })
    );
    const res = await run({}, transport);
    expect(transport.call).toHaveBeenCalledWith('sendChatMessage', {
      body: { message: 'hi', newConversation: true, wait: false, toolMode: 'fast', skip_auto_offers: true },
    });
    expect(res.structuredContent).toMatchObject({
      status: 'done',
      result: { notebook_id: NOTEBOOK, quest_id: QUEST, reply: 'Hello.' },
    });
  });

  it('continues a notebook, with tools and a model when asked', async () => {
    const transport = mockTransport(async () => ack);
    const p = run({ notebook_id: NOTEBOOK, model: 'm2', enable_tools: true, wait_seconds: 3 }, transport);
    await vi.advanceTimersByTimeAsync(5000);
    await p;
    expect(transport.call).toHaveBeenCalledWith('sendChatMessage', {
      body: { message: 'hi', sessionId: NOTEBOOK, model: 'm2', wait: false, toolMode: 'smart', skip_auto_offers: true },
    });
    expect(transport.call.mock.calls[0][1].body).not.toHaveProperty('newConversation');
  });

  it('returns a chat_reply job with the notebook when the reply is not ready within the wait', async () => {
    const transport = mockTransport(async op => (op === 'sendChatMessage' ? ack : json(200, { status: 'running' })));
    const p = run({ wait_seconds: 5 }, transport);
    await vi.advanceTimersByTimeAsync(10_000);
    expect((await p).structuredContent).toMatchObject({
      status: 'pending',
      job: `chat_reply:${QUEST}`,
      result: { notebook_id: NOTEBOOK, quest_id: QUEST },
    });
  });

  it('reports a failed turn as an error', async () => {
    const transport = mockTransport(async op =>
      op === 'sendChatMessage'
        ? ack
        : json(200, { status: 'done', type: 'error', errorCode: 'model_error', reply: 'Broke.' })
    );
    const res = await run({}, transport);
    expect(res.isError).toBe(true);
    expect((res.content[0] as { text: string }).text).toBe('Broke. (model_error)');
  });

  it.each([
    [403, 'notebook_not_owned', /notebook is not yours/],
    [403, 'spend_frozen', /Spending is paused/],
    [422, 'insufficient_credits', /Not enough credits/],
  ])('explains a %s %s refusal', async (status, errorCode, text) => {
    const error =
      errorCode === 'notebook_not_owned' ? 'This notebook is not yours. Omit the notebook to start a new one.' : 'x';
    const transport = mockTransport(async () => json(status, { error, errorCode }));
    const res = await run({ notebook_id: NOTEBOOK }, transport);
    expect(res.isError).toBe(true);
    expect((res.content[0] as { text: string }).text).toMatch(text);
  });

  it('gives a turn that fails for credits after the ACK the same billing fix as a refused start', async () => {
    const transport = mockTransport(async op =>
      op === 'sendChatMessage'
        ? ack
        : json(200, { id: QUEST, status: 'done', type: 'error', errorCode: 'insufficient_credits', reply: 'Out.' })
    );
    const res = await run({}, transport);
    expect(res.isError).toBe(true);
    expect(JSON.stringify(res.content)).toContain(
      'Not enough credits to finish the reply. The user can add credits at https://app.example.com; then try again.'
    );
  });

  it('caps the inline wait on hosted at 25 s less the margin, whatever wait_seconds asks for', async () => {
    const polledAt: number[] = [];
    const start = Date.now();
    const transport = mockTransport(async op => {
      if (op === 'sendChatMessage') return ack;
      polledAt.push(Date.now() - start);
      return json(200, { id: QUEST, status: 'running' });
    });
    let res: Awaited<ReturnType<typeof run>> | undefined;
    void run({ wait_seconds: 600 }, transport).then(r => (res = r));
    await vi.advanceTimersByTimeAsync(22_500);
    expect(res).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(res).toBeDefined();
    expect(res?.structuredContent).toMatchObject({ status: 'pending', job: `chat_reply:${QUEST}` });
    expect(Math.max(...polledAt)).toBeLessThanOrEqual(23_000);
    const calls = transport.call.mock.calls.length;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(transport.call).toHaveBeenCalledTimes(calls);
  });
});

describe('send_message: the old CLI arguments on stdio', () => {
  const call = async (kind: 'stdio' | 'http', args: Record<string, unknown>) => {
    const transport = mockTransport(async op =>
      op === 'sendChatMessage' ? ack : json(200, { id: QUEST, status: 'done', type: 'message', reply: 'Hi.' })
    );
    const client = await connectClient(makeCtx({ transport, kind }));
    return { res: await client.callTool({ name: 'send_message', arguments: { message: 'hi', ...args } }), transport };
  };

  it('continues the notebook passed as notebookId', async () => {
    const { res, transport } = await call('stdio', { notebookId: NOTEBOOK });
    expect(res.isError).toBeFalsy();
    expect(transport.call).toHaveBeenCalledWith('sendChatMessage', {
      body: expect.objectContaining({ sessionId: NOTEBOOK }),
    });
  });

  it.each([
    [{ systemPrompt: 'Be brief.' }, /systemPrompt is no longer supported/],
    [{ notebookId: NOTEBOOK, notebook_id: QUEST }, /differ/],
  ])('refuses %o before sending anything', async (args, message) => {
    const { res, transport } = await call('stdio', args);
    expect(resultText(res)).toMatch(message);
    expect(transport.call).not.toHaveBeenCalled();
  });

  it('does not list the old arguments on hosted', async () => {
    const client = await connectClient(makeCtx({ kind: 'http' }));
    const tool = (await client.listTools()).tools.find(t => t.name === 'send_message')!;
    expect(Object.keys(tool.inputSchema.properties ?? {})).not.toContain('notebookId');
  });
});
