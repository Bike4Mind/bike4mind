// @vitest-environment jsdom
import { chatBackedHostBridge } from '../__fixtures__/chatBackedHostBridge';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { CssVarsProvider } from '@mui/joy/styles';
import type { ChatStreamEvent } from '@shared/chat';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { useFeedbackStore } from '../feedback/feedbackStore';
import { SpawnFailureToast } from './SpawnFailureToast';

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

let root: Root | null = null;
let host: HTMLElement | null = null;
let emit: (event: ChatStreamEvent) => void = () => undefined;
const reportShown = vi.fn();
(window as unknown as { b4m: unknown }).b4m = {
  diagnostics: { reportShown },
  host: chatBackedHostBridge(),
  chat: {
    onStreamEvent: (listener: (event: ChatStreamEvent) => void) => {
      emit = listener;
      return () => undefined;
    },
  },
};

afterEach(() => {
  vi.useRealTimers();
  act(() => useFeedbackStore.setState({ request: null }));
  act(() => root?.unmount());
  host?.remove();
  root = null;
  host = null;
});

const toast = () => document.querySelector<HTMLElement>('[data-testid="spawn-failure-toast"]');

describe('SpawnFailureToast', () => {
  it('shows the failed session and why it could not start, for a session nobody is subscribed to', () => {
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
    act(() =>
      root?.render(
        <CssVarsProvider>
          <SpawnFailureToast />
        </CssVarsProvider>
      )
    );
    expect(toast()).toBeNull();

    act(() =>
      emit({
        type: 'spawn-failed',
        sessionId: 's1',
        title: 'Fix the build',
        message: 'The worktree could not be created.',
      })
    );

    expect(toast()?.textContent).toContain('"Fix the build" could not start');
    expect(toast()?.textContent).toContain('The worktree could not be created.');
  });

  describe('Report this', () => {
    const show = () => {
      vi.useFakeTimers();
      host = document.body.appendChild(document.createElement('div'));
      root = createRoot(host);
      act(() =>
        root?.render(
          <CssVarsProvider>
            <SpawnFailureToast />
          </CssVarsProvider>
        )
      );
      act(() => emit({ type: 'spawn-failed', sessionId: 's1', title: 'Fire Bob', message: 'No worktree.' }));
      act(() => vi.advanceTimersByTime(0));
    };
    const report = () => act(() => document.querySelector<HTMLElement>('[data-testid="report-this-btn"]')?.click());
    const pressEscape = () =>
      act(() => void document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })));

    it('reports the reason without the chat title', () => {
      show();
      const error = { kind: 'app_error', message: 'No worktree.', source: 'spawn' };
      expect(reportShown).toHaveBeenLastCalledWith(error);
      report();
      expect(useFeedbackStore.getState().request).toMatchObject({ type: 'Bug', error });
      expect(JSON.stringify([reportShown.mock.calls, useFeedbackStore.getState().request])).not.toContain('Bob');
    });

    it('stays until the dialog closes, whatever is clicked or pressed, then hides on its own', () => {
      show();
      report();
      act(() => vi.advanceTimersByTime(60_000));
      act(() => document.body.click());
      pressEscape();
      expect(toast()).not.toBeNull();

      // The click that closes the dialog reaches the toast's click-away listener after the store changed.
      act(() => useFeedbackStore.getState().closeFeedback());
      act(() => document.body.click());
      expect(toast()).not.toBeNull();

      act(() => vi.advanceTimersByTime(1));
      act(() => vi.advanceTimersByTime(7000));
      expect(toast()).not.toBeNull();
      act(() => vi.advanceTimersByTime(2000));
      // Its exit animation.
      act(() => vi.advanceTimersByTime(1000));
      expect(toast()).toBeNull();
    });
  });
});
