import { beforeEach, describe, expect, it } from 'vitest';
import { openHelpCenter, openHelpPanel, useHelpPanel } from './useHelpPanel';

describe('openHelpCenter', () => {
  beforeEach(() => {
    useHelpPanel.setState({
      open: false,
      requestedTab: undefined,
      currentSlug: 'index',
      history: [{ slug: 'index' }],
      historyIndex: 0,
    });
  });

  it('opens the panel at the home article and requests the Help Center tab', () => {
    useHelpPanel.setState({ currentSlug: 'features/opti', history: [{ slug: 'features/opti' }] });

    openHelpCenter();

    const state = useHelpPanel.getState();
    expect(state.open).toBe(true);
    expect(state.requestedTab).toBe('help');
    expect(state.currentSlug).toBe('index');
    expect(state.history).toEqual([{ slug: 'index' }]);
  });

  it('only requests the tab when the panel is already open, keeping the current article', () => {
    useHelpPanel.setState({ open: true, currentSlug: 'features/opti' });

    openHelpCenter();

    const state = useHelpPanel.getState();
    expect(state.requestedTab).toBe('help');
    expect(state.currentSlug).toBe('features/opti');
  });

  it('leaves the tab to the panel for a plain open', () => {
    openHelpPanel();

    expect(useHelpPanel.getState().requestedTab).toBeUndefined();
  });
});
