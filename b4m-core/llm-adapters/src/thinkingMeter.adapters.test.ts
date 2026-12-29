/**
 * What each adapter feeds the thinking meter, on the streams a stopped turn leaves behind. The stop
 * itself is the caller's; here the clock is advanced by steps inside the canned streams.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ChatModels, type ICompletionOptionTools } from '@bike4mind/common';
import { AnthropicBackend } from './anthropicBackend';
import type { ICompletionOptions } from './backend';
import AnthropicBedrockBackend from './bedrockBackend/anthropic';
import { GeminiBackend } from './geminiBackend';
import { OpenAIBackend } from './openaiBackend';
import { THINKING_COUNT_BETA, ThinkingMeter } from './thinkingMeter';
import { TOOL_CHANGES_BETA } from './toolChanges';

/** A chunk the stream yields, or a function run in its place (advance the clock, stop the turn). */
type Step = unknown | (() => void);

let clock: number;
let stop: AbortController;
let meter: ThinkingMeter;

beforeEach(() => {
  clock = 0;
  stop = new AbortController();
  meter = new ThinkingMeter({ signal: stop.signal, promptTokens: 0, now: () => clock });
});

const at = (ms: number) => () => {
  clock = ms;
};
const stopAt = (ms: number) => () => {
  clock = ms;
  stop.abort();
};

async function* play(steps: Step[]) {
  for (const step of steps) {
    if (typeof step === 'function') step();
    else yield step;
  }
}

const tool: ICompletionOptionTools = {
  toolSchema: {
    name: 'lookup',
    description: 'Look something up.',
    parameters: { type: 'object', properties: { q: { type: 'string' } }, required: ['q'] },
  },
  toolFn: async () => 'found',
};

type Extra = Partial<ICompletionOptions> & { thinking?: { enabled: boolean; budget_tokens?: number } };
const turnOptions = (extra: Extra = {}, withMeter = true) => ({
  stream: true,
  maxTokens: 20_000,
  abortSignal: stop.signal,
  ...extra,
  ...(withMeter ? { _internal: { thinkingMeter: meter } } : {}),
});
const swallow = () => undefined;

const thinkingStart = { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } };
const thinkingDelta = (thinking: string, estimated_tokens?: number | null) => ({
  type: 'content_block_delta',
  index: 0,
  delta: { type: 'thinking_delta', thinking, ...(estimated_tokens !== undefined ? { estimated_tokens } : {}) },
});
const messageStart = { type: 'message_start', message: { usage: { input_tokens: 10 } } };
const textStart = { type: 'content_block_start', index: 1, content_block: { type: 'text', text: '' } };
const textDelta = { type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: 'Partly' } };
const toolRound = [
  messageStart,
  thinkingStart,
  thinkingDelta('', 400),
  { type: 'content_block_stop', index: 0 },
  { type: 'content_block_start', index: 1, content_block: { type: 'tool_use', id: 'toolu_1', name: 'lookup' } },
  { type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: '{"q":"x"}' } },
  { type: 'content_block_stop', index: 1 },
  { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 450 } },
  { type: 'message_stop' },
];

class CannedBedrockBackend extends AnthropicBedrockBackend {
  bodies: Array<Record<string, unknown>> = [];
  constructor(private readonly rounds: Step[][]) {
    super();
  }
  protected override updateClientForModel(): void {}
  /** A call that is not streamed: only its body is of interest here. */
  protected override async invokeModel(input: { body: string }): Promise<never> {
    this.bodies.push(JSON.parse(input.body));
    throw new Error('not canned');
  }
  protected override async invokeModelStream(input: { body: string }) {
    this.bodies.push(JSON.parse(input.body));
    const steps = this.rounds.shift() ?? [];
    return {
      body: (async function* () {
        for await (const chunk of play(steps)) {
          yield { chunk: { bytes: new TextEncoder().encode(JSON.stringify(chunk)) } };
        }
      })(),
    };
  }
}

