import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import { getThemeConfig } from '@client/app/utils/themes';
import HelpModal from './HelpModal';
import { toast } from 'sonner';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { version as bundleVersion } from '../../package.json';

const h = vi.hoisted(() => ({
  createFeedbackOnServer: vi.fn(),
  logEventMutate: vi.fn(),
  updatePreferences: vi.fn(),
  currentSessionId: null as string | null,
  setFileBrowserOpen: vi.fn(),
  openHelpCenter: vi.fn(),
  showHelp: true,
}));

vi.mock('@client/app/components/Files/fileBrowserStore', () => ({
  useFileBrowser: (selector: (s: { setOpen: unknown }) => unknown) => selector({ setOpen: h.setFileBrowserOpen }),
}));

vi.mock('@client/app/hooks/useHelpPanel', () => ({
  openHelpCenter: h.openHelpCenter,
}));

vi.mock('@client/app/utils/feedbackAPICalls', () => ({
  createFeedbackOnServer: h.createFeedbackOnServer,
}));

vi.mock('@client/app/contexts/UserContext', () => ({
  useUser: (selector?: (s: { currentUser: unknown }) => unknown) => {
    const state = { currentUser: { id: 'u1', username: 'reporter', email: 'reporter@example.com' } };
    return selector ? selector(state) : state;
  },
}));

vi.mock('@client/app/contexts/UserSettingsContext', () => ({
  useUserSettings: () => ({
    settings: { showHelp: h.showHelp },
    updatePreferences: h.updatePreferences,
  }),
}));

vi.mock('@client/app/contexts/SessionsContext', () => ({
  useSessions: () => ({ currentSessionId: h.currentSessionId }),
}));

vi.mock('@client/app/hooks/data/analytics', () => ({
  useLogEvent: () => ({ mutate: h.logEventMutate }),
}));

vi.mock('@client/app/hooks/useGetLogo', () => ({
  default: () => 'logo.png',
}));

vi.mock('sonner', () => ({
  toast: { success: vi.fn(), warning: vi.fn(), error: vi.fn() },
}));

const appTheme = extendTheme({ ...getThemeConfig() });

let queryClient: QueryClient;

const renderModal = () =>
  render(
    <QueryClientProvider client={queryClient}>
      <CssVarsProvider theme={appTheme}>
        <HelpModal />
      </CssVarsProvider>
    </QueryClientProvider>
  );

const seedQuests = (sessionId: string, questIds: string[][]) =>
  queryClient.setQueryData(['quests', 'session', sessionId], {
    pages: questIds.map(ids => ({ data: ids.map(id => ({ id })) })),
    pageParams: [],
  });

beforeEach(() => {
  queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  h.currentSessionId = null;
  h.showHelp = true;
  h.createFeedbackOnServer.mockReset();
  h.logEventMutate.mockClear();
  h.updatePreferences.mockClear();
  h.setFileBrowserOpen.mockClear();
  h.openHelpCenter.mockClear();
  vi.mocked(toast.success).mockClear();
  vi.mocked(toast.warning).mockClear();
  vi.mocked(toast.error).mockClear();
});

const submitFeedback = (content: string) => {
  fireEvent.change(screen.getByRole('textbox'), { target: { value: content } });
  fireEvent.click(screen.getByTestId('help-modal-feedback-submit-btn'));
};

