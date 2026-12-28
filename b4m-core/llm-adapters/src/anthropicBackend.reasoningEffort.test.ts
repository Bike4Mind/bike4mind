/**
 * `reasoningEffort` on the Anthropic adapters (direct and Bedrock).
 *
 * The motivating failure: a completions caller asking claude-sonnet-5 for 800 tokens got
 * none back, because the model thinks adaptively by default and spent the whole budget
 * reasoning. `none` has to switch thinking off without touching the caller's max_tokens.
 */

import { describe, it, expect } from 'vitest';
import { ChatModels, type IMessage } from '@bike4mind/common';
import { AnthropicBackend } from './anthropicBackend';
import AnthropicBedrockBackend from './bedrockBackend/anthropic';
import type { ICompletionOptions } from './backend';

const SENTINEL = new Error('captured-params-sentinel');

function buildBackend() {
  const backend = new AnthropicBackend('test-key');
  const captured: Record<string, unknown>[] = [];
  const capture = (apiParams: Record<string, unknown>) => {
    captured.push(apiParams);
    throw SENTINEL;
  };
  (backend as unknown as { _api: unknown })._api = {
    messages: { create: async (apiParams: Record<string, unknown>) => capture(apiParams), stream: capture },
  };
  return { backend, getCaptured: () => captured };
}

async function run(model: string, options: Partial<ICompletionOptions>) {
  const { backend, getCaptured } = buildBackend();
  try {
    await backend.complete(
      model,
      [{ role: 'user', content: 'hi' }],
      { stream: true, ...options },
      async () => undefined
    );
  } catch (err) {
    if (err !== SENTINEL) throw err;
  }
  // isThinkingEnabled drives replaying thinking blocks on a tool turn; the API 400s without them.
  const thinkingEnabled = (backend as unknown as { isThinkingEnabled: boolean }).isThinkingEnabled;
  return { request: getCaptured()[0], thinkingEnabled };
}

async function requestFor(model: string, options: Partial<ICompletionOptions>): Promise<Record<string, unknown>> {
  return (await run(model, options)).request;
}

const jsonSchemaFormat: ICompletionOptions['responseFormat'] = {
  type: 'json_schema',
  json_schema: { name: 'answer', schema: { type: 'object', properties: {} }, strict: true },
};

const weatherTool: NonNullable<ICompletionOptions['tools']>[number] = {
  toolFn: async () => '',
  toolSchema: {
    name: 'get_weather',
    description: 'Get the weather',
    parameters: { type: 'object', properties: {} },
  },
};

