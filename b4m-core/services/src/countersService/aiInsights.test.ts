import { describe, expect, it, vi } from 'vitest';

const { openAiCreate } = vi.hoisted(() => ({ openAiCreate: vi.fn() }));

vi.mock('openai', () => ({
  default: class {
    chat = { completions: { create: openAiCreate } };
  },
}));

import { insightsHarness } from './activityInsights.test-fixtures';
import { ChatModels } from '@bike4mind/common';
import { Logger } from '@bike4mind/observability';
import { generateAIInsights } from './aiInsights';

describe('generateAIInsights', () => {
  it('opts out of OpenAI-side storage', async () => {
    openAiCreate.mockResolvedValue({
      model: ChatModels.GPT6_LUNA,
      choices: [{ message: { content: 'insight' } }],
      usage: { prompt_tokens: 10, completion_tokens: 3 },
    });

    expect(
      await generateAIInsights(
        { logs: [], metrics: {} },
        'key',
        false,
        insightsHarness(undefined, ChatModels.GPT6_LUNA).context
      )
    ).toBe('insight');
    expect(openAiCreate).toHaveBeenCalledWith(expect.objectContaining({ store: false }), {
      signal: expect.any(AbortSignal),
    });
  });

  it('warns with the model and finish_reason when the reply is empty', async () => {
    const warn = vi.spyOn(Logger.globalInstance, 'warn').mockImplementation(() => undefined);
    openAiCreate.mockResolvedValue({
      model: ChatModels.GPT6_LUNA,
      choices: [{ message: { content: '' }, finish_reason: 'length' }],
      usage: { prompt_tokens: 10, completion_tokens: 3 },
    });

    expect(
      await generateAIInsights(
        { logs: [], metrics: {} },
        'key',
        false,
        insightsHarness(undefined, ChatModels.GPT6_LUNA).context
      )
    ).toBeNull();
    expect(warn).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ model: expect.any(String), finishReason: 'length' })
    );
    warn.mockRestore();
  });
});