type Sent = { betas: string[]; maxTokens?: number; messages: Array<{ role: string; content: unknown }> };
const claudeRoutes = [
  {
    route: 'Anthropic',
    models: { counts: ChatModels.CLAUDE_5_OPUS, textOnly: ChatModels.CLAUDE_4_6_OPUS },
    run: async (rounds: Step[][], options: ReturnType<typeof turnOptions>, model: string): Promise<Sent[]> => {
      const backend = new AnthropicBackend('test-key');
      const bodies: Array<{ max_tokens?: number; messages: Sent['messages'] }> = [];
      const create = vi.fn(async (params: unknown, _request?: { headers?: Record<string, string> }) => {
        bodies.push(JSON.parse(JSON.stringify(params)));
        return { [Symbol.asyncIterator]: () => play(rounds.shift() ?? []), controller: { abort: () => {} } };
      });
      (backend as unknown as { _api: unknown })._api = { messages: { create } };
      await backend.complete(model, [{ role: 'user', content: 'hi' }], options, async () => {}).catch(swallow);
      return create.mock.calls.map(([, request], call) => ({
        betas: (request?.headers?.['anthropic-beta'] ?? '').split(',').filter(Boolean),
        maxTokens: bodies[call].max_tokens,
        messages: bodies[call].messages,
      }));
    },
  },
  {
    route: 'Bedrock',
    models: { counts: ChatModels.CLAUDE_5_OPUS_BEDROCK, textOnly: ChatModels.CLAUDE_4_6_OPUS_BEDROCK },
    run: async (rounds: Step[][], options: ReturnType<typeof turnOptions>, model: string): Promise<Sent[]> => {
      const backend = new CannedBedrockBackend(rounds);
      await backend.complete(model, [{ role: 'user', content: 'hi' }], options, async () => {}).catch(swallow);
      return backend.bodies.map(body => ({
        betas: (body.anthropic_beta as string[] | undefined) ?? [],
        maxTokens: body.max_tokens as number | undefined,
        messages: body.messages as Sent['messages'],
      }));
    },
  },
];

const thinkingOn = { thinking: { enabled: true, budget_tokens: 8_000 } };

