import { describe, expect, it, vi } from 'vitest';
import { createTtlMemo } from './ttlMemo';

describe('ttl memo', () => {
  it('shares one in-flight call and reuses the result until the ttl passes', async () => {
    let time = 0;
    const memo = createTtlMemo<number>(1000, () => time);
    const load = vi.fn(async () => 1);
    await Promise.all([memo.get('a', load), memo.get('a', load)]);
    expect(load).toHaveBeenCalledTimes(1);
    time = 999;
    await memo.get('a', load);
    expect(load).toHaveBeenCalledTimes(1);
    time = 1000;
    await memo.get('a', load);
    expect(load).toHaveBeenCalledTimes(2);
  });

  it('keeps a result for the ttl its value picks', async () => {
    let time = 0;
    const memo = createTtlMemo<boolean>(
      1000,
      () => time,
      ok => (ok ? 1000 : 100)
    );
    const load = vi.fn(async () => false);
    await memo.get('a', load);
    time = 99;
    await memo.get('a', load);
    expect(load).toHaveBeenCalledTimes(1);
    time = 100;
    load.mockResolvedValue(true);
    await memo.get('a', load);
    expect(load).toHaveBeenCalledTimes(2);
    time = 999;
    await memo.get('a', load);
    expect(load).toHaveBeenCalledTimes(2);
  });

  it('keeps keys apart and forgets a rejected call', async () => {
    const memo = createTtlMemo<number>(1000, () => 0);
    const load = vi.fn(async () => 1);
    await memo.get('a', load);
    await memo.get('b', load);
    expect(load).toHaveBeenCalledTimes(2);
    await expect(memo.get('c', () => Promise.reject(new Error('x')))).rejects.toThrow('x');
    await expect(memo.get('c', load)).resolves.toBe(1);
  });
});
