import type { ComponentProps } from 'react';
import { z } from 'zod';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import { getThemeConfig } from '@client/app/utils/themes';
import BugReportModal from './BugReportModal';
import { toast } from 'sonner';
import { FeedbackType, hasFeedbackComment, isFeedbackTriageNoise } from '@bike4mind/common';

const h = vi.hoisted(() => ({
  createFeedbackOnServer: vi.fn(),
  getClientDiagnostics: vi.fn(),
  findLatestQuestId: vi.fn(),
}));

vi.mock('@client/app/utils/clientDiagnostics', async importOriginal => ({
  ...(await importOriginal<typeof import('@client/app/utils/clientDiagnostics')>()),
  getClientDiagnostics: h.getClientDiagnostics,
}));

vi.mock('@client/app/components/commands/FeedbackCommand', () => ({
  findLatestQuestId: h.findLatestQuestId,
}));

vi.mock('@client/app/utils/feedbackAPICalls', () => ({
  createFeedbackOnServer: h.createFeedbackOnServer,
}));

vi.mock('@client/app/contexts/UserContext', () => ({
  useUser: () => ({ currentUser: { id: 'u1', username: 'reporter', email: 'reporter@example.com' } }),
}));

vi.mock('sonner', () => ({
  toast: { success: vi.fn(), warning: vi.fn(), error: vi.fn() },
}));

const appTheme = extendTheme({ ...getThemeConfig() });

const renderModal = (props: Partial<ComponentProps<typeof BugReportModal>> = {}) => {
  const queryClient = new QueryClient();
  return render(<BugReportModal open onClose={vi.fn()} promptMeta={null} {...props} />, {
    wrapper: ({ children }) => (
      <QueryClientProvider client={queryClient}>
        <CssVarsProvider theme={appTheme}>{children}</CssVarsProvider>
      </QueryClientProvider>
    ),
  });
};

const submitBug = () => {
  fireEvent.click(screen.getByTestId('bug-report-modal-reason-other'));
  fireEvent.click(screen.getByTestId('bug-report-modal-submit-btn'));
};

beforeEach(() => {
  h.createFeedbackOnServer.mockReset();
  h.getClientDiagnostics.mockReset();
  h.findLatestQuestId.mockReset();
  vi.mocked(toast.success).mockClear();
  vi.mocked(toast.warning).mockClear();
  vi.mocked(toast.error).mockClear();
});

