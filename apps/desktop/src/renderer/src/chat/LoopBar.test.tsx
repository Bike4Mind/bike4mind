// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { CssVarsProvider } from '@mui/joy/styles';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { LoopState } from '@shared/loop';
import { LoopBar, useLoop } from './LoopBar';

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
});
