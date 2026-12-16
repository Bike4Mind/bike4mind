import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { OperationDeadlineError, withinDeadline } from './operationDeadline';

describe('withinDeadline', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('returns the operation result and clears its timer', async () => {
    let expired: () => boolean = () => true;
    await expect(
      withinDeadline(1_000, async check => {
        expired = check;
        return 'done';
      })
    ).resolves.toBe('done');
    expect(expired()).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('rejects at the deadline, flags expiry and leaves the operation running', async () => {
    let finish!: (value: string) => void;
    let expired!: () => boolean;
    let finished = false;
    const result = withinDeadline(1_000, check =>
      new Promise<string>(resolve => {
        expired = check;
        finish = resolve;
      }).then(value => {
        finished = true;
        return value;
      })
    );
    result.catch(() => {});
    await vi.advanceTimersByTimeAsync(999);
    expect(expired()).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await expect(result).rejects.toEqual(new OperationDeadlineError(1_000));
    expect(expired()).toBe(true);
    finish('late');
    await vi.waitFor(() => expect(finished).toBe(true));
  });

  it('keeps a late operation failure handled', async () => {
    let fail!: (error: Error) => void;
    const result = withinDeadline(
      10,
      () =>
        new Promise<never>((_, reject) => {
          fail = reject;
        })
    );
    const timedOut = expect(result).rejects.toBeInstanceOf(OperationDeadlineError);
    await vi.advanceTimersByTimeAsync(10);
    await timedOut;
    vi.useRealTimers();
    const unhandled = vi.fn();
    process.on('unhandledRejection', unhandled);
    try {
      fail(new Error('late'));
      await new Promise(resolve => setImmediate(resolve));
      await new Promise(resolve => setImmediate(resolve));
      expect(unhandled).not.toHaveBeenCalled();
    } finally {
      process.off('unhandledRejection', unhandled);
    }
  });
});
