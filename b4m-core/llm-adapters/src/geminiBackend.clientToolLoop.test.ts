import { describe, it, expect } from 'vitest';
import { GeminiBackend } from './geminiBackend';
import { buildSSEEvent, CompletionMessageSchema, type IMessage } from '@bike4mind/common';

// A completions API client runs its own tool loop (executeTools: false): every request after the first
// replays the previous call as history, so the call survives only if the client echoes the signature.

type Captured = { contents: Array<{ role: string; parts: Array<Record<string, unknown>> }> };

function backendYielding(parts: Array<Record<string, unknown>>) {
  const backend = new GeminiBackend('test-key');
  const captured: Captured[] = [];
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- the SDK client is stubbed with a partial shape
  (backend as unknown as { _api: any })._api = {
    models: {
      generateContentStream: async (request: Captured) => {
        captured.push(request);
        return (async function* () {
          yield {
            candidates: [{ content: { parts } }],
            usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1 },
          };
        })();
      },
    },
  };
  return { backend, captured };
}

const findPlaces = {
  toolSchema: {
    name: 'find_places',
    description: 'Find a place',
    parameters: { type: 'object' as const, properties: { q: { type: 'string' } }, required: ['q'] },
  },
};

describe('GeminiBackend - client-run tool loop', () => {
  it('reports the thought_signature on the tool call it hands back to the caller', async () => {
    const { backend } = backendYielding([
      { functionCall: { name: 'find_places', args: { q: 'austin' } }, thoughtSignature: 'c2lnLTE=' },
    ]);
    const reported: Array<Record<string, unknown>> = [];

    await backend.complete(
      'gemini-4-neon' as never,
      [{ role: 'user', content: 'take me to austin' }],
      { stream: true, executeTools: false, tools: [findPlaces as never] },
      async (_text, info) => {
        if (info?.toolsUsed?.length) reported.splice(0, reported.length, ...info.toolsUsed);
      }
    );

    expect(reported).toHaveLength(1);
    expect(reported[0]).toMatchObject({ name: 'find_places', thought_signature: 'c2lnLTE=' });
  });

  it('gets the tool result to the model when the caller echoes the streamed tool_use event', async () => {
    const first = backendYielding([
      { functionCall: { name: 'find_places', args: { q: 'austin' } }, thoughtSignature: 'c2lnLTE=' },
    ]);
    let streamed: ReturnType<typeof buildSSEEvent> | undefined;
    await first.backend.complete(
      'gemini-4-neon' as never,
      [{ role: 'user', content: 'take me to austin' }],
      { stream: true, executeTools: false, tools: [findPlaces as never] },
      async (text, info) => {
        if (info?.toolsUsed?.length) streamed = buildSSEEvent(text, info);
      }
    );
    const tool = streamed!.tools![0];
    const echoed = CompletionMessageSchema.parse({
      role: 'assistant',
      content: [
        {
          type: 'tool_use',
          id: tool.id,
          name: tool.name,
          input: JSON.parse(tool.arguments!),
          ...(tool.thought_signature ? { thought_signature: tool.thought_signature } : {}),
        },
      ],
    });

    const second = backendYielding([{ text: 'Austin is at 30.27, -97.74.' }]);
    await second.backend.complete(
      'gemini-4-neon' as never,
      [
        { role: 'user', content: 'take me to austin' },
        echoed as IMessage,
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: tool.id!, content: 'austin_30.27_-97.74' }] },
      ],
      { stream: true, executeTools: false, tools: [findPlaces as never] },
      async () => {}
    );

    const parts = second.captured[0].contents.flatMap(c => c.parts);
    expect(parts.find(p => p.functionResponse)).toMatchObject({
      functionResponse: { name: 'find_places', response: { result: 'austin_30.27_-97.74' } },
    });
  });

  it.each(['gemini-3-pro-preview', 'gemini-4-neon'])(
    'keeps a replayed call and its result on %s when the caller echoes the signature',
    async modelId => {
      const { backend, captured } = backendYielding([{ text: 'ok' }]);
      const history: IMessage[] = [
        { role: 'user', content: 'take me to austin' },
        {
          role: 'assistant',
          content: [
            {
              type: 'tool_use',
              id: 'toolu_1',
              name: 'find_places',
              input: { q: 'austin' },
              thought_signature: 'c2lnLTE=',
            },
          ],
        } as IMessage,
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'austin_30.27_-97.74' }] },
      ];

      await backend.complete(modelId as never, history, { stream: true }, async () => {});

      const parts = captured[0].contents.flatMap(c => c.parts);
      expect(parts.find(p => p.functionCall)).toMatchObject({
        functionCall: { name: 'find_places', args: { q: 'austin' } },
        thoughtSignature: 'c2lnLTE=',
      });
      expect(parts.find(p => p.functionResponse)).toMatchObject({
        functionResponse: { name: 'find_places', response: { result: 'austin_30.27_-97.74' } },
      });
    }
  );
});
