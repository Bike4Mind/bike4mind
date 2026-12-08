import { describe, expect, it, vi } from 'vitest';
import { CALL_LOOKUP_JOIN_MS, CALL_LOOKUP_TTL_MS, createCallLookupStore } from './callLookups';

function clock(start = 1_000_000) {
  let t = start;
  return { now: () => t, advance: (ms: number) => (t += ms) };
}

describe('createCallLookupStore', () => {
  it('reuses a lookup for the turns of one call', async () => {
    const store = createCallLookupStore();
    const load = vi.fn().mockResolvedValue({ openai: 'key' });

    const first = await store.forCall('call-a')('llmApiKeys', load);
    const second = await store.forCall('call-a')('llmApiKeys', load);

    expect(load).toHaveBeenCalledTimes(1);
    expect(second).toBe(first);
  });

  it('reloads a lookup once it is older than the TTL', async () => {
    const time = clock();
    const store = createCallLookupStore({ now: time.now });
    const load = vi.fn().mockResolvedValueOnce('old').mockResolvedValueOnce('new');

    await store.forCall('call-a')('llmApiKeys', load);
    time.advance(CALL_LOOKUP_TTL_MS - 1);
    expect(await store.forCall('call-a')('llmApiKeys', load)).toBe('old');
    time.advance(1);
    expect(await store.forCall('call-a')('llmApiKeys', load)).toBe('new');
    expect(load).toHaveBeenCalledTimes(2);
  });

  it('keeps calls and lookups apart', async () => {
    const store = createCallLookupStore();
    const load = vi.fn().mockResolvedValue('value');

    await store.forCall('call-a')('llmApiKeys', load);
    await store.forCall('call-b')('llmApiKeys', load);
    await store.forCall('call-a')('toolAvailability', load);

    expect(load).toHaveBeenCalledTimes(3);
  });

  it('shares a load still in flight', async () => {
    const store = createCallLookupStore();
    let resolve!: (value: string) => void;
    const load = vi.fn(() => new Promise<string>(r => (resolve = r)));

    const first = store.forCall('call-a')('llmApiKeys', load);
    const second = store.forCall('call-a')('llmApiKeys', load);
    resolve('value');

    expect(await Promise.all([first, second])).toEqual(['value', 'value']);
    expect(load).toHaveBeenCalledTimes(1);
  });

  it('does not keep a failed load', async () => {
    const store = createCallLookupStore();
    const load = vi.fn().mockRejectedValueOnce(new Error('db down')).mockResolvedValueOnce('value');

    await expect(store.forCall('call-a')('llmApiKeys', load)).rejects.toThrow('db down');
    expect(await store.forCall('call-a')('llmApiKeys', load)).toBe('value');
  });

  it('turns a load that throws synchronously into a rejection it does not keep', async () => {
    const store = createCallLookupStore();
    const load = vi
      .fn()
      .mockImplementationOnce(() => {
        throw new Error('bad input');
      })
      .mockResolvedValueOnce('value');

    await expect(store.forCall('call-a')('llmApiKeys', load)).rejects.toThrow('bad input');
    expect(await store.forCall('call-a')('llmApiKeys', load)).toBe('value');
  });

  it('hands a value the caller marks unreusable to this turn only', async () => {
    const store = createCallLookupStore();
    const load = vi.fn().mockResolvedValueOnce('degraded').mockResolvedValueOnce('healthy');
    const reusable = (value: string) => value !== 'degraded';

    expect(await store.forCall('call-a')('toolAvailability', load, reusable)).toBe('degraded');
    expect(await store.forCall('call-a')('toolAvailability', load, reusable)).toBe('healthy');
    expect(await store.forCall('call-a')('toolAvailability', load, reusable)).toBe('healthy');
    expect(load).toHaveBeenCalledTimes(2);
  });

  it('does not keep a value whose reusable check throws', async () => {
    const store = createCallLookupStore();
    const load = vi.fn().mockResolvedValue('value');
    const reusable = () => {
      throw new Error('bad check');
    };

    expect(await store.forCall('call-a')('toolAvailability', load, reusable)).toBe('value');
    await store.forCall('call-a')('toolAvailability', load);
    expect(load).toHaveBeenCalledTimes(2);
  });

  it('starts a fresh load instead of joining one stalled past the join window', async () => {
    const time = clock();
    const store = createCallLookupStore({ now: time.now });
    const stalled = vi.fn(() => new Promise<string>(() => {}));
    const fresh = vi.fn().mockResolvedValue('value');

    void store.forCall('call-a')('llmApiKeys', stalled);
    time.advance(CALL_LOOKUP_JOIN_MS);

    expect(await store.forCall('call-a')('llmApiKeys', fresh)).toBe('value');
    expect(await store.forCall('call-a')('llmApiKeys', fresh)).toBe('value');
    expect(fresh).toHaveBeenCalledTimes(1);
  });

  it('reports each load it starts, and none for a reused value', async () => {
    const store = createCallLookupStore();
    const loaded: string[] = [];
    const load = vi.fn().mockResolvedValue('value');

    await store.forCall('call-a', name => loaded.push(name))('llmApiKeys', load);
    await store.forCall('call-a', name => loaded.push(name))('llmApiKeys', load);
    await store.forCall('call-a', name => loaded.push(name))('toolAvailability', load);

    expect(loaded).toEqual(['llmApiKeys', 'toolAvailability']);
  });

  it('drops the least recently used call beyond the cap', async () => {
    const store = createCallLookupStore({ maxCalls: 2 });
    const load = vi.fn().mockResolvedValue('value');

    await store.forCall('call-a')('llmApiKeys', load);
    await store.forCall('call-b')('llmApiKeys', load);
    await store.forCall('call-a')('llmApiKeys', load);
    await store.forCall('call-c')('llmApiKeys', load);
    expect(load).toHaveBeenCalledTimes(3);

    await store.forCall('call-a')('llmApiKeys', load);
    expect(load).toHaveBeenCalledTimes(3);
    await store.forCall('call-b')('llmApiKeys', load);
    expect(load).toHaveBeenCalledTimes(4);
  });

  it('forgets a call idle past the TTL', async () => {
    const time = clock();
    const store = createCallLookupStore({ now: time.now });
    await store.forCall('call-a')('llmApiKeys', vi.fn().mockResolvedValue('value'));
    time.advance(CALL_LOOKUP_TTL_MS);

    await store.forCall('call-b')('llmApiKeys', vi.fn().mockResolvedValue('value'));

    expect(store.size()).toBe(1);
  });

  it('forgets idle calls on a sweep with no new lookup', async () => {
    const time = clock();
    const store = createCallLookupStore({ now: time.now });
    await store.forCall('call-a')('llmApiKeys', vi.fn().mockResolvedValue('value'));
    time.advance(CALL_LOOKUP_TTL_MS);

    store.sweep();

    expect(store.size()).toBe(0);
  });
});
