// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { CssVarsProvider } from '@mui/joy/styles';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { LoopState } from '@shared/loop';
import { chatBackedHostBridge } from '../__fixtures__/chatBackedHostBridge';
import { LoopBar, LoopHeaderControls, useLoop } from './LoopBar';

function LoopHarness() {
  const state = useLoop('s');
  return state ? <LoopBar state={state} /> : null;
}

describe('LoopBar', () => {
  let root: Root;
  let host: HTMLDivElement;
  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  });

  it('shows cadence and next run, stops accessibly, and never touches the composer draft', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    window.matchMedia = vi
      .fn()
      .mockImplementation(() => ({ matches: false, addListener: vi.fn(), removeListener: vi.fn() }));
    const state: LoopState = {
      sessionId: 's',
      prompt: '/review',
      intervalMs: 300_000,
      phase: 'scheduled',
      nextRunAt: Date.now() + 300_000,
    };
    let changed!: (event: { sessionId: string; state: LoopState | null }) => void;
    const stop = vi.fn();
    Object.defineProperty(window, 'b4m', {
      configurable: true,
      value: {
        host: chatBackedHostBridge(),
        chat: {
          getLoop: async () => state,
          onLoopChanged: (listener: typeof changed) => {
            changed = listener;
            return vi.fn();
          },
          loopCommand: stop,
        },
      },
    });
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
    await act(async () =>
      root.render(
        <CssVarsProvider>
          <LoopHarness />
        </CssVarsProvider>
      )
    );
    const status = host.querySelector('[data-testid="loop-status"]');
    expect(status?.textContent).toContain('/review');
    expect(host.querySelector('[data-testid="loop-status-meta"]')?.textContent).toMatch(/^Next \d/);
    expect(host.querySelector('[data-testid="loop-status-meta"]')?.getAttribute('title')).toBe(
      'Every 5m after completion'
    );
    const button = host.querySelector<HTMLButtonElement>('[data-testid="loop-stop-btn"]');
    expect(button?.tagName).toBe('BUTTON');
    expect(button?.disabled).toBe(false);
    act(() => button?.click());
    expect(stop).toHaveBeenCalledWith('s', 'stop');
    act(() => changed({ sessionId: 's', state: { ...state, phase: 'paused', nextRunAt: null, error: 'No credits' } }));
    expect(host.querySelector('[data-testid="loop-status-message"]')?.textContent).toBe('No credits');
    expect(host.querySelector('[data-testid="loop-status-meta"]')?.textContent).toBe('Paused');
    act(() =>
      changed({
        sessionId: 's',
        state: { ...state, phase: 'ended', nextRunAt: null, until: Date.now() + 60_000, notice: 'Loop ended: done.' },
      })
    );
    expect(host.querySelector('[data-testid="loop-status-meta"]')?.getAttribute('title')).toContain(', until ');
    expect(host.textContent).toContain('Loop ended: done.');
    expect(host.querySelector('[data-testid="loop-stop-btn"]')?.getAttribute('aria-label')).toBe('Dismiss loop');
    act(() => changed({ sessionId: 's', state: null }));
    expect(host.querySelector('[data-testid="loop-status"]')).toBeNull();
  });

  it('keeps the countdown fresh after the tick idles through a run', async () => {
    vi.useFakeTimers();
    try {
      vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
      window.matchMedia = vi
        .fn()
        .mockImplementation(() => ({ matches: false, addListener: vi.fn(), removeListener: vi.fn() }));
      const state: LoopState = {
        sessionId: 's',
        prompt: '/review',
        intervalMs: 300_000,
        phase: 'scheduled',
        nextRunAt: Date.now() + 300_000,
      };
      let changed!: (event: { sessionId: string; state: LoopState | null }) => void;
      Object.defineProperty(window, 'b4m', {
        configurable: true,
        value: {
          host: chatBackedHostBridge(),
          chat: {
            getLoop: async () => state,
            onLoopChanged: (listener: typeof changed) => {
              changed = listener;
              return vi.fn();
            },
            loopCommand: vi.fn(),
          },
        },
      });
      host = document.createElement('div');
      document.body.appendChild(host);
      root = createRoot(host);
      await act(async () =>
        root.render(
          <CssVarsProvider>
            <LoopHarness />
          </CssVarsProvider>
        )
      );
      const meta = () => host.querySelector('[data-testid="loop-status-meta"]');
      expect(meta()?.textContent).toMatch(/^Next /);
      act(() => changed({ sessionId: 's', state: { ...state, phase: 'running', nextRunAt: null } }));
      expect(meta()?.textContent).toBe('Running');
      expect(meta()?.hasAttribute('aria-live')).toBe(false);
      act(() => {
        vi.advanceTimersByTime(120_000);
      });
      act(() => changed({ sessionId: 's', state: { ...state, phase: 'scheduled', nextRunAt: Date.now() + 300_000 } }));
      expect(meta()?.textContent).toBe('Next 5m 0s');
      expect(meta()?.getAttribute('aria-live')).toBe('off');
      act(() => {
        vi.advanceTimersByTime(1000);
      });
      expect(meta()?.textContent).toBe('Next 4m 59s');
    } finally {
      vi.useRealTimers();
    }
  });

  it('updates the header countdown without announcing ticks and announces phase changes', () => {
    vi.useFakeTimers();
    try {
      vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
      window.matchMedia = vi
        .fn()
        .mockImplementation(() => ({ matches: false, addListener: vi.fn(), removeListener: vi.fn() }));
      const loopCommand = vi.fn();
      vi.stubGlobal('b4m', { host: chatBackedHostBridge(), chat: { loopCommand } });
      host = document.createElement('div');
      document.body.appendChild(host);
      root = createRoot(host);

      const state: LoopState = {
        sessionId: 's',
        prompt: '/review',
        intervalMs: 300_000,
        phase: 'scheduled',
        nextRunAt: Date.now() + 300_000,
      };
      const onOpen = vi.fn();
      const renderHeader = (state: LoopState) =>
        act(() =>
          root.render(
            <CssVarsProvider>
              <LoopHeaderControls state={state} onOpen={onOpen} />
            </CssVarsProvider>
          )
        );
      renderHeader(state);

      const openButton = host.querySelector<HTMLButtonElement>('button[data-testid="loop-header-open-btn"]');
      const stopButton = host.querySelector<HTMLButtonElement>('button[data-testid="loop-header-stop-btn"]');
      const status = host.querySelector('[role="status"]');
      expect(openButton?.textContent).toBe('Next 5m 0s');
      expect(stopButton?.getAttribute('aria-label')).toBe('Stop loop');
      expect(status?.textContent).toBe('Loop scheduled');

      act(() => {
        vi.advanceTimersByTime(1000);
      });
      expect(openButton?.textContent).toBe('Next 4m 59s');
      expect(status?.textContent).toBe('Loop scheduled');

      act(() => openButton?.click());
      expect(onOpen).toHaveBeenCalledOnce();
      renderHeader({ ...state, phase: 'running', nextRunAt: null });
      expect(status?.textContent).toBe('Loop running');
      act(() => stopButton?.click());
      expect(loopCommand).toHaveBeenCalledWith('s', 'stop');

      renderHeader({ ...state, phase: 'ended', nextRunAt: null });
      expect(status?.textContent).toBe('Loop ended');
      expect(stopButton?.getAttribute('aria-label')).toBe('Dismiss loop');
      act(() => stopButton?.click());
      expect(loopCommand).toHaveBeenCalledTimes(2);
      expect(loopCommand).toHaveBeenLastCalledWith('s', 'stop');
    } finally {
      vi.useRealTimers();
    }
  });
});
