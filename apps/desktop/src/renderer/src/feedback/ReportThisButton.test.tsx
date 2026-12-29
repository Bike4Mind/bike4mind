// @vitest-environment jsdom
import { act, type ReactElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { CssVarsProvider } from '@mui/joy/styles';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FeedbackHost } from './FeedbackHost';
import { useFeedbackStore } from './feedbackStore';
import { ReportThisButton } from './ReportThisButton';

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

const reportShown = vi.fn();
const collect = vi.fn(async (): Promise<unknown[]> => []);
let root: Root;
let host: HTMLElement;
const el = (testId: string) => document.querySelector<HTMLElement>(`[data-testid="${testId}"]`);
const render = (ui: ReactElement) => act(async () => root.render(<CssVarsProvider>{ui}</CssVarsProvider>));

beforeEach(() => {
  reportShown.mockClear();
  collect.mockClear();
  (window as unknown as { b4m: unknown }).b4m = { diagnostics: { reportShown, collect } };
  useFeedbackStore.setState({ request: null, openChat: null });
  host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

describe('ReportThisButton', () => {
  it('records the error once when it is shown, and again only when it changes', async () => {
    await render(<ReportThisButton message="boom" source="send" />);
    await render(<ReportThisButton message="boom" source="send" />);
    expect(reportShown.mock.calls).toEqual([[{ kind: 'app_error', message: 'boom', source: 'send' }]]);
    await render(<ReportThisButton message="bang" source="send" />);
    expect(reportShown).toHaveBeenLastCalledWith({ kind: 'app_error', message: 'bang', source: 'send' });
    expect(reportShown).toHaveBeenCalledTimes(2);
  });

  it('opens the dialog as a bug with the error in diagnostics only, and dismisses nothing', async () => {
    const dismiss = vi.fn();
    act(() => useFeedbackStore.getState().setOpenChat({ sessionId: 's1', model: 'gpt-5-5' }));
    await render(
      <>
        <div onClick={dismiss}>
          <ReportThisButton message="boom" source="send" />
        </div>
        <FeedbackHost />
      </>
    );
    expect(el('report-this-btn')?.textContent).toBe('Report this');
    expect(el('report-this-btn')?.getAttribute('aria-label')).toBe('Report this error');
    expect(el('send-feedback-dialog')).toBeNull();
    await act(async () => el('report-this-btn')?.click());

    expect(dismiss).not.toHaveBeenCalled();
    expect(collect).toHaveBeenCalledWith({
      sessionId: 's1',
      model: 'gpt-5-5',
      reportedError: { kind: 'app_error', message: 'boom', source: 'send' },
    });
    expect((el('send-feedback-type-Bug') as HTMLInputElement).checked).toBe(true);
    expect((el('send-feedback-textarea') as HTMLTextAreaElement).value).toBe('');
    expect(el('send-feedback-prefill-note')?.textContent).toBe('Added from the error you clicked.');

    await act(async () => el('send-feedback-close-btn')?.click());
    expect(el('send-feedback-dialog')).toBeNull();
  });
});