describe('HelpModal', () => {
  it('titles the dialog for help and feedback, not as a welcome screen', () => {
    renderModal();

    expect(screen.getByTestId('help-modal-title')).toHaveTextContent('Help & Feedback');
    expect(screen.queryByText(/Welcome/)).toBeNull();
  });

  it('names the dialog with its visible title', () => {
    renderModal();

    const dialog = screen.getByRole('dialog', { name: 'Help & Feedback' });
    const labelledBy = dialog.getAttribute('aria-labelledby');

    expect(labelledBy).toBeTruthy();
    expect(document.getElementById(labelledBy as string)).toBe(screen.getByTestId('help-modal-title'));
  });

  it('opens the Files Manager and closes the dialog from the files link', () => {
    renderModal();

    fireEvent.click(screen.getByTestId('help-modal-files-link'));

    expect(h.setFileBrowserOpen).toHaveBeenCalledWith(true);
    expect(h.updatePreferences).toHaveBeenCalledWith({ showHelp: false });
  });

  it('opens the Help Center and closes the dialog from the help center button', () => {
    renderModal();

    fireEvent.click(screen.getByTestId('help-modal-help-center-btn'));

    expect(h.openHelpCenter).toHaveBeenCalled();
    expect(h.updatePreferences).toHaveBeenCalledWith({ showHelp: false });
  });

  it('renders no route links and points uploads at the Files Manager', () => {
    renderModal();

    expect(document.querySelector('a[href]')).toBeNull();
    expect(screen.getByTestId('help-modal-files-link').closest('li')).toHaveTextContent(
      'Upload your files - Add your own PDF, TXT, CSV, and JSON data sources in the Files Manager.'
    );
  });

  it('does not toast at all while the submission is still pending (no premature success toast)', async () => {
    h.createFeedbackOnServer.mockReturnValue(new Promise(() => {}));
    renderModal();

    submitFeedback('great app');

    await waitFor(() => expect(h.createFeedbackOnServer).toHaveBeenCalled());
    expect(toast.success).not.toHaveBeenCalled();
    expect(toast.warning).not.toHaveBeenCalled();
  });

  it('sends the web client context with the report', async () => {
    h.createFeedbackOnServer.mockResolvedValue({ id: 'fb1', delivery: { delivered: true, channels: {} } });
    renderModal();

    submitFeedback('great app');

    await waitFor(() => expect(h.createFeedbackOnServer).toHaveBeenCalled());
    expect(h.createFeedbackOnServer.mock.calls[0][0].clientContext).toMatchObject({
      platform: 'web',
      appVersion: bundleVersion,
      path: window.location.pathname,
    });
  });

  it('shows a success toast and logs the event once delivery succeeds', async () => {
    h.createFeedbackOnServer.mockResolvedValue({
      id: 'fb1',
      content: 'great app',
      delivery: { delivered: true, channels: {} },
    });
    renderModal();

    submitFeedback('great app');

    await waitFor(() => expect(toast.success).toHaveBeenCalled());
    expect(toast.warning).not.toHaveBeenCalled();
    // Content must never reach the analytics event - CounterLog has no TTL, and logging the
    // verbatim report text there would defeat the 90-day retention the FeedbackText split enforces.
    expect(h.logEventMutate).toHaveBeenCalledWith(expect.objectContaining({ metadata: { id: 'fb1' } }));
  });

  it('thanks rather than warns when both channels were only skipped', async () => {
    // Staging with no non-prod webhook or recipient list: `delivered` is false, but nothing
    // failed and the report is on the admin Feedback page. Warning here told every staging
    // submitter the team was not notified.
    h.createFeedbackOnServer.mockResolvedValue({
      id: 'fb1',
      content: 'great app',
      delivery: {
        delivered: false,
        channels: {
          slack: { outcome: 'skipped', reason: 'nonprod_unconfigured' },
          email: { outcome: 'skipped', reason: 'nonprod_unconfigured' },
        },
      },
    });
    renderModal();

    submitFeedback('great app');

    await waitFor(() => expect(toast.success).toHaveBeenCalled());
    expect(toast.warning).not.toHaveBeenCalled();
  });

  it('shows a warning toast instead of success when a channel failed', async () => {
    h.createFeedbackOnServer.mockResolvedValue({
      id: 'fb1',
      content: 'great app',
      delivery: {
        delivered: false,
        channels: { slack: { outcome: 'failed', reason: 'error' }, email: { outcome: 'skipped', reason: 'disabled' } },
      },
    });
    renderModal();

    submitFeedback('great app');

    await waitFor(() => expect(toast.warning).toHaveBeenCalled());
    expect(toast.success).not.toHaveBeenCalled();
  });

  it('falls back to the success toast, not a throw, when a rolling deploy returns no delivery field', async () => {
    h.createFeedbackOnServer.mockResolvedValue({ id: 'fb1', content: 'great app' });
    renderModal();

    submitFeedback('great app');

    await waitFor(() => expect(toast.success).toHaveBeenCalled());
    expect(toast.warning).not.toHaveBeenCalled();
  });

  it('warns the reporter when their content was truncated, even though delivery succeeded', async () => {
    h.createFeedbackOnServer.mockResolvedValue({
      id: 'fb1',
      content: 'a very long report cut at the cap',
      contentTruncated: true,
      delivery: { delivered: true, channels: {} },
    });
    renderModal();

    submitFeedback('a very long report cut at the cap');

    await waitFor(() => expect(toast.warning).toHaveBeenCalled());
    expect(toast.warning).toHaveBeenCalledWith(expect.stringContaining('trim'));
    expect(toast.success).not.toHaveBeenCalled();
  });

  it('combines the truncation and delivery-failure warnings when both happen on the same submission', async () => {
    h.createFeedbackOnServer.mockResolvedValue({
      id: 'fb1',
      content: 'a very long report cut at the cap',
      contentTruncated: true,
      delivery: {
        delivered: false,
        channels: { slack: { outcome: 'failed', reason: 'error' }, email: { outcome: 'skipped', reason: 'disabled' } },
      },
    });
    renderModal();

    submitFeedback('a very long report cut at the cap');

    await waitFor(() => expect(toast.warning).toHaveBeenCalled());
    expect(toast.warning).toHaveBeenCalledTimes(1);
    const [warningText] = vi.mocked(toast.warning).mock.calls[0];
    expect(warningText).toContain('trimmed');
    expect(warningText).toContain('could not notify');
    expect(toast.success).not.toHaveBeenCalled();
  });

  it('warns the reporter when the text itself failed to save', async () => {
    h.createFeedbackOnServer.mockResolvedValue({
      id: 'fb1',
      contentStored: false,
      delivery: { delivered: true, channels: {} },
    });
    renderModal();

    submitFeedback('great app');

    await waitFor(() => expect(toast.warning).toHaveBeenCalled());
    expect(toast.warning).toHaveBeenCalledWith(expect.stringContaining('could not save'));
    expect(toast.success).not.toHaveBeenCalled();
  });

  it('attaches the current session and its latest turn when submitted from inside a session', async () => {
    h.currentSessionId = '651111111111111111111111';
    seedQuests('651111111111111111111111', [
      ['652222222222222222222222', '652222222222222222222221'],
      ['651000000000000000000000'],
    ]);
    h.createFeedbackOnServer.mockResolvedValue({ id: 'fb1', delivery: { delivered: true, channels: {} } });
    renderModal();

    submitFeedback('the composer ate my draft');

    await waitFor(() => expect(h.createFeedbackOnServer).toHaveBeenCalled());
    expect(h.createFeedbackOnServer).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId: '651111111111111111111111',
        questId: '652222222222222222222222',
      })
    );
  });

  it('sends the session alone when it has no turns yet', async () => {
    h.currentSessionId = '651111111111111111111111';
    h.createFeedbackOnServer.mockResolvedValue({ id: 'fb1', delivery: { delivered: true, channels: {} } });
    renderModal();

    submitFeedback('a thought');

    await waitFor(() => expect(h.createFeedbackOnServer).toHaveBeenCalled());
    const [payload] = h.createFeedbackOnServer.mock.calls[0];
    expect(payload.sessionId).toBe('651111111111111111111111');
    expect(payload).not.toHaveProperty('questId');
  });

  it('claims no session context when the modal is opened outside a session', async () => {
    h.createFeedbackOnServer.mockResolvedValue({ id: 'fb1', delivery: { delivered: true, channels: {} } });
    renderModal();

    submitFeedback('a thought');

    await waitFor(() => expect(h.createFeedbackOnServer).toHaveBeenCalled());
    const [payload] = h.createFeedbackOnServer.mock.calls[0];
    expect(payload).not.toHaveProperty('sessionId');
    expect(payload).not.toHaveProperty('questId');
  });

  it('claims nothing for an optimistic session id the server could never resolve', async () => {
    h.currentSessionId = 'optimistic-session-abc';
    h.createFeedbackOnServer.mockResolvedValue({ id: 'fb1', delivery: { delivered: true, channels: {} } });
    renderModal();

    submitFeedback('a thought');

    await waitFor(() => expect(h.createFeedbackOnServer).toHaveBeenCalled());
    const [payload] = h.createFeedbackOnServer.mock.calls[0];
    expect(payload).not.toHaveProperty('sessionId');
  });

  it('does not call the API or toast for empty/whitespace-only content', () => {
    renderModal();

    submitFeedback('   ');

    expect(h.createFeedbackOnServer).not.toHaveBeenCalled();
    expect(toast.success).not.toHaveBeenCalled();
    expect(toast.warning).not.toHaveBeenCalled();
  });

  it.each([
    ['empty', ''],
    ['whitespace-only', '   '],
  ])('explains why nothing was sent for %s content', (_label, content) => {
    renderModal();

    submitFeedback(content);

    const alert = screen.getByTestId('help-modal-feedback-error');
    expect(alert).toHaveAttribute('role', 'alert');
    expect(alert).toHaveTextContent('Please describe your feedback before sending.');
    const textarea = screen.getByRole('textbox');
    expect(textarea).toHaveAttribute('aria-invalid', 'true');
    expect(textarea.getAttribute('aria-describedby')).toBe(alert.id);
    expect(h.createFeedbackOnServer).not.toHaveBeenCalled();
    expect(screen.getByTestId('help-modal-feedback-submit-btn')).toBeEnabled();
  });

  it('shows no error before a submit attempt', () => {
    renderModal();

    expect(screen.queryByTestId('help-modal-feedback-error')).toBeNull();
    expect(screen.getByRole('textbox')).not.toHaveAttribute('aria-invalid');
  });

  it('clears the empty-message error as soon as the reporter types', () => {
    renderModal();
    submitFeedback('  ');
    expect(screen.getByTestId('help-modal-feedback-error')).toBeInTheDocument();

    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'a' } });

    expect(screen.queryByTestId('help-modal-feedback-error')).toBeNull();
    expect(screen.getByRole('textbox')).not.toHaveAttribute('aria-invalid');
  });

  it('does not show a stale empty-message error after the dialog is closed and reopened', () => {
    const { rerender } = renderModal();
    submitFeedback('');
    expect(screen.getByTestId('help-modal-feedback-error')).toBeInTheDocument();
    const tree = () => (
      <QueryClientProvider client={queryClient}>
        <CssVarsProvider theme={appTheme}>
          <HelpModal />
        </CssVarsProvider>
      </QueryClientProvider>
    );

    h.showHelp = false;
    rerender(tree());
    h.showHelp = true;
    rerender(tree());

    expect(screen.queryByTestId('help-modal-feedback-error')).toBeNull();
    expect(screen.getByRole('textbox')).not.toHaveAttribute('aria-invalid');
  });

  it('names the feedback box with its visible label', () => {
    renderModal();

    expect(screen.getByRole('textbox', { name: /Bug Reports, Questions and Feedback/ })).toBeInTheDocument();
  });

  it('gives the header icon buttons accessible names', () => {
    renderModal();

    expect(screen.getByRole('button', { name: 'Close' })).toBe(screen.getByTestId('help-modal-close-btn'));
    expect(screen.getByRole('button', { name: 'Settings' })).toBe(screen.getByTestId('help-modal-settings-btn'));
  });

  it('closes the dialog from the Close button', () => {
    renderModal();

    fireEvent.click(screen.getByRole('button', { name: 'Close' }));

    expect(h.updatePreferences).toHaveBeenCalledWith({ showHelp: false });
  });
});
