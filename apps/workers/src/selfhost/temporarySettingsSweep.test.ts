import { beforeEach, describe, expect, it, vi } from 'vitest';

const { endDueTemporarySettings } = vi.hoisted(() => ({ endDueTemporarySettings: vi.fn() }));
vi.mock('@bike4mind/server-utils/utils/temporarySettings', () => ({ endDueTemporarySettings }));

import { registerTemporarySettingsSweep } from './temporarySettingsSweep';

describe('local temporary settings schedule', () => {
  beforeEach(() => endDueTemporarySettings.mockReset());

  const register = () => {
    const registerScheduledTask = vi.fn();
    registerTemporarySettingsSweep({ registerScheduledTask });
    return registerScheduledTask;
  };

  it('registers a task every 5 minutes, matching the hosted schedule', () => {
    expect(register()).toHaveBeenCalledWith('temporarySettingsSweep', 5 * 60 * 1000, expect.any(Function));
  });

  it('rejects when a setting could not be put back, so the worker logs the failed run', async () => {
    const task = register().mock.calls[0][2] as () => Promise<void>;
    endDueTemporarySettings.mockResolvedValueOnce({ reverted: ['a'], superseded: [], failed: ['b'] });
    await expect(task()).rejects.toThrow('could not put back: b');
    endDueTemporarySettings.mockResolvedValueOnce({ reverted: ['a'], superseded: [], failed: [] });
    await expect(task()).resolves.toBeUndefined();
  });
});
