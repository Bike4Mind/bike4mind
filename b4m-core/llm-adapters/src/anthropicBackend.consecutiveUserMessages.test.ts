import { describe, it, expect } from 'vitest';
import { ChatModels, type IMessage } from '@bike4mind/common';
import { AnthropicBackend } from './anthropicBackend';

type Block = { type: string; text?: string };
type Captured = { messages: Array<{ role: string; content: string | Block[] }> };

// The shape chat assembles for a notebook with attached files: history, one user message per
// cosine-selected file, one combined message for the raw-read files, then the prompt.
const buildMessages = (): IMessage[] => [
  { role: 'system', content: 'system prompt' },
  { role: 'user', content: 'earlier question' },
  { role: 'assistant', content: 'earlier answer', cache: true },
  { role: 'user', content: 'Data for invoice.html: first file' },
  { role: 'user', content: 'Data for notes.txt: second file' },
  { role: 'user', content: 'Here is the content from the attached file "hours.txt": third file' },
  { role: 'user', content: 'Data for extra.txt: fourth file' },
  { role: 'user', content: 'make the invoice' },
];

const send = async (messages: IMessage[]): Promise<Captured> => {
  const backend = new AnthropicBackend('test-key');
  const captured: Captured[] = [];
  (backend as unknown as { _api: unknown })._api = {
    messages: {
      create: async (params: Captured) => {
        captured.push(params);
        return { content: [{ type: 'text', text: 'ok' }], usage: { input_tokens: 1, output_tokens: 1 } };
      },
    },
  };
  await backend.complete(ChatModels.CLAUDE_4_8_OPUS, messages, { stream: false }, async () => {});
  return captured[0];
};

const texts = (request: Captured): string[] =>
  request.messages.flatMap(m =>
    typeof m.content === 'string' ? [m.content] : m.content.filter(b => b.type === 'text').map(b => b.text ?? '')
  );

describe('AnthropicBackend consecutive user messages', () => {
  it('delivers every message in a same-role run, not just the first two', async () => {
    const sent = texts(await send(buildMessages()));

    for (const file of ['first file', 'second file', 'third file', 'fourth file']) {
      expect(sent.filter(text => text.includes(file))).toHaveLength(1);
    }
  });

  it('keeps the current prompt as its own final user message', async () => {
    const request = await send(buildMessages());

    expect(request.messages.at(-1)).toEqual({ role: 'user', content: 'make the invoice' });
  });

  it('leaves the caller messages untouched, so a tool round re-sending them does not duplicate content', async () => {
    const messages = buildMessages();
    const before = structuredClone(messages);

    await send(messages);
    const second = texts(await send(messages));

    expect(messages).toEqual(before);
    expect(second.filter(text => text.includes('second file'))).toHaveLength(1);
  });
});
