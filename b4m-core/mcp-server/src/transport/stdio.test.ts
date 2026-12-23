import { describe, expect, it, vi } from 'vitest';
import { makeCtx } from '../testUtils';
import { sendMessage } from '../toolsets/chat/sendMessage';
import { createStdioTransport } from './stdio';

const BASE = 'https://app.example.com';
const reply = (body: BodyInit | null, init: ResponseInit) => async () => new Response(body, init);
const jsonHeaders = { 'content-type': 'application/json' };

describe('createStdioTransport', () => {
  it('sends a contract operation through the SDK with the bearer key and maps json', async () => {
    const fetch = vi.fn(reply(JSON.stringify({ data: [], next_cursor: null }), { status: 200, headers: jsonHeaders }));
    const res = await createStdioTransport({ baseUrl: BASE, apiKey: 'b4m_live_x', fetch }).call('listWhatsNew', {
      query: { limit: 5 },
    });
    expect(res).toMatchObject({ status: 200, json: { data: [], next_cursor: null } });
    const [url, init] = fetch.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe(`${BASE}/api/v1/whats-new?limit=5`);
    expect(new Headers(init.headers).get('authorization')).toBe('Bearer b4m_live_x');
  });

  it('returns a non-2xx instead of throwing', async () => {
    const fetch = vi.fn(reply(JSON.stringify({ error: 'nope' }), { status: 401, headers: jsonHeaders }));
    const res = await createStdioTransport({ baseUrl: BASE, fetch }).call('listModels');
    expect(res).toMatchObject({ status: 401, json: { error: 'nope' } });
  });

  it('keeps a non-JSON error body as bytes on the SDK path', async () => {
    const fetch = vi.fn(reply('<html>bad gateway</html>', { status: 502, headers: { 'content-type': 'text/html' } }));
    const res = await createStdioTransport({ baseUrl: BASE, fetch }).call('listModels');
    expect(res.status).toBe(502);
    expect(new TextDecoder().decode(res.bytes)).toBe('<html>bad gateway</html>');
  });

  it('reports a 3xx as a redirect and does not follow it', async () => {
    const fetch = vi.fn(reply(null, { status: 302, headers: { location: 'https://cdn.example.com/x' } }));
    const res = await createStdioTransport({ baseUrl: BASE, fetch }).call('listWhatsNew');
    expect(res).toMatchObject({ status: 302, redirect: 'https://cdn.example.com/x' });
    expect((fetch.mock.calls[0] as unknown as [string, RequestInit])[1].redirect).toBe('manual');
  });

  it('maps a binary body to bytes', async () => {
    const fetch = vi.fn(reply(new Uint8Array([1, 2, 3]), { status: 200, headers: { 'content-type': 'image/png' } }));
    const res = await createStdioTransport({ baseUrl: BASE, fetch }).call('listWhatsNew');
    expect(res.bytes).toEqual(new Uint8Array([1, 2, 3]));
    expect(res.json).toBeUndefined();
  });

  it('sends a route without a contract through the guarded builder', async () => {
    const fetch = vi.fn(reply(JSON.stringify({ status: 'pending' }), { status: 200, headers: jsonHeaders }));
    const t = createStdioTransport({ baseUrl: BASE, apiKey: 'k', fetch });
    const id = '0123456789abcdef01234567';
    await t.call('withdrawMcpConfirmation', { params: { id } });
    const [url, init] = fetch.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe(`${BASE}/api/v1/mcp-confirmations/${id}`);
    expect(init.method).toBe('DELETE');
    await expect(t.call('getMcpConfirmation', { params: { id: '..' } })).rejects.toThrow(/Invalid path parameter/);
    expect(fetch).toHaveBeenCalledTimes(1);
  });
});

