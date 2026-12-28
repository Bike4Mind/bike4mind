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

type Sent = { betas: string[] };
const claudeRoutes = [
  {
    route: 'Anthropic',
    models: { counts: ChatModels.CLAUDE_5_OPUS, textOnly: ChatModels.CLAUDE_4_6_OPUS },
    run: async (rounds: Step[][], options: ReturnType<typeof turnOptions>, model: string): Promise<Sent[]> => {
      const backend = new AnthropicBackend('test-key');
      const create = vi.fn(async (_params: unknown, _request?: { headers?: Record<string, string> }) => ({
        [Symbol.asyncIterator]: () => play(rounds.shift() ?? []),
        controller: { abort: () => {} },
      }));
      (backend as unknown as { _api: unknown })._api = { messages: { create } };
      await backend.complete(model, [{ role: 'user', content: 'hi' }], options, async () => {}).catch(swallow);
      return create.mock.calls.map(([, request]) => ({
        betas: (request?.headers?.['anthropic-beta'] ?? '').split(',').filter(Boolean),
      }));
    },
  },
  {
    route: 'Bedrock',
    models: { counts: ChatModels.CLAUDE_5_OPUS_BEDROCK, textOnly: ChatModels.CLAUDE_4_6_OPUS_BEDROCK },
    run: async (rounds: Step[][], options: ReturnType<typeof turnOptions>, model: string): Promise<Sent[]> => {
      const backend = new CannedBedrockBackend(rounds);
      await backend.complete(model, [{ role: 'user', content: 'hi' }], options, async () => {}).catch(swallow);
      return backend.bodies.map(body => ({ betas: (body.anthropic_beta as string[] | undefined) ?? [] }));
    },
  },
];

const thinkingOn = { thinking: { enabled: true, budget_tokens: 8_000 } };

describe.each(claudeRoutes)('$route', ({ models, run }) => {
  it('sums the running count of a call stopped while thinking', async () => {
    const steps = [messageStart, thinkingStart, thinkingDelta('', 50), thinkingDelta('', null), thinkingDelta('', 150)];
    const sent = await run([[...steps, stopAt(9_000)]], turnOptions(thinkingOn), models.counts);
    expect(sent).toEqual([{ betas: expect.arrayContaining([THINKING_COUNT_BETA]) }]);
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
  /** Chat completions go through the real SDK client: its own retries decide what counts as one call. */
  const runChat = async (
    replies: (Step[] | (() => Response))[],
    extra: Extra = {},
    model: string = ChatModels.GPT5
  ) => {
    vi.stubGlobal('fetch', async () => {
      const reply = replies.shift() ?? [];
      if (typeof reply === 'function') return reply();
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
    }, 5_000);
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
});

describe('Gemini', () => {
  const run = async (rounds: Step[][], model: string = ChatModels.GEMINI_3_8_FLASH) => {
    const backend = new GeminiBackend('test-key');
    (backend as unknown as { _api: unknown })._api = {
      models: { generateContentStream: async () => play(rounds.shift() ?? []) },
    };
    await backend
      .complete(model, [{ role: 'user', content: 'hi' }], turnOptions({ tools: [tool] }), async () => {})
      .catch(swallow);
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
});
