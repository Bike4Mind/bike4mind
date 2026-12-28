// @vitest-environment jsdom
import { CssVarsProvider } from '@mui/joy/styles';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { LocalContextSetting } from '@shared/localContextSetting';
import type { ModelSettings } from '@shared/modelSettings';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LocalContextPicker } from './LocalContextPicker';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

window.matchMedia ??= ((query: string) => ({
  matches: false,
  media: query,
  onchange: null,
  addListener: () => {},
  removeListener: () => {},
  addEventListener: () => {},
  removeEventListener: () => {},
  dispatchEvent: () => false,
})) as typeof window.matchMedia;

const LOCAL = 'local:ollama:qwen3:8b';

const getLocalContext = vi.fn<() => Promise<LocalContextSetting>>();
const setLocalContext = vi.fn<(next: LocalContextSetting) => Promise<LocalContextSetting>>();
const getLocalContextFit = vi.fn<() => Promise<Record<number, string[]>>>();
const getModelSettings = vi.fn<(modelId: string) => Promise<ModelSettings | null>>();

let root: Root;
let container: HTMLDivElement;

beforeEach(() => {
  getLocalContext.mockReset().mockResolvedValue({ mode: 'auto' });
  setLocalContext.mockReset().mockImplementation(async next => next);
  getLocalContextFit.mockReset().mockResolvedValue({});
  getModelSettings.mockReset().mockResolvedValue(null);
  (window as unknown as { b4m: unknown }).b4m = {
    chat: { getLocalContext, setLocalContext, getLocalContextFit, getModelSettings, onModelsChanged: () => () => {} },
  };
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

const byTestId = (id: string) => document.querySelector<HTMLElement>(`[data-testid="${id}"]`);

async function show(modelId: string | null, compact = false) {
  act(() =>
    root.render(
      <CssVarsProvider>
        <LocalContextPicker modelId={modelId} compact={compact} />
      </CssVarsProvider>
    )
  );
  await act(async () => {});
}

describe('LocalContextPicker', () => {
  it('renders nothing and reads nothing for a cloud model or a saved server', async () => {
    for (const modelId of ['claude-opus-5-5', 'local:srv-abc:qwen3:8b', null]) {
      await show(modelId);
      expect(byTestId('local-context-picker-btn')).toBeNull();
    }
    expect(getLocalContext).not.toHaveBeenCalled();
    expect(getModelSettings).not.toHaveBeenCalled();
  });

  it('shows the shared setting in the open tray and saves a picked size', async () => {
    await show(LOCAL);
    expect(byTestId('local-context-picker-btn')?.textContent).toBe('Context: Auto');

    act(() => byTestId('local-context-picker-btn')?.click());
    await act(async () => byTestId('local-context-picker-option-16384')?.click());
    expect(setLocalContext).toHaveBeenCalledWith({ mode: 'fixed', tokens: 16384 });
    expect(byTestId('local-context-picker-btn')?.textContent).toBe('Context: 16K');
  });

  it('hides at Auto on the closed row, and offers a reset when changed', async () => {
    await show(LOCAL, true);
    expect(byTestId('local-context-picker-btn')).toBeNull();

    getLocalContext.mockResolvedValue({ mode: 'fixed', tokens: 32768 });
    act(() => root.unmount());
    root = createRoot(container);
    await show(LOCAL, true);
    expect(byTestId('local-context-picker-btn')?.textContent).toBe('Context: 32K');
    await act(async () => byTestId('local-context-picker-reset-btn')?.click());
    expect(setLocalContext).toHaveBeenCalledWith({ mode: 'auto' });
  });

  it('points at the Models screen when the model has its own size', async () => {
    getModelSettings.mockResolvedValue({ context: { mode: 'fixed', tokens: 4096 } });
    await show(LOCAL);
    expect(byTestId('local-context-picker-btn')).toBeNull();
    expect(byTestId('local-context-picker-model-note')).not.toBeNull();
  });
});
