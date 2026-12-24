import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { PassThrough, Readable } from 'node:stream';
import axios, {
  AxiosError,
  type AxiosAdapter,
  type AxiosInstance,
  type AxiosResponse,
  type InternalAxiosRequestConfig,
} from 'axios';
import {
  AuthenticatedApiClient,
  SessionRevokedError,
  type AuthTokens,
  type RefreshingOAuthClient,
  type TokenStore,
} from '@bike4mind/client-auth';
import type { CompletionRunAttribution } from '@bike4mind/common';
import { describe, expect, it, vi } from 'vitest';
import {
  COMPLETION_HEADER_TIMEOUT_MS,
  RunNotFoundError,
  Bike4MindUnreachableError,
  streamCompletion,
  supportsPromptCache,
  withCacheBreakpoints,
  withRunFallback,
  RunBudgetExhaustedError,
} from './completions';
import { devLog } from '../devlog/DevLogSink';
import type { CompletionStreamEvent } from './streamEvents';

/** One SSE frame. The blank-line terminator is what the parser splits on. */
function frame(payload: unknown): string {
  return `data: ${typeof payload === 'string' ? payload : JSON.stringify(payload)}\n\n`;
}

function fakeAxios(stream: PassThrough): { instance: AxiosInstance; post: ReturnType<typeof vi.fn> } {
  const post = vi.fn().mockResolvedValue({ data: stream, status: 200 });
  return { instance: { post } as unknown as AxiosInstance, post };
}

const REQUEST = { model: 'm', messages: [{ role: 'user' as const, content: 'hi' }] };

describe('streamCompletion reasoning effort', () => {
  async function sentOptions(request: Parameters<typeof streamCompletion>[2]): Promise<Record<string, unknown>> {
    const stream = new PassThrough();
    const { instance, post } = fakeAxios(stream);
    const done = streamCompletion(instance, '/c', request, () => undefined);
    stream.end();
    await done;
    return post.mock.calls[0][1].options;
  }

  it('puts the effort under options when one is set', async () => {
    expect(await sentOptions({ ...REQUEST, reasoningEffort: 'low' })).toMatchObject({ reasoningEffort: 'low' });
  });

  it('leaves the field off the payload when none is set', async () => {
    expect(await sentOptions(REQUEST)).not.toHaveProperty('reasoningEffort');
  });

  it('sends a prompt cache lifetime under options only when one is set', async () => {
    expect(await sentOptions({ ...REQUEST, cacheTtl: '1h' })).toMatchObject({ cacheTtl: '1h' });
    expect(await sentOptions(REQUEST)).not.toHaveProperty('cacheTtl');
  });

  it('sends a temperature override under options, and none without one', async () => {
    expect(await sentOptions({ ...REQUEST, generation: { temperature: 0.3 } })).toMatchObject({ temperature: 0.3 });
    expect(await sentOptions({ ...REQUEST, thinking: true })).not.toHaveProperty('temperature');
  });

  it('puts a thinking budget on the thinking request, and nothing when thinking is off', async () => {
    const budget = { ...REQUEST, generation: { thinkingBudgetTokens: 8192 } };
    expect((await sentOptions({ ...budget, thinking: true })).thinking).toEqual({ enabled: true, budget_tokens: 8192 });
    expect(await sentOptions(budget)).not.toHaveProperty('thinking');
  });

  it('never sends sampling fields the hosted API does not take', async () => {
    const options = await sentOptions({
      ...REQUEST,
      generation: { topP: 0.5, topK: 10, minP: 0.1, repeatPenalty: 1.2 },
    });
    expect(Object.keys(options).sort()).toEqual(['stream', 'tools']);
  });
});

