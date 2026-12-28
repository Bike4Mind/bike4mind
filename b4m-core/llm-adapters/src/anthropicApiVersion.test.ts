import Anthropic from '@anthropic-ai/sdk';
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
