import { ChatModels, type IMessage } from '@bike4mind/common';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SubqBackend, subqPromptCacheKey, SUBQ_CONTEXT_WINDOW } from './subqBackend';
import type { CompletionInfo, ICompletionOptionTools } from './backend';
import { isOutputBudgetExhaustedError, isStreamEndedWithoutFinishError } from './llmEmptyTurnErrors';
import { convertMessagesToOpenAIFormat } from './messageFormatConverter';

const MODEL = ChatModels.SUBQ_SAVANT_1_5;
const REASONING = 'rt1.prd1.mZ8qT3vLw0cR7yHn2KxP5sJd9fUb4QeAo6tGi1lVNc';

type Frame = { text: (string | null | undefined)[]; info: CompletionInfo };

const userMessages = (): IMessage[] => [{ role: 'user', content: 'hi' } as IMessage];

/** A SubqBackend whose client returns canned non-streaming replies, one per call. */
function backendReturning(...replies: Array<{ choices: unknown[]; usage?: Record<string, unknown> }>) {
  const backend = new SubqBackend('test-key');
  const create = vi.fn();
  for (const reply of replies) create.mockResolvedValueOnce(reply);
  (backend as unknown as { _api: unknown })._api = { chat: { completions: { create } } };
  return { backend, create };
}

async function run(backend: SubqBackend, options: Record<string, unknown> = {}, messages = userMessages()) {
  const frames: Frame[] = [];
  await backend.complete(MODEL, messages, { stream: false, ...options }, async (text, info) => {
    frames.push({ text, info });
  });
  return { frames, messages };
}

const usage = (extra: Record<string, unknown> = {}) => ({
  prompt_tokens: 1000,
  completion_tokens: 300,
  prompt_tokens_details: { cached_tokens: 0 },
  completion_tokens_details: { reasoning_tokens: 200 },
  ...extra,
});

describe('SubqBackend model table', () => {
  it('lists both Savant versions with the 4M window, vision and tools, at list price', async () => {
    const rows = await new SubqBackend('k').getModelInfo();
    expect(rows.map(r => r.id).sort()).toEqual([ChatModels.SUBQ_SAVANT_1_4, ChatModels.SUBQ_SAVANT_1_5]);
    for (const row of rows) {
      expect(row).toMatchObject({ backend: 'subq', contextWindow: SUBQ_CONTEXT_WINDOW, supportsVision: true });
      expect(row.supportsTools).toBe(true);
      expect(row.pricing?.[SUBQ_CONTEXT_WINDOW]).toEqual({
        input: 0.05 / 1_000_000,
        output: 0.25 / 1_000_000,
        cache_read: 0.005 / 1_000_000,
      });
    }
  });
});

