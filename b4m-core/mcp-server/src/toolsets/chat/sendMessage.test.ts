import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { connectClient, json, makeCtx, mockTransport, resultText } from '../../testUtils';
import { sendMessage } from './sendMessage';

const QUEST = '65a0000000000000000000aa';
const NOTEBOOK = '65a0000000000000000000bb';
const ack = json(200, { id: QUEST, status: 'queued', message_received: true, model: 'm', sessionId: NOTEBOOK });
const turnAck = json(200, { quest_id: QUEST, session_id: NOTEBOOK });
const textModel = (id: string, type = 'text') => ({ id, type });
const config = (models: Record<string, unknown>) => json(200, { models });
const doneQuest = json(200, { id: QUEST, status: 'done', type: 'message', reply: 'Hello.', sessionId: NOTEBOOK });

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

describe('send_message on stdio', () => {
  const stdio = (args: Record<string, unknown>, transport: ReturnType<typeof mockTransport>) =>
    sendMessage.handler(
      { message: 'hi', enable_tools: false, wait_seconds: 20, ...args },
      makeCtx({ transport, kind: 'stdio' })
    );
  const withConfig = (models: Record<string, unknown>, turn = turnAck) =>
    mockTransport(async op => {
      if (op === 'getClientConfig') return config(models);
      if (op === 'createSessionTurn') return turn;
      return doneQuest;
    });
  const turnBody = (transport: ReturnType<typeof mockTransport>, n = 0) =>
    transport.call.mock.calls.filter(([op]) => op === 'createSessionTurn')[n][1].body;

  it('starts a new notebook through createSessionTurn, never sendChatMessage, and returns the reply', async () => {
    const transport = withConfig({ default_id: 'm', recommended_ids: [], available: [textModel('m')] });
    const res = await stdio({}, transport);
    expect(transport.call).toHaveBeenCalledWith('createSessionTurn', {
      body: {
        new_session: true,
        message: 'hi',
        model: 'm',
        tool_mode: 'fast',
        skip_auto_offers: true,
        organization_id: null,
      },
    });
    expect(transport.call.mock.calls.map(([op]) => op)).not.toContain('sendChatMessage');
    expect(res.structuredContent).toMatchObject({
      status: 'done',
      result: { notebook_id: NOTEBOOK, quest_id: QUEST, reply: 'Hello.' },
    });
  });

  it('continues a notebook with the given model and tools without reading the client config', async () => {
    const transport = withConfig({});
    await stdio({ notebook_id: NOTEBOOK, model: 'm2', enable_tools: true }, transport);
    expect(turnBody(transport)).toEqual({
      session_id: NOTEBOOK,
      message: 'hi',
      model: 'm2',
      tool_mode: 'smart',
      skip_auto_offers: true,
      organization_id: null,
    });
    expect(transport.call.mock.calls.map(([op]) => op)).not.toContain('getClientConfig');
  });

  it.each([
    [
      'the default when it is an available text model',
      'd',
      ['r'],
      [textModel('x'), textModel('r'), textModel('d')],
      'd',
    ],
    [
      'the first recommended text model when the default is not available',
      'gone',
      ['img', 'r'],
      [textModel('x'), textModel('img', 'image'), textModel('r')],
      'r',
    ],
    [
      'the first available text model when none is recommended',
      'img',
      ['img'],
      [textModel('i', 'image'), textModel('x')],
      'x',
    ],
  ])('picks %s', async (_, defaultId, recommended, available, expected) => {
    const transport = withConfig({ default_id: defaultId, recommended_ids: recommended, available });
    await stdio({}, transport);
    expect(turnBody(transport).model).toBe(expected);
  });

  it('fails clearly, sending nothing, when no text model is available', async () => {
    const transport = withConfig({ default_id: 'i', recommended_ids: [], available: [textModel('i', 'image')] });
    const res = await stdio({}, transport);
    expect(res.isError).toBe(true);
    expect(resultText(res)).toMatch(/No text model is available/);
    expect(transport.call.mock.calls.map(([op]) => op)).toEqual(['getClientConfig']);
  });

  it('does not send a turn when the client config is refused', async () => {
    const transport = mockTransport(async () => json(401, { error: 'bad key' }));
    const res = await stdio({}, transport);
    expect(resultText(res)).toMatch(/This key cannot send the message: bad key/);
    expect(transport.call).toHaveBeenCalledOnce();
  });

  it('resends once without organization_id on billing_organization_mismatch, then returns the reply', async () => {
    const mismatch = json(403, { error: 'bills its own organization', errorCode: 'billing_organization_mismatch' });
    const transport = mockTransport(async op => {
      if (op === 'createSessionTurn') {
        return transport.call.mock.calls.filter(([o]) => o === 'createSessionTurn').length === 1 ? mismatch : turnAck;
      }
      return doneQuest;
    });
    const res = await stdio({ model: 'm' }, transport);
    expect(turnBody(transport, 0)).toHaveProperty('organization_id', null);
    expect(turnBody(transport, 1)).not.toHaveProperty('organization_id');
    expect(res.structuredContent).toMatchObject({ status: 'done' });
  });

  it('leaves organization_id out of later sends once the key turned out to bill its organization', async () => {
    const mismatch = json(403, { error: 'x', errorCode: 'billing_organization_mismatch' });
    const transport = mockTransport(async (op, args) => {
      if (op !== 'createSessionTurn') return doneQuest;
      return args?.body && 'organization_id' in args.body ? mismatch : turnAck;
    });
    await stdio({ model: 'm' }, transport);
    await stdio({ model: 'm' }, transport);
    expect(turnBody(transport, 0)).toHaveProperty('organization_id', null);
    expect(turnBody(transport, 1)).not.toHaveProperty('organization_id');
    expect(turnBody(transport, 2)).not.toHaveProperty('organization_id');
    expect(transport.call.mock.calls.filter(([op]) => op === 'createSessionTurn')).toHaveLength(3);
  });

  it('resends only once when the retry is refused the same way', async () => {
    const mismatch = json(403, { error: 'x', errorCode: 'billing_organization_mismatch' });
    const transport = mockTransport(async () => mismatch);
    const res = await stdio({ model: 'm' }, transport);
    expect(res.isError).toBe(true);
    expect(transport.call).toHaveBeenCalledTimes(2);
  });

  it('does not resend for any other refusal', async () => {
    const transport = mockTransport(async () => json(403, { error: 'no', errorCode: 'notebook_not_owned' }));
    await stdio({ model: 'm' }, transport);
    expect(transport.call).toHaveBeenCalledOnce();
  });

  it.each([
    [401, undefined, /This key cannot send the message/],
    [403, undefined, /This key cannot send the message/],
    [429, undefined, /Rate limited/],
    [422, 'insufficient_credits', /Not enough credits to send the message/],
    [403, 'spend_frozen', /Spending is paused/],
    [403, 'notebook_not_owned', /Could not send the message: x \(notebook_not_owned\)/],
  ])('explains a %s %s refusal as the chat route did', async (status, errorCode, text) => {
    const transport = mockTransport(async () => json(status, { error: 'x', ...(errorCode ? { errorCode } : {}) }));
    const res = await stdio({ model: 'm', notebook_id: NOTEBOOK }, transport);
    expect(res.isError).toBe(true);
    expect(resultText(res)).toMatch(text);
  });

  it('does not double the period of a server message that ends in one', async () => {
    const transport = mockTransport(async () => json(401, { error: 'Authentication failed.' }));
    const res = await stdio({ model: 'm' }, transport);
    expect(resultText(res)).toBe('This key cannot send the message: Authentication failed.');
  });

  it('returns a chat_reply job when the reply is not ready within the wait', async () => {
    const transport = mockTransport(async op =>
      op === 'createSessionTurn' ? turnAck : json(200, { status: 'running' })
    );
    const p = stdio({ model: 'm', wait_seconds: 5 }, transport);
    await vi.advanceTimersByTimeAsync(10_000);
    expect((await p).structuredContent).toMatchObject({
      status: 'pending',
      job: `chat_reply:${QUEST}`,
      result: { notebook_id: NOTEBOOK, quest_id: QUEST },
    });
  });

  it('counts the client config request against wait_seconds', async () => {
    const transport = mockTransport(async op => {
      if (op === 'getClientConfig') {
        await new Promise(resolve => setTimeout(resolve, 4000));
        return config({ default_id: 'm', available: [textModel('m')] });
      }
      return op === 'createSessionTurn' ? turnAck : json(200, { status: 'running' });
    });
    let res: Awaited<ReturnType<typeof stdio>> | undefined;
    void stdio({ wait_seconds: 5 }, transport).then(r => (res = r));
    await vi.advanceTimersByTimeAsync(4100);
    expect(res?.structuredContent).toMatchObject({ status: 'pending', job: `chat_reply:${QUEST}` });
  });
});

describe('send_message: the old CLI arguments on stdio', () => {
  const call = async (kind: 'stdio' | 'http', args: Record<string, unknown>) => {
    const transport = mockTransport(async op =>
      op === 'sendChatMessage' || op === 'createSessionTurn'
        ? turnAck
        : json(200, { id: QUEST, status: 'done', type: 'message', reply: 'Hi.' })
    );
    const client = await connectClient(makeCtx({ transport, kind }));
    return { res: await client.callTool({ name: 'send_message', arguments: { message: 'hi', ...args } }), transport };
  };

  it('continues the notebook passed as notebookId', async () => {
    const { res, transport } = await call('stdio', { notebookId: NOTEBOOK, model: 'm' });
    expect(res.isError).toBeFalsy();
    expect(transport.call).toHaveBeenCalledWith('createSessionTurn', {
      body: expect.objectContaining({ session_id: NOTEBOOK, model: 'm' }),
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