describe.each(claudeRoutes)('$route', ({ models, run }) => {
  it('sums the running count of a call stopped while thinking', async () => {
    const steps = [messageStart, thinkingStart, thinkingDelta('', 50), thinkingDelta('', null), thinkingDelta('', 150)];
    const sent = await run([[...steps, stopAt(9_000)]], turnOptions(thinkingOn), models.counts);
    expect(sent).toEqual([expect.objectContaining({ betas: expect.arrayContaining([THINKING_COUNT_BETA]) })]);
    expect(meter.unreportedTokens()).toBe(200);
  });

  it('keeps the count of a call stopped while answering', async () => {
    const steps = [messageStart, thinkingStart, thinkingDelta('', 300), textStart, textDelta, stopAt(9_000)];
    await run([steps], turnOptions(thinkingOn), models.counts);
    expect(meter.unreportedTokens()).toBe(300);
  });

  it('reports nothing once the final usage arrived', async () => {
    await run(
      [
        [
          messageStart,
          thinkingStart,
          thinkingDelta('', 300),
          textStart,
          textDelta,
          { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 320 } },
          { type: 'message_stop' },
        ],
      ],
      turnOptions(thinkingOn),
      models.counts
    );
    stop.abort();
    expect(meter.unreportedTokens()).toBe(0);
  });

  it('covers only the unfinished call after a tool round', async () => {
    const second = [messageStart, thinkingStart, thinkingDelta('', 70), stopAt(9_000)];
    const sent = await run([toolRound, second], turnOptions({ ...thinkingOn, tools: [tool] }), models.counts);
    expect(sent).toHaveLength(2);
    expect(sent[1].betas).toContain(THINKING_COUNT_BETA);
    expect(meter.unreportedTokens()).toBe(70);
  });

  it('replays a redacted block unchanged when its count arrives as deltas', async () => {
    const redacted = { type: 'redacted_thinking', data: 'opaque' };
    const redactedStart = { type: 'content_block_start', index: 0, content_block: redacted };
    const first = [messageStart, redactedStart, thinkingDelta('', 150), ...toolRound.slice(3)];
    const second = [messageStart, stopAt(9_000)];
    const sent = await run([first, second], turnOptions({ ...thinkingOn, tools: [tool] }), models.counts);
    expect(sent).toHaveLength(2);
    const blocks = sent[1].messages.flatMap(({ content }) => (Array.isArray(content) ? content : []));
    expect(blocks.filter(block => block.type === 'redacted_thinking')).toEqual([redacted]);
  });

  it('counts the deltas of a redacted block', async () => {
    const redactedStart = {
      type: 'content_block_start',
      index: 0,
      content_block: { type: 'redacted_thinking', data: 'opaque' },
    };
    await run(
      [[messageStart, redactedStart, thinkingDelta('', 150), stopAt(9_000)]],
      turnOptions(thinkingOn),
      models.counts
    );
    expect(meter.unreportedTokens()).toBe(150);
  });

  it('times the thinking text of a model that sends no count, and does not ask for one', async () => {
    const steps = [messageStart, at(4_500), thinkingStart, thinkingDelta('x'.repeat(100)), at(10_500), textStart];
    const sent = await run([[...steps, textDelta, stopAt(60_000)]], turnOptions(thinkingOn), models.textOnly);
    expect(sent[0].betas).not.toContain(THINKING_COUNT_BETA);
    // 10 s less the overhead at 50 a second, less the 100 chars already counted.
    expect(meter.unreportedTokens()).toBe(500 - 40);
  });

  it('asks for no count without a meter or with thinking off', async () => {
    const steps = () => [messageStart, textStart, textDelta, stopAt(9_000)];
    const [noMeter] = await run([steps()], turnOptions(thinkingOn, false), models.counts);
    expect(noMeter.betas).not.toContain(THINKING_COUNT_BETA);
    stop = new AbortController();
    const [off] = await run([steps()], turnOptions({ thinking: { enabled: false } }), models.counts);
    expect(off.betas).not.toContain(THINKING_COUNT_BETA);
    expect(meter.unreportedTokens()).toBe(0);
  });

  it('stops the clock when a tool call starts', async () => {
    const toolStart = toolRound[4];
    const steps = [messageStart, thinkingStart, thinkingDelta('x'.repeat(100)), at(10_500), toolStart];
    const cutOff = () => {
      stopAt(60_000)();
      throw new DOMException('aborted', 'AbortError');
    };
    await run([[...steps, toolRound[5], cutOff]], turnOptions(thinkingOn), models.textOnly);
    expect(meter.unreportedTokens()).toBe(500 - 40);
  });

  it('caps the count at the output limit it sent, which thinking raises past maxTokens', async () => {
    const stopped = (tokens: number) => [messageStart, thinkingStart, thinkingDelta('', tokens), stopAt(9_000)];
    const [sent] = await run([stopped(12_000)], turnOptions({ ...thinkingOn, maxTokens: 4_096 }), models.counts);
    expect(sent.maxTokens).toBeGreaterThanOrEqual(12_000);
    expect(meter.unreportedTokens()).toBe(12_000);

    stop = new AbortController();
    meter = new ThinkingMeter({ signal: stop.signal, now: () => clock });
    const [capped] = await run([stopped(10_000_000)], turnOptions(thinkingOn), models.counts);
    expect(meter.unreportedTokens()).toBe(capped.maxTokens);
  });

  it('asks for the count from a model that thinks without being asked', async () => {
    const [sent] = await run([[messageStart, textStart, textDelta, stopAt(9_000)]], turnOptions(), models.counts);
    expect(sent.betas).toContain(THINKING_COUNT_BETA);
  });

  it('asks for no count and keeps nothing for a call that is not streamed', async () => {
    const [sent] = await run([[stopAt(9_000)]], turnOptions({ ...thinkingOn, stream: false }), models.counts);
    expect(sent.betas).not.toContain(THINKING_COUNT_BETA);
    expect(meter.unreportedTokens()).toBe(0);
  });
});

it('Bedrock keeps the tool-change beta beside the count beta', async () => {
  const backend = new CannedBedrockBackend([[messageStart, textStart, textDelta, stopAt(1_000)]]);
  const toolChange = {
    role: 'system' as const,
    content: [{ type: 'tool_addition', tool: { type: 'tool_reference', name: 'lookup' } }],
  };
  await backend
    .complete(
      ChatModels.CLAUDE_5_OPUS_BEDROCK,
      [{ role: 'user', content: 'hi' }, toolChange as never, { role: 'user', content: 'go' }],
      turnOptions({ ...thinkingOn, tools: [tool] }),
      async () => {}
    )
    .catch(swallow);
  expect(backend.bodies[0].anthropic_beta).toEqual([TOOL_CHANGES_BETA, THINKING_COUNT_BETA]);
});

