import { describe, expect, it, vi } from 'vitest';
import type { ICompletionOptionTools } from '@bike4mind/llm-adapters';
import { createToolRunTracker } from './toolRunTracker';

const tool = (toolFn: ICompletionOptionTools['toolFn']): ICompletionOptionTools => ({
  toolFn,
  toolSchema: { name: 'probe', description: '', parameters: { type: 'object', properties: {} } },
});

describe('createToolRunTracker', () => {
  it('reports no run until a tool is called', () => {
    const tracker = createToolRunTracker();
    tracker.apply([tool(async () => 'ok')]);
    expect(tracker.mayHaveSucceeded()).toBe(false);
  });

  it('counts a run that succeeded, and passes its result through', async () => {
    const tracker = createToolRunTracker();
    const [wrapped] = tracker.apply([tool(async () => 'ok')]);
    await expect(wrapped.toolFn({})).resolves.toBe('ok');
    expect(tracker.mayHaveSucceeded()).toBe(true);
  });

  it('counts a run still in flight, whose effects may already have happened', () => {
    const tracker = createToolRunTracker();
    const [wrapped] = tracker.apply([tool(() => new Promise(() => {}))]);
    void wrapped.toolFn({});
    expect(tracker.mayHaveSucceeded()).toBe(true);
  });

  it.each([
    ['throws', vi.fn().mockRejectedValue(new Error('down'))],
    ['returns an error result', vi.fn().mockResolvedValue('Error: down')],
  ])('ignores a run that %s', async (_label, toolFn) => {
    const tracker = createToolRunTracker();
    const [wrapped] = tracker.apply([tool(toolFn)]);
    await wrapped.toolFn({}).catch(() => undefined);
    expect(tracker.mayHaveSucceeded()).toBe(false);
  });

  it('still reports a success next to a failure', async () => {
    const tracker = createToolRunTracker();
    const [good, bad] = tracker.apply([tool(async () => 'ok'), tool(async () => 'Error: down')]);
    await Promise.all([good.toolFn({}), bad.toolFn({})]);
    expect(tracker.mayHaveSucceeded()).toBe(true);
  });
});
