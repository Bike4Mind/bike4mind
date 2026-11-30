import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PendingRequestTable } from './pendingRequests';

const counter = (prefix = '') => {
  let next = 1;
  return () => `${prefix}${next++}`;
};

const rejectionOf = (promise: Promise<unknown>) =>
  promise.then(
    () => undefined,
    (reason: unknown) => reason
  );

describe('PendingRequestTable', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('hands each request the next id and settles it once, by that id', async () => {
    const table = new PendingRequestTable(counter('h:'));
    const first = table.open('a');
    const second = table.open('b');
    expect([first.id, second.id]).toEqual(['h:1', 'h:2']);

    expect(table.take('h:9')).toBeUndefined();
    expect(table.take(null)).toBeUndefined();
    table.take(second.id)?.resolve('two');
    expect(table.take(second.id)).toBeUndefined();
    await expect(second.result).resolves.toBe('two');
    expect(table.size).toBe(1);
  });

  it('times a request out with its own error, and clears the timer of one answered in time', async () => {
    const table = new PendingRequestTable(counter());
    const late = table.open('slow', { timeoutMs: 100, onTimeout: () => new Error('too slow') });
    const answered = table.open('fast', { timeoutMs: 100 });
    table.take(answered.id)?.resolve(1);
    expect(vi.getTimerCount()).toBe(1);

    await vi.advanceTimersByTimeAsync(100);
    expect(await rejectionOf(late.result)).toEqual(new Error('too slow'));
    await expect(answered.result).resolves.toBe(1);
    expect(table.size).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('rejects everything still waiting, with no timer left behind', async () => {
    const table = new PendingRequestTable(counter());
    const waiting = [table.open('a', { timeoutMs: 100 }), table.open('b')];
    table.rejectAll(method => new Error(`closed before ${method}`));

    expect(await Promise.all(waiting.map(entry => rejectionOf(entry.result)))).toEqual([
      new Error('closed before a'),
      new Error('closed before b'),
    ]);
    expect(table.size).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });
});
