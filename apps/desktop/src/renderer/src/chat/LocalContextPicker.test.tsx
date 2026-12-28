// @vitest-environment jsdom
import { CssVarsProvider } from '@mui/joy/styles';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { LocalContextSetting } from '@shared/localContextSetting';
import type { ModelSettings } from '@shared/modelSettings';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LocalContextPicker } from './LocalContextPicker';
import { desktopTheme } from '../theme';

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

let announceSetting: ((setting: LocalContextSetting) => void) | undefined;
let root: Root;
let container: HTMLDivElement;

beforeEach(() => {
  getLocalContext.mockReset().mockResolvedValue({ mode: 'auto' });
  setLocalContext.mockReset().mockImplementation(async next => {
    announceSetting?.(next);
    return next;
  });
  getLocalContextFit.mockReset().mockResolvedValue({});
  getModelSettings.mockReset().mockResolvedValue(null);
  (window as unknown as { b4m: unknown }).b4m = {
    chat: {
      getLocalContext,
      setLocalContext,
      getLocalContextFit,
      getModelSettings,
      onModelsChanged: () => () => {},
      onLocalContextChanged: (listener: (setting: LocalContextSetting) => void) => {
        announceSetting = listener;
        return () => {
          announceSetting = undefined;
        };
      },
    },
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
      <CssVarsProvider theme={desktopTheme}>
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
    expect(getLocalContextFit).not.toHaveBeenCalled();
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
    expect(byTestId('local-context-picker-btn')).toBeNull();
  });

  it('keeps the newer saved setting when the initial read completes late', async () => {
    let finishRead!: (setting: LocalContextSetting) => void;
    getLocalContext.mockReturnValueOnce(
      new Promise(resolve => {
        finishRead = resolve;
      })
    );
    await show(LOCAL);

    await act(async () => {
      announceSetting?.({ mode: 'fixed', tokens: 65536 });
      finishRead({ mode: 'auto' });
    });
    expect(byTestId('local-context-picker-btn')?.textContent).toBe('Context: 64K');
  });

  it('ignores a late local override when the model switches', async () => {
    let finishOverride!: (setting: ModelSettings) => void;
    getModelSettings.mockReturnValueOnce(
      new Promise(resolve => {
        finishOverride = resolve;
      })
    );
    await show(LOCAL);
    expect(byTestId('local-context-picker-btn')).toBeNull();

    await show('local:ollama:gemma3:4b');
    await act(async () => finishOverride({ context: { mode: 'fixed', tokens: 4096 } }));
    expect(byTestId('local-context-picker-model-note')).toBeNull();
    expect(byTestId('local-context-picker-btn')?.textContent).toBe('Context: Auto');

    await show('local:srv-abc:gemma3:4b');
    expect(byTestId('local-context-picker-btn')).toBeNull();
    expect(getModelSettings).toHaveBeenCalledTimes(2);
  });

  it('exposes the selected option and fit notes in the keyboard menu', async () => {
    getLocalContext.mockResolvedValue({ mode: 'fixed', tokens: 32768 });
    getLocalContextFit.mockResolvedValue({ 32768: ['qwen3:8b'] });
    await show(LOCAL);
    const trigger = byTestId('local-context-picker-btn');
    expect(getLocalContextFit).not.toHaveBeenCalled();
    await act(async () => {
      trigger?.focus();
      trigger?.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
    });
    expect(getLocalContextFit).toHaveBeenCalledOnce();
    expect(trigger?.getAttribute('aria-expanded')).toBe('true');
    const selected = byTestId('local-context-picker-option-32768');
    expect(selected?.getAttribute('role')).toBe('menuitemradio');
    expect(selected?.getAttribute('aria-checked')).toBe('true');
    expect(selected?.textContent).toContain("May not fit this computer's memory with qwen3:8b");
    const first = byTestId('local-context-picker-option-auto');
    expect(first?.getAttribute('aria-checked')).toBe('false');
    expect(document.activeElement).toBe(first);
    act(() => {
      first?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    expect(document.activeElement).toBe(trigger);
  });

  it('reports a failed selection after the menu closes and keeps the saved value', async () => {
    setLocalContext.mockRejectedValueOnce(new Error('disk full'));
    await show(LOCAL);
    act(() => byTestId('local-context-picker-btn')?.click());
    await act(async () => byTestId('local-context-picker-option-16384')?.click());

    expect(byTestId('local-context-picker-menu')).toBeNull();
    expect(byTestId('local-context-picker-error')?.textContent).toContain('Could not save this setting');
    expect(byTestId('local-context-picker-btn')?.textContent).toBe('Context: Auto');
  });

  it('reports a failed reset on the closed tray', async () => {
    getLocalContext.mockResolvedValue({ mode: 'fixed', tokens: 32768 });
    setLocalContext.mockRejectedValueOnce(new Error('disk full'));
    await show(LOCAL, true);
    await act(async () => byTestId('local-context-picker-reset-btn')?.click());
    expect(byTestId('local-context-picker-error')?.textContent).toContain('Could not save this setting');
    expect(byTestId('local-context-picker-btn')?.textContent).toBe('Context: 32K');
  });

  it('reports a failed preference read in the open tray', async () => {
    getLocalContext.mockRejectedValueOnce(new Error('IPC unavailable'));
    await show(LOCAL);
    expect(byTestId('local-context-picker-error')?.textContent).toContain('Could not load this setting');
    expect(byTestId('local-context-picker-btn')).toBeNull();
  });

  it('points at the Models screen when the model has its own size', async () => {
    getModelSettings.mockResolvedValue({ context: { mode: 'fixed', tokens: 4096 } });
    await show(LOCAL);
    expect(byTestId('local-context-picker-btn')).toBeNull();
    expect(byTestId('local-context-picker-model-note')).not.toBeNull();
  });
});
