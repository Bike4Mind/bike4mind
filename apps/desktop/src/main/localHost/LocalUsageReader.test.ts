import { describe, expect, it } from 'vitest';
import { fakeHostClient } from './__fixtures__/fakeHostClient';
import { LOCAL_USAGE_UNAVAILABLE, LocalUsageReader } from './LocalUsageReader';

function setup(serves: boolean) {
  const host = fakeHostClient('local');
  const reader = new LocalUsageReader({ client: host.client, hostId: 'local', serves: () => serves });
  return { host, reader };
}

describe('LocalUsageReader', () => {
  it('asks the local host, passing force only when set', async () => {
    const { host, reader } = setup(true);
    const answer = { ok: false, error: 'none yet' };
    host.handle('usage/local', () => answer);
    expect(await reader.usage('last-24-hours', false)).toEqual(answer);
    await reader.usage('last-30-days', true);
    expect(host.calls('usage/local')).toEqual([{ window: 'last-24-hours' }, { window: 'last-30-days', force: true }]);
  });

  it('says it is not available, and asks nothing, when the host does not serve it', async () => {
    const { host, reader } = setup(false);
    expect(await reader.usage('last-24-hours', false)).toEqual({ ok: false, error: LOCAL_USAGE_UNAVAILABLE });
    expect(host.requests).toEqual([]);
  });

  it('shows a failed request as a failed read', async () => {
    const { host, reader } = setup(true);
    host.handle('usage/local', () => {
      throw new Error('Host connection lost');
    });
    expect(await reader.usage('last-24-hours', false)).toEqual({
      ok: false,
      error: 'Could not read local model usage: Host connection lost',
    });
  });
});
