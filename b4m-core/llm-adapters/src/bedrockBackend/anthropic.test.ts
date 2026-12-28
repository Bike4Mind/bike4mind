/**
 * Regression test for the Bedrock prompt-caching guard.
 *
 * AWS Bedrock did not retrofit prompt caching support to the OG Claude 3 Haiku
 * (`anthropic.claude-3-haiku-20240307-v1:0`) or the v1 Claude 3.5 Sonnet
 * (`anthropic.claude-3-5-sonnet-20240620-v1:0`). Sending `cache_control` to
 * those endpoints returns:
 *
 *   tools.N.cache_control: Extra inputs are not permitted
 *
 * ...and the assistant turn never resolves. Models in BEDROCK_NO_PROMPT_CACHING_MODELS
 * must NOT receive `cache_control` markers anywhere in the request body, even when
 * `cacheStrategy.enableCaching` is true. Caching-capable Bedrock Claude models MUST
 * still receive the markers (otherwise we silently regress caching).
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { ChatModels, ModelBackend, type ICacheStrategy, type ModelInfo } from '@bike4mind/common';
import { Logger } from '@bike4mind/observability';
import AnthropicBedrockBackend from './anthropic';
import type { IMessage } from '@bike4mind/common';
import type { ICompletionOptionTools } from '../backend';

const backend = new AnthropicBedrockBackend();

const messages: IMessage[] = [
  { role: 'user', content: 'Hello' },
  { role: 'assistant', content: 'Hi there!' },
  { role: 'user', content: 'What is 2+2?' },
];

const cacheStrategy: ICacheStrategy = {
  enableCaching: true,
  cacheSystemPrompt: true,
  cacheTools: true,
  cacheConversationHistory: true,
  cacheTTL: '5m',
};

const tools: ICompletionOptionTools[] = [
  {
    toolFn: async () => '{}',
    toolSchema: {
      name: 'get_weather',
      description: 'Get the current weather',
      parameters: {
        type: 'object',
        properties: { location: { type: 'string', description: 'City name' } },
        required: ['location'],
      },
    },
  },
];

function bodyOf(model: string) {
  const payload = backend.getPayload(model, messages, { cacheStrategy, tools, maxTokens: 1024 });
  return JSON.parse(payload.body) as Record<string, unknown>;
}

describe('AnthropicBedrockBackend prompt caching guard (#8322)', () => {
  it('does NOT attach cache_control for Claude 3 Haiku on Bedrock', () => {
    const body = bodyOf(ChatModels.CLAUDE_3_HAIKU_BEDROCK);
    expect(JSON.stringify(body)).not.toContain('cache_control');
  });

  it('does NOT attach cache_control for Claude 3.5 Sonnet v1 on Bedrock', () => {
    const body = bodyOf(ChatModels.CLAUDE_3_5_SONNET_BEDROCK);
    expect(JSON.stringify(body)).not.toContain('cache_control');
  });

  it('DOES attach cache_control for caching-capable Bedrock Claude (3.5 Haiku)', () => {
    const body = bodyOf(ChatModels.CLAUDE_3_5_HAIKU_BEDROCK);
    expect(JSON.stringify(body)).toContain('cache_control');
  });

  it('DOES attach cache_control for caching-capable Bedrock Claude (3.7 Sonnet)', () => {
    const body = bodyOf(ChatModels.CLAUDE_3_7_SONNET_BEDROCK);
    expect(JSON.stringify(body)).toContain('cache_control');
  });
});

describe('AnthropicBedrockBackend current inference profiles', () => {
  const profiles = [
    [ChatModels.CLAUDE_5_OPUS_BEDROCK, 5, 25],
    [ChatModels.CLAUDE_5_5_OPUS_BEDROCK, 4, 20],
    [ChatModels.CLAUDE_5_5_SONNET_BEDROCK, 2, 10],
    [ChatModels.CLAUDE_FABLE_5_BEDROCK, 10, 50],
    [ChatModels.CLAUDE_FABLE_5_1_BEDROCK, 10, 50],
  ] as const;

  it.each(profiles)('lists %s as an adaptive-thinking Bedrock model', async (id, input, output) => {
    const model = (await backend.getModelInfo()).find(candidate => candidate.id === id);

    expect(model).toMatchObject({
      id,
      backend: 'bedrock',
      can_think: true,
      thinkingStyle: 'adaptive',
      rank: expect.any(Number),
    });
    expect(model?.pricing[1_000_000]).toMatchObject({ input: input / 1_000_000, output: output / 1_000_000 });
  });

  it.each([ChatModels.CLAUDE_FABLE_5_BEDROCK, ChatModels.CLAUDE_FABLE_5_1_BEDROCK])(
    'lists %s disabled, naming the aws_review data-retention mode it needs',
    async id => {
      const model = (await backend.getModelInfo()).find(candidate => candidate.id === id);

      expect(model).toMatchObject({ disabled: true, disabledReason: expect.stringContaining('aws_review') });
    }
  );

  it('lists Opus 4.1 disabled with its Legacy reason', async () => {
    const model = (await backend.getModelInfo()).find(candidate => candidate.id === ChatModels.CLAUDE_4_1_OPUS_BEDROCK);

    expect(model).toMatchObject({
      disabled: true,
      disabledReason: 'Legacy on Bedrock; account access lapsed after inactivity',
    });
  });

  it('prices Opus 5.5 cache hits at 0.05x input ($0.20 / 1M), not the default 0.1x', async () => {
    const model = (await backend.getModelInfo()).find(candidate => candidate.id === ChatModels.CLAUDE_5_5_OPUS_BEDROCK);

    expect(model?.pricing[1_000_000]?.cache_read).toBe(0.2 / 1_000_000);
  });

  it('prices Sonnet 5.5 cache hits at 0.05x input ($0.10 / 1M), not the default 0.1x', async () => {
    const model = (await backend.getModelInfo()).find(
      candidate => candidate.id === ChatModels.CLAUDE_5_5_SONNET_BEDROCK
    );

    expect(model?.pricing[1_000_000]?.cache_read).toBe(0.1 / 1_000_000);
  });

  it('prices Fable 5.1 cache hits at 0.025x input ($0.25 / 1M), not the default 0.1x', async () => {
    const model = (await backend.getModelInfo()).find(
      candidate => candidate.id === ChatModels.CLAUDE_FABLE_5_1_BEDROCK
    );

    expect(model?.pricing[1_000_000]?.cache_read).toBe(0.25 / 1_000_000);
  });

  it('leaves Fable 5 on the 0.1x default, matching the published $1.00 / 1M cache read', async () => {
    const model = (await backend.getModelInfo()).find(candidate => candidate.id === ChatModels.CLAUDE_FABLE_5_BEDROCK);

    expect(model?.pricing[1_000_000]?.cache_read).toBeUndefined();
  });

  it('lists Haiku 5.5 as an adaptive Bedrock model priced by prompt length ($0.10/$0.50, then $0.50/$2.50 over 100K)', async () => {
    const model = (await backend.getModelInfo()).find(
      candidate => candidate.id === ChatModels.CLAUDE_5_5_HAIKU_BEDROCK
    );

    expect(model).toMatchObject({ backend: 'bedrock', can_think: true, thinkingStyle: 'adaptive' });
    expect(model?.pricing[100_000]).toEqual({ input: 0.1 / 1_000_000, output: 0.5 / 1_000_000 });
    expect(model?.pricing[1_000_000]).toEqual({ input: 0.5 / 1_000_000, output: 2.5 / 1_000_000 });
  });

  it('omits sampling parameters for Haiku 5.5', () => {
    const body = JSON.parse(
      backend.getPayload(ChatModels.CLAUDE_5_5_HAIKU_BEDROCK, [{ role: 'user', content: 'Hello' }], {
        temperature: 0.2,
        topP: 0.8,
        topK: 5,
      }).body
    ) as Record<string, unknown>;

    expect(body).not.toHaveProperty('temperature');
    expect(body).not.toHaveProperty('top_p');
    // The Bedrock Anthropic body never carries top_k for any model; native top_k gating is pinned in anthropicBackend.dispatchModel.test.ts
    expect(body).not.toHaveProperty('top_k');
  });

  it('lists every model as taking no sampling params', async () => {
    const models = await backend.getModelInfo();
    expect(models.filter(model => model.acceptsSamplingParams !== false)).toEqual([]);
  });

  it.each([undefined, { enabled: true, budget_tokens: 2000 }])(
    'omits sampling parameters for a legacy-thinking model (thinking: %o)',
    thinking => {
      const body = JSON.parse(
        backend.getPayload(ChatModels.CLAUDE_4_5_SONNET_BEDROCK, [{ role: 'user', content: 'Hello' }], {
          temperature: 0.2,
          topP: 0.8,
          topK: 5,
          thinking,
        }).body
      ) as Record<string, unknown>;

      if (thinking) expect(body.thinking).toMatchObject({ type: 'enabled' });
      expect(body).not.toHaveProperty('temperature');
      expect(body).not.toHaveProperty('top_p');
      expect(body).not.toHaveProperty('top_k');
    }
  );

  it('keeps sampling parameters for a catalog-only model that does not opt out', () => {
    const catalogBackend = new AnthropicBedrockBackend();
    catalogBackend.setDispatchModel({
      id: 'anthropic.claude-sonnet-9' as ModelInfo['id'],
      type: 'text',
      name: 'Claude Sonnet 9',
      backend: ModelBackend.Bedrock,
      contextWindow: 200_000,
      max_tokens: 64_000,
      supportsImageVariation: false,
      pricing: {},
    });
    const body = JSON.parse(
      catalogBackend.getPayload('anthropic.claude-sonnet-9', [{ role: 'user', content: 'Hello' }], {
        temperature: 0.2,
      }).body
    ) as Record<string, unknown>;

    expect(body.temperature).toBe(0.2);
  });

  it.each(profiles)('omits sampling parameters for %s', (id, _input, _output) => {
    const body = JSON.parse(
      backend.getPayload(id, [{ role: 'user', content: 'Hello' }], { temperature: 0.2, topP: 0.8, topK: 5 }).body
    ) as Record<string, unknown>;

    expect(body).not.toHaveProperty('temperature');
    expect(body).not.toHaveProperty('top_p');
    expect(body).not.toHaveProperty('top_k');
  });
});

/**
 * Characterization test for `translateStreamChunk` and its 11 stream type-guards.
 * These are the surface the `any`->`unknown`+`isRecord` refactor touched, and had no
 * prior runtime coverage (the streaming suites override `translateStreamChunk` in a
 * test subclass). Feeds representative raw Bedrock chunks and asserts the decoded
 * output, plus the malformed-input paths that must not throw.
 */
