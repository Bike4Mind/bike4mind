import React from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import { getThemeConfig } from '@client/app/utils/themes';
import { FeedbackStatus, FeedbackType, type PromptMeta } from '@bike4mind/common';
import type { IExtendedFeedbackDocument } from './types';

const mocks = vi.hoisted(() => ({
  getFeedbackByIdFromServer: vi.fn(),
  getFeedbackReporterSummaryFromServer: vi.fn(),
  openHelpPanel: vi.fn(),
  helpPanelOpen: false,
  copyTextWithToast: vi.fn(),
}));

vi.mock('@client/app/utils/feedbackAPICalls', () => ({
  getFeedbackByIdFromServer: mocks.getFeedbackByIdFromServer,
  getFeedbackReporterSummaryFromServer: mocks.getFeedbackReporterSummaryFromServer,
}));
vi.mock('./FeedbackHistory', () => ({ default: () => <div data-testid="feedback-history-stub" /> }));
vi.mock('./FeedbackRouting', () => ({ FeedbackOwnerControl: () => null }));
vi.mock('./FeedbackSimilarReports', () => ({ default: () => <div data-testid="feedback-similar-stub" /> }));
vi.mock('@client/app/hooks/useHelpPanel', () => ({
  openHelpPanel: mocks.openHelpPanel,
  useHelpPanel: <T,>(selector: (state: { open: boolean }) => T) => selector({ open: mocks.helpPanelOpen }),
}));
vi.mock('@client/app/utils/copyToClipboard', () => ({ copyTextWithToast: mocks.copyTextWithToast }));

import FeedbackDetailDrawer, { type FeedbackDetailDrawerProps } from './FeedbackDetailDrawer';

const appTheme = extendTheme({ ...getThemeConfig() });

const REPORTER_ID = 'b'.repeat(24);

const reporterSummary = (overrides: Record<string, unknown> = {}) => ({
  reporter: {
    userId: REPORTER_ID,
    exists: true,
    plan: 'Pro',
    createdAt: '2024-01-01T00:00:00.000Z',
    isBanned: false,
    earlierReports: 2,
    ...overrides,
  },
});

const makeRecord = (overrides: Partial<IExtendedFeedbackDocument> = {}): IExtendedFeedbackDocument => ({
  id: 'fb-1',
  _id: 'fb-1',
  userId: REPORTER_ID,
  status: FeedbackStatus.New,
  username: 'reporter',
  userEmail: 'reporter@example.com',
  customerService: '',
  organization: 'acme',
  type: FeedbackType.THUMBS_DOWN,
  promptMeta: {} as PromptMeta,
  subject: 'turn',
  sessionId: 'sess-1',
  questId: 'quest-1',
  contentStored: true,
  content: 'The answer cited the wrong file.\nSecond line.',
  createdAt: new Date('2024-01-01T00:00:00.000Z'),
  updatedAt: new Date('2024-01-02T00:00:00.000Z'),
  ...overrides,
});

const renderDrawer = (props: Partial<FeedbackDetailDrawerProps> = {}) => {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const onClose = vi.fn();
  const onStatusChange = vi.fn().mockResolvedValue(undefined);
  render(
    <QueryClientProvider client={queryClient}>
      <CssVarsProvider theme={appTheme}>
        <FeedbackDetailDrawer feedbackId="fb-1" onClose={onClose} onStatusChange={onStatusChange} {...props} />
      </CssVarsProvider>
    </QueryClientProvider>
  );
  return { onClose, onStatusChange };
};

