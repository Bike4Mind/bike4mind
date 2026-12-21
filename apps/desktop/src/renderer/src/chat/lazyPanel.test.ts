import { describe, expect, it } from 'vitest';
import { lazyPanel, panelLoadsPending, panelLoadsSettled } from './lazyPanel';

// lazy() calls its loader only when first rendered, so drive the loader through React's lazy payload.
type LazyInternals = { _payload: { _result: () => Promise<unknown> } };
const startLoad = (panel: unknown) => (panel as LazyInternals)._payload._result();

describe('lazyPanel', () => {
  it('records a load while it is in flight and forgets it once it resolves', async () => {
    let resolve!: (component: () => null) => void;
    const panel = lazyPanel(() => new Promise<() => null>(r => (resolve = r)));
    expect(panelLoadsPending()).toBe(false);
    const loading = startLoad(panel);
    expect(panelLoadsPending()).toBe(true);
    resolve(() => null);
    await loading;
    await panelLoadsSettled();
    expect(panelLoadsPending()).toBe(false);
  });

  it('forgets a load that rejects, and settled does not throw', async () => {
    const panel = lazyPanel<object>(() => Promise.reject(new Error('chunk failed')));
    const loading = startLoad(panel);
    expect(panelLoadsPending()).toBe(true);
    await expect(loading).rejects.toThrow('chunk failed');
    await panelLoadsSettled();
    expect(panelLoadsPending()).toBe(false);
  });

  it('waits for a load started while another was settling', async () => {
    let resolveFirst!: (component: () => null) => void;
    let resolveSecond!: (component: () => null) => void;
    const first = lazyPanel(() => new Promise<() => null>(r => (resolveFirst = r)));
    const second = lazyPanel(() => new Promise<() => null>(r => (resolveSecond = r)));
    const firstLoad = startLoad(first);
    const settled = panelLoadsSettled();
    const secondLoad = startLoad(second);
    resolveFirst(() => null);
    await firstLoad;
    resolveSecond(() => null);
    await secondLoad;
    await settled;
    expect(panelLoadsPending()).toBe(false);
  });
});
