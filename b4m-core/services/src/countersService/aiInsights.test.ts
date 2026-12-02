import { describe, expect, it, vi } from 'vitest';

const { openAiCreate } = vi.hoisted(() => ({ openAiCreate: vi.fn() }));

vi.mock('openai', () => ({
  default: class {
    chat = { completions: { create: openAiCreate } };
  },
}));

import { Logger } from '@bike4mind/observability';
import { generateAIInsights } from './aiInsights';

describe('generateAIInsights', () => {
  it('opts out of OpenAI-side storage', async () => {
    openAiCreate.mockResolvedValue({ choices: [{ message: { content: 'insight' } }] });

    expect(await generateAIInsights({ logs: [], metrics: {} }, 'key')).toBe('insight');
    expect(openAiCreate).toHaveBeenCalledWith(expect.objectContaining({ store: false }));
  });

  it('warns with the model and finish_reason when the reply is empty', async () => {
    const warn = vi.spyOn(Logger.globalInstance, 'warn').mockImplementation(() => undefined);
    openAiCreate.mockResolvedValue({ choices: [{ message: { content: '' }, finish_reason: 'length' }] });

    expect(await generateAIInsights({ logs: [], metrics: {} }, 'key')).toBeNull();
    expect(warn).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ model: expect.any(String), finishReason: 'length' })
    );
    warn.mockRestore();
  });
});