describe('SubqBackend request shape', () => {
  it('sends max_tokens floored at 16,000, never temperature or max_completion_tokens', async () => {
    const { backend, create } = backendReturning({
      choices: [{ index: 0, message: { content: 'ok' }, finish_reason: 'stop' }],
      usage: usage(),
    });
    await run(backend, { maxTokens: 2048, temperature: 0.2, n: 3 });
    const params = create.mock.calls[0][0];
    expect(params.max_tokens).toBe(16_000);
    expect(params).not.toHaveProperty('temperature');
    expect(params).not.toHaveProperty('max_completion_tokens');
    expect(params).not.toHaveProperty('n');
  });

  it('sends reasoning_effort low on a thinking-off turn', async () => {
    const { backend, create } = backendReturning({
      choices: [{ index: 0, message: { content: 'ok' }, finish_reason: 'stop' }],
      usage: usage(),
    });
    await run(backend, { thinking: { enabled: false, budget_tokens: 0 } });
    expect(create.mock.calls[0][0].reasoning_effort).toBe('low');
  });

  it('sends a hashed session prompt_cache_key, never the raw session id', async () => {
    const { backend, create } = backendReturning({
      choices: [{ index: 0, message: { content: 'ok' }, finish_reason: 'stop' }],
      usage: usage(),
    });
    await run(backend, { cacheStrategy: { enableCaching: true, promptCacheKey: 'session-123' } });
    const key = create.mock.calls[0][0].prompt_cache_key;
    expect(key).toBe(subqPromptCacheKey('session-123'));
    expect(key).not.toContain('session-123');
  });

  it('degrades a forced tool to auto', async () => {
    const { backend, create } = backendReturning({
      choices: [{ index: 0, message: { content: 'ok' }, finish_reason: 'stop' }],
      usage: usage(),
    });
    const tool = {
      toolSchema: { name: 'lookup', description: 'd', parameters: { type: 'object', properties: {} } },
      toolFn: vi.fn(),
    } as unknown as ICompletionOptionTools;
    await run(backend, { tools: [tool], tool_choice: 'required' });
    expect(create.mock.calls[0][0].tool_choice).toBe('auto');
  });

  it('replaces a remote image URL with a note, since SubQ takes inline images only', async () => {
    const { backend, create } = backendReturning({
      choices: [{ index: 0, message: { content: 'ok' }, finish_reason: 'stop' }],
      usage: usage(),
    });
    const messages = [
      {
        role: 'user',
        content: [
          { type: 'text', text: 'what is this?' },
          { type: 'image_url', image_url: { url: 'https://example.com/cat.png' } },
          { type: 'image_url', image_url: { url: 'data:image/png;base64,iVBORw0KGgo=' } },
        ],
      } as unknown as IMessage,
    ];
    await run(backend, {}, messages);
    const sent = JSON.stringify(create.mock.calls[0][0].messages);
    expect(sent).not.toContain('https://example.com/cat.png');
    expect(sent).toContain('data:image/png;base64,iVBORw0KGgo=');
  });
});

describe('SubqBackend encrypted reasoning', () => {
  it('never puts the encrypted reasoning in the text channel', async () => {
    const { backend } = backendReturning({
      choices: [{ index: 0, message: { content: 'the answer', reasoning: REASONING }, finish_reason: 'stop' }],
      usage: usage(),
    });
    const { frames } = await run(backend);
    const allText = frames.flatMap(f => f.text).join('');
    expect(allText).toBe('the answer');
    expect(allText).not.toContain('rt1.');
    expect(allText).not.toContain('<think>');
  });

  it('replays the reasoning byte for byte on the tool round, then answers', async () => {
    const toolFn = vi.fn().mockResolvedValue('42');
    const tool = {
      toolSchema: { name: 'lookup', description: 'd', parameters: { type: 'object', properties: {} } },
      toolFn,
    } as unknown as ICompletionOptionTools;
    const { backend, create } = backendReturning(
      {
        choices: [
          {
            index: 0,
            message: {
              content: null,
              reasoning: REASONING,
              tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'lookup', arguments: '{"q":"x"}' } }],
            },
            finish_reason: 'tool_calls',
          },
        ],
        usage: usage(),
      },
      {
        choices: [{ index: 0, message: { content: 'It is 42.', reasoning: 'rt1.second' }, finish_reason: 'stop' }],
        usage: usage({ prompt_tokens: 1400, prompt_tokens_details: { cached_tokens: 1000 } }),
      }
    );

    const { frames } = await run(backend, { tools: [tool] });

    expect(toolFn).toHaveBeenCalledWith({ q: 'x' });
    const replayed = create.mock.calls[1][0].messages as Array<Record<string, unknown>>;
    const assistant = replayed.find(m => m.role === 'assistant');
    expect(assistant).toMatchObject({ reasoning: REASONING, tool_calls: [expect.objectContaining({ id: 'call_1' })] });
    expect(replayed.find(m => m.role === 'tool')).toMatchObject({ tool_call_id: 'call_1' });
    expect(frames.flatMap(f => f.text).join('')).toBe('It is 42.');

    // Usage carries both rounds: cache-inclusive prompt tokens are split so cached input bills at its own rate.
    const last = frames.at(-1)!.info;
    expect(last.inputTokens).toBe(1400);
    expect(last.cacheReadInputTokens).toBe(1000);
    expect(last.outputTokens).toBe(600);
    expect(last.reasoningTokens).toBe(400);
  });

  it('keeps encrypted reasoning out of every other provider the history is converted for', () => {
    const history = [
      { role: 'assistant', content: null, reasoning: REASONING, tool_calls: [] },
    ] as unknown as IMessage[];
    expect(JSON.stringify(convertMessagesToOpenAIFormat(history))).not.toContain('rt1.');
    expect(JSON.stringify(convertMessagesToOpenAIFormat(history, { preserveEncryptedReasoning: true }))).toContain(
      REASONING
    );
  });
});

