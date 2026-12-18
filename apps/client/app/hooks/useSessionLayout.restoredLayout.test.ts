import { describe, it, expect, afterEach } from 'vitest';
import useSessionLayout, { setSessionLayout } from './useSessionLayout';

const rehydrateWithLayout = async (layout: string) => {
  useSessionLayout.setState({ layout: 'hide', layoutRestoredOnLoad: false });
  window.localStorage.setItem('layout-control', JSON.stringify({ state: { layout }, version: 0 }));
  await useSessionLayout.persist.rehydrate();
};

/** KnowledgeViewer closes a restored pane with nothing to show, keyed on this marker. */
describe('useSessionLayout layoutRestoredOnLoad', () => {
  afterEach(() => window.localStorage.removeItem('layout-control'));

  it('is set when the stored layout shows a pane', async () => {
    await rehydrateWithLayout('vertical');
    expect(useSessionLayout.getState().layout).toBe('vertical');
    expect(useSessionLayout.getState().layoutRestoredOnLoad).toBe(true);
  });

  it('is not set when the stored layout is hide', async () => {
    await rehydrateWithLayout('hide');
    expect(useSessionLayout.getState().layoutRestoredOnLoad).toBe(false);
  });

  it('survives a write of the same layout and clears on a layout change', async () => {
    await rehydrateWithLayout('vertical');

    setSessionLayout({ layout: 'vertical' });
    expect(useSessionLayout.getState().layoutRestoredOnLoad).toBe(true);

    setSessionLayout({ layout: 'horizontal' });
    expect(useSessionLayout.getState().layoutRestoredOnLoad).toBe(false);
  });

  it('is not persisted', async () => {
    await rehydrateWithLayout('vertical');
    setSessionLayout({ knowledgeViewerWidth: 40 });
    const persisted = JSON.parse(window.localStorage.getItem('layout-control') ?? '{}');
    expect(persisted.state.layout).toBe('vertical');
    expect(persisted.state).not.toHaveProperty('layoutRestoredOnLoad');
  });
});