describe('BugReportModal', () => {
  it.each([
    ['Cancel', () => fireEvent.click(screen.getByTestId('bug-report-modal-cancel-btn'))],
    ['Escape', () => fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' })],
    [
      'backdrop click',
      () => {
        const backdrop = document.querySelector('.MuiModal-backdrop');
        if (!backdrop) throw new Error('Expected a report modal backdrop');
        fireEvent.click(backdrop);
      },
    ],
  ] as const)('opens a fresh report after dismissal by %s', (_method, dismiss) => {
    const onClose = vi.fn();
    const { rerender } = renderModal({ onClose });
    fireEvent.click(screen.getByTestId('bug-report-modal-reason-slow'));
    fireEvent.change(screen.getByTestId('bug-report-modal-content-textarea'), { target: { value: 'Testing draft' } });
    expect(screen.getByTestId('bug-report-modal-submit-btn')).toBeEnabled();

    dismiss();
    expect(onClose).toHaveBeenCalledOnce();
    rerender(<BugReportModal open={false} onClose={onClose} promptMeta={null} />);
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();

    rerender(<BugReportModal open onClose={onClose} promptMeta={null} />);
    expect(screen.getByTestId('bug-report-modal-content-textarea')).toHaveValue('');
    expect(screen.getByTestId('bug-report-modal-reason-slow').closest('[role="radio"]')).toHaveAttribute(
      'aria-checked',
      'false'
    );
    expect(screen.getByTestId('bug-report-modal-submit-btn')).toBeDisabled();
  });

  it('sends a bare thumbs-up as an empty comment that the create classifier closes', async () => {
    h.createFeedbackOnServer.mockResolvedValue({ delivery: { delivered: true, channels: {} } });
    renderModal();
    fireEvent.click(screen.getByTestId('bug-report-modal-thumbs-up'));
    fireEvent.click(screen.getByTestId('bug-report-modal-submit-btn'));
    await waitFor(() => expect(h.createFeedbackOnServer).toHaveBeenCalledOnce());
    expect(h.createFeedbackOnServer).toHaveBeenCalledWith(
      expect.objectContaining({ type: FeedbackType.THUMBS_UP, content: '' })
    );
    const submittedReport = z
      .object({ type: z.string(), content: z.string() })
      .parse(h.createFeedbackOnServer.mock.calls[0][0]);
    expect(
      isFeedbackTriageNoise({ type: submittedReport.type, hasContent: hasFeedbackComment(submittedReport.content) })
    ).toBe(true);
  });

  it('shows a success toast only after the submission resolves as delivered', async () => {
    let resolveSubmit: (value: unknown) => void = () => {};
    h.createFeedbackOnServer.mockReturnValue(
      new Promise(resolve => {
        resolveSubmit = resolve;
      })
    );
    renderModal();

    submitBug();

    expect(toast.success).not.toHaveBeenCalled();

    resolveSubmit({ delivery: { delivered: true, channels: {} } });

    await waitFor(() => expect(toast.success).toHaveBeenCalled());
    expect(toast.warning).not.toHaveBeenCalled();
  });

  it('shows a warning toast, not a success toast, when nothing was delivered', async () => {
    h.createFeedbackOnServer.mockResolvedValue({
      delivery: { delivered: false, channels: { slack: { outcome: 'skipped' }, email: { outcome: 'skipped' } } },
    });
    renderModal();

    submitBug();

    await waitFor(() => expect(toast.warning).toHaveBeenCalled());
    expect(toast.success).not.toHaveBeenCalled();
  });

  it('falls back to the success toast, not a throw, when a rolling deploy returns no delivery field', async () => {
    h.createFeedbackOnServer.mockResolvedValue({});
    renderModal();

    submitBug();

    await waitFor(() => expect(toast.success).toHaveBeenCalled());
    expect(toast.warning).not.toHaveBeenCalled();
  });

  it('shows an error toast and keeps the draft when the request rejects', async () => {
    h.createFeedbackOnServer.mockRejectedValue(new Error('network down'));
    const onClose = vi.fn();
    renderModal({ onClose });

    fireEvent.change(screen.getByTestId('bug-report-modal-content-textarea'), { target: { value: 'Testing draft' } });
    submitBug();

    await waitFor(() => expect(toast.error).toHaveBeenCalled());
    expect(toast.success).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.getByTestId('bug-report-modal-content-textarea')).toHaveValue('Testing draft');
    expect(screen.getByTestId('bug-report-modal-submit-btn')).toBeEnabled();
  });

  it('prevents another submission or dismissal while the request is pending', async () => {
    let resolveSubmit: (value: unknown) => void = () => {};
    h.createFeedbackOnServer.mockReturnValue(
      new Promise(resolve => {
        resolveSubmit = resolve;
      })
    );
    const onClose = vi.fn();
    renderModal({ onClose });

    const button = screen.getByTestId('bug-report-modal-submit-btn');
    fireEvent.click(screen.getByTestId('bug-report-modal-reason-other'));
    fireEvent.click(button);

    expect(button).toBeDisabled();
    expect(screen.getByTestId('bug-report-modal-cancel-btn')).toBeDisabled();
    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' });
    expect(onClose).not.toHaveBeenCalled();

    resolveSubmit({ delivery: { delivered: true, channels: {} } });
    await waitFor(() => expect(toast.success).toHaveBeenCalled());
    expect(onClose).toHaveBeenCalledOnce();
  });

  it('submits the sessionId/questId it was given as top-level pointers, not just via promptMeta', async () => {
    h.createFeedbackOnServer.mockResolvedValue({ delivery: { delivered: true, channels: {} } });
    renderModal({ sessionId: 'session-1', questId: 'quest-1' });

    submitBug();

    await waitFor(() => expect(h.createFeedbackOnServer).toHaveBeenCalledTimes(1));
    expect(h.createFeedbackOnServer).toHaveBeenCalledWith(
      expect.objectContaining({ sessionId: 'session-1', questId: 'quest-1' })
    );
  });

  it('sends the web client context with the report', async () => {
    h.createFeedbackOnServer.mockResolvedValue({});
    renderModal();

    submitBug();

    await waitFor(() => expect(h.createFeedbackOnServer).toHaveBeenCalled());
    expect(h.createFeedbackOnServer.mock.calls[0][0].clientContext).toEqual(
      expect.objectContaining({
        platform: 'web',
        path: window.location.pathname,
        viewport: { width: window.innerWidth, height: window.innerHeight },
      })
    );
  });

  it('calls onSubmitted after a successful save, even when delivery failed', async () => {
    const onSubmitted = vi.fn();
    h.createFeedbackOnServer.mockResolvedValue({
      delivery: { delivered: false, channels: { slack: { outcome: 'skipped' }, email: { outcome: 'skipped' } } },
    });
    renderModal({ onSubmitted });

    submitBug();

    await waitFor(() => expect(onSubmitted).toHaveBeenCalledTimes(1));
  });

  it('does not call onSubmitted when the request rejects', async () => {
    const onSubmitted = vi.fn();
    h.createFeedbackOnServer.mockRejectedValue(new Error('network down'));
    renderModal({ onSubmitted });

    submitBug();

    await waitFor(() => expect(toast.error).toHaveBeenCalled());
    expect(onSubmitted).not.toHaveBeenCalled();
  });

  describe('Bug reports need a reason or a comment', () => {
    it('blocks a Bug report with neither a reason nor a comment', () => {
      renderModal();

      expect(screen.getByTestId('bug-report-modal-submit-btn')).toBeDisabled();
      fireEvent.click(screen.getByTestId('bug-report-modal-submit-btn'));
      expect(h.createFeedbackOnServer).not.toHaveBeenCalled();
      expect(screen.getByTestId('bug-report-modal-detail-hint')).toBeInTheDocument();
    });

    it('treats a whitespace-only comment as no comment', () => {
      renderModal();
      fireEvent.change(screen.getByTestId('bug-report-modal-content-textarea'), { target: { value: '   ' } });

      expect(screen.getByTestId('bug-report-modal-submit-btn')).toBeDisabled();
    });

    it('allows a Bug report with only a reason and sends it', async () => {
      h.createFeedbackOnServer.mockResolvedValue({});
      renderModal();
      fireEvent.click(screen.getByTestId('bug-report-modal-reason-slow'));
      fireEvent.click(screen.getByTestId('bug-report-modal-submit-btn'));

      await waitFor(() => expect(h.createFeedbackOnServer).toHaveBeenCalledOnce());
      expect(h.createFeedbackOnServer).toHaveBeenCalledWith(
        expect.objectContaining({ type: FeedbackType.BUG, bugReason: 'slow', content: '' })
      );
    });

    it('allows a Bug report with only a comment and sends no reason', async () => {
      h.createFeedbackOnServer.mockResolvedValue({});
      renderModal();
      fireEvent.change(screen.getByTestId('bug-report-modal-content-textarea'), { target: { value: 'It froze' } });
      fireEvent.click(screen.getByTestId('bug-report-modal-submit-btn'));

      await waitFor(() => expect(h.createFeedbackOnServer).toHaveBeenCalledOnce());
      expect(h.createFeedbackOnServer.mock.calls[0][0].bugReason).toBeUndefined();
    });

    it('lets a reason be unselected again', () => {
      renderModal();
      fireEvent.click(screen.getByTestId('bug-report-modal-reason-slow'));
      fireEvent.click(screen.getByTestId('bug-report-modal-reason-slow'));

      expect(screen.getByTestId('bug-report-modal-submit-btn')).toBeDisabled();
    });

    it.each([FeedbackType.FEEDBACK, FeedbackType.THUMBS_DOWN])('keeps %s free of a required reason', async type => {
      h.createFeedbackOnServer.mockResolvedValue({});
      renderModal();
      fireEvent.click(
        screen.getByTestId(
          type === FeedbackType.FEEDBACK ? 'bug-report-modal-feedback' : 'bug-report-modal-thumbs-down'
        )
      );

      expect(screen.queryByTestId('bug-report-modal-reasons')).not.toBeInTheDocument();
      fireEvent.click(screen.getByTestId('bug-report-modal-submit-btn'));
      await waitFor(() => expect(h.createFeedbackOnServer).toHaveBeenCalledOnce());
      expect(h.createFeedbackOnServer.mock.calls[0][0].bugReason).toBeUndefined();
    });

    it('does not send a reason picked before switching away from Bug', async () => {
      h.createFeedbackOnServer.mockResolvedValue({});
      renderModal();
      fireEvent.click(screen.getByTestId('bug-report-modal-reason-slow'));
      fireEvent.click(screen.getByTestId('bug-report-modal-thumbs-up'));
      fireEvent.click(screen.getByTestId('bug-report-modal-submit-btn'));

      await waitFor(() => expect(h.createFeedbackOnServer).toHaveBeenCalledOnce());
      expect(h.createFeedbackOnServer.mock.calls[0][0].bugReason).toBeUndefined();
    });
  });

  it('sends tags that follow the chosen type', async () => {
    h.createFeedbackOnServer.mockResolvedValue({});
    renderModal();
    fireEvent.click(screen.getByTestId('bug-report-modal-feedback'));
    fireEvent.click(screen.getByTestId('bug-report-modal-submit-btn'));

    await waitFor(() => expect(h.createFeedbackOnServer).toHaveBeenCalledOnce());
    expect(h.createFeedbackOnServer.mock.calls[0][0].tags).toEqual(['feedback']);
  });

  it('replaces the raw promptMeta dump with a one-line note', () => {
    renderModal({ promptMeta: { questId: 'secret-quest-id' } as never });

    expect(screen.getByTestId('bug-report-modal-diagnostics-note')).toHaveTextContent(
      'Diagnostic details are attached'
    );
    expect(screen.queryByText(/secret-quest-id/)).not.toBeInTheDocument();
  });

  it('attaches the client diagnostics buffer', async () => {
    h.createFeedbackOnServer.mockResolvedValue({});
    h.getClientDiagnostics.mockReturnValue([
      { kind: 'failed_request', at: 1, method: 'GET', route: '/api/x', status: 500 },
    ]);
    renderModal();
    submitBug();

    await waitFor(() => expect(h.createFeedbackOnServer).toHaveBeenCalledOnce());
    expect(h.createFeedbackOnServer.mock.calls[0][0].diagnostics).toEqual([
      { kind: 'failed_request', at: 1, method: 'GET', route: '/api/x', status: 500 },
    ]);
  });

  describe('always attaches a turn', () => {
    it('sends the newest reply as context for a notebook-level report', async () => {
      h.createFeedbackOnServer.mockResolvedValue({});
      h.findLatestQuestId.mockReturnValue('latest-quest');
      renderModal({ sessionId: 'session-1' });
      submitBug();

      await waitFor(() => expect(h.createFeedbackOnServer).toHaveBeenCalledOnce());
      expect(h.findLatestQuestId).toHaveBeenCalledWith(expect.anything(), 'session-1');
      expect(h.createFeedbackOnServer).toHaveBeenCalledWith(
        expect.objectContaining({ contextQuestId: 'latest-quest', questId: undefined })
      );
    });

    it('does not guess a turn when the report names its own', async () => {
      h.createFeedbackOnServer.mockResolvedValue({});
      renderModal({ sessionId: 'session-1', questId: 'quest-1' });
      submitBug();

      await waitFor(() => expect(h.createFeedbackOnServer).toHaveBeenCalledOnce());
      expect(h.findLatestQuestId).not.toHaveBeenCalled();
      expect(h.createFeedbackOnServer.mock.calls[0][0].contextQuestId).toBeUndefined();
    });

    it('sends the client id and error state of an unsaved reply instead of a quest id', async () => {
      h.createFeedbackOnServer.mockResolvedValue({});
      const turnState = { clientId: 'optimistic-quest-1', errorText: 'Request timed out', timedOut: true };
      renderModal({ sessionId: 'session-1', turnState });
      submitBug();

      await waitFor(() => expect(h.createFeedbackOnServer).toHaveBeenCalledOnce());
      expect(h.findLatestQuestId).not.toHaveBeenCalled();
      expect(h.createFeedbackOnServer).toHaveBeenCalledWith(expect.objectContaining({ turnState }));
    });
  });

  it('scrolls the content between a fixed title and fixed actions so Submit stays reachable on a short screen', () => {
    renderModal();

    const region = screen.getByTestId('bug-report-modal-scroll-region');
    const style = window.getComputedStyle(region);
    expect(style.overflowY).toBe('auto');
    expect(style.minHeight).toBe('0px');

    expect(region).toContainElement(screen.getByTestId('bug-report-modal-reasons'));
    expect(region).toContainElement(screen.getByTestId('bug-report-modal-content-textarea'));
    expect(region).toContainElement(screen.getByTestId('bug-report-modal-detail-hint'));
    expect(region).not.toContainElement(screen.getByTestId('bug-report-modal-submit-btn'));
    expect(region).not.toContainElement(screen.getByTestId('bug-report-modal-cancel-btn'));
    expect(region).not.toContainElement(screen.getByText('Submit Bug & Feedback Report'));
  });

  it('lets the attached-information chip wrap instead of truncating its label on narrow screens', () => {
    renderModal();

    const chip = screen.getByTestId('bug-report-modal-attached-chip');
    const chipStyle = window.getComputedStyle(chip);
    expect(chipStyle.whiteSpace).toBe('normal');
    expect(chipStyle.maxWidth).toBe('100%');
    expect(chipStyle.flexShrink).toBe('0');

    const label = chip.querySelector('[class*="MuiChip-label"]');
    if (!label) throw new Error('Expected the chip label element');
    const labelStyle = window.getComputedStyle(label);
    expect(labelStyle.whiteSpace).toBe('normal');
    expect(labelStyle.overflow).toBe('visible');
  });
});
