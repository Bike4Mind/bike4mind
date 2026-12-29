// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { CssVarsProvider } from '@mui/joy/styles';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { FEEDBACK_BUG_REASON_LABELS, FeedbackType, type FeedbackDiagnosticEntry } from '@bike4mind/common';
import type { FeedbackSubmission, FeedbackSubmitResult } from '@shared/feedback';
import type { FeedbackRequest } from '../feedback/feedbackStore';
import { SendFeedbackDialog } from './SendFeedbackDialog';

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
const el = (testId: string) => document.querySelector<HTMLElement>(`[data-testid="${testId}"]`);

afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = null;
  host = null;
});

const ENTRIES: FeedbackDiagnosticEntry[] = [
  { kind: 'app_error', at: 1, message: 'send error: older' },
  { kind: 'app_error', at: 2, message: 'spawn error: could not start in ~/p' },
  { kind: 'context', at: 3, message: 'app_version: 1.8.0' },
];

function mount(
  send: (submission: FeedbackSubmission) => Promise<FeedbackSubmitResult> = async () => ({ ok: true }),
  {
    request = { type: FeedbackType.BUG },
    collect = async () => ENTRIES,
  }: { request?: FeedbackRequest; collect?: () => Promise<FeedbackDiagnosticEntry[]> } = {}
) {
  const sendFeedback = vi.fn(send);
  const collectSpy = vi.fn(collect);
  const onClose = vi.fn();
  (window as unknown as { b4m: unknown }).b4m = { account: { sendFeedback }, diagnostics: { collect: collectSpy } };
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  act(() =>
    root?.render(
      <CssVarsProvider>
        <SendFeedbackDialog request={request} onClose={onClose} />
      </CssVarsProvider>
    )
  );
  return { sendFeedback, onClose, collect: collectSpy };
}

const click = (testId: string) => act(async () => el(testId)?.click());
const submitDisabled = () => el('send-feedback-submit-btn')?.hasAttribute('disabled');
const lines = () =>
  [...document.querySelectorAll('[data-testid="send-feedback-diagnostics-line"]')].map(line => line.textContent);