describe('createStdioTransport: createSessionTurn', () => {
  const encoder = new TextEncoder();
  const turnFrame =
    'data: {"type":"turn","quest_id":"65a0000000000000000000aa","session_id":"65a0000000000000000000bb"}\n\n';
  const turnBody = { new_session: true, message: 'hi', model: 'm' };

  /** A body that emits `frames` and then stays open, like a turn that is still running. */
  function openStream(frames: string[]) {
    const cancelled = vi.fn();
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const frame of frames) controller.enqueue(encoder.encode(frame));
      },
      cancel: cancelled,
    });
    return { body, cancelled };
  }
  const sse = (body: BodyInit) => new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
  const turnHeaders = (fetch: ReturnType<typeof vi.fn>) =>
    new Headers((fetch.mock.calls[0] as unknown as [string, RequestInit])[1].headers);

  it('stops at the turn event without waiting for the stream to end, and cancels the body', async () => {
    const { body, cancelled } = openStream([turnFrame]);
    const fetch = vi.fn(async () => sse(body));
    const res = await createStdioTransport({ baseUrl: BASE, apiKey: 'k', fetch }).call('createSessionTurn', {
      body: turnBody,
    });
    expect(res).toEqual({
      status: 200,
      headers: {},
      json: { quest_id: '65a0000000000000000000aa', session_id: '65a0000000000000000000bb' },
    });
    expect(cancelled).toHaveBeenCalledOnce();
    const [url, init] = fetch.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe(`${BASE}/api/v1/turns`);
    expect(init.method).toBe('POST');
    expect(init.redirect).toBe('manual');
    expect(JSON.parse(init.body as string)).toEqual(turnBody);
    expect(turnHeaders(fetch).get('accept')).toBe('text/event-stream');
    expect(turnHeaders(fetch).get('authorization')).toBe('Bearer k');
  });

  it('maps a refusal before the stream through mapApiError', async () => {
    const fetch = vi.fn(
      reply(JSON.stringify({ error: 'frozen', errorCode: 'spend_frozen' }), { status: 403, headers: jsonHeaders })
    );
    const res = await createStdioTransport({ baseUrl: BASE, fetch }).call('createSessionTurn', { body: turnBody });
    expect(res).toMatchObject({ status: 403, json: { error: 'frozen', errorCode: 'spend_frozen' } });
  });

  it.each([
    ['an error event', 'data: {"type":"error","message":"model fell over"}\n\n', /model fell over/],
    ['a stream that ends early', 'data: {"type":"meta","requestId":"r"}\n\n', /stream ended early/],
  ])('fails on %s without retrying, and says the message may have been sent', async (_, frames, reason) => {
    const fetch = vi.fn(async () => sse(frames));
    const call = createStdioTransport({ baseUrl: BASE, fetch }).call('createSessionTurn', { body: turnBody });
    const error = await call.catch((e: Error) => e);
    expect((error as Error).message).toMatch(reason);
    expect((error as Error).message).toMatch(/may have been sent.*check the notebook before sending again/i);
    expect(fetch).toHaveBeenCalledOnce();
  });

  it('fails without retrying when the stream breaks after it opened', async () => {
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.error(new Error('socket hang up'));
      },
    });
    const fetch = vi.fn(async () => sse(body));
    await expect(
      createStdioTransport({ baseUrl: BASE, fetch }).call('createSessionTurn', { body: turnBody })
    ).rejects.toThrow(/may have been sent.*socket hang up/);
    expect(fetch).toHaveBeenCalledOnce();
  });

  it('lets a network error on the initial request through as it does for any call', async () => {
    const fetch = vi.fn(async () => {
      throw new TypeError('fetch failed');
    });
    const call = createStdioTransport({ baseUrl: BASE, fetch }).call('createSessionTurn', { body: turnBody });
    await expect(call).rejects.toThrow('fetch failed');
    expect(fetch).toHaveBeenCalledOnce();
  });
});

describe('stdio send_message', () => {
  const QUEST = '65a0000000000000000000aa';
  const NOTEBOOK = '65a0000000000000000000bb';
  const encoder = new TextEncoder();

  function server() {
    const urls: string[] = [];
    const fetch = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      urls.push(new URL(url).pathname);
      if (url.endsWith('/api/v1/client-config')) {
        const models = { default_id: 'm', recommended_ids: [], available: [{ id: 'm', type: 'text' }] };
        return new Response(JSON.stringify({ models }), { status: 200, headers: jsonHeaders });
      }
      if (url.endsWith('/api/v1/turns')) {
        const frame = `data: {"type":"turn","quest_id":"${QUEST}","session_id":"${NOTEBOOK}"}\n\n`;
        const body = new ReadableStream<Uint8Array>({ start: c => c.enqueue(encoder.encode(frame)) });
        return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
      }
      return new Response(
        JSON.stringify({ id: QUEST, status: 'done', type: 'message', reply: 'Hello.', sessionId: NOTEBOOK }),
        {
          status: 200,
          headers: jsonHeaders,
        }
      );
    });
    return { urls, fetch };
  }

  it.each([[undefined], [NOTEBOOK]])(
    'requests /api/v1/turns and never /api/chat (notebook_id %s)',
    async notebook_id => {
      const { urls, fetch } = server();
      const transport = createStdioTransport({ baseUrl: BASE, apiKey: 'k', fetch });
      const res = await sendMessage.handler(
        { message: 'hi', notebook_id, enable_tools: false, wait_seconds: 20 },
        makeCtx({ transport, kind: 'stdio' })
      );
      expect(res.structuredContent).toMatchObject({
        status: 'done',
        result: { notebook_id: NOTEBOOK, reply: 'Hello.' },
      });
      expect(urls).toContain('/api/v1/turns');
      expect(urls).not.toContain('/api/chat');
      const turn = fetch.mock.calls.find(([url]) => String(url).endsWith('/api/v1/turns'))!;
      const sent = JSON.parse((turn[1] as RequestInit).body as string);
      expect(sent).toMatchObject(notebook_id ? { session_id: notebook_id } : { new_session: true });
    }
  );
});
