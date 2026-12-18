import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { run, createStore } = vi.hoisted(() => ({ run: vi.fn(), createStore: vi.fn() }));
vi.mock('@bike4mind/server-utils/status/externalWatch', () => ({
  runExternalWatch: run,
  createS3ExternalStore: createStore,
}));

import { handler } from './statusExternalWatch';

describe('statusExternalWatch handler', () => {
  beforeEach(() => {
    vi.stubEnv('APP_URL', 'https://app.example.com');
    vi.stubEnv('STATUS_SNAPSHOT_BUCKET', 'status-bucket');
    vi.stubEnv('STATUS_SNAPSHOT_REGION', 'us-west-2');
    createStore.mockReturnValue('store');
    run.mockResolvedValue({ state: 'up', seq: 1 });
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.clearAllMocks();
  });

  it('checks the public APP_URL and writes through the snapshot bucket', async () => {
    await expect(handler()).resolves.toEqual({ state: 'up', seq: 1 });
    expect(createStore).toHaveBeenCalledWith({ bucket: 'status-bucket', region: 'us-west-2' });
    expect(run).toHaveBeenCalledWith({ appUrl: 'https://app.example.com', store: 'store' });
  });

  it.each(['APP_URL', 'STATUS_SNAPSHOT_BUCKET', 'STATUS_SNAPSHOT_REGION'])('throws without %s', async name => {
    vi.stubEnv(name, '');
    await expect(handler()).rejects.toThrow(name);
    expect(run).not.toHaveBeenCalled();
  });
});