function type(text: string) {
  const input = el('send-feedback-textarea') as HTMLTextAreaElement;
  const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set;
  act(() => {
    setter?.call(input, text);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

describe('SendFeedbackDialog', () => {
  it('starts on Bug with no reason, no text, diagnostics on and the list closed', async () => {
    mount();
    expect(el('send-feedback-type-group')?.getAttribute('role')).toBe('radiogroup');
    expect((el('send-feedback-type-Bug') as HTMLInputElement).checked).toBe(true);
    expect(document.querySelectorAll('[data-testid^="send-feedback-type-"][type="radio"]')).toHaveLength(2);
    const reasons = [...document.querySelectorAll('[data-testid^="send-feedback-reason-"]')];
    expect(reasons.map(reason => reason.parentElement?.textContent)).toEqual(Object.values(FEEDBACK_BUG_REASON_LABELS));
    expect(reasons.every(reason => reason.getAttribute('aria-pressed') === 'false')).toBe(true);
    expect((el('send-feedback-textarea') as HTMLTextAreaElement).placeholder).toBe(
      'What happened? What did you expect?'
    );
    expect(document.activeElement).toBe(el('send-feedback-textarea'));
    expect((el('send-feedback-diagnostics-checkbox') as HTMLInputElement).checked).toBe(true);
    expect(el('send-feedback-diagnostics-toggle')?.textContent).toBe("Show what's sent");
    expect(el('send-feedback-diagnostics-toggle')?.getAttribute('aria-expanded')).toBe('false');
    expect(el('send-feedback-diagnostics-list')).toBeNull();
    expect(el('send-feedback-prefill-note')).toBeNull();
    expect(submitDisabled()).toBe(true);
  });

  it('sends a bug on a reason alone, one reason at a time', async () => {
    const { sendFeedback } = mount(undefined, {
      request: { type: FeedbackType.BUG, sessionId: 's1', model: 'gpt-5-5' },
    });
    await click('send-feedback-reason-slow');
    await click('send-feedback-reason-other');
    expect(el('send-feedback-reason-slow')?.getAttribute('aria-pressed')).toBe('false');
    expect(el('send-feedback-reason-other')?.getAttribute('aria-pressed')).toBe('true');
    expect(submitDisabled()).toBe(false);
    await click('send-feedback-reason-other');
    expect(submitDisabled()).toBe(true);
    await click('send-feedback-reason-slow');
    await click('send-feedback-submit-btn');
    expect(sendFeedback).toHaveBeenCalledWith({
      content: '',
      type: 'Bug',
      bugReason: 'slow',
      includeDiagnostics: true,
      sessionId: 's1',
      model: 'gpt-5-5',
    });
  });

  it('hides the reasons for General, which needs text and carries no reason', async () => {
    const { sendFeedback } = mount();
    await click('send-feedback-reason-slow');
    await click('send-feedback-type-Feedback');
    expect(el('send-feedback-reason-slow')).toBeNull();
    expect((el('send-feedback-textarea') as HTMLTextAreaElement).placeholder).toBe("What's on your mind?");
    expect(submitDisabled()).toBe(true);
    type('Nice');
    await click('send-feedback-submit-btn');
    expect(sendFeedback).toHaveBeenCalledWith({ content: 'Nice', type: 'Feedback', includeDiagnostics: true });
  });

  it("lists exactly what main collected, reported error first, behind Show what's sent", async () => {
    const reportedError = { kind: 'app_error', message: 'could not start', source: 'spawn' } as const;
    const { collect } = mount(undefined, {
      request: { type: FeedbackType.BUG, sessionId: 's1', error: reportedError },
    });
    expect(collect).toHaveBeenCalledExactlyOnceWith({ sessionId: 's1', reportedError });
    expect(el('send-feedback-prefill-note')?.textContent).toBe('Added from the error you clicked.');
    await click('send-feedback-diagnostics-toggle');
    expect(el('send-feedback-diagnostics-toggle')?.textContent).toBe("Hide what's sent");
    expect(el('send-feedback-diagnostics-toggle')?.getAttribute('aria-expanded')).toBe('true');
    const list = el('send-feedback-diagnostics-list');
    expect(list?.getAttribute('role')).toBe('region');
    expect(list?.getAttribute('aria-label')).toBe('Diagnostics that will be sent');
    expect(el('send-feedback-diagnostics-toggle')?.getAttribute('aria-controls')).toBe(list?.id);
    expect(lines()).toEqual([
      expect.stringMatching(/^\d\d:\d\d:\d\d spawn error: could not start in ~\/p$/),
      'app_version  1.8.0',
      expect.stringMatching(/older$/),
    ]);
  });

  it('says only the message goes out when diagnostics are off, and brings the list back', async () => {
    const { sendFeedback } = mount();
    await click('send-feedback-diagnostics-toggle');
    await click('send-feedback-diagnostics-checkbox');
    expect(el('send-feedback-diagnostics-off')?.textContent).toBe('Nothing but your message will be sent.');
    expect(el('send-feedback-diagnostics-toggle')).toBeNull();
    expect(lines()).toEqual([]);
    await click('send-feedback-diagnostics-checkbox');
    expect(lines()).toHaveLength(3);
    await click('send-feedback-diagnostics-checkbox');
    type('My report');
    await click('send-feedback-submit-btn');
    expect(sendFeedback).toHaveBeenCalledWith(expect.objectContaining({ includeDiagnostics: false }));
  });

  it('still sends when the preview could not be read', async () => {
    const { sendFeedback } = mount(undefined, { collect: () => Promise.reject(new Error('broken')) });
    type('My report');
    await click('send-feedback-submit-btn');
    expect(sendFeedback).toHaveBeenCalledTimes(1);
    expect(el('send-feedback-dialog')?.textContent).toContain('Feedback sent');
  });

  it('closes on Escape, but not while sending', async () => {
    let finish: (result: FeedbackSubmitResult) => void = () => undefined;
    const { onClose } = mount(() => new Promise(resolve => (finish = resolve)));
    const escape = () =>
      act(async () => {
        el('send-feedback-textarea')?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      });
    type('My report');
    await click('send-feedback-submit-btn');
    await escape();
    expect(onClose).not.toHaveBeenCalled();
    await act(async () => finish({ ok: false, error: 'Try again' }));
    await escape();
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('requires nonblank feedback and submits the written message', async () => {
    const { sendFeedback } = mount(async () => ({ ok: true }));
    expect(el('send-feedback-submit-btn')?.hasAttribute('disabled')).toBe(true);
    type('A suggestion');
    await act(async () => el('send-feedback-submit-btn')?.click());
    expect(sendFeedback).toHaveBeenCalledWith({ content: 'A suggestion', type: 'Bug', includeDiagnostics: true });
    expect(el('send-feedback-notice')?.textContent).toContain('Thank you');
    expect(el('send-feedback-submit-btn')).toBeNull();
    expect(el('send-feedback-dialog')?.textContent).toContain('Feedback sent');
    expect(el('send-feedback-close-btn')?.textContent).toBe('Close');
  });

  it('keeps the draft and offers a retry after an error, without claiming it was saved', async () => {
    const { sendFeedback } = mount(async () => ({ ok: false, error: 'Try again' }));
    type('My report');
    await act(async () => el('send-feedback-submit-btn')?.click());
    expect(el('send-feedback-notice')?.textContent).toContain('Try again');
    expect((el('send-feedback-textarea') as HTMLTextAreaElement).value).toBe('My report');
    expect(el('send-feedback-submit-btn')?.hasAttribute('disabled')).toBe(false);
    expect(el('send-feedback-dialog')?.textContent).not.toContain('Feedback saved');
    expect(sendFeedback).toHaveBeenCalledTimes(1);
  });

  it('shows a warning when the report is saved but delivery fails', async () => {
    mount(async () => ({ ok: true, warning: 'Saved, but could not notify the team.' }));
    type('My report');
    await act(async () => el('send-feedback-submit-btn')?.click());
    expect(el('send-feedback-notice')?.textContent).toContain('could not notify');
    expect(el('send-feedback-submit-btn')).toBeNull();
    expect(el('send-feedback-dialog')?.textContent).toContain('Feedback saved');
  });
});