describe('OpenAI', () => {
  const run = async (steps: Step[], extra: Extra = {}, model: string = ChatModels.GPT5) => {
    const backend = new OpenAIBackend('test-key');
    (backend as unknown as { _api: unknown })._api = {
      responses: { create: async () => play(steps) },
    };
    await backend.complete(model, [{ role: 'user', content: 'hi' }], turnOptions(extra), async () => {}).catch(swallow);
  };
  /** The body of each request the chat completion client sent. */
  let chatBodies: Array<{ max_completion_tokens?: number }> = [];
  /** Chat completions go through the real SDK client: its own retries decide what counts as one call. */
  const runChat = async (
    replies: (Step[] | ((signal?: AbortSignal | null) => Response | Promise<Response>))[],
    extra: Extra = {},
    model: string = ChatModels.GPT5
  ) => {
    chatBodies = [];
    vi.stubGlobal('fetch', async (_input: unknown, init?: RequestInit) => {
      chatBodies.push(JSON.parse(String(init?.body)));
      const reply = replies.shift() ?? [];
      if (typeof reply === 'function') return reply(init?.signal);
      const encoder = new TextEncoder();
      const chunks = play(reply);
      const body = new ReadableStream<Uint8Array>(
        {
          async pull(controller) {
            const { done, value } = await chunks.next();
            if (done) controller.close();
            else controller.enqueue(encoder.encode(`data: ${JSON.stringify(value)}\n\n`));
          },
        },
        { highWaterMark: 0 }
      );
      return new Response(body, { headers: { 'content-type': 'text/event-stream' } });
    });
    await new OpenAIBackend('test-key')
      .complete(model, [{ role: 'user', content: 'hi' }], turnOptions(extra), async () => {})
      .catch(swallow);
  };
  afterEach(() => vi.unstubAllGlobals());
  const created = { type: 'response.created', response: {} };
  const withTools = { tools: [tool], reasoningEffort: 'medium' as const };

  it('times a Responses call from response.created to the stop', async () => {
    await run([at(5_000), created, stopAt(16_500)], withTools);
    expect(meter.unreportedTokens()).toBe(300);
  });

  it('times a Responses call only up to its first text', async () => {
    const delta = { type: 'response.output_text.delta', delta: 'Partly' };
    await run([created, at(11_500), delta, stopAt(60_000)], withTools);
    expect(meter.unreportedTokens()).toBe(300);
  });

  it('reports nothing once the terminal response arrived', async () => {
    const response = { output: [], usage: { input_tokens: 1, output_tokens: 900 } };
    await run([created, at(20_000), { type: 'response.completed', response }], withTools);
    stop.abort();
    expect(meter.unreportedTokens()).toBe(0);
  });

  it('times a chat completion from the request, which stays silent until the answer', async () => {
    const chunk = { choices: [{ index: 0, delta: { content: 'Partly' } }] };
    await runChat([[at(13_000), chunk, stopAt(60_000)]], { reasoningEffort: 'medium' });
    expect(meter.unreportedTokens()).toBe(300);
  });

  const refusal = (step: () => void, retryAfterMs: number) => () => {
    step();
    return new Response('{}', { status: 429, headers: { 'retry-after-ms': String(retryAfterMs) } });
  };

  it('does not time the wait after a refused chat completion', async () => {
    const waiting = refusal(() => {
      clock = 1_000;
      setTimeout(stopAt(60_000), 20);
    }, 100);
    await runChat([waiting], { reasoningEffort: 'medium' });
    expect(meter.unreportedTokens()).toBe(0);
  });

  it('times a retried chat completion from its own request', async () => {
    await runChat([refusal(at(40_000), 1), [stopAt(53_000)]], { reasoningEffort: 'medium' });
    expect(meter.unreportedTokens()).toBe(300);
  });

  it('reports nothing once a chat completion sent its usage', async () => {
    const usage = { choices: [], usage: { prompt_tokens: 5, completion_tokens: 900 } };
    await runChat([[at(13_000), { choices: [{ index: 0, delta: { content: 'Done' } }] }, usage]], {
      reasoningEffort: 'medium',
    });
    stop.abort();
    expect(meter.unreportedTokens()).toBe(0);
  });

  it('reports nothing for a chat completion that ended without usage before the stop', async () => {
    const done = { choices: [{ index: 0, delta: { content: 'Done' }, finish_reason: 'stop' }] };
    await runChat([[at(13_000), done]], { reasoningEffort: 'medium' });
    clock = 60_000;
    stop.abort();
    expect(meter.unreportedTokens()).toBe(0);
  });

  it('estimates nothing with reasoning off or on a model without it', async () => {
    await runChat([[stopAt(60_000)]], { reasoningEffort: 'none' });
    expect(meter.unreportedTokens()).toBe(0);
    stop = new AbortController();
    meter = new ThinkingMeter({ signal: stop.signal, now: () => clock });
    clock = 0;
    await runChat([[stopAt(60_000)]], {}, ChatModels.GPT4_1);
    expect(meter.unreportedTokens()).toBe(0);
  });

  it('times a chat completion stopped while its request is still pending', async () => {
    const pending = (signal?: AbortSignal | null) =>
      new Promise<Response>((_, reject) => {
        signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
        setTimeout(stopAt(13_000), 20);
      });
    await runChat([pending], { reasoningEffort: 'medium' });
    expect(meter.unreportedTokens()).toBe(300);
  });

  it('does not time the wait after a network error', async () => {
    const dropped = () => {
      clock = 1_000;
      setTimeout(stopAt(60_000), 20);
      throw new TypeError('fetch failed');
    };
    await runChat([dropped], { reasoningEffort: 'medium' });
    expect(chatBodies).toHaveLength(1);
    expect(meter.unreportedTokens()).toBe(0);
  });

  it('times a chat completion only up to its first tool call', async () => {
    const call = { index: 0, id: 'call_1', type: 'function', function: { name: 'lookup', arguments: '' } };
    const chunk = { choices: [{ index: 0, delta: { tool_calls: [call] } }] };
    await runChat([[at(13_000), chunk, stopAt(60_000)]], { reasoningEffort: 'medium' });
    expect(meter.unreportedTokens()).toBe(300);
  });

  it('times a Responses call only up to its first tool call', async () => {
    const item = { type: 'function_call', call_id: 'call_1', name: 'lookup', arguments: '' };
    const added = { type: 'response.output_item.added', output_index: 0, item };
    await run([created, at(11_500), added, stopAt(60_000)], withTools);
    expect(meter.unreportedTokens()).toBe(300);
  });

  it.each([{ reasoningEffort: 'none' as const }, {}])('estimates nothing for a Responses call with %o', async extra => {
    await run([created, stopAt(60_000)], { ...extra, tools: [tool] });
    expect(stop.signal.aborted).toBe(true);
    expect(meter.unreportedTokens()).toBe(0);
  });

  it('caps a chat completion estimate at the output limit it sent', async () => {
    await runChat([[stopAt(120_000)]], { reasoningEffort: 'medium', maxTokens: 500 });
    const sent = chatBodies[0].max_completion_tokens!;
    expect(sent).toBeLessThan(3_510);
    expect(meter.unreportedTokens()).toBe(sent);
  });

  it('caps a Responses estimate at the output limit it sent', async () => {
    const backend = new OpenAIBackend('test-key');
    const create = vi.fn(async (_params: { max_output_tokens?: number }) => play([created, stopAt(120_000)]));
    (backend as unknown as { _api: unknown })._api = { responses: { create } };
    const options = turnOptions({ ...withTools, maxTokens: 500 });
    await backend.complete(ChatModels.GPT5, [{ role: 'user', content: 'hi' }], options, async () => {}).catch(swallow);
    const sent = create.mock.calls[0][0].max_output_tokens!;
    expect(sent).toBeLessThan(3_555);
    expect(meter.unreportedTokens()).toBe(sent);
  });

  it('estimates nothing for a chat completion that is not streamed', async () => {
    await runChat([() => (stopAt(60_000)(), new Response('{}'))], {
      reasoningEffort: 'medium',
      retryMode: 'single-attempt',
      stream: false,
    });
    expect(chatBodies).toHaveLength(1);
    expect(meter.unreportedTokens()).toBe(0);
  });

  it('times a retried Responses call from its own response.created', async () => {
    const backend = new OpenAIBackend('test-key');
    const create = vi
      .fn()
      .mockImplementationOnce(async () => {
        clock = 40_000;
        throw new TypeError('fetch failed');
      })
      .mockImplementation(async () => play([created, stopAt(51_500)]));
    (backend as unknown as { _api: unknown })._api = { responses: { create } };
    const options = turnOptions(withTools);
    await backend.complete(ChatModels.GPT5, [{ role: 'user', content: 'hi' }], options, async () => {}).catch(swallow);
    expect(create).toHaveBeenCalledTimes(2);
    expect(meter.unreportedTokens()).toBe(300);
  });
});

