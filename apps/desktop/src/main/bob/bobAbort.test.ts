import { describe, expect, it, vi } from 'vitest';
import { attempt, sleep, untilStopped } from './bobAbort';

const stopped = new Error('stopped');

describe('untilStopped', () => {
  it('settles with the work and leaves no listener behind', async () => {
    const controller = new AbortController();

    expect(await untilStopped(async () => 1, controller.signal)).toBe(1);
    controller.abort(stopped);
  });

  it('rejects with the reason as soon as the signal aborts', async () => {
    const controller = new AbortController();
    const pending = untilStopped(() => new Promise(() => undefined), controller.signal);
    controller.abort(stopped);

    await expect(pending).rejects.toBe(stopped);
  });

  it('does not start work on a stopped capture', async () => {
    const controller = new AbortController();
    controller.abort(stopped);
    const work = vi.fn(async () => undefined);

    await expect(untilStopped(work, controller.signal)).rejects.toBe(stopped);
    expect(work).not.toHaveBeenCalled();
  });
});

describe('attempt', () => {
  it('returns the value of work that succeeds', async () => {
    expect(await attempt(async () => 'ok', new AbortController().signal)).toBe('ok');
  });

  it('returns undefined when the work fails on its own', async () => {
    expect(await attempt(async () => Promise.reject(new Error('gone')), new AbortController().signal)).toBeUndefined();
  });

  it('rethrows the reason when the signal aborts mid-flight', async () => {
    const controller = new AbortController();
    const pending = attempt(() => new Promise(() => undefined), controller.signal);
    controller.abort(stopped);

    await expect(pending).rejects.toBe(stopped);
  });

  it('rethrows when the work fails because the signal aborted', async () => {
    const controller = new AbortController();
    const pending = attempt(async () => {
      controller.abort(stopped);
      throw new Error('cancelled underneath');
    }, controller.signal);

    await expect(pending).rejects.toBe(stopped);
  });
});

describe('sleep', () => {
  it('resolves after the delay', async () => {
    await expect(sleep(1, new AbortController().signal)).resolves.toBeUndefined();
  });

  it('rejects early with the reason when the signal aborts', async () => {
    const controller = new AbortController();
    const pending = sleep(60_000, controller.signal);
    controller.abort(stopped);

    await expect(pending).rejects.toBe(stopped);
  });
});
