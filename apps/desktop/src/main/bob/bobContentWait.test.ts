import { describe, expect, it } from 'vitest';
import { waitForContent, type ContentSample } from './bobContentWait';

const signal = () => new AbortController().signal;

function samples(list: Array<ContentSample | undefined>) {
  let i = 0;
  const sample = async () => list[Math.min(i++, list.length - 1)];
  return { sample, calls: () => i };
}

describe('waitForContent', () => {
  it('does not end on the first text: it waits until text and structure stop changing', async () => {
    const { sample, calls } = samples([
      { textChars: 40, elements: 12 },
      { textChars: 40, elements: 30 },
      { textChars: 900, elements: 30 },
      { textChars: 2_000, elements: 80 },
      { textChars: 2_000, elements: 80 },
    ]);

    expect(await waitForContent(sample, { minMs: 0, quietMs: 15, capMs: 2_000, pollMs: 2 }, signal())).toBe('settled');
    expect(calls()).toBeGreaterThan(5);
  });

  it('waits at least the minimum even when the page is stable from the start', async () => {
    const { sample } = samples([{ textChars: 40, elements: 12 }]);
    const start = Date.now();

    expect(await waitForContent(sample, { minMs: 60, quietMs: 0, capMs: 2_000, pollMs: 5 }, signal())).toBe('settled');
    expect(Date.now() - start).toBeGreaterThanOrEqual(55);
  });

  it('gives up at the cap on a page that keeps changing or never shows text', async () => {
    let n = 0;
    const changing = async () => ({ textChars: ++n, elements: n });
    expect(await waitForContent(changing, { minMs: 0, quietMs: 20, capMs: 40, pollMs: 2 }, signal())).toBe('capped');

    const empty = async () => ({ textChars: 0, elements: 5 });
    expect(await waitForContent(empty, { minMs: 0, quietMs: 0, capMs: 20, pollMs: 2 }, signal())).toBe('capped');

    const unreadable = async () => undefined;
    expect(await waitForContent(unreadable, { minMs: 0, quietMs: 0, capMs: 20, pollMs: 2 }, signal())).toBe('capped');
  });

  it('stops when the capture is stopped', async () => {
    const controller = new AbortController();
    const sample = async () => (controller.abort(new Error('stopped')), { textChars: 0, elements: 1 });
    await expect(
      waitForContent(sample, { minMs: 0, quietMs: 0, capMs: 5_000, pollMs: 50 }, controller.signal)
    ).rejects.toThrow('stopped');
  });

  it('reaches the cap while a sample is still pending', async () => {
    const sample = () => new Promise<ContentSample>(() => undefined);

    await expect(waitForContent(sample, { minMs: 0, quietMs: 0, capMs: 20, pollMs: 2 }, signal())).resolves.toBe(
      'capped'
    );
  });
});
