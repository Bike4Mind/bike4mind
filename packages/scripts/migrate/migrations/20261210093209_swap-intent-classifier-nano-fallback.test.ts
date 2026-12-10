import { beforeEach, describe, expect, it, vi } from 'vitest';

const { updateOne } = vi.hoisted(() => ({ updateOne: vi.fn() }));
vi.mock('@bike4mind/database', () => ({ AdminSettings: { collection: { updateOne } } }));

const { default: migration } = await import('./20261210093209_swap-intent-classifier-nano-fallback');

const FIELD = 'settingValue.intentClassifier.fallbackModels';

describe('swap-intent-classifier-nano-fallback migration', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    updateOne.mockResolvedValue({ modifiedCount: 0 });
  });

  it('drops nano where Luna is already listed, then swaps it in place everywhere else', async () => {
    await migration.up();

    expect(updateOne.mock.calls).toEqual([
      [
        { settingName: 'orchestrationDefaults', [FIELD]: { $all: ['gpt-5.4-nano', 'gpt-6-luna'] } },
        { $pull: { [FIELD]: 'gpt-5.4-nano' } },
      ],
      [{ settingName: 'orchestrationDefaults', [FIELD]: 'gpt-5.4-nano' }, { $set: { [`${FIELD}.$`]: 'gpt-6-luna' } }],
    ]);
  });
});