describe('SubqBackend empty turns', () => {
  it('reports a budget spent on reasoning as OutputBudgetExhausted, not an empty answer', async () => {
    const { backend } = backendReturning({
      choices: [{ index: 0, message: { content: null, reasoning: REASONING }, finish_reason: 'length' }],
      usage: usage(),
    });
    const error = await run(backend).catch((caught: unknown) => caught);
    expect(isOutputBudgetExhaustedError(error)).toBe(true);
  });
});

describe('SubqBackend streaming', () => {
  const originalFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  /** Serves an SSE body through global fetch, which the backend's [DONE]-probing fetch wraps. */
  const serveSse = (events: unknown[], withDone: boolean) => {
    const body =
      events.map(event => `data: ${JSON.stringify(event)}\n\n`).join('') + (withDone ? 'data: [DONE]\n\n' : '');
    globalThis.fetch = vi.fn(
      async () => new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } })
    ) as unknown as typeof fetch;
  };

  const chunk = (
    delta: Record<string, unknown>,
    finish: string | null = null,
    extra: Record<string, unknown> = {}
  ) => ({
    id: 'c',
    object: 'chat.completion.chunk',
    created: 0,
    model: MODEL,
    choices: [{ index: 0, delta, finish_reason: finish }],
    ...extra,
  });

  const streamTurn = async () => {
    const frames: Frame[] = [];
    await new SubqBackend('test-key').complete(MODEL, userMessages(), { stream: true }, async (text, info) => {
      frames.push({ text, info });
    });
    return frames;
  };

  it('streams the answer and never emits the reasoning delta', async () => {
    serveSse(
      [
        chunk({ role: 'assistant', content: null, reasoning: null }),
        chunk({ content: 'Hel', reasoning: REASONING }),
        chunk({ content: 'lo' }, 'stop'),
        { ...chunk({}, null), choices: [], usage: usage() },
      ],
      true
    );
    const frames = await streamTurn();
    const allText = frames.flatMap(f => f.text).join('');
    expect(allText).toBe('Hello');
    expect(allText).not.toContain('rt1.');
  });

  it('treats a stream that closes without [DONE] as failed', async () => {
    serveSse([chunk({ content: 'partial' }), chunk({ content: ' answer' }, 'stop')], false);
    const error = await streamTurn().catch((caught: unknown) => caught);
    expect(isStreamEndedWithoutFinishError(error)).toBe(true);
  });
});

describe('SubqBackend caller-run tool loops', () => {
  it('hands tool calls back without the encrypted reasoning when executeTools is false', async () => {
    const { backend } = backendReturning({
      choices: [
        {
          index: 0,
          message: {
            content: null,
            reasoning: REASONING,
            tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'lookup', arguments: '{}' } }],
          },
          finish_reason: 'tool_calls',
        },
      ],
      usage: usage(),
    });
    const { frames } = await run(backend, { executeTools: false });
    const info = frames.at(-1)!.info;
    expect(info.toolsUsed?.map(tool => tool.name)).toEqual(['lookup']);
    expect(info).not.toHaveProperty('thinking');
    expect(JSON.stringify(frames)).not.toContain('rt1.');
  });
});
