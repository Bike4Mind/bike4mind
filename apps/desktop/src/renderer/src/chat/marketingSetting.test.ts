// @vitest-environment jsdom
import { createElement, act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MarketingState } from '@shared/marketing';
import { useMarketingExperiment } from './marketingSetting';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const stateOf = (experimentEnabled: boolean): MarketingState => ({ experimentEnabled, products: [], activeRun: null });

type Result = ReturnType<typeof useMarketingExperiment>;

const bridge = {
  state: vi.fn<() => Promise<MarketingState>>(),
  setExperimentEnabled: vi.fn<(request: { enabled: boolean }) => Promise<MarketingState>>(),
  onState: vi.fn<(listener: (state: MarketingState) => void) => () => void>(),
};
let pushed: ((state: MarketingState) => void) | null = null;
const unsubscribe = vi.fn();
let root: Root | null = null;
const result: { current: Result } = { current: [false, () => undefined, null] };

function Probe() {
  result.current = useMarketingExperiment();
  return null;
}

async function mount() {
  const container = document.createElement('div');
  root = createRoot(container);
  await act(async () => root?.render(createElement(Probe)));
}

beforeEach(() => {
  pushed = null;
  bridge.state.mockResolvedValue(stateOf(false));
  bridge.onState.mockImplementation(listener => {
    pushed = listener;
    return unsubscribe;
  });
  (window as unknown as { b4m: { marketing: typeof bridge } }).b4m = { marketing: bridge };
});

afterEach(() => {
  act(() => root?.unmount());
  root = null;
  vi.clearAllMocks();
});

describe('useMarketingExperiment', () => {
  it('shows the switch off by default', async () => {
    await mount();
    expect(result.current[0]).toBe(false);
    expect(result.current[2]).toBeNull();
  });

  it('toggling calls setExperimentEnabled and follows the pushed state', async () => {
    bridge.setExperimentEnabled.mockResolvedValue(stateOf(false));
    await mount();
    await act(async () => result.current[1]());
    expect(bridge.setExperimentEnabled).toHaveBeenCalledWith({ enabled: true });
    expect(result.current[0]).toBe(false);
    await act(async () => pushed?.(stateOf(true)));
    expect(result.current[0]).toBe(true);
  });

  it('shows the reason for a rejection without the IPC prefix', async () => {
    bridge.setExperimentEnabled.mockRejectedValue(
      new Error("Error invoking remote method 'marketing:set-experiment': Error: Sign in first.")
    );
    await mount();
    await act(async () => result.current[1]());
    expect(result.current[2]).toBe('Could not change this setting. Sign in first.');
  });

  it('ignores an initial state reply that arrives after a pushed state', async () => {
    let resolveReply: (state: MarketingState) => void = () => undefined;
    bridge.state.mockReturnValue(new Promise<MarketingState>(resolve => (resolveReply = resolve)));
    await mount();

    await act(async () => pushed?.(stateOf(true)));
    await act(async () => resolveReply(stateOf(false)));

    expect(result.current[0]).toBe(true);
  });

  it('unsubscribes from pushed state on unmount', async () => {
    await mount();
    expect(unsubscribe).not.toHaveBeenCalled();
    act(() => root?.unmount());
    root = null;
    expect(unsubscribe).toHaveBeenCalledTimes(1);
  });
});
