import Anthropic from '@anthropic-ai/sdk';
import { isRetryableError, isSdkRetriedConnectionError } from '@bike4mind/common';
import { describe, expect, it } from 'vitest';
import { ANTHROPIC_API_VERSION_HEADERS, type AnthropicSamplingParams } from './anthropicApiVersion';

const MESSAGE_RESPONSE = {
  id: 'msg_test',
  type: 'message',
  role: 'assistant',
  model: 'claude-sonnet-4-6',
  content: [{ type: 'text', text: 'ok' }],
  stop_reason: 'end_turn',
  stop_sequence: null,
  usage: { input_tokens: 1, output_tokens: 1 },
};

// Canary for SDK bumps: the pinned version must win over the SDK default, and sampling
// fields the 1.x types dropped must still reach the wire.
describe('ANTHROPIC_API_VERSION_HEADERS', () => {
  it('overrides the SDK default version and keeps sampling fields in the body', async () => {
    const requests: { headers: Headers; body: Record<string, unknown> }[] = [];
    const fetchStub: typeof fetch = async (_input, init) => {
      requests.push({ headers: new Headers(init?.headers), body: JSON.parse(String(init?.body)) });
      return new Response(JSON.stringify(MESSAGE_RESPONSE), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    };
    const client = new Anthropic({
      apiKey: 'test-key',
      maxRetries: 0,
      fetch: fetchStub,
      defaultHeaders: ANTHROPIC_API_VERSION_HEADERS,
    });

    const params: Anthropic.MessageCreateParamsNonStreaming & AnthropicSamplingParams = {
      model: 'claude-sonnet-4-6',
      max_tokens: 16,
      temperature: 0.4,
      top_p: 0.9,
      top_k: 40,
      messages: [{ role: 'user', content: 'hi' }],
    };
    await client.messages.create(params);

    expect(requests).toHaveLength(1);
    expect(requests[0].headers.get('anthropic-version')).toBe('2023-06-01');
    expect(requests[0].body).toMatchObject({ temperature: 0.4, top_p: 0.9, top_k: 40 });
  });
});

// Canary for the SDK error shapes that retry and fallback classification read
// (`isRetryableError`, `isSdkRetriedConnectionError` and the APIConnectionError name check in
// `shouldTriggerFallback`). If an SDK bump rewords these, those classifiers need updating too.
describe('Anthropic SDK connection error shapes', () => {
  it('reports an unreachable host as an exhausted APIConnectionError after its own retries', async () => {
    let fetchCalls = 0;
    const fetchStub: typeof fetch = async () => {
      fetchCalls++;
      const dns = Object.assign(new Error('getaddrinfo ENOTFOUND api.anthropic.com'), { code: 'ENOTFOUND' });
      throw new TypeError('fetch failed', { cause: dns });
    };
    const client = new Anthropic({ apiKey: 'test-key', maxRetries: 1, fetch: fetchStub });

    const error: unknown = await client.messages
      .create({ model: 'claude-sonnet-4-6', max_tokens: 16, messages: [{ role: 'user', content: 'hi' }] })
      .catch((e: unknown) => e);

    expect(error).toBeInstanceOf(Error);
    expect((error as Error).name).toBe('APIConnectionError');
    expect(isSdkRetriedConnectionError(error as Error)).toBe(true);
    expect(fetchCalls).toBe(2);
  });

  it('reports a dropped stream as a retryable transport error', async () => {
    const encoder = new TextEncoder();
    const fetchStub: typeof fetch = async () => {
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(
            encoder.encode(
              `event: message_start\ndata: ${JSON.stringify({ type: 'message_start', message: { ...MESSAGE_RESPONSE, content: [], stop_reason: null } })}\n\n`
            )
          );
          controller.error(new TypeError('terminated'));
        },
      });
      return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
    };
    const client = new Anthropic({ apiKey: 'test-key', maxRetries: 0, fetch: fetchStub });

    const stream = client.messages.stream({
      model: 'claude-sonnet-4-6',
      max_tokens: 16,
      messages: [{ role: 'user', content: 'hi' }],
    });
    const error: unknown = await stream.finalMessage().catch((e: unknown) => e);

    expect(error).toBeInstanceOf(Error);
    expect(isRetryableError(error as Error)).toBe(true);
    // isSdkRetriedConnectionError matches this shape too, but only stream iteration sees it,
    // outside any withRetry around an SDK call.
  });

  it('retries a dropped non-streaming body inside the SDK before reporting it', async () => {
    let fetchCalls = 0;
    const fetchStub: typeof fetch = async () => {
      fetchCalls++;
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('{"id":'));
          controller.error(new TypeError('terminated'));
        },
      });
      return new Response(body, { status: 200, headers: { 'content-type': 'application/json' } });
    };
    const client = new Anthropic({ apiKey: 'test-key', maxRetries: 1, fetch: fetchStub });

    const error: unknown = await client.messages
      .create({ model: 'claude-sonnet-4-6', max_tokens: 16, messages: [{ role: 'user', content: 'hi' }] })
      .catch((e: unknown) => e);

    expect(error).toBeInstanceOf(Error);
    expect(isSdkRetriedConnectionError(error as Error)).toBe(true);
    expect(fetchCalls).toBe(2);
  });
});