describe('AnthropicBackend reasoningEffort', () => {
  it('switches thinking off for `none` and keeps the caller max_tokens', async () => {
    const request = await requestFor(ChatModels.CLAUDE_5_SONNET, { reasoningEffort: 'none', maxTokens: 800 });

    expect(request.thinking).toEqual({ type: 'disabled' });
    expect(request.output_config).toBeUndefined();
    expect(request.max_tokens).toBe(800);
  });

  it('sends adaptive thinking at the requested effort', async () => {
    const request = await requestFor(ChatModels.CLAUDE_5_OPUS, { reasoningEffort: 'low', maxTokens: 2000 });

    expect(request.thinking).toEqual({ type: 'adaptive' });
    expect(request.output_config).toEqual({ effort: 'low' });
    expect(request.max_tokens).toBe(2000);
  });

  it('sends a clamped thinking budget to a legacy model, with no temperature or top_p', async () => {
    const request = await requestFor(ChatModels.CLAUDE_4_5_SONNET, {
      reasoningEffort: 'high',
      maxTokens: 8192,
      temperature: 0.2,
      topP: 0.9,
    });

    expect(request.thinking).toEqual({ type: 'enabled', budget_tokens: 7192 });
    expect(request).not.toHaveProperty('temperature');
    expect(request).not.toHaveProperty('top_p');
    expect(request.max_tokens).toBe(8192);
  });

  // The desktop sends thinking on every turn and its effort picker rides on reasoningEffort, so
  // the request keeps thinking on and the effort sizes it (resolveAnthropicEffort).
  it('keeps an explicit thinking request on and sizes it from reasoningEffort', async () => {
    const off = await requestFor(ChatModels.CLAUDE_5_SONNET, {
      reasoningEffort: 'none',
      thinking: { enabled: true, budget_tokens: 8000 },
    });
    expect(off.thinking).toEqual({ type: 'adaptive' });
    expect(off.output_config).toEqual({ effort: 'low' });

    const deep = await requestFor(ChatModels.CLAUDE_5_SONNET, {
      reasoningEffort: 'xhigh',
      thinking: { enabled: true, budget_tokens: 8000 },
    });
    expect(deep.output_config).toEqual({ effort: 'xhigh' });
  });

  it.each([
    [ChatModels.CLAUDE_5_OPUS, 'medium', true],
    [ChatModels.CLAUDE_4_5_SONNET, 'high', true],
    [ChatModels.CLAUDE_5_SONNET, 'none', false],
  ] as const)('marks thinking on for %s at %s: %s', async (model, reasoningEffort, expected) => {
    const { thinkingEnabled } = await run(model, { reasoningEffort, maxTokens: 8192 });

    expect(thinkingEnabled).toBe(expected);
  });

  it('keeps thinking off under the forced response_format tool, which cannot run alongside it', async () => {
    const request = await requestFor(ChatModels.CLAUDE_4_5_SONNET, {
      reasoningEffort: 'high',
      maxTokens: 8192,
      responseFormat: jsonSchemaFormat,
    });

    expect(request.tool_choice).toMatchObject({ type: 'tool' });
    expect(request.thinking).toBeUndefined();
    expect(request.output_config).toBeUndefined();
  });

  it('keeps adaptive thinking off under the forced response_format tool', async () => {
    const request = await requestFor(ChatModels.CLAUDE_5_SONNET, {
      reasoningEffort: 'low',
      maxTokens: 2000,
      responseFormat: jsonSchemaFormat,
    });

    expect(request.tool_choice).toEqual({ type: 'tool', name: 'answer', disable_parallel_tool_use: true });
    expect(request.thinking).toBeUndefined();
    expect(request.output_config).toBeUndefined();
  });

  it('drops an explicit thinking request under the forced response_format tool', async () => {
    const request = await requestFor(ChatModels.CLAUDE_5_SONNET, {
      reasoningEffort: 'high',
      thinking: { enabled: true, budget_tokens: 8000 },
      maxTokens: 2000,
      responseFormat: jsonSchemaFormat,
    });

    expect(request.tool_choice).toEqual({ type: 'tool', name: 'answer', disable_parallel_tool_use: true });
    expect(request.thinking).toBeUndefined();
    expect(request.output_config).toBeUndefined();
  });

  it('still honours `none` under the forced response_format tool', async () => {
    const request = await requestFor(ChatModels.CLAUDE_5_SONNET, {
      reasoningEffort: 'none',
      maxTokens: 800,
      responseFormat: jsonSchemaFormat,
    });

    expect(request.thinking).toEqual({ type: 'disabled' });
    expect(request.tool_choice).toEqual({ type: 'tool', name: 'answer', disable_parallel_tool_use: true });
  });

  it('keeps the native structured-output format when adding effort on a model without forced tool use', async () => {
    const request = await requestFor(ChatModels.CLAUDE_5_5_OPUS, {
      reasoningEffort: 'low',
      maxTokens: 2000,
      responseFormat: jsonSchemaFormat,
    });

    expect(request.tool_choice).toBeUndefined();
    expect(request.thinking).toEqual({ type: 'adaptive' });
    expect(request.output_config).toMatchObject({ effort: 'low', format: { type: 'json_schema' } });
  });

  describe('a caller-set reasoning request with json_schema on a model with forced tool use', () => {
    it.each([ChatModels.CLAUDE_5_5_HAIKU, ChatModels.CLAUDE_5_SONNET, ChatModels.CLAUDE_4_8_OPUS] as const)(
      'moves %s to native structured outputs and applies the effort',
      async model => {
        const { request, thinkingEnabled } = await run(model, {
          reasoningEffort: 'low',
          explicitReasoning: true,
          maxTokens: 2000,
          responseFormat: jsonSchemaFormat,
        });

        expect(request.tools).toBeUndefined();
        expect(request.tool_choice).toBeUndefined();
        expect(request.thinking).toEqual({ type: 'adaptive' });
        expect(request.output_config).toEqual({
          effort: 'low',
          format: { type: 'json_schema', schema: { type: 'object', properties: {}, additionalProperties: false } },
        });
        expect(request.max_tokens).toBe(2000);
        expect(thinkingEnabled).toBe(true);
      }
    );

    it('moves an explicit thinking request native without raising max_tokens', async () => {
      const request = await requestFor(ChatModels.CLAUDE_5_SONNET, {
        thinking: { enabled: true, budget_tokens: 8000 },
        explicitReasoning: true,
        maxTokens: 2000,
        responseFormat: jsonSchemaFormat,
      });

      expect(request.tool_choice).toBeUndefined();
      expect(request.thinking).toEqual({ type: 'adaptive' });
      expect(request.output_config).toMatchObject({ effort: 'high', format: { type: 'json_schema' } });
      expect(request.max_tokens).toBe(2000);
    });

    it('keeps the forced tool for a route-default effort', async () => {
      const request = await requestFor(ChatModels.CLAUDE_5_5_HAIKU, {
        reasoningEffort: 'medium',
        maxTokens: 2000,
        responseFormat: jsonSchemaFormat,
      });

      expect(request.tool_choice).toEqual({ type: 'tool', name: 'answer', disable_parallel_tool_use: true });
      expect(request.thinking).toBeUndefined();
      expect(request.output_config).toBeUndefined();
    });

    it('keeps the forced tool and the off switch for `none`', async () => {
      const request = await requestFor(ChatModels.CLAUDE_5_5_HAIKU, {
        reasoningEffort: 'none',
        explicitReasoning: true,
        maxTokens: 800,
        responseFormat: jsonSchemaFormat,
      });

      expect(request.tool_choice).toEqual({ type: 'tool', name: 'answer', disable_parallel_tool_use: true });
      expect(request.thinking).toEqual({ type: 'disabled' });
    });

    // Fable 5 has no off switch, so `none` plans the lowest effort; under the forced tool it stays off.
    it('keeps the forced tool, without thinking, for `none` on a model with no off switch', async () => {
      const request = await requestFor(ChatModels.CLAUDE_FABLE_5, {
        reasoningEffort: 'none',
        explicitReasoning: true,
        maxTokens: 800,
        responseFormat: jsonSchemaFormat,
      });

      expect(request.tool_choice).toEqual({ type: 'tool', name: 'answer', disable_parallel_tool_use: true });
      expect(request.thinking).toBeUndefined();
      expect(request.output_config).toBeUndefined();
    });

    it('keeps the forced tool, without thinking, on a model that thinks with a budget', async () => {
      const request = await requestFor(ChatModels.CLAUDE_4_5_SONNET, {
        reasoningEffort: 'high',
        explicitReasoning: true,
        maxTokens: 8192,
        responseFormat: jsonSchemaFormat,
      });

      expect(request.tool_choice).toEqual({ type: 'tool', name: 'answer', disable_parallel_tool_use: true });
      expect(request.thinking).toBeUndefined();
      expect(request.output_config).toBeUndefined();
    });

    it('keeps the forced tool, without thinking, for a schema structured outputs reject', async () => {
      const request = await requestFor(ChatModels.CLAUDE_5_5_HAIKU, {
        reasoningEffort: 'low',
        explicitReasoning: true,
        maxTokens: 2000,
        responseFormat: { type: 'json_schema', json_schema: { name: 'answer', schema: { type: 'object' } } },
      });

      expect(request.tool_choice).toEqual({ type: 'tool', name: 'answer', disable_parallel_tool_use: true });
      expect(request.thinking).toBeUndefined();
      expect(request.output_config).toBeUndefined();
    });

    it('keeps the forced tool, unconstrained, for a schema that declares an open object', async () => {
      const schema = {
        type: 'object',
        properties: { name: { type: 'string' } },
        additionalProperties: { type: 'number' },
      };
      const request = await requestFor(ChatModels.CLAUDE_5_5_HAIKU, {
        reasoningEffort: 'high',
        explicitReasoning: true,
        maxTokens: 2000,
        responseFormat: { type: 'json_schema', json_schema: { name: 'answer', schema } },
      });

      expect(request.tools).toEqual([{ name: 'answer', input_schema: schema }]);
      expect(request.tool_choice).toEqual({ type: 'tool', name: 'answer', disable_parallel_tool_use: true });
      expect(request.thinking).toBeUndefined();
      expect(request.output_config).toBeUndefined();
    });
  });

  it('sends no thinking config when reasoningEffort is absent', async () => {
    const request = await requestFor(ChatModels.CLAUDE_5_SONNET, { maxTokens: 800 });

    expect(request.thinking).toBeUndefined();
    expect(request.output_config).toBeUndefined();
  });

  describe('auto-classified complexity, with no reasoningEffort', () => {
    it.each(['simple', 'contextual'] as const)(
      'runs an adaptive model at low effort for a %s query and replays its thinking',
      async complexity => {
        const { request, thinkingEnabled } = await run(ChatModels.CLAUDE_5_5_OPUS, { complexity, maxTokens: 2000 });

        expect(request.thinking).toEqual({ type: 'adaptive' });
        expect(request.output_config).toEqual({ effort: 'low' });
        expect(request.max_tokens).toBe(2000);
        expect(thinkingEnabled).toBe(true);
      }
    );

    it('leaves a complex query at the provider default effort', async () => {
      const request = await requestFor(ChatModels.CLAUDE_5_5_OPUS, { complexity: 'complex', maxTokens: 2000 });

      expect(request.thinking).toBeUndefined();
      expect(request.output_config).toBeUndefined();
    });

    it('does not turn thinking on for a legacy model', async () => {
      const request = await requestFor(ChatModels.CLAUDE_4_5_SONNET, { complexity: 'simple', maxTokens: 8192 });

      expect(request.thinking).toBeUndefined();
    });

    it('yields to an explicit reasoningEffort', async () => {
      const request = await requestFor(ChatModels.CLAUDE_5_5_OPUS, {
        complexity: 'simple',
        reasoningEffort: 'high',
        maxTokens: 2000,
      });

      expect(request.output_config).toEqual({ effort: 'high' });
    });

    it('yields to an explicit thinking request', async () => {
      const request = await requestFor(ChatModels.CLAUDE_5_5_OPUS, {
        complexity: 'simple',
        thinking: { enabled: true, budget_tokens: 16000 },
      });

      expect(request.thinking).toEqual({ type: 'adaptive' });
      expect(request.output_config).toEqual({ effort: 'medium' });
    });

    // Opus 4.7/4.8 do not think when `thinking` is omitted, so naming an effort would turn
    // thinking on for a caller who never asked for it.
    it.each([ChatModels.CLAUDE_4_7_OPUS, ChatModels.CLAUDE_4_8_OPUS] as const)(
      'does not turn thinking on for %s, which does not think unless asked',
      async model => {
        const { request, thinkingEnabled } = await run(model, { complexity: 'simple', maxTokens: 2000 });

        expect(request.thinking).toBeUndefined();
        expect(request.output_config).toBeUndefined();
        expect(thinkingEnabled).toBe(false);
      }
    );

    it.each([ChatModels.CLAUDE_4_7_OPUS, ChatModels.CLAUDE_4_8_OPUS] as const)(
      'keeps thinking off for %s when the user turned it off',
      async model => {
        const request = await requestFor(model, {
          complexity: 'simple',
          thinking: { enabled: false, budget_tokens: 16000 },
          maxTokens: 2000,
        });

        expect(request.thinking).toBeUndefined();
        expect(request.output_config).toBeUndefined();
      }
    );

    it('does not pair the complexity default with a caller-forced tool_choice', async () => {
      const request = await requestFor(ChatModels.CLAUDE_5_OPUS, {
        complexity: 'simple',
        maxTokens: 2000,
        tools: [weatherTool],
        tool_choice: 'required',
      });

      expect(request.tool_choice).toEqual({ type: 'any' });
      expect(request.thinking).toBeUndefined();
      expect(request.output_config).toBeUndefined();
    });

    it('does not pair the complexity default with a forced named tool', async () => {
      const request = await requestFor(ChatModels.CLAUDE_5_OPUS, {
        complexity: 'simple',
        maxTokens: 2000,
        tools: [weatherTool],
        tool_choice: { type: 'function', function: { name: 'get_weather' } },
      });

      expect(request.tool_choice).toEqual({ type: 'tool', name: 'get_weather' });
      expect(request.thinking).toBeUndefined();
      expect(request.output_config).toBeUndefined();
    });
  });

  describe('thinking toggled off by the caller', () => {
    const off = { enabled: false, budget_tokens: 16000 };

    it.each([
      [ChatModels.CLAUDE_5_SONNET, 'simple', 'disabled'],
      [ChatModels.CLAUDE_5_SONNET, 'complex', 'disabled'],
      [ChatModels.CLAUDE_5_OPUS, 'simple', 'disabled'],
      [ChatModels.CLAUDE_5_OPUS, 'complex', 'disabled'],
      [ChatModels.CLAUDE_5_5_HAIKU, 'simple', 'disabled'],
      [ChatModels.CLAUDE_5_5_HAIKU, 'complex', 'disabled'],
      [ChatModels.CLAUDE_5_5_SONNET, 'simple', 'between_tools'],
      [ChatModels.CLAUDE_5_5_SONNET, 'complex', 'between_tools'],
    ] as const)('sends the off switch for %s at %s complexity', async (model, complexity, offSwitch) => {
      const { request, thinkingEnabled } = await run(model, { complexity, thinking: off, maxTokens: 2000 });

      expect(request.thinking).toEqual({ type: offSwitch });
      expect(request.output_config).toBeUndefined();
      expect(thinkingEnabled).toBe(false);
    });

    it('lets an explicit reasoningEffort win over the toggle', async () => {
      const request = await requestFor(ChatModels.CLAUDE_5_SONNET, {
        complexity: 'simple',
        thinking: off,
        reasoningEffort: 'high',
        maxTokens: 2000,
      });

      expect(request.thinking).toEqual({ type: 'adaptive' });
    });

    it('keeps the off switch under the forced response_format tool', async () => {
      const request = await requestFor(ChatModels.CLAUDE_5_SONNET, {
        complexity: 'simple',
        thinking: off,
        maxTokens: 2000,
        responseFormat: jsonSchemaFormat,
      });

      expect(request.tool_choice).toEqual({ type: 'tool', name: 'answer', disable_parallel_tool_use: true });
      expect(request.thinking).toEqual({ type: 'disabled' });
    });

    it('keeps the complexity default on a model with no off switch', async () => {
      const request = await requestFor(ChatModels.CLAUDE_5_5_OPUS, {
        complexity: 'simple',
        thinking: off,
        maxTokens: 2000,
      });

      expect(request.thinking).toEqual({ type: 'adaptive' });
      expect(request.output_config).toEqual({ effort: 'low' });
    });

    it('keeps the complexity default when thinking is omitted', async () => {
      const request = await requestFor(ChatModels.CLAUDE_5_SONNET, { complexity: 'simple', maxTokens: 2000 });

      expect(request.thinking).toEqual({ type: 'adaptive' });
    });
  });
});

