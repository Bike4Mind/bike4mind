import { afterEach, describe, expect, it, vi } from 'vitest';

const { getAvailableModels, logExpiringModels } = vi.hoisted(() => ({
  getAvailableModels: vi.fn(),
  logExpiringModels: vi.fn(),
}));
vi.mock('@bike4mind/llm-adapters', () => ({ getAvailableModels, logExpiringModels }));

import { warnExpiringModels } from './warnExpiringModels';

const logger = { warn: vi.fn() } as unknown as Parameters<typeof warnExpiringModels>[0];

afterEach(() => {
  vi.resetAllMocks();
});

describe('warnExpiringModels', () => {
  it('logs the expiring models from the adapter tables', async () => {
    const models = [{ id: 'model-a' }];
    getAvailableModels.mockResolvedValue(models);
    await warnExpiringModels(logger);
    expect(getAvailableModels).toHaveBeenCalledWith(null);
    expect(logExpiringModels).toHaveBeenCalledWith(models);
  });

  it('swallows a failure and warns', async () => {
    getAvailableModels.mockRejectedValue(new Error('catalog unavailable'));
    await expect(warnExpiringModels(logger)).resolves.toBeUndefined();
    expect(logExpiringModels).not.toHaveBeenCalled();
    expect(logger.warn).toHaveBeenCalledOnce();
  });
});