describe('translateStreamChunk', () => {
  // Fresh instance per test - the backend carries stateful `isInThinkingBlock`, so a
  // shared instance would leak thinking-block state across cases.
  let backend: AnthropicBedrockBackend;
  beforeEach(() => {
    backend = new AnthropicBedrockBackend();
  });
  const first = (chunk: unknown) => backend.translateStreamChunk('claude', chunk).chunk?.choices[0];

  it('message_start surfaces input/cache usage', () => {
    const r = backend.translateStreamChunk('claude', {
      type: 'message_start',
      message: { usage: { input_tokens: 10, cache_read_input_tokens: 2, cache_creation_input_tokens: 3 } },
    });
    expect(r.done).toBe(false);
    expect(r.chunk?.choices[0].usage?.input_tokens).toBe(10);
  });

  it('message_start does not forward the placeholder output_tokens', () => {
    // base.ts keys its stopped-call estimate on a 0 output count, so forwarding the
    // placeholder here would silently disable it - see the seed comment in anthropic.ts.
    const r = backend.translateStreamChunk('claude', {
      type: 'message_start',
      message: { usage: { input_tokens: 10, output_tokens: 1 } },
    });
    expect(r.chunk?.choices[0].usage?.output_tokens).toBeUndefined();
  });

  it('content_block_start tool_use surfaces the tool name + id', () => {
    const c = first({
      type: 'content_block_start',
      index: 0,
      content_block: { type: 'tool_use', name: 'get_weather', id: 'tool_1' },
    });
    expect(c?.tool).toEqual({ name: 'get_weather', id: 'tool_1' });
  });

  it('content_block_start thinking defers <think> to the first reasoning text', () => {
    expect(first({ type: 'content_block_start', index: 0, content_block: { type: 'thinking' } })?.chunkText).toBe('');
    expect(
      first({ type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'hmm' } })?.chunkText
    ).toBe('<think>hmm');
  });

  it('content_block_stop closes an open <think> block and resets thinking state', () => {
    // Same backend instance (isInThinkingBlock is stateful): open thinking, then stop.
    first({ type: 'content_block_start', index: 0, content_block: { type: 'thinking' } });
    first({ type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'hmm' } });
    expect(first({ type: 'content_block_stop', index: 0 })?.chunkText).toBe('</think>');
    // Flag reset - a subsequent stop with no open thinking block emits no close tag.
    expect(first({ type: 'content_block_stop', index: 0 })?.chunkText).toBe('');
  });

  it('content_block_stop with no open thinking block emits no close tag', () => {
    expect(first({ type: 'content_block_stop', index: 0 })?.chunkText).toBe('');
  });

  it('text_delta / input_json_delta / thinking_delta surface their payloads', () => {
    expect(first({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Hi' } })?.chunkText).toBe(
      'Hi'
    );
    expect(
      first({ type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{"a":' } })
        ?.chunkText
    ).toBe('{"a":');
    expect(
      first({ type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'hmm' } })?.chunkText
    ).toBe('hmm');
  });

  it('message_delta surfaces output tokens; message_stop ends the stream', () => {
    expect(first({ type: 'message_delta', usage: { output_tokens: 20 } })?.usage?.output_tokens).toBe(20);
    expect(backend.translateStreamChunk('claude', { type: 'message_stop' }).done).toBe(true);
  });

  it('message_delta carries the provider stop_reason onto the chunk', () => {
    // base.ts reads exactly this field to set CompletionInfo.stopReason, which is what
    // raises the truncation notice for a max_tokens cut-off.
    const r = backend.translateStreamChunk('claude', {
      type: 'message_delta',
      delta: { stop_reason: 'max_tokens' },
      usage: { output_tokens: 20 },
    });
    expect(r.chunk?.stopReason).toBe('max_tokens');
  });

  it('message_delta omits stopReason when the provider reports none', () => {
    const r = backend.translateStreamChunk('claude', {
      type: 'message_delta',
      delta: {},
      usage: { output_tokens: 20 },
    });
    expect(r.chunk?.stopReason).toBeUndefined();
  });

  it('does not throw on null / primitive / unknown-type chunks', () => {
    expect(() => backend.translateStreamChunk('claude', null)).not.toThrow();
    expect(() => backend.translateStreamChunk('claude', 'garbage')).not.toThrow();
    expect(backend.translateStreamChunk('claude', { type: 'nope' }).done).toBe(false);
  });
});

// This backend forwards user/assistant IMessage objects into body.messages largely as-is, unlike the
// ones that rebuild each wire message from role/content. `requiresTool` is ours - it decides whether a
// prompt survives a tools-dropped turn - and must never reach the provider.
describe('AnthropicBedrockBackend control-field stripping', () => {
  it('never forwards requiresTool into the request body', () => {
    const marked: IMessage[] = [
      { role: 'user', content: 'Hello', requiresTool: 'image_generation' },
      { role: 'assistant', content: 'Hi there!' },
    ];
    const payload = backend.getPayload(ChatModels.CLAUDE_3_5_HAIKU_BEDROCK, marked, {
      cacheStrategy,
      tools,
      maxTokens: 1024,
    });
    expect(payload.body).not.toContain('requiresTool');
    // The message itself must still be there - stripping the field, not the message.
    expect(payload.body).toContain('Hello');
  });
});

// This body is a native Anthropic request shape (image/source blocks), so a canonical
// `image_url` block - guaranteed by normalizeMultimodalMessages for wire-API callers,
// but also possible from any caller that forwards it unnormalized - needs translation
// here the same way anthropicBackend.ts translates it for the direct API.
describe('AnthropicBedrockBackend image content translation', () => {
  it('translates a canonical image_url block into a native image/source block', () => {
    const withImage: IMessage[] = [
      {
        role: 'user',
        content: [
          { type: 'text', text: 'what is this?' },
          { type: 'image_url', image_url: { url: 'data:image/png;base64,iVBORw0KGgo=' } },
        ] as never,
      },
    ];
    const body = bodyOfMessages(ChatModels.CLAUDE_3_5_HAIKU_BEDROCK, withImage);
    const message = (body.messages as Array<Record<string, unknown>>)[0];
    const content = message.content as Array<Record<string, unknown>>;
    expect(content[0]).toEqual({ type: 'text', text: 'what is this?' });
    expect(content[1]).toMatchObject({
      type: 'image',
      source: { type: 'base64', media_type: 'image/png', data: 'iVBORw0KGgo=' },
    });
  });

  it('survives as a placeholder rather than vanishing when an empty text block accompanies an untranslatable image', () => {
    const withUntranslatableImage: IMessage[] = [
      { role: 'user', content: 'What is 2+2?' },
      { role: 'assistant', content: '4' },
      {
        role: 'user',
        content: [
          { type: 'text', text: '' },
          { type: 'image_url', image_url: { url: 'ftp://x.test/a.png' } },
        ] as never,
      },
    ];
    const body = bodyOfMessages(ChatModels.CLAUDE_3_5_HAIKU_BEDROCK, withUntranslatableImage);
    const messages = body.messages as Array<Record<string, unknown>>;
    const last = messages[messages.length - 1];
    expect(last.role).toBe('user');
    expect(last.content).toMatchObject([{ type: 'text', text: '[image omitted: unsupported image format]' }]);
  });

  function bodyOfMessages(model: string, msgs: IMessage[]) {
    const payload = backend.getPayload(model, msgs, { cacheStrategy, tools, maxTokens: 1024 });
    return JSON.parse(payload.body) as Record<string, unknown>;
  }
});

describe('AnthropicBedrockBackend model id prefixing', () => {
  const messages: IMessage[] = [{ role: 'user', content: 'hi' }];

  it.each(['us.', 'eu.', 'apac.', 'global.'])('keeps a %s inference-profile id as is', scope => {
    const model = `${scope}anthropic.claude-sonnet-4-6`;
    expect(backend.getPayload(model, messages, { maxTokens: 1024 }).modelId).toBe(model);
  });

  it('prepends the anthropic vendor prefix to a bare model id', () => {
    expect(backend.getPayload('claude-sonnet-4-6', messages, { maxTokens: 1024 }).modelId).toBe(
      'anthropic.claude-sonnet-4-6'
    );
  });
});

describe('AnthropicBedrockBackend safety-classifier refusal fallback', () => {
  let backend: AnthropicBedrockBackend;
  beforeEach(() => {
    backend = new AnthropicBedrockBackend();
  });

  const refusalDelta = {
    type: 'message_delta',
    delta: { stop_reason: 'refusal' },
    usage: { output_tokens: 0 },
  };
  const refusalResponse = {
    id: 'msg_1',
    type: 'message',
    role: 'assistant',
    content: [],
    model: 'x',
    stop_reason: 'refusal',
    usage: { input_tokens: 1, output_tokens: 0 },
  };

  it('stream: throws a fallback-recognized error when Bedrock Fable refuses', () => {
    expect(() => backend.translateStreamChunk(ChatModels.CLAUDE_FABLE_5_BEDROCK, refusalDelta)).toThrow(
      /safety classifier refusal/
    );
  });

  it('non-stream: throws a fallback-recognized error when Bedrock Fable refuses', () => {
    expect(() => backend.translateChunk(ChatModels.CLAUDE_FABLE_5_1_BEDROCK, refusalResponse)).toThrow(
      /safety classifier refusal/
    );
  });

  it('warns before throwing the refusal, naming the model', () => {
    const warn = vi.spyOn(Logger.globalInstance, 'warn').mockImplementation(() => undefined);
    try {
      expect(() => backend.translateStreamChunk(ChatModels.CLAUDE_FABLE_5_BEDROCK, refusalDelta)).toThrow(
        /safety classifier refusal/
      );
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('Safety classifier refusal'), {
        model: ChatModels.CLAUDE_FABLE_5_BEDROCK,
      });
    } finally {
      warn.mockRestore();
    }
  });

  it('does not throw for a refusal from a model outside the fallback set', () => {
    expect(() => backend.translateStreamChunk(ChatModels.CLAUDE_5_OPUS_BEDROCK, refusalDelta)).not.toThrow();
    expect(() => backend.translateChunk(ChatModels.CLAUDE_5_OPUS_BEDROCK, refusalResponse)).not.toThrow();
  });

  it('settles a Bedrock Fable refusal when the caller has no fallback loop', () => {
    const settle = { settleRefusal: true };
    expect(
      backend.translateStreamChunk(ChatModels.CLAUDE_FABLE_5_BEDROCK, refusalDelta, settle).chunk?.stopReason
    ).toBe('refusal');
    expect(backend.translateChunk(ChatModels.CLAUDE_FABLE_5_1_BEDROCK, refusalResponse, settle).chunk?.stopReason).toBe(
      'refusal'
    );
  });
});

describe('AnthropicBedrockBackend non-streaming stop_reason', () => {
  const backend = new AnthropicBedrockBackend();

  const response = (stop_reason?: string) => ({
    id: 'msg_1',
    type: 'message',
    role: 'assistant',
    content: [{ type: 'text', text: 'answer' }],
    model: 'x',
    ...(stop_reason === undefined ? {} : { stop_reason }),
    usage: { input_tokens: 1, output_tokens: 2 },
  });

  it('carries stop_reason onto the chunk', () => {
    expect(backend.translateChunk('claude', response('max_tokens')).chunk?.stopReason).toBe('max_tokens');
  });

  it('passes a clean end_turn through unchanged', () => {
    // Only max_tokens / degenerate_repetition raise the truncation notice, so an
    // ordinary turn is truthful without being banner-eligible.
    expect(backend.translateChunk('claude', response('end_turn')).chunk?.stopReason).toBe('end_turn');
  });

  it('does not invent a stop reason when the provider omits it', () => {
    const result = backend.translateChunk('claude', response());

    expect(result.chunk).toBeDefined();
    expect(result.chunk).not.toHaveProperty('stopReason');
  });
});