describe('streamCompletion', () => {
  it('decodes content frames in order and stops at [DONE]', async () => {
    const stream = new PassThrough();
    const { instance } = fakeAxios(stream);
    const events: CompletionStreamEvent[] = [];

    const done = streamCompletion(instance, '/c', REQUEST, event => events.push(event));

    stream.write(frame({ type: 'meta', requestId: 'r1' }));
    stream.write(frame({ type: 'content', text: 'Hel' }));
    stream.write(frame({ type: 'content', text: 'lo', stopReason: 'end_turn' }));
    stream.write(frame('[DONE]'));
    await done;

    expect(events.map(event => ('text' in event ? event.text : event.type))).toEqual(['meta', 'Hel', 'lo']);
  });

  it('drops a generation rate from a hosted stream, keeping its usage and credits', async () => {
    const stream = new PassThrough();
    const { instance } = fakeAxios(stream);
    const events: CompletionStreamEvent[] = [];

    const done = streamCompletion(instance, '/c', REQUEST, event => events.push(event));

    stream.write(
      frame({
        type: 'content',
        stopReason: 'end_turn',
        usage: { outputTokens: 12 },
        credits: { used: 3 },
        rate: { evalTokens: 12, evalMs: 500 },
      })
    );
    stream.write(frame('[DONE]'));
    await done;

    expect(events).toEqual([
      { type: 'content', stopReason: 'end_turn', usage: { outputTokens: 12 }, credits: { used: 3 } },
    ]);
  });

  it('reassembles a frame split across chunk boundaries', async () => {
    const stream = new PassThrough();
    const { instance } = fakeAxios(stream);
    const events: CompletionStreamEvent[] = [];

    const done = streamCompletion(instance, '/c', REQUEST, event => events.push(event));

    const whole = frame({ type: 'content', text: 'split' });
    stream.write(whole.slice(0, 12));
    stream.write(whole.slice(12));
    stream.end();
    await done;

    expect(events).toEqual([{ type: 'content', text: 'split' }]);
  });

  describe('tool arguments split across chunk boundaries', () => {
    // The arguments are JSON inside JSON, so the middle dot is `\\u00b7` on the wire and `\u00b7`
    // once the frame is decoded; both layers must survive a split at any byte.
    const escaped = '{"path":"a.tsx","content":"{x} \\u00b7 {y}"}';
    const raw = '{"path":"a.tsx","content":"{x} \u00b7 {y}"}';

    async function roundTrip(args: string, splitAt: number): Promise<string | undefined> {
      const stream = new PassThrough();
      const { instance } = fakeAxios(stream);
      const events: CompletionStreamEvent[] = [];
      const done = streamCompletion(instance, '/c', REQUEST, event => events.push(event));
      const bytes = Buffer.from(frame({ type: 'tool_use', tools: [{ name: 'file_write', arguments: args, id: 't' }] }));
      stream.write(bytes.subarray(0, splitAt));
      stream.write(bytes.subarray(splitAt));
      stream.end();
      await done;
      const event = events[0];
      return event?.type === 'tool_use' ? event.tools?.[0]?.arguments : undefined;
    }

    it.each([
      ['an escaped middle dot', escaped],
      ['a literal middle dot', raw],
    ])('delivers %s intact at every split position', async (_name, args) => {
      const total = Buffer.byteLength(
        frame({ type: 'tool_use', tools: [{ name: 'file_write', arguments: args, id: 't' }] })
      );
      for (let at = 1; at < total; at += 1) {
        const received = await roundTrip(args, at);
        expect(received, `split at byte ${at}`).toBe(args);
        expect(received).not.toContain('\u0000');
        expect(received).not.toContain('\ufffd');
        expect((JSON.parse(received as string) as { content: string }).content).toBe('{x} \u00b7 {y}');
      }
    });
  });

  it('resolves on socket end without [DONE], so a truncated stream keeps its text', async () => {
    const stream = new PassThrough();
    const { instance } = fakeAxios(stream);
    const events: CompletionStreamEvent[] = [];

    const done = streamCompletion(instance, '/c', REQUEST, event => events.push(event));
    stream.write(frame({ type: 'content', text: 'partial' }));
    stream.end();

    await expect(done).resolves.toBeUndefined();
    expect(events).toHaveLength(1);
  });

  it('rejects with the server message on an in-band error event', async () => {
    const stream = new PassThrough();
    const { instance } = fakeAxios(stream);

    const done = streamCompletion(instance, '/c', REQUEST, () => {});
    stream.write(frame({ type: 'error', message: 'insufficient credits' }));

    await expect(done).rejects.toThrow('insufficient credits');
  });

  it('skips a malformed frame rather than failing the rest of the reply', async () => {
    const stream = new PassThrough();
    const { instance } = fakeAxios(stream);
    const events: CompletionStreamEvent[] = [];

    const done = streamCompletion(instance, '/c', REQUEST, event => events.push(event));
    stream.write('data: {oops\n\n');
    stream.write(frame({ type: 'content', text: 'still here' }));
    stream.write(frame('[DONE]'));
    await done;

    expect(events).toEqual([{ type: 'content', text: 'still here' }]);
  });

  it('treats an abort mid-stream as a normal end, keeping what arrived', async () => {
    const stream = new PassThrough();
    const { instance } = fakeAxios(stream);
    const controller = new AbortController();
    const events: CompletionStreamEvent[] = [];

    const done = streamCompletion(instance, '/c', REQUEST, event => events.push(event), controller.signal);
    stream.write(frame({ type: 'content', text: 'half a th' }));
    // The frame has to be delivered before aborting, or this asserts on an abort that raced
    // the stream's first 'data' event rather than on one that interrupted a live reply.
    await vi.waitUntil(() => events.length === 1, { timeout: 2000, interval: 5 });
    controller.abort();

    await expect(done).resolves.toBeUndefined();
    expect(events).toEqual([{ type: 'content', text: 'half a th' }]);
  });

  it('never opens a request that was aborted before it started', async () => {
    const { instance, post } = fakeAxios(new PassThrough());
    const controller = new AbortController();
    controller.abort();

    await streamCompletion(instance, '/c', REQUEST, () => {}, controller.signal);
    expect(post).not.toHaveBeenCalled();
  });

  it("does not let the client's request timeout cut an open stream that goes quiet", async () => {
    // A real socket through real axios: the defect lives in how follow-redirects applies the
    // timeout, which a fake post cannot show. Quiet for 3x the timeout, then the answer.
    const server = createServer((_request, response) => {
      response.writeHead(200, { 'Content-Type': 'text/event-stream' });
      response.write(': ping\n\n');
      setTimeout(() => response.end(frame({ type: 'content', text: 'late' }) + frame('[DONE]')), 225);
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    try {
      const { port } = server.address() as AddressInfo;
      const events: CompletionStreamEvent[] = [];
      await streamCompletion(axios.create({ timeout: 75 }), `http://127.0.0.1:${port}/`, REQUEST, event =>
        events.push(event)
      );
      expect(events).toEqual([{ type: 'content', text: 'late' }]);
    } finally {
      server.close();
    }
  });

  describe('a dropped connection', () => {
    const dropped = () => Object.assign(new Error('aborted'), { code: 'ECONNRESET' });

    function sequentialAxios(streams: PassThrough[]) {
      const post = vi.fn();
      for (const stream of streams) post.mockResolvedValueOnce({ data: stream, status: 200 });
      return { instance: { post } as unknown as AxiosInstance, post };
    }

    it('is not retried when it drops before the reply produced anything', async () => {
      const first = new PassThrough();
      const { instance, post } = sequentialAxios([first, new PassThrough()]);
      const events: CompletionStreamEvent[] = [];

      const done = streamCompletion(instance, '/c', REQUEST, event => events.push(event));
      first.write(frame({ type: 'meta', requestId: 'r1' }));
      await vi.waitUntil(() => events.length === 1, { timeout: 2000, interval: 5 });
      first.destroy(dropped());

      await expect(done).rejects.toThrow('The connection to the server dropped before the reply finished (aborted).');
      expect(post).toHaveBeenCalledTimes(1);
    });

    it('is not retried once content arrived, and says what happened instead of a bare "aborted"', async () => {
      devLog.clear();
      const stream = new PassThrough();
      const { instance, post } = sequentialAxios([stream]);
      const events: CompletionStreamEvent[] = [];

      const done = streamCompletion(instance, '/c', REQUEST, event => events.push(event));
      stream.write(frame({ type: 'content', text: 'half' }));
      await vi.waitUntil(() => events.length === 1, { timeout: 2000, interval: 5 });
      stream.destroy(dropped());

      await expect(done).rejects.toThrow('The connection to the server dropped before the reply finished (aborted).');
      expect(post).toHaveBeenCalledTimes(1);
      const logged = devLog.snapshot().records.filter(record => record.tags.includes('errors'));
      expect(logged).toHaveLength(1);
      expect(logged[0].tags).toEqual(['chat-stream', 'errors']);
      expect(logged[0].fields?.source).toBe('transport');
      expect(logged[0].message).toContain('aborted');
      expect(logged[0].fields?.requestId).toBe(post.mock.calls[0][2].headers['X-Request-ID']);
    });

    it('is not retried after the caller aborted', async () => {
      const stream = new PassThrough();
      const { instance, post } = sequentialAxios([stream, new PassThrough()]);
      const controller = new AbortController();

      const done = streamCompletion(instance, '/c', REQUEST, () => {}, controller.signal);
      await vi.waitUntil(() => post.mock.calls.length === 1, { timeout: 2000, interval: 5 });
      controller.abort();
      stream.destroy(dropped());

      await expect(done).resolves.toBeUndefined();
      expect(post).toHaveBeenCalledTimes(1);
    });

    it('counts a stream with no bytes for the idle timeout as dropped', async () => {
      const { instance, post } = sequentialAxios([new PassThrough(), new PassThrough()]);

      const done = streamCompletion(instance, '/c', REQUEST, () => {}, undefined, { idleTimeoutMs: 30 });

      await expect(done).rejects.toThrow(/dropped before the reply finished \(no data for \d+s\)/);
      expect(post).toHaveBeenCalledTimes(1);
    });

    it('leaves a server-reported error alone: it is not a drop', async () => {
      const stream = new PassThrough();
      const { instance, post } = sequentialAxios([stream, new PassThrough()]);

      const done = streamCompletion(instance, '/c', REQUEST, () => {});
      stream.write(frame({ type: 'error', message: 'insufficient credits' }));

      await expect(done).rejects.toThrow('insufficient credits');
      expect(post).toHaveBeenCalledTimes(1);
    });
  });

  it('asks for a stream, declaring no tools when the caller passes none', async () => {
    const stream = new PassThrough();
    const { instance, post } = fakeAxios(stream);

    const done = streamCompletion(instance, '/c', REQUEST, () => {});
    stream.write(frame('[DONE]'));
    await done;

    const [url, body, config] = post.mock.calls[0];
    expect(url).toBe('/c');
    expect(body).toMatchObject({ model: 'm', options: { stream: true, tools: [] } });
    expect(body).not.toHaveProperty('max_tokens');
    expect(body.options).not.toHaveProperty('thinking');
    expect(config.responseType).toBe('stream');
    expect(config.timeout).toBe(COMPLETION_HEADER_TIMEOUT_MS);
  });

  it('sends an output ceiling as the top-level max_tokens the endpoint normalizes', async () => {
    const stream = new PassThrough();
    const { instance, post } = fakeAxios(stream);

    const done = streamCompletion(instance, '/c', { ...REQUEST, maxTokens: 16_384 }, () => {});
    stream.write(frame('[DONE]'));
    await done;

    expect(post.mock.calls[0][1]).toMatchObject({ max_tokens: 16_384 });
  });

  it('sends the session id so the server ledger can tie the spend to the conversation', async () => {
    const stream = new PassThrough();
    const { instance, post } = fakeAxios(stream);

    const done = streamCompletion(instance, '/c', { ...REQUEST, sessionId: 'session-1' }, () => {});
    stream.write(frame('[DONE]'));
    await done;

    expect(post.mock.calls[0][1]).toMatchObject({ sessionId: 'session-1' });
  });

  it('asks for readable reasoning only when told to', async () => {
    const stream = new PassThrough();
    const { instance, post } = fakeAxios(stream);

    const done = streamCompletion(instance, '/c', { ...REQUEST, thinking: true }, () => {});
    stream.write(frame('[DONE]'));
    await done;

    expect(post.mock.calls[0][1].options.thinking).toEqual({ enabled: true });
  });

  it('forwards declared tools in the envelope the endpoint expects', async () => {
    const stream = new PassThrough();
    const { instance, post } = fakeAxios(stream);
    const tools = [{ toolSchema: { name: 'file_read', description: 'x', parameters: { type: 'object' } } }];

    const done = streamCompletion(instance, '/c', { ...REQUEST, tools }, () => {});
    stream.write(frame('[DONE]'));
    await done;

    expect(post.mock.calls[0][1].options.tools).toEqual(tools);
  });

  it('passes structured tool_result content through untouched', async () => {
    const stream = new PassThrough();
    const { instance, post } = fakeAxios(stream);
    const content = [{ type: 'tool_result', tool_use_id: 'c1', content: 'result' }];

    const done = streamCompletion(instance, '/c', { model: 'm', messages: [{ role: 'user', content }] }, () => {});
    stream.write(frame('[DONE]'));
    await done;

    expect(post.mock.calls[0][1].messages[0].content).toEqual(content);
  });

  it('keeps the local-only turn marker off the wire', async () => {
    const stream = new PassThrough();
    const { instance, post } = fakeAxios(stream);

    const done = streamCompletion(
      instance,
      '/c',
      {
        model: 'm',
        messages: [
          { role: 'system', content: 'sys', cacheSplitAt: 1 },
          { role: 'user', content: 'Image from the call above.', continuesTurn: true },
        ],
      },
      () => {}
    );
    stream.write(frame('[DONE]'));
    await done;

    expect(post.mock.calls[0][1].messages).toEqual([
      { role: 'system', content: 'sys' },
      { role: 'user', content: 'Image from the call above.' },
    ]);
  });

  it("describes a 403 as not allowed, with the server's words, rather than as an expired session", async () => {
    const post = vi.fn().mockRejectedValue(
      Object.assign(new Error('Request failed'), {
        isAxiosError: true,
        response: { status: 403, data: JSON.stringify({ message: 'Model not enabled for this organization' }) },
      })
    );
    const instance = { post } as unknown as AxiosInstance;

    const err = await streamCompletion(instance, '/c', REQUEST, () => {}).catch((caught: Error) => caught);

    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toBe('Model not enabled for this organization (status 403)');
  });

  it("keeps the server's errorCode on a refused request", async () => {
    const post = vi.fn().mockRejectedValue(
      Object.assign(new Error('Request failed'), {
        isAxiosError: true,
        response: {
          status: 422,
          data: JSON.stringify({ message: 'Out of credits', errorCode: 'insufficient_credits' }),
        },
      })
    );
    const instance = { post } as unknown as AxiosInstance;

    const err = await streamCompletion(instance, '/c', REQUEST, () => {}).catch((caught: Error) => caught);

    expect(err).toMatchObject({ message: 'Out of credits (status 422)', errorCode: 'insufficient_credits' });
  });

  it.each(['ECONNABORTED', 'ETIMEDOUT'])(
    'describes a %s header timeout as a slow server and a stopped turn, not the raw axios text',
    async code => {
      const post = vi.fn().mockRejectedValue(new AxiosError('timeout of 120000ms exceeded', code));
      const instance = { post } as unknown as AxiosInstance;

      const err = await streamCompletion(instance, '/c', REQUEST, () => {}).catch((caught: Error) => caught);

      expect((err as Error).message).toBe(
        'The Bike4Mind server took too long to start replying, so this turn stopped. Send your message again to continue.'
      );
    }
  );
});

describe('run attribution and request ids', () => {
  const RUN: CompletionRunAttribution = {
    runId: '7d0c8f3e-2b1a-4c5d-9e8f-0a1b2c3d4e5f',
    role: 'root',
    purpose: 'turn',
  };

  async function send(request: Parameters<typeof streamCompletion>[2]) {
    const stream = new PassThrough();
    const { instance, post } = fakeAxios(stream);
    const done = streamCompletion(instance, '/c', request, () => undefined);
    stream.end();
    await done;
    return post.mock.calls[0] as [string, Record<string, unknown>, { headers?: Record<string, string> }];
  }

  it('sends a fresh X-Request-ID on every request', async () => {
    const [, , first] = await send(REQUEST);
    const [, , second] = await send(REQUEST);
    const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
    expect(first.headers?.['X-Request-ID']).toMatch(uuid);
    expect(second.headers?.['X-Request-ID']).toMatch(uuid);
    expect(first.headers?.['X-Request-ID']).not.toBe(second.headers?.['X-Request-ID']);
  });

  it('sends run only when one is given', async () => {
    expect((await send({ ...REQUEST, run: RUN }))[1].run).toEqual(RUN);
    expect((await send(REQUEST))[1]).not.toHaveProperty('run');
  });

  function refused(status: number, body: unknown) {
    return vi.fn().mockRejectedValue(
      Object.assign(new Error('Request failed'), {
        isAxiosError: true,
        response: { status, data: JSON.stringify(body) },
      })
    );
  }

  it('raises RunNotFoundError for a 404 that names run_not_found', async () => {
    const post = refused(404, { error: 'Run not found', errorCode: 'run_not_found' });
    const err = await streamCompletion({ post } as unknown as AxiosInstance, '/c', { ...REQUEST, run: RUN }, () => {})
      .then(() => null)
      .catch((caught: unknown) => caught);
    expect(err).toBeInstanceOf(RunNotFoundError);
  });

  it('raises RunNotFoundError when the 404 envelope arrives as a stream, as it does for a streamed request', async () => {
    const body = JSON.stringify({ error: 'Run not found', errorCode: 'run_not_found' });
    const post = vi.fn().mockRejectedValue(
      Object.assign(new Error('Request failed'), {
        isAxiosError: true,
        response: { status: 404, data: Readable.from([Buffer.from(body.slice(0, 10)), Buffer.from(body.slice(10))]) },
      })
    );
    const err = await streamCompletion({ post } as unknown as AxiosInstance, '/c', { ...REQUEST, run: RUN }, () => {})
      .then(() => null)
      .catch((caught: unknown) => caught);
    expect(err).toBeInstanceOf(RunNotFoundError);
  });

  it('keeps any other 404 an ordinary request error', async () => {
    const post = refused(404, { error: 'Not found' });
    const err = await streamCompletion({ post } as unknown as AxiosInstance, '/c', REQUEST, () => {})
      .then(() => null)
      .catch((caught: unknown) => caught);
    expect(err).toBeInstanceOf(Error);
    expect(err).not.toBeInstanceOf(RunNotFoundError);
  });

  it.each(['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'ENETUNREACH', 'EHOSTUNREACH'])(
    'raises Bike4MindUnreachableError when no connection opens (%s)',
    async code => {
      const post = vi.fn().mockRejectedValue(Object.assign(new Error(code), { isAxiosError: true, code }));
      const err = await streamCompletion({ post } as unknown as AxiosInstance, '/c', REQUEST, () => {})
        .then(() => null)
        .catch((caught: unknown) => caught);
      expect(err).toBeInstanceOf(Bike4MindUnreachableError);
    }
  );

  it('keeps a reset connection an ordinary request error: it may have reached the server', async () => {
    const post = vi
      .fn()
      .mockRejectedValue(Object.assign(new Error('reset'), { isAxiosError: true, code: 'ECONNRESET' }));
    const err = await streamCompletion({ post } as unknown as AxiosInstance, '/c', REQUEST, () => {})
      .then(() => null)
      .catch((caught: unknown) => caught);
    expect(err).not.toBeInstanceOf(Bike4MindUnreachableError);
  });

  it('keeps a reply with a status, even a proxy 502, an ordinary request error', async () => {
    const post = refused(502, 'Bad Gateway');
    const err = await streamCompletion({ post } as unknown as AxiosInstance, '/c', REQUEST, () => {})
      .then(() => null)
      .catch((caught: unknown) => caught);
    expect(err).toBeInstanceOf(Error);
    expect(err).not.toBeInstanceOf(Bike4MindUnreachableError);
  });

  it('resends without the run once the server refuses it', async () => {
    const send = vi
      .fn<(run: CompletionRunAttribution | undefined) => Promise<string>>()
      .mockRejectedValueOnce(new RunNotFoundError())
      .mockResolvedValueOnce('ok');
    const onRejected = vi.fn();
    await expect(withRunFallback(RUN, send, onRejected)).resolves.toBe('ok');
    expect(send.mock.calls).toEqual([[RUN], [undefined]]);
    expect(onRejected).toHaveBeenCalledOnce();
  });

  it('passes any other failure through without resending', async () => {
    const send = vi.fn().mockRejectedValue(new Error('boom'));
    await expect(withRunFallback(RUN, send, vi.fn())).rejects.toThrow('boom');
    expect(send).toHaveBeenCalledOnce();
  });
});

describe('run budget refusals', () => {
  const RUN: CompletionRunAttribution = {
    runId: '7d0c8f3e-2b1a-4c5d-9e8f-0a1b2c3d4e5f',
    role: 'root',
    purpose: 'turn',
  };
  const REQUEST = { model: 'm', messages: [{ role: 'user' as const, content: 'hi' }] };
  const refusal = (status: number, body: unknown) =>
    vi.fn().mockRejectedValue(
      Object.assign(new Error('Request failed'), {
        isAxiosError: true,
        response: { status, data: Readable.from([Buffer.from(JSON.stringify(body))]) },
      })
    );
  const caught = (post: ReturnType<typeof vi.fn>) =>
    streamCompletion({ post } as unknown as AxiosInstance, '/c', { ...REQUEST, run: RUN }, () => {})
      .then(() => null)
      .catch((error: unknown) => error);

  it('raises RunBudgetExhaustedError for a 422 that names run_budget_exhausted', async () => {
    const err = await caught(refusal(422, { error: 'Run budget used', errorCode: 'run_budget_exhausted' }));
    expect(err).toBeInstanceOf(RunBudgetExhaustedError);
  });

  it('keeps a 422 for the account balance an ordinary request error', async () => {
    const err = await caught(refusal(422, { error: 'Not enough credits', errorCode: 'insufficient_credits' }));
    expect(err).not.toBeInstanceOf(RunBudgetExhaustedError);
  });

  it('never resends a budgeted run without it', async () => {
    const send = vi
      .fn<(run: CompletionRunAttribution | undefined) => Promise<string>>()
      .mockRejectedValue(new RunNotFoundError());
    const onRejected = vi.fn();
    await expect(withRunFallback(RUN, send, onRejected, { budgeted: true })).rejects.toBeInstanceOf(RunNotFoundError);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('passes a budget refusal straight through, with no resend', async () => {
    const send = vi
      .fn<(run: CompletionRunAttribution | undefined) => Promise<string>>()
      .mockRejectedValue(new RunBudgetExhaustedError());
    await expect(withRunFallback(RUN, send, vi.fn())).rejects.toBeInstanceOf(RunBudgetExhaustedError);
    expect(send).toHaveBeenCalledTimes(1);
  });
});

describe('streamCompletion through the shared authenticated client', () => {
  function unexpired(accessToken: string): AuthTokens {
    return {
      accessToken,
      refreshToken: `refresh-${accessToken}`,
      expiresAt: new Date(Date.now() + 600_000).toISOString(),
      userId: 'user-1',
    };
  }

  /** The desktop's client settings over an in-memory store; `respond` plays the server. */
  function client(respond: (config: InternalAxiosRequestConfig) => Promise<AxiosResponse>) {
    let stored: AuthTokens | null = unexpired('access-0');
    const tokenStore: TokenStore = {
      getAuthTokens: async () => stored,
      setAuthTokens: async next => {
        stored = next;
      },
      clearAuthTokens: async () => {
        stored = null;
      },
      isAuthenticated: async () => stored !== null,
    };
    const refreshToken = vi.fn(async () => ({
      access_token: 'access-1',
      refresh_token: 'refresh-1',
      token_type: 'Bearer',
      expires_in: 1800,
    }));
    const api = new AuthenticatedApiClient({
      baseUrl: 'https://b4m.example.com',
      tokenStore,
      oauthClient: { refreshToken } as unknown as RefreshingOAuthClient,
      logger: { debug: vi.fn(), warn: vi.fn(), error: vi.fn() },
      reauthMessages: { refreshFailed: 'refresh failed', stillUnauthorized: 'still unauthorized' },
      refreshUnexpiredOn401: true,
    });
    const adapter = vi.fn(respond);
    api.getAxiosInstance().defaults.adapter = adapter as unknown as AxiosAdapter;
    return { axios: api.getAxiosInstance(), adapter, refreshToken };
  }

  function sseResponse(config: InternalAxiosRequestConfig, body: string): AxiosResponse {
    const stream = new PassThrough();
    stream.end(body);
    return { data: stream, status: 200, statusText: 'OK', headers: {}, config } as AxiosResponse;
  }

  function unauthorized(config: InternalAxiosRequestConfig): AxiosError {
    const body = new PassThrough();
    body.end('{"error":"Unauthorized"}');
    return new AxiosError('Request failed with status code 401', 'ERR_BAD_REQUEST', config, {}, {
      data: body,
      status: 401,
      statusText: 'Unauthorized',
      headers: {},
      config,
    } as AxiosResponse);
  }

  it('refreshes and retries a 401 that arrives before anything streamed', async () => {
    const { axios, adapter, refreshToken } = client(async config => {
      if (config.headers.Authorization !== 'Bearer access-1') throw unauthorized(config);
      return sseResponse(config, frame({ type: 'content', text: 'hello' }) + frame('[DONE]'));
    });
    const events: CompletionStreamEvent[] = [];

    await streamCompletion(axios, '/c', REQUEST, event => events.push(event));

    expect(refreshToken).toHaveBeenCalledTimes(1);
    expect(adapter).toHaveBeenCalledTimes(2);
    expect(events).toEqual([{ type: 'content', text: 'hello' }]);
  });

  it('does not retry once the reply has started streaming', async () => {
    const { axios, adapter, refreshToken } = client(async config =>
      sseResponse(
        config,
        frame({ type: 'content', text: 'partial' }) + frame({ type: 'error', message: 'Unauthorized' })
      )
    );
    const events: CompletionStreamEvent[] = [];

    await expect(streamCompletion(axios, '/c', REQUEST, event => events.push(event))).rejects.toThrow('Unauthorized');

    expect(events).toEqual([{ type: 'content', text: 'partial' }]);
    expect(adapter).toHaveBeenCalledTimes(1);
    expect(refreshToken).not.toHaveBeenCalled();
  });

  it("passes an unrecoverable session through as the client's own error, not a status line", async () => {
    const { axios, adapter } = client(async config => {
      throw unauthorized(config);
    });

    const err = await streamCompletion(axios, '/c', REQUEST, () => {}).catch((caught: unknown) => caught);

    expect(err).toBeInstanceOf(SessionRevokedError);
    expect(adapter).toHaveBeenCalledTimes(2);
  });

  it("waits longer than the shared client's timeout for headers, and sends a timed-out request only once", async () => {
    const { axios, adapter } = client(async config => {
      throw new AxiosError(`timeout of ${config.timeout}ms exceeded`, 'ECONNABORTED', config);
    });
    axios.defaults.timeout = 30_000;

    const err = await streamCompletion(axios, '/c', REQUEST, () => {}).catch((caught: Error) => caught);

    expect(adapter).toHaveBeenCalledTimes(1);
    expect(adapter.mock.calls[0][0].timeout).toBe(COMPLETION_HEADER_TIMEOUT_MS);
    expect((err as Error).message).toMatch(/took too long to start replying/);
  });
});

describe('withCacheBreakpoints', () => {
  const history = [
    { role: 'system' as const, content: 'sys' },
    { role: 'user' as const, content: 'one' },
    { role: 'assistant' as const, content: [{ type: 'tool_use' }] },
    { role: 'user' as const, content: [{ type: 'tool_result' }] },
  ];

  it('marks the system message and the last message, and nothing between', () => {
    expect(withCacheBreakpoints(history).map(message => message.cache)).toEqual([true, undefined, undefined, true]);
  });

  it('sends a system prompt with a per-session tail as a cached shared block and the tail after it', () => {
    const split = [{ role: 'system' as const, content: 'shared\ntail', cacheSplitAt: 7 }, ...history.slice(1)];
    expect(withCacheBreakpoints(split).slice(0, 3)).toEqual([
      { role: 'system', content: 'shared\n', cache: true },
      { role: 'system', content: 'tail' },
      { role: 'user', content: 'one' },
    ]);
  });

  it('keeps one block when the split leaves nothing after it', () => {
    const whole = [{ role: 'system' as const, content: 'sys', cacheSplitAt: 3 }, ...history.slice(1)];
    expect(withCacheBreakpoints(whole)[0]).toEqual({ role: 'system', content: 'sys', cache: true });
  });

  it('never touches the messages it was given', () => {
    const stamped = withCacheBreakpoints(history);
    expect(history.some(message => 'cache' in message)).toBe(false);
    expect(stamped[3]).not.toBe(history[3]);
    expect(stamped[1]).toBe(history[1]);
  });

  it('moves the rolling breakpoint when the conversation grows', () => {
    const grown = [...history, { role: 'assistant' as const, content: 'two' }, { role: 'user' as const, content: 'x' }];
    const marked = withCacheBreakpoints(grown).flatMap((message, index) => (message.cache ? [index] : []));
    expect(marked).toEqual([0, 5]);
  });

  it('re-marks the previous rolling breakpoint only on the request right after a tool change', () => {
    const change = {
      role: 'system' as const,
      content: [{ type: 'tool_addition', tool: { type: 'tool_reference', name: 'file_read' } }],
    };
    const ended = [history[0], history[1], change];
    expect(withCacheBreakpoints(ended).flatMap((message, index) => (message.cache ? [index] : []))).toEqual([0, 1]);
    const next = [...ended, { role: 'assistant' as const, content: 'a' }, { role: 'user' as const, content: 'b' }];
    expect(withCacheBreakpoints(next).flatMap((message, index) => (message.cache ? [index] : []))).toEqual([0, 1, 4]);
    const later = [...next, { role: 'assistant' as const, content: 'c' }, { role: 'user' as const, content: 'd' }];
    expect(withCacheBreakpoints(later).flatMap((message, index) => (message.cache ? [index] : []))).toEqual([0, 6]);
  });

  it('never marks a message that ends on a reasoning block, and moves back to one that can carry it', () => {
    const withThinking = [
      ...history,
      {
        role: 'assistant' as const,
        content: [
          { type: 'text', text: 'hm' },
          { type: 'thinking', thinking: 'x' },
        ],
      },
    ];
    expect(withCacheBreakpoints(withThinking).map(message => message.cache)).toEqual([
      true,
      undefined,
      undefined,
      true,
      undefined,
    ]);
    const redacted = [...history, { role: 'assistant' as const, content: [{ type: 'redacted_thinking', data: 'x' }] }];
    expect(withCacheBreakpoints(redacted).at(-1)?.cache).toBeUndefined();
  });

  it('marks the last text block case: a thinking block earlier in the last message is fine', () => {
    const mixed = [
      ...history,
      {
        role: 'assistant' as const,
        content: [
          { type: 'thinking', thinking: 'x' },
          { type: 'text', text: 'hi' },
        ],
      },
    ];
    expect(withCacheBreakpoints(mixed).at(-1)?.cache).toBe(true);
  });

  it('sends the flag on the wire and nothing for a message without it', async () => {
    const stream = new PassThrough();
    const { instance, post } = fakeAxios(stream);
    const done = streamCompletion(instance, '/c', { model: 'm', messages: withCacheBreakpoints(history) }, () => {});
    stream.write(frame('[DONE]'));
    await done;
    const body = post.mock.calls[0][1] as { messages: { cache?: boolean }[] };
    expect(body.messages.map(message => message.cache)).toEqual([true, undefined, undefined, true]);
  });
});

describe('supportsPromptCache', () => {
  const models = [
    { id: 'a', name: 'A', backend: 'anthropic' },
    { id: 'b', name: 'B', backend: 'bedrock' },
    { id: 'c', name: 'C' },
  ];

  it('is true only for a model the catalog says is served by direct Anthropic', () => {
    expect(supportsPromptCache(models, 'a')).toBe(true);
    expect(supportsPromptCache(models, 'b')).toBe(false);
    expect(supportsPromptCache(models, 'c')).toBe(false);
    expect(supportsPromptCache(models, 'missing')).toBe(false);
    expect(supportsPromptCache([], 'a')).toBe(false);
  });
});

describe('streamCompletion error records', () => {
  const REQ = { ...REQUEST, sessionId: 'sess-1' };
  const errors = () => devLog.snapshot().records.filter(record => record.tags.includes('errors'));

  function rejects(status: number, data: string) {
    return vi
      .fn()
      .mockRejectedValue(
        Object.assign(new Error('Request failed'), { isAxiosError: true, response: { status, data } })
      );
  }

  it('logs a failed response with status, error code and the sent request id, with no window open', async () => {
    devLog.clear();
    const post = rejects(400, JSON.stringify({ message: 'Too long', errorCode: 'context_length_exceeded' }));
    const err = (await streamCompletion({ post } as unknown as AxiosInstance, '/c', REQ, () => {}).catch(
      (caught: Error) => caught
    )) as Error;

    const [record, ...rest] = errors();
    expect(rest).toHaveLength(0);
    expect(record.tags).toEqual(['chat-stream', 'errors']);
    expect(record.message).toBe(err.message);
    expect(record.fields).toMatchObject({
      source: 'request',
      operation: 'completion',
      status: 400,
      errorCode: 'context_length_exceeded',
      requestId: post.mock.calls[0][2].headers['X-Request-ID'],
      model: 'm',
      session: 'sess-1',
    });
  });

  it('bounds and redacts a non-JSON error body instead of storing it whole', async () => {
    devLog.clear();
    const page = `<html>Bearer abcdefghijklmnop1234567890 ${'x'.repeat(5000)}</html>`;
    const post = rejects(502, page);
    const err = (await streamCompletion({ post } as unknown as AxiosInstance, '/c', REQ, () => {}).catch(
      (caught: Error) => caught
    )) as Error;
    const [record] = errors();
    expect(record.fields?.status).toBe(502);
    expect(err.message).toContain('abcdefghijklmnop');
    expect(record.message.startsWith('<html>Bearer [redacted]')).toBe(true);
    expect(record.message).not.toContain('abcdefghijklmnop');
  });

  it('logs a provider error delivered inside a 200 stream', async () => {
    devLog.clear();
    const stream = new PassThrough();
    const { instance, post } = fakeAxios(stream);
    const done = streamCompletion(instance, '/c', REQ, () => {}).catch(() => undefined);
    stream.write(frame({ type: 'error', message: 'Model provider returned an error (upstream 502)' }));
    await done;

    expect(errors()).toHaveLength(1);
    const [record] = errors();
    expect(record.tags).toEqual(['chat-stream', 'errors']);
    expect(record.message).toContain('Model provider returned an error (upstream 502)');
    expect(record.fields).toMatchObject({ source: 'stream', session: 'sess-1' });
    expect(record.fields?.requestId).toBe(post.mock.calls[0][2].headers['X-Request-ID']);
  });

  it('logs an idle timeout as a transport error', async () => {
    devLog.clear();
    const { instance, post } = fakeAxios(new PassThrough());
    const err = (await streamCompletion(instance, '/c', REQ, () => {}, undefined, { idleTimeoutMs: 30 }).catch(
      (caught: Error) => caught
    )) as Error;
    const [record, ...rest] = errors();
    expect(rest).toHaveLength(0);
    expect(record.tags).toEqual(['chat-stream', 'errors']);
    expect(record.fields?.source).toBe('transport');
    expect(record.message).toBe('no data for 0s');
    expect(err.message).toContain('no data for 0s');
    expect(record.fields?.requestId).toBe(post.mock.calls[0][2].headers['X-Request-ID']);
  });

  it('does not log a user abort mid-stream', async () => {
    devLog.clear();
    const controller = new AbortController();
    const stream = new PassThrough();
    const { instance } = fakeAxios(stream);
    const done = streamCompletion(instance, '/c', REQ, () => {}, controller.signal).catch(() => undefined);
    stream.write(frame({ type: 'content', text: 'hi' }));
    await new Promise(resolve => setTimeout(resolve, 0));
    controller.abort();
    await done;
    expect(errors()).toHaveLength(0);
  });

  it('does not log a request cancelled in flight', async () => {
    devLog.clear();
    const controller = new AbortController();
    const post = vi.fn().mockImplementation(async () => {
      controller.abort();
      throw Object.assign(new Error('canceled'), { isAxiosError: true, code: 'ERR_CANCELED' });
    });
    await streamCompletion({ post } as unknown as AxiosInstance, '/c', REQ, () => {}, controller.signal).catch(
      () => undefined
    );
    expect(errors()).toHaveLength(0);
  });
});
