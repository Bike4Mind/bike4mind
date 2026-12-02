import { describe, expect, it, vi } from 'vitest';
import { ChatModels } from '@bike4mind/common';

const genai = vi.hoisted(() => ({
  loads: 0,
  clients: [] as unknown[],
  generateContent: vi.fn(),
}));
vi.mock('@google/genai', () => {
  genai.loads++;
  return {
    GoogleGenAI: vi.fn().mockImplementation(function (options: unknown) {
      genai.clients.push(options);
      return { models: { generateContent: genai.generateContent } };
    }),
  };
});

import { GeminiBackend } from '.';

describe('lazy @google/genai', () => {
  it('is not loaded by importing the package or constructing a GeminiBackend', () => {
    new GeminiBackend('test-key');
    expect(genai.loads).toBe(0);
  });

  it('loads once and builds one client, on the first request', async () => {
    genai.generateContent.mockResolvedValue({
      candidates: [{ content: { parts: [{ text: 'hello' }] } }],
      usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1 },
    });
    const backend = new GeminiBackend('test-key');
    const complete = () =>
      backend.complete(
        ChatModels.GEMINI_2_5_FLASH_LITE,
        [{ role: 'user', content: 'hi' }],
        { stream: false },
        async () => {}
      );

    await complete();
    await complete();

    expect(genai.loads).toBe(1);
    expect(genai.clients).toEqual([{ apiKey: 'test-key' }]);
    expect(genai.generateContent).toHaveBeenCalledTimes(2);
  });
});