describe('Gemini', () => {
  type Request = { config: { maxOutputTokens?: number } };
  const run = async (
    rounds: (Step[] | (() => never))[],
    model: string = ChatModels.GEMINI_3_8_FLASH,
    extra: Extra = {}
  ) => {
    const backend = new GeminiBackend('test-key');
    const generateContentStream = vi.fn(async (_request: Request) => {
      const round = rounds.shift() ?? [];
      return play(typeof round === 'function' ? round() : round);
    });
    (backend as unknown as { _api: unknown })._api = { models: { generateContentStream } };
    await backend
      .complete(model, [{ role: 'user', content: 'hi' }], turnOptions({ tools: [tool], ...extra }), async () => {})
      .catch(swallow);
    return generateContentStream.mock.calls.map(([request]) => request.config);
  };
  const text = (usageMetadata?: Record<string, number>) => ({
    candidates: [{ content: { parts: [{ text: 'Partly' }] } }],
    usageMetadata,
  });

  it('times a silent call from the request, less the time before thinking starts', async () => {
    await run([[stopAt(15_000), text()]]);
    expect(meter.unreportedTokens()).toBe(400);
  });

  it('reports nothing once a chunk carried output usage', async () => {
    await run([[at(15_000), text({ promptTokenCount: 5, thoughtsTokenCount: 700 }), stopAt(16_000), text()]]);
    expect(meter.unreportedTokens()).toBe(0);
  });

  it('covers only the unfinished call after a tool round', async () => {
    const call = {
      candidates: [{ content: { parts: [{ functionCall: { name: 'lookup', args: { q: 'x' } } }] } }],
      usageMetadata: { promptTokenCount: 5, candidatesTokenCount: 9, thoughtsTokenCount: 700 },
    };
    await run([
      [at(20_000), call],
      [stopAt(30_000), text()],
    ]);
    expect(meter.unreportedTokens()).toBe(200);
  });

  it('takes the time to read a long prompt off the clock', async () => {
    meter = new ThinkingMeter({ signal: stop.signal, promptTokens: 75_000, now: () => clock });
    await run([[stopAt(15_000), text()]]);
    expect(meter.unreportedTokens()).toBe(200);
  });

  it('caps the estimate at the output limit it sent', async () => {
    const [sent] = await run([[stopAt(60_000), text()]], ChatModels.GEMINI_3_8_FLASH, { outputTokenCeiling: 500 });
    expect(sent.maxOutputTokens).toBe(500);
    expect(meter.unreportedTokens()).toBe(500);
  });

  it('times the call only up to the start of its answer', async () => {
    await run([[at(15_000), text(), stopAt(60_000), text()]]);
    expect(meter.unreportedTokens()).toBe(400);
  });

  it('keeps timing through thought parts, less their text', async () => {
    const thought = { candidates: [{ content: { parts: [{ text: 'x'.repeat(100), thought: true }] } }] };
    await run([[at(1_000), thought, stopAt(15_000), text()]]);
    expect(meter.unreportedTokens()).toBe(400 - 40);
  });

  it('keeps the estimate when a chunk carried only the prompt count', async () => {
    await run([[{ usageMetadata: { promptTokenCount: 5 } }, stopAt(15_000), text()]]);
    expect(meter.unreportedTokens()).toBe(400);
  });

  it('reports nothing for a stream that ended without usage before the stop', async () => {
    await run([[at(15_000), text()]]);
    stopAt(60_000)();
    expect(meter.unreportedTokens()).toBe(0);
  });

  it('times a retried call from its own request', async () => {
    const dropped = () => {
      clock = 40_000;
      throw new TypeError('fetch failed');
    };
    const sent = await run([dropped, [stopAt(55_000), text()]]);
    expect(sent).toHaveLength(2);
    expect(meter.unreportedTokens()).toBe(400);
  });

  it('estimates nothing with thinking off', async () => {
    await run([[stopAt(60_000), text()]], ChatModels.GEMINI_3_8_FLASH, { thinking: { enabled: false } });
    expect(meter.unreportedTokens()).toBe(0);
  });

  it('estimates nothing for a model that does not think', async () => {
    await run([[stopAt(60_000), text()]], ChatModels.GEMINI_2_5_FLASH_LITE);
    expect(meter.unreportedTokens()).toBe(0);
  });
});