describe('AnthropicBedrockBackend reasoningEffort', () => {
  const backend = new AnthropicBedrockBackend();
  const messages: IMessage[] = [{ role: 'user', content: 'hi' }];
  const bodyFor = (model: string, options: Partial<ICompletionOptions>) =>
    JSON.parse(backend.getPayload(model, messages, options).body) as Record<string, unknown>;

  it('switches thinking off for `none` and keeps the caller max_tokens', () => {
    const body = bodyFor(ChatModels.CLAUDE_5_SONNET_BEDROCK, { reasoningEffort: 'none', maxTokens: 800 });

    expect(body.thinking).toEqual({ type: 'disabled' });
    expect(body.output_config).toBeUndefined();
    expect(body.max_tokens).toBe(800);
  });

  it('uses `between_tools` as the off switch on Sonnet 5.5', () => {
    const body = bodyFor(ChatModels.CLAUDE_5_5_SONNET_BEDROCK, { reasoningEffort: 'none', maxTokens: 800 });

    expect(body.thinking).toEqual({ type: 'between_tools' });
  });

  it('sends adaptive thinking at the requested effort', () => {
    const body = bodyFor(ChatModels.CLAUDE_5_5_OPUS_BEDROCK, { reasoningEffort: 'medium', maxTokens: 2000 });

    expect(body.thinking).toEqual({ type: 'adaptive' });
    expect(body.output_config).toEqual({ effort: 'medium' });
    expect(body.max_tokens).toBe(2000);
  });

  it('runs an adaptive model at low effort for a simple query with no reasoningEffort', () => {
    const body = bodyFor(ChatModels.CLAUDE_5_5_OPUS_BEDROCK, { complexity: 'simple', maxTokens: 2000 });

    expect(body.thinking).toEqual({ type: 'adaptive' });
    expect(body.output_config).toEqual({ effort: 'low' });
  });

  it('leaves a complex query at the provider default effort', () => {
    const body = bodyFor(ChatModels.CLAUDE_5_5_OPUS_BEDROCK, { complexity: 'complex', maxTokens: 2000 });

    expect(body.thinking).toBeUndefined();
    expect(body.output_config).toBeUndefined();
  });

  it('yields to an explicit reasoningEffort', () => {
    const body = bodyFor(ChatModels.CLAUDE_5_5_OPUS_BEDROCK, {
      complexity: 'simple',
      reasoningEffort: 'high',
      maxTokens: 2000,
    });

    expect(body.output_config).toEqual({ effort: 'high' });
  });

  it('yields to an explicit thinking request', () => {
    const body = bodyFor(ChatModels.CLAUDE_5_5_OPUS_BEDROCK, {
      complexity: 'simple',
      thinking: { enabled: true, budget_tokens: 16000 },
    });

    expect(body.thinking).toEqual({ type: 'adaptive' });
    expect(body.output_config).toEqual({ effort: 'medium' });
  });

  it('does not turn thinking on for a model that does not think unless asked', () => {
    const body = bodyFor(ChatModels.CLAUDE_4_7_OPUS_BEDROCK, { complexity: 'simple', maxTokens: 2000 });

    expect(body.thinking).toBeUndefined();
    expect(body.output_config).toBeUndefined();
  });

  describe('thinking toggled off by the caller', () => {
    const off = { enabled: false, budget_tokens: 16000 };

    it.each([
      [ChatModels.CLAUDE_5_SONNET_BEDROCK, 'simple', 'disabled'],
      [ChatModels.CLAUDE_5_SONNET_BEDROCK, 'complex', 'disabled'],
      [ChatModels.CLAUDE_5_OPUS_BEDROCK, 'simple', 'disabled'],
      [ChatModels.CLAUDE_5_5_HAIKU_BEDROCK, 'complex', 'disabled'],
      [ChatModels.CLAUDE_5_5_SONNET_BEDROCK, 'simple', 'between_tools'],
      [ChatModels.CLAUDE_5_5_SONNET_BEDROCK, 'complex', 'between_tools'],
    ] as const)('sends the off switch for %s at %s complexity', (model, complexity, offSwitch) => {
      const body = bodyFor(model, { complexity, thinking: off, maxTokens: 2000 });

      expect(body.thinking).toEqual({ type: offSwitch });
      expect(body.output_config).toBeUndefined();
    });

    it('lets an explicit reasoningEffort win over the toggle', () => {
      const body = bodyFor(ChatModels.CLAUDE_5_SONNET_BEDROCK, {
        complexity: 'simple',
        thinking: off,
        reasoningEffort: 'high',
        maxTokens: 2000,
      });

      expect(body.thinking).toEqual({ type: 'adaptive' });
    });

    it('keeps the complexity default when thinking is omitted', () => {
      const body = bodyFor(ChatModels.CLAUDE_5_SONNET_BEDROCK, { complexity: 'simple', maxTokens: 2000 });

      expect(body.thinking).toEqual({ type: 'adaptive' });
    });
  });
});