describe('FeedbackDetailDrawer', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.getFeedbackReporterSummaryFromServer.mockResolvedValue(reporterSummary());
  });

  it('stays closed without a feedback id', () => {
    renderDrawer({ feedbackId: undefined });

    expect(screen.queryByTestId('feedback-detail-content')).not.toBeInTheDocument();
    expect(screen.queryByTestId('feedback-detail-position')).not.toBeInTheDocument();
    expect(mocks.getFeedbackByIdFromServer).not.toHaveBeenCalled();
  });

  it('shows the full text, type, subject and reporter', async () => {
    mocks.getFeedbackByIdFromServer.mockResolvedValue(makeRecord());

    renderDrawer();

    expect(await screen.findByTestId('feedback-detail-content')).toHaveTextContent(
      'The answer cited the wrong file. Second line.'
    );
    expect(screen.getByTestId('feedback-detail-type')).toHaveTextContent('Thumbs Down');
    expect(screen.getByTestId('feedback-detail-subject')).toHaveTextContent('Conversation turn');
    expect(screen.getByTestId('feedback-detail-reporter')).toHaveTextContent('reporter@example.com');
    expect(screen.getByTestId('feedback-detail-reporter')).toHaveTextContent('acme');
  });

  it('links a turn report at the turn, in a new tab', async () => {
    mocks.getFeedbackByIdFromServer.mockResolvedValue(makeRecord());

    renderDrawer();

    const link = await screen.findByTestId('feedback-detail-open-conversation-btn');
    expect(link).toHaveTextContent('Open conversation at this turn');
    expect(link).toHaveAttribute('href', '/notebooks/sess-1?questId=quest-1');
    expect(link).toHaveAttribute('target', '_blank');
  });

  it('links a duplicate resolution back to the original report', async () => {
    mocks.getFeedbackByIdFromServer.mockResolvedValue(
      makeRecord({ resolution: 'duplicate', resolutionDuplicateId: 'original-report' })
    );
    renderDrawer();
    expect(await screen.findByTestId('feedback-detail-duplicate-link')).toHaveAttribute(
      'href',
      '/admin?tab=feedback&feedbackId=original-report'
    );
  });

  describe('reporter facts', () => {
    it('shows plan, account age, status and the earlier-reports action', async () => {
      mocks.getFeedbackByIdFromServer.mockResolvedValue(makeRecord());
      const onShowReporterReports = vi.fn();

      renderDrawer({ onShowReporterReports });

      expect(await screen.findByTestId('feedback-detail-reporter-plan')).toHaveTextContent('Pro');
      expect(screen.getByTestId('feedback-detail-reporter-age')).toHaveTextContent(/ago/);
      expect(screen.getByTestId('feedback-detail-reporter-status')).toHaveTextContent('Active');
      expect(mocks.getFeedbackReporterSummaryFromServer).toHaveBeenCalledWith('fb-1');
      const earlier = screen.getByTestId('feedback-detail-earlier-reports-btn');
      expect(earlier).toHaveTextContent('2 earlier reports');
      await userEvent.click(earlier);
      expect(onShowReporterReports).toHaveBeenCalledWith(REPORTER_ID);
    });

    it('reads Free without a plan, Suspended when banned, and singular for one earlier report', async () => {
      mocks.getFeedbackByIdFromServer.mockResolvedValue(makeRecord());
      mocks.getFeedbackReporterSummaryFromServer.mockResolvedValue(
        reporterSummary({ plan: null, isBanned: true, earlierReports: 1 })
      );

      renderDrawer({ onShowReporterReports: vi.fn() });

      expect(await screen.findByTestId('feedback-detail-reporter-plan')).toHaveTextContent('Free');
      expect(screen.getByTestId('feedback-detail-reporter-status')).toHaveTextContent('Suspended');
      expect(screen.getByTestId('feedback-detail-earlier-reports-btn')).toHaveTextContent('1 earlier report');
    });

    it('hides the earlier-reports action on a first report', async () => {
      mocks.getFeedbackByIdFromServer.mockResolvedValue(makeRecord());
      mocks.getFeedbackReporterSummaryFromServer.mockResolvedValue(reporterSummary({ earlierReports: 0 }));

      renderDrawer({ onShowReporterReports: vi.fn() });

      expect(await screen.findByTestId('feedback-detail-reporter-plan')).toBeInTheDocument();
      expect(screen.queryByTestId('feedback-detail-earlier-reports-btn')).not.toBeInTheDocument();
    });

    it('renders no facts and no error when the summary read is refused', async () => {
      mocks.getFeedbackByIdFromServer.mockResolvedValue(makeRecord());
      mocks.getFeedbackReporterSummaryFromServer.mockRejectedValue(new Error('Forbidden'));

      renderDrawer({ onShowReporterReports: vi.fn() });

      expect(await screen.findByTestId('feedback-detail-reporter')).toHaveTextContent('reporter@example.com');
      await waitFor(() => expect(mocks.getFeedbackReporterSummaryFromServer).toHaveBeenCalled());
      await waitFor(() => expect(screen.queryByTestId('feedback-detail-reporter-loading')).not.toBeInTheDocument());
      expect(screen.queryByTestId('feedback-detail-reporter-plan')).not.toBeInTheDocument();
      expect(screen.queryByTestId('feedback-detail-reporter-status')).not.toBeInTheDocument();
    });

    it('keeps only name and email for a legacy waitlist userId', async () => {
      mocks.getFeedbackByIdFromServer.mockResolvedValue(makeRecord({ userId: 'waitlist-abc' }));

      renderDrawer({ onShowReporterReports: vi.fn() });

      expect(await screen.findByTestId('feedback-detail-reporter')).toHaveTextContent('reporter@example.com');
      expect(screen.queryByTestId('feedback-detail-reporter-profile-btn')).not.toBeInTheDocument();
      expect(screen.queryByTestId('admin-user-id-chip')).not.toBeInTheDocument();
      expect(screen.getByTestId('feedback-detail-reporter')).not.toHaveTextContent('waitlist-abc');
      expect(mocks.getFeedbackReporterSummaryFromServer).not.toHaveBeenCalled();
    });

    it('omits the plan when the summary carries none for this caller', async () => {
      mocks.getFeedbackByIdFromServer.mockResolvedValue(makeRecord());
      mocks.getFeedbackReporterSummaryFromServer.mockResolvedValue(reporterSummary({ plan: undefined }));

      renderDrawer({ onShowReporterReports: vi.fn() });

      expect(await screen.findByTestId('feedback-detail-reporter-status')).toHaveTextContent('Active');
      expect(screen.queryByTestId('feedback-detail-reporter-plan')).not.toBeInTheDocument();
    });

    it('drops the profile link for a deleted reporter', async () => {
      mocks.getFeedbackByIdFromServer.mockResolvedValue(makeRecord());
      mocks.getFeedbackReporterSummaryFromServer.mockResolvedValue(reporterSummary({ exists: false }));

      renderDrawer({ onShowReporterReports: vi.fn() });

      expect(await screen.findByTestId('feedback-detail-reporter-status')).toHaveTextContent('Deleted');
      expect(screen.queryByTestId('feedback-detail-reporter-profile-btn')).not.toBeInTheDocument();
    });

    it('drops the profile link and user id when the summary names no reporter', async () => {
      mocks.getFeedbackByIdFromServer.mockResolvedValue(makeRecord());
      mocks.getFeedbackReporterSummaryFromServer.mockResolvedValue({ reporter: null });

      renderDrawer({ onShowReporterReports: vi.fn() });

      await waitFor(() => expect(mocks.getFeedbackReporterSummaryFromServer).toHaveBeenCalled());
      await waitFor(() => expect(screen.queryByTestId('feedback-detail-reporter-profile-btn')).not.toBeInTheDocument());
      expect(screen.queryByTestId('admin-user-id-chip')).not.toBeInTheDocument();
      expect(screen.getByTestId('feedback-detail-reporter')).toHaveTextContent('reporter@example.com');
    });
  });

  describe('emailing the reporter', () => {
    it('offers a mail draft to the reporter with the report quoted', async () => {
      mocks.getFeedbackByIdFromServer.mockResolvedValue(makeRecord());

      renderDrawer();

      const email = await screen.findByTestId('feedback-detail-email-reporter-btn');
      expect(email).toHaveTextContent('Email reporter');
      expect(email.tagName).toBe('A');
      expect(email).not.toHaveAttribute('target');
      const href = email.getAttribute('href') ?? '';
      expect(href).toMatch(/^mailto:reporter%40example\.com\?subject=/);
      expect(decodeURIComponent(href.split('&body=')[1])).toBe('> The answer cited the wrong file.\r\n> Second line.');
    });

    it('keeps the profile link beside it', async () => {
      mocks.getFeedbackByIdFromServer.mockResolvedValue(makeRecord());

      renderDrawer();

      expect(await screen.findByTestId('feedback-detail-email-reporter-btn')).toBeInTheDocument();
      expect(screen.getByTestId('feedback-detail-reporter-profile-btn')).toBeInTheDocument();
    });

    it('still offers the email when the reporter has no user id', async () => {
      mocks.getFeedbackByIdFromServer.mockResolvedValue(makeRecord({ userId: '' }));

      renderDrawer();

      expect(await screen.findByTestId('feedback-detail-email-reporter-btn')).toBeInTheDocument();
      expect(screen.queryByTestId('feedback-detail-reporter-profile-btn')).not.toBeInTheDocument();
    });

    it('hides the action for a report with no email', async () => {
      mocks.getFeedbackByIdFromServer.mockResolvedValue(makeRecord({ userEmail: '' }));

      renderDrawer();

      expect(await screen.findByTestId('feedback-detail-reporter')).toBeInTheDocument();
      expect(screen.queryByTestId('feedback-detail-email-reporter-btn')).not.toBeInTheDocument();
      expect(screen.getByTestId('feedback-detail-reporter-profile-btn')).toBeInTheDocument();
    });
  });

  it('opens the help article a help report was written on', async () => {
    mocks.getFeedbackByIdFromServer.mockResolvedValue(
      makeRecord({
        subject: 'help',
        sessionId: undefined,
        questId: undefined,
        helpContext: { eventId: 'evt-1', surface: 'article', slug: 'features/export' },
      })
    );

    renderDrawer();

    await userEvent.click(await screen.findByTestId('feedback-detail-open-article-btn'));
    expect(mocks.openHelpPanel).toHaveBeenCalledWith('features/export');
    expect(screen.queryByTestId('feedback-detail-open-conversation-btn')).not.toBeInTheDocument();
  });

  it("shows the reporter's bug reason, unsaved-reply state and the client diagnostics newest first", async () => {
    mocks.getFeedbackByIdFromServer.mockResolvedValue(
      makeRecord({
        bugReason: 'error_shown',
        turnState: { clientId: 'optimistic-quest-9', errorText: 'Request timed out', timedOut: true },
        diagnostics: [
          {
            kind: 'failed_request',
            at: 1000,
            method: 'POST',
            route: '/api/sessions/:id',
            status: 502,
            requestId: 'req-old',
          },
          { kind: 'console_error', at: 3000, message: 'Axios Error:' },
        ],
      })
    );

    renderDrawer();

    expect(await screen.findByTestId('feedback-detail-bug-reason')).toHaveTextContent('Error shown');
    expect(screen.getByTestId('feedback-detail-turn-state')).toHaveTextContent('optimistic-quest-9');
    const entries = screen.getAllByTestId('feedback-detail-diagnostic-entry');
    expect(entries[0]).toHaveTextContent('Axios Error:');
    expect(entries[1]).toHaveTextContent('POST /api/sessions/:id -> 502 (request req-old)');
  });

  it('renders no diagnostics card for a report without a buffer', async () => {
    mocks.getFeedbackByIdFromServer.mockResolvedValue(makeRecord());

    renderDrawer();

    await screen.findByTestId('feedback-detail-content');
    expect(screen.queryByTestId('feedback-detail-diagnostics')).not.toBeInTheDocument();
    expect(screen.queryByTestId('feedback-detail-bug-reason')).not.toBeInTheDocument();
  });

  it('summarizes the turn instead of dumping promptMeta', async () => {
    mocks.getFeedbackByIdFromServer.mockResolvedValue(
      makeRecord({
        promptMeta: {
          model: { name: 'claude-opus-5-5', backend: 'anthropic' },
          functionCalls: [{ name: 'web_search', returnValue: 'SECRET TOOL OUTPUT' }],
          tokenUsage: { inputTokens: 1200, outputTokens: 300, totalTokens: 1500 },
        } as PromptMeta,
      })
    );

    renderDrawer();

    expect(await screen.findByTestId('feedback-detail-turn-model')).toHaveTextContent('claude-opus-5-5 (anthropic)');
    expect(screen.getByTestId('feedback-detail-turn-tools')).toHaveTextContent('web_search');
    expect(screen.getByTestId('feedback-detail-turn-tokens')).toHaveTextContent('1,200 in, 300 out (1,500 total)');
    expect(screen.getByTestId('feedback-detail-drawer')).not.toHaveTextContent('SECRET TOOL OUTPUT');
  });

  it('shows the cached share of a billed prompt', async () => {
    mocks.getFeedbackByIdFromServer.mockResolvedValue(
      makeRecord({
        promptMeta: {
          tokenUsage: {
            totalTokens: 7339,
            actualInputTokens: 2,
            actualOutputTokens: 152,
            cacheCreationInputTokens: 7885,
          },
        } as PromptMeta,
      })
    );

    renderDrawer();

    expect(await screen.findByTestId('feedback-detail-turn-tokens')).toHaveTextContent(
      '7,887 in (7,885 cached), 152 out (8,039 total)'
    );
  });

  it('shows the list row while the full record loads', () => {
    mocks.getFeedbackByIdFromServer.mockReturnValue(new Promise(() => {}));

    renderDrawer({ listRow: makeRecord({ content: 'From the list' }) });

    expect(screen.getByTestId('feedback-detail-content')).toHaveTextContent('From the list');
    expect(screen.getByTestId('feedback-detail-turn-loading')).toBeInTheDocument();
  });

  it('does not hold a turn section open for a placeholder report that has no turn', () => {
    mocks.getFeedbackByIdFromServer.mockReturnValue(new Promise(() => {}));

    renderDrawer({
      listRow: makeRecord({
        subject: 'product',
        type: FeedbackType.FEEDBACK,
        sessionId: undefined,
        questId: undefined,
      }),
    });

    expect(screen.getByTestId('feedback-detail-content')).toBeInTheDocument();
    expect(screen.queryByTestId('feedback-detail-turn')).not.toBeInTheDocument();
  });

  it('says so when the report is gone or not readable', async () => {
    mocks.getFeedbackByIdFromServer.mockRejectedValue(new Error('Not found'));

    renderDrawer();

    expect(await screen.findByTestId('feedback-detail-missing')).toBeInTheDocument();
  });

  it('shows the place in the list and wires previous and next', async () => {
    mocks.getFeedbackByIdFromServer.mockResolvedValue(makeRecord());
    const onNext = vi.fn();

    renderDrawer({ position: { index: 3, total: 40 }, onNext });

    expect(screen.getByTestId('feedback-detail-position')).toHaveTextContent('3 of 40');
    expect(screen.getByTestId('feedback-detail-previous-btn')).toBeDisabled();
    await userEvent.click(screen.getByTestId('feedback-detail-next-btn'));
    expect(onNext).toHaveBeenCalledTimes(1);
  });

  it('closes on Escape', async () => {
    mocks.getFeedbackByIdFromServer.mockResolvedValue(makeRecord());

    const { onClose } = renderDrawer();
    await screen.findByTestId('feedback-detail-content');

    await userEvent.keyboard('{Escape}');
    expect(onClose).toHaveBeenCalled();
  });

  it('supports j/k and i/c/e on the fetched report without a list row', async () => {
    const record = makeRecord();
    mocks.getFeedbackByIdFromServer.mockResolvedValue(record);
    const onNext = vi.fn();
    const onPrevious = vi.fn();
    const { onStatusChange } = renderDrawer({ onNext, onPrevious });
    const email = await screen.findByTestId('feedback-detail-email-reporter-btn');
    const emailClick = vi.spyOn(email, 'click').mockImplementation(() => {});
    expect(screen.getByTestId('feedback-detail-close-btn')).toHaveFocus();
    await userEvent.keyboard('jkice');
    expect(onNext).toHaveBeenCalledOnce();
    expect(onPrevious).toHaveBeenCalledOnce();
    expect(onStatusChange).toHaveBeenCalledWith(record, FeedbackStatus.InProgress);
    expect(onStatusChange).toHaveBeenCalledWith(record, FeedbackStatus.Closed);
    expect(emailClick).toHaveBeenCalledOnce();
  });

  it('changes the status from the drawer', async () => {
    const record = makeRecord();
    mocks.getFeedbackByIdFromServer.mockResolvedValue(record);

    const { onStatusChange } = renderDrawer();

    await userEvent.click(await screen.findByTestId('feedback-detail-status-select'));
    await userEvent.click(await screen.findByRole('option', { name: 'Closed' }));

    await waitFor(() =>
      expect(onStatusChange).toHaveBeenCalledWith(expect.objectContaining({ _id: 'fb-1' }), FeedbackStatus.Closed)
    );
  });
});
