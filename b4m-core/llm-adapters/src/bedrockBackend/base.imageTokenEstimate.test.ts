import { describe, it, expect } from 'vitest';
import { ChatModels, type IMessage } from '@bike4mind/common';
import AnthropicBedrockBackend from './anthropic';
import MoonshotBedrockBackend from './moonshot';

// ~4 MB of base64: counted as text that is ~1M tokens, over any context window.
const IMAGE_DATA = Buffer.alloc(3_000_000, 1).toString('base64');
const IMAGE_URL_BLOCK = { type: 'image_url', image_url: { url: `data:image/jpeg;base64,${IMAGE_DATA}` } };

class RecordingBedrockBackend extends AnthropicBedrockBackend {
  sentBodies: string[] = [];

  protected override updateClientForModel(_model: string): void {
    // no real client is needed
  }

  protected override async invokeModel(input: { body: string }): Promise<{ body?: Uint8Array }> {
    this.sentBodies.push(input.body);
    const response = {
      content: [{ type: 'text', text: 'a photo' }],
      stop_reason: 'end_turn',
      usage: { input_tokens: 1600, output_tokens: 2 },
    };
    return { body: new TextEncoder().encode(JSON.stringify(response)) };
  }
}

const estimate = (backend: unknown, body: unknown): number =>
  (backend as { estimateInputTokens(body: string): number }).estimateInputTokens(JSON.stringify(body));

describe('Bedrock context pre-flight with image attachments', () => {
  it('sends a large image to the model instead of pruning it as oversized text', async () => {
    const backend = new RecordingBedrockBackend();

    await backend.complete(
      ChatModels.CLAUDE_5_SONNET_BEDROCK,
      [
        { role: 'user', content: [IMAGE_URL_BLOCK] },
        { role: 'user', content: 'What is in this image?' },
      ] as unknown as IMessage[],
      { stream: false },
      async () => {}
    );

    expect(backend.sentBodies).toHaveLength(1);
    expect(backend.sentBodies[0]).toContain(IMAGE_DATA);
  });

  it.each([
    ['an Anthropic image block', { type: 'image', source: { type: 'base64', data: IMAGE_DATA } }],
    ['a data-URL image_url block', IMAGE_URL_BLOCK],
    [
      'an image nested in a tool_result',
      { type: 'tool_result', content: [{ type: 'image', source: { type: 'base64', data: IMAGE_DATA } }] },
    ],
  ])('charges a flat per-image figure for %s', (_name, block) => {
    const tokens = estimate(new MoonshotBedrockBackend(), { messages: [{ role: 'user', content: [block] }] });

    expect(tokens).toBeGreaterThanOrEqual(1600);
    expect(tokens).toBeLessThan(1700);
  });

  it('still counts base64 that is ordinary text', () => {
    const tokens = estimate(new MoonshotBedrockBackend(), { messages: [{ role: 'user', content: IMAGE_DATA }] });

    expect(tokens).toBeGreaterThan(IMAGE_DATA.length / 4);
  });
});
