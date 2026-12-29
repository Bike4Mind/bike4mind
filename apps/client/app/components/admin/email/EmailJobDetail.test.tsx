import { readFileSync } from 'node:fs';
import path from 'node:path';
import { Profiler, useImperativeHandle, type Ref } from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import { AxiosError, AxiosHeaders } from 'axios';
import { EmailJobOverallStatus, EmailJobStatus } from '@bike4mind/common';
import { getThemeConfig } from '@client/app/utils/themes';
import { toast } from 'sonner';
import EmailJobDetail from './EmailJobDetail';

vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

type Recipient = { id: string; email: string; name?: string; type: 'user' };
type PreviewResult = {
  totalCount: number;
  eligibleCount: number;
  excludedCount: number;
  recipients: Recipient[];
  hasMore: boolean;
  internalOnly: boolean;
};

const pad = (n: number) => String(n).padStart(2, '0');
const makeRecipients = (count: number): Recipient[] =>
  Array.from({ length: count }, (_, i) => ({
    id: `id${pad(i + 1)}`,
    email: `u${pad(i + 1)}@example.com`,
    name: i % 2 === 0 ? `User ${pad(i + 1)}` : undefined,
    type: 'user',
  }));

const m = vi.hoisted(() => ({
  job: undefined as Record<string, unknown> | undefined,
  preview: vi.fn(),
  send: vi.fn(),
  testSend: vi.fn(),
  schedule: vi.fn(),
  cancel: vi.fn(),
  cancelPending: vi.fn(),
  create: vi.fn(),
  update: vi.fn(),
  previewForUser: vi.fn(() => ({
    data: { subject: 'Rendered subject', preheader: 'Teaser', html: '<p>Body</p>', text: 'Body' },
    isLoading: false,
    isError: false,
    refetch: vi.fn(),
  })),
  staffCount: { data: undefined as { eligibleCount: number } | undefined, isError: false },
  loggedInCount: { data: undefined as { eligibleCount: number } | undefined, isError: false },
  // One stable object, as react-query returns: a new array per render would refetch the preview every time.
  templates: {
    data: [
      { id: 't1', name: 'Template one', category: 'marketing', isActive: true, resolvedSender: undefined as unknown },
      { id: 't2', name: 'Template two', category: 'marketing', isActive: true },
    ],
  },
  templatesLoading: false,
  templatesFailed: false,
  // Overridable to hold or fail the template detail query.
  templateDetail: 'loaded' as 'loaded' | 'loading' | 'error',
}));

const mutation = (mutateAsync: (...args: unknown[]) => unknown) => ({ mutateAsync, isPending: false });

vi.mock('@client/app/hooks/data/emailMarketing', () => ({
  useEmailJob: () => ({ data: m.job, isLoading: false }),
  useEmailTemplates: () => ({
    data: m.templatesLoading || m.templatesFailed ? undefined : m.templates,
    isLoading: m.templatesLoading,
  }),
  useEmailTemplate: (id: string) => ({
    isLoading: Boolean(id) && m.templateDetail === 'loading',
    data:
      id && m.templateDetail === 'loaded'
        ? {
            id,
            subject: 'Hi {{userName}}',
            htmlContent: '<p>Hello {{userName}}</p>',
            resolvedSender:
              id === 't2'
                ? { from: '"Promo" <promo@example.com>', source: 'template' }
                : { from: '"News" <news@example.org>', replyTo: 'hello@example.net', source: 'template' },
          }
        : undefined,
  }),
  useCreateEmailJob: () => mutation(m.create),
  useUpdateEmailJob: () => mutation(m.update),
  useSendEmailJob: () => mutation(m.send),
  useTestSendEmailJob: () => mutation(m.testSend),
  useCancelEmailJob: () => mutation(m.cancel),
  useCancelPendingEmails: () => mutation(m.cancelPending),
  useScheduleEmailJob: () => mutation(m.schedule),
  usePreviewRecipients: () => mutation(m.preview),
  usePreviewForUser: (params: unknown) => m.previewForUser(params),
  useAudienceSegmentCount: (segment: string) => (segment === 'internal_staff' ? m.staffCount : m.loggedInCount),
}));
vi.mock('@client/app/contexts/UserContext', () => ({
  useUser: () => ({ currentUser: { id: 'admin-1', email: 'admin@example.com' } }),
}));

vi.mock('./EmailStatusSummary', () => ({ default: () => <div data-testid="status-summary-stub" /> }));
vi.mock('./EmailActivityHistory', () => ({ default: () => <div data-testid="activity-history-stub" /> }));
vi.mock('./EmailPreviewModal', () => ({ default: () => null }));
// The Reward section has its own suite (reward/RewardSection.test.tsx); here only its seam with the page's Save.
const reward = vi.hoisted(() => ({ save: vi.fn<() => Promise<boolean>>() }));
vi.mock('./reward/RewardSection', () => ({
  RewardSection: ({
    ref,
    campaignId,
    recipientEstimate,
    onDirtyChange,
    onRaisedMaxSpendChange,
  }: {
    ref?: Ref<{ save: () => Promise<boolean> }>;
    campaignId?: string;
    recipientEstimate?: number;
    onDirtyChange?: (dirty: boolean) => void;
    onRaisedMaxSpendChange?: (maxSpend: number | null) => void;
  }) => {
    useImperativeHandle(ref, () => ({ save: reward.save }));
    return (
      <>
        <button
          data-testid="reward-section-stub"
          data-campaign-id={campaignId}
          data-recipient-estimate={recipientEstimate}
          onClick={() => onDirtyChange?.(true)}
        >
          edit reward
        </button>
        <button data-testid="reward-section-raise-stub" onClick={() => onRaisedMaxSpendChange?.(12345678)}>
          raise max spend
        </button>
      </>
    );
  },
}));

const appTheme = extendTheme({ ...getThemeConfig() });
const renderDetail = (jobId?: string) =>
  render(
    <CssVarsProvider theme={appTheme}>
      <EmailJobDetail jobId={jobId} onBack={() => {}} />
    </CssVarsProvider>
  );

const draftJob = (overallStatus = EmailJobOverallStatus.DRAFT) => ({
  id: 'job1',
  name: 'Draft job',
  templateId: 't1',
  subject: '',
  recipientFilter: { allUsers: true },
  isTestMode: false,
  status: EmailJobStatus.DRAFT,
  overallStatus,
  recipientCount: 0,
  sentCount: 0,
  failedCount: 0,
});

const previewResult = (overrides: Partial<PreviewResult> = {}): PreviewResult => ({
  totalCount: 32,
  eligibleCount: 30,
  excludedCount: 2,
  recipients: makeRecipients(30),
  hasMore: false,
  internalOnly: false,
  ...overrides,
});

const badRequest = (error: string) =>
  new AxiosError('Request failed with status code 400', 'ERR_BAD_REQUEST', undefined, undefined, {
    status: 400,
    statusText: 'Bad Request',
    data: { error },
    headers: {},
    config: { headers: new AxiosHeaders() },
  });

const EMAIL = /^u\d\d@example\.com$/;
const emailCells = (scope: HTMLElement = document.body) => within(scope).queryAllByText(EMAIL);
// The preview panel's recipient Select keeps its options mounted, so skip them.
const outsideDialogs = () => emailCells().filter(el => !el.closest('[role="dialog"], [role="option"]'));

const audienceCard = (type: string) => screen.getByTestId(`email-job-audience-${type}`);
const audienceRadio = (type: string) => within(audienceCard(type)).getByRole('radio');
const audienceCount = (type: string) => screen.getByTestId(`email-job-audience-${type}-count`);
const visibleTestIds = (ids: string[]) =>
  ids.filter(id => getComputedStyle(screen.getByTestId(id)).visibility !== 'hidden');
const expectPreviewStatus = (status: 'checked' | 'unsaved' | 'loading') => {
  const testId = (s: string) => `email-compose-preview-status-${s}`;
  expect(visibleTestIds(['checked', 'unsaved', 'loading'].map(testId))).toEqual([testId(status)]);
};
const pickAudience = (type: string) => fireEvent.click(audienceRadio(type));
const pickTemplate = async (name: RegExp) => {
  fireEvent.click(screen.getByTestId('email-job-template-select'));
  fireEvent.click(await screen.findByRole('option', { name }));
};

const clickNext = (dialog: HTMLElement) =>
  fireEvent.click(within(dialog).getByRole('button', { name: /^next( page)?$/i }));
const closeDialog = (dialog: HTMLElement) =>
  fireEvent.click(within(dialog).getByTestId(`${dialog.getAttribute('data-testid')}-close-btn`));

const openViewAll = async () => {
  fireEvent.click(await screen.findByRole('button', { name: 'View All 30 Recipients' }));
  return screen.findByRole('dialog');
};

describe('EmailJobDetail', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    m.job = draftJob();
    m.templates.data[0].resolvedSender = undefined;
    m.templatesLoading = false;
    m.templatesFailed = false;
    m.templateDetail = 'loaded';
    m.preview.mockResolvedValue(previewResult());
    reward.save.mockResolvedValue(true);
  });

  it('renders an empty create form with no status summary and no recipient fetch', () => {
    m.job = undefined;
    renderDetail();

    expect(screen.getByPlaceholderText('Weekly Newsletter - Dec 2024')).toHaveValue('');
    expect(screen.queryByTestId('status-summary-stub')).toBeNull();
    expect(m.preview).not.toHaveBeenCalled();
  });

  it("shows the template's resolved From and Reply-to, and nothing before a template is chosen", async () => {
    const { unmount } = renderDetail('job1');
    expect((await screen.findByTestId('email-job-sender-from')).textContent).toBe('"News" <news@example.org>');
    expect(screen.getByTestId('email-job-sender-replyto').textContent).toBe('hello@example.net');
    unmount();

    m.job = undefined;
    renderDetail();
    expect(screen.queryByTestId('email-job-sender')).toBeNull();
  });

  it("shows the list's sender at once while the template detail loads, then the detail's", async () => {
    m.templateDetail = 'loading';
    m.templates.data[0].resolvedSender = { from: 'list@example.org', source: 'template' };
    const { unmount } = renderDetail('job1');
    expect(screen.getByTestId('email-job-sender-from').textContent).toBe('list@example.org');
    expect(screen.queryByTestId('email-job-sender-skeleton')).toBeNull();
    unmount();

    m.templateDetail = 'loaded';
    renderDetail('job1');
    expect(screen.getByTestId('email-job-sender-from').textContent).toBe('"News" <news@example.org>');
  });

  it('holds the sender lines with a skeleton only while a picked template with no known sender loads', async () => {
    m.job = undefined;
    m.templateDetail = 'loading';
    const { unmount } = renderDetail();
    expect(screen.queryByTestId('email-job-sender-skeleton')).toBeNull();
    await pickTemplate(/Template one/);
    expect(screen.getByTestId('email-job-sender-skeleton')).toBeInTheDocument();
    unmount();

    m.templateDetail = 'error';
    renderDetail();
    await pickTemplate(/Template one/);
    expect(screen.queryByTestId('email-job-sender-skeleton')).toBeNull();
    expect(screen.queryByTestId('email-job-sender')).toBeNull();
  });

  describe('opening a saved campaign', () => {
    const ignoredSender = { from: 'noreply@example.com', source: 'global', ignoredReason: 'Domain not allowed.' };
    const form = () => screen.queryByTestId('email-job-audience-picker');

    it.each(['list', 'detail'])('waits for the sender, then opens with it once the %s has it', async first => {
      m.templatesLoading = true;
      m.templateDetail = 'loading';
      const { unmount } = renderDetail('job1');
      expect(form()).toBeNull();
      unmount();

      if (first === 'list') {
        m.templatesLoading = false;
        m.templates.data[0].resolvedSender = ignoredSender;
      } else {
        m.templateDetail = 'loaded';
      }
      renderDetail('job1');
      expect(form()).toBeInTheDocument();
      expect(screen.getByTestId('email-job-sender')).toBeInTheDocument();
      expect(screen.queryByTestId('email-job-sender-ignored') !== null).toBe(first === 'list');
      expect(screen.queryByTestId('email-job-sender-skeleton')).toBeNull();
    });

    it('waits for the detail when the list has no sender for its template', () => {
      m.templateDetail = 'loading';
      renderDetail('job1');
      expect(form()).toBeNull();
    });

    it('waits for the list when the detail failed', () => {
      m.templatesLoading = true;
      m.templateDetail = 'error';
      renderDetail('job1');
      expect(form()).toBeNull();
    });

    it('never shows the form before it is filled, even with every query cached', () => {
      const commits: { form: boolean; sender: boolean }[] = [];
      render(
        <Profiler
          id="detail"
          onRender={() =>
            commits.push({ form: form() !== null, sender: screen.queryByTestId('email-job-sender') !== null })
          }
        >
          <CssVarsProvider theme={appTheme}>
            <EmailJobDetail jobId="job1" onBack={() => {}} />
          </CssVarsProvider>
        </Profiler>
      );
      expect(commits.at(-1)).toEqual({ form: true, sender: true });
      expect(commits).not.toContainEqual({ form: true, sender: false });
    });

    it('keeps the open form mounted when its template loads again, but waits again for another campaign', () => {
      m.templateDetail = 'error';
      const { rerender } = renderDetail('job1');
      const opened = form();
      expect(opened).toBeInTheDocument();
      const rerenderDetail = (jobId: string) =>
        rerender(
          <CssVarsProvider theme={appTheme}>
            <EmailJobDetail jobId={jobId} onBack={() => {}} />
          </CssVarsProvider>
        );

      m.templateDetail = 'loading';
      rerenderDetail('job1');
      expect(form()).toBe(opened);

      m.job = { ...draftJob(), id: 'job2' };
      rerenderDetail('job2');
      expect(form()).toBeNull();
    });

    it('opens without a sender once both queries settled', () => {
      m.templateDetail = 'error';
      renderDetail('job1');
      expect(form()).toBeInTheDocument();
      expect(screen.queryByTestId('email-job-sender')).toBeNull();
    });
  });

  it('loads the job into the form and fetches the recipient preview', async () => {
    renderDetail('job1');

    expect(screen.getByDisplayValue('Draft job')).toBeInTheDocument();
    expect(screen.getByTestId('status-summary-stub')).toBeInTheDocument();
    await waitFor(() =>
      expect(m.preview).toHaveBeenCalledWith({ recipientFilter: { allUsers: true }, category: 'marketing' })
    );
  });

  it('shows the first five recipients inline with the counts', async () => {
    renderDetail('job1');

    await screen.findByRole('button', { name: 'View All 30 Recipients' });
    expect(outsideDialogs().map(el => el.textContent)).toEqual([
      'u01@example.com',
      'u02@example.com',
      'u03@example.com',
      'u04@example.com',
      'u05@example.com',
    ]);
    const countFor = (label: string) => screen.getByText(label).previousElementSibling?.textContent;
    expect(countFor('Total')).toBe('32');
    expect(countFor('Eligible')).toBe('30');
    expect(countFor('Excluded')).toBe('2');
    expect(screen.getByText('User 01')).toBeInTheDocument();
    expect(screen.getByTestId('email-job-recipients-inline-table-frame')).toHaveAttribute('data-framed', 'false');
  });

  it('narrows the inline list by search and says when nothing matches', async () => {
    renderDetail('job1');
    await screen.findByRole('button', { name: 'View All 30 Recipients' });
    const search = screen.getByPlaceholderText('Search recipients...');

    fireEvent.change(search, { target: { value: 'u07' } });
    expect(outsideDialogs().map(el => el.textContent)).toEqual(['u07@example.com']);
    expect(screen.queryByRole('button', { name: /View All/ })).toBeNull();

    fireEvent.change(search, { target: { value: 'zzz' } });
    expect(outsideDialogs()).toHaveLength(0);
    expect(screen.getByText('No recipients match your search')).toBeInTheDocument();

    fireEvent.click(screen.getByTestId('email-job-recipients-inline-table-clear-search-btn'));
    expect(search).toHaveValue('');
    expect(outsideDialogs()).toHaveLength(5);
  });

  it('pages the View All dialog 25 at a time and resets to page one on search', async () => {
    renderDetail('job1');
    const dialog = await openViewAll();

    expect(within(dialog).getByText('Recipients (30 total)')).toBeInTheDocument();
    expect(dialog).toHaveAttribute('data-testid', 'email-job-recipients-dialog');
    expect(within(dialog).getByTestId('email-job-recipients-table')).toBeInTheDocument();
    expect(emailCells(dialog)).toHaveLength(25);
    expect(emailCells(dialog)[0]).toHaveTextContent('u01@example.com');

    clickNext(dialog);
    expect(emailCells(dialog).map(el => el.textContent)).toEqual([
      'u26@example.com',
      'u27@example.com',
      'u28@example.com',
      'u29@example.com',
      'u30@example.com',
    ]);

    // Every row matches, so the result still spans two pages and only the reset brings back page one.
    const modalSearch = within(dialog).getByPlaceholderText('Search by email or name...');
    fireEvent.change(modalSearch, { target: { value: 'example.com' } });
    expect(emailCells(dialog)).toHaveLength(25);
    expect(emailCells(dialog)[0]).toHaveTextContent('u01@example.com');

    fireEvent.change(modalSearch, { target: { value: 'u2' } });
    expect(emailCells(dialog)).toHaveLength(10);
    expect(emailCells(dialog)[0]).toHaveTextContent('u20@example.com');

    closeDialog(dialog);
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });

  it('notes a truncated preview in the View All dialog', async () => {
    m.preview.mockResolvedValue(previewResult({ eligibleCount: 40, hasMore: true }));
    renderDetail('job1');
    fireEvent.click(await screen.findByRole('button', { name: 'View All 30 Recipients' }));
    const dialog = await screen.findByRole('dialog');

    expect(within(dialog).getByText(/Showing first 30 of 40/)).toBeInTheDocument();
  });

  it('offers no View All for an empty recipient list', async () => {
    m.preview.mockResolvedValue(previewResult({ totalCount: 0, eligibleCount: 0, excludedCount: 0, recipients: [] }));
    renderDetail('job1');

    await waitFor(() => expect(m.preview).toHaveBeenCalled());
    await screen.findByText('Eligible');
    expect(screen.queryByRole('button', { name: /View All/ })).toBeNull();
    expect(emailCells()).toHaveLength(0);
    expect(screen.getByText('No recipients found')).toBeInTheDocument();

    m.preview.mockClear();
    fireEvent.click(screen.getByTestId('email-job-recipients-inline-table-refresh-btn'));
    await waitFor(() => expect(m.preview).toHaveBeenCalledTimes(1));
  });

  it('opens the fullscreen preview, previews as a chosen recipient, and closes', async () => {
    renderDetail('job1');
    await screen.findByRole('button', { name: 'View All 30 Recipients' });
    expect(m.previewForUser).toHaveBeenLastCalledWith({ jobId: 'job1', userId: 'admin-1', type: 'user' });

    fireEvent.click(screen.getByTestId('email-job-fullscreen-btn'));
    const dialog = await screen.findByRole('dialog');
    expect(dialog).toHaveAttribute('data-testid', 'email-job-fullscreen-preview-dialog');
    expect(within(dialog).getByTestId('email-job-fullscreen-preview-subject')).toHaveTextContent('Rendered subject');

    fireEvent.click(within(dialog).getByRole('combobox'));
    const options = await screen.findAllByRole('option');
    expect(options).toHaveLength(31);
    fireEvent.click(screen.getByRole('option', { name: 'u03@example.com - User 03' }));
    expect(m.previewForUser).toHaveBeenLastCalledWith({ jobId: 'job1', userId: 'id03', type: 'user' });

    for (const title of ['Email Preview', 'Email Preview Fullscreen']) {
      const frame = screen.getByTitle(title);
      expect(frame.getAttribute('sandbox')).toBe('');
    }

    closeDialog(dialog);
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });

  it('mounts the recipient preview and marks it stale while the form has unsaved edits', async () => {
    renderDetail('job1');
    await screen.findByRole('button', { name: 'View All 30 Recipients' });

    expect(screen.getByTestId('email-job-preview-preheader')).toHaveTextContent('Teaser');
    expect(screen.queryByTestId('email-job-preview-dirty')).toBeNull();
    fireEvent.change(screen.getByDisplayValue('Draft job'), { target: { value: 'Renamed' } });
    expect(screen.getByTestId('email-job-preview-dirty')).toBeInTheDocument();
    expect(screen.getByTestId('email-job-preview-refresh-btn')).toBeDisabled();
  });

  it('locks the form while the job is sending', async () => {
    m.job = draftJob(EmailJobOverallStatus.SENDING);
    renderDetail('job1');

    expect(screen.getByDisplayValue('Draft job')).toBeDisabled();
    for (const radio of screen.getAllByRole('radio')) expect(radio).toBeDisabled();
    expect(screen.queryByRole('button', { name: /^Save$/ })).toBeNull();
    await waitFor(() => expect(m.preview).toHaveBeenCalled());
  });

  it('locks the template with the audience while the job is scheduled', () => {
    m.job = { ...draftJob(), status: EmailJobStatus.SCHEDULED };
    renderDetail('job1');
    expect(screen.getByTestId('email-job-template-select')).toBeDisabled();
    expect(screen.getByDisplayValue('Draft job')).not.toBeDisabled();
  });

  it('leaves the template editable on a draft', () => {
    m.job = draftJob();
    renderDetail('job1');
    expect(screen.getByTestId('email-job-template-select')).not.toBeDisabled();
  });

  it('never sends or schedules while browsing the recipients', async () => {
    renderDetail('job1');
    const dialog = await openViewAll();
    clickNext(dialog);
    closeDialog(dialog);

    expect(m.send).not.toHaveBeenCalled();
    expect(m.schedule).not.toHaveBeenCalled();
    expect(m.create).not.toHaveBeenCalled();
    expect(m.update).not.toHaveBeenCalled();
  });

  describe('Reward section', () => {
    it("saves the campaign's bonuses with the page's Save, after the campaign", async () => {
      renderDetail('job1');
      expect(await screen.findByTestId('reward-section-stub')).toHaveAttribute('data-campaign-id', 'job1');

      fireEvent.click(screen.getByRole('button', { name: /^Save$/ }));

      await waitFor(() => expect(reward.save).toHaveBeenCalled());
      expect(m.update).toHaveBeenCalled();
      expect(m.update.mock.invocationCallOrder[0]).toBeLessThan(reward.save.mock.invocationCallOrder[0]);
      expect(screen.queryByTestId('email-job-action-error')).not.toBeInTheDocument();
    });

    it('says so when a bonus change was refused', async () => {
      reward.save.mockResolvedValueOnce(false);
      renderDetail('job1');
      fireEvent.click(await screen.findByRole('button', { name: /^Save$/ }));

      expect(await screen.findByTestId('email-job-action-error')).toHaveTextContent(
        'Some bonus changes were not saved. See the Reward section.'
      );
    });

    it('lets a sending campaign save its bonuses without touching the campaign', async () => {
      m.job = draftJob(EmailJobOverallStatus.SENDING);
      renderDetail('job1');
      fireEvent.click(await screen.findByTestId('reward-section-stub'));

      fireEvent.click(await screen.findByRole('button', { name: /^Save$/ }));

      await waitFor(() => expect(reward.save).toHaveBeenCalled());
      expect(m.update).not.toHaveBeenCalled();
    });
  });

  describe('schedule and send actions', () => {
    const scheduleButton = () => screen.queryByRole('button', { name: 'Schedule' });
    // Every send and schedule is confirmed; an internal-only audience needs no typed count.
    const confirmAction = async () =>
      fireEvent.click(await screen.findByTestId('email-job-send-confirm-dialog-confirm-btn'));

    const withScheduleClock = async (zone: string, now: string, check: () => Promise<void>) => {
      const originalTz = process.env.TZ;
      process.env.TZ = zone;
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(new Date(now));
      try {
        m.schedule.mockResolvedValue({});
        renderDetail('job1');
        await screen.findByRole('button', { name: 'View All 30 Recipients' });
        fireEvent.click(scheduleButton()!);
        await check();
      } finally {
        vi.useRealTimers();
        if (originalTz === undefined) delete process.env.TZ;
        else process.env.TZ = originalTz;
      }
    };

    // An internal-only audience, so these cover the actions without the typed-count step.
    beforeEach(() => {
      m.preview.mockResolvedValue(previewResult({ internalOnly: true }));
    });

    it.each([EmailJobStatus.SCHEDULED, EmailJobStatus.CANCELLED, EmailJobStatus.COMPLETED])(
      'offers no Schedule for a %s campaign',
      status => {
        m.job = { ...draftJob(EmailJobOverallStatus.COMPLETE), status };
        renderDetail('job1');

        expect(screen.getByDisplayValue('Draft job')).toBeInTheDocument();
        expect(scheduleButton()).toBeNull();
      }
    );

    it('offers Schedule for a draft, even one whose send failed', () => {
      m.job = draftJob(EmailJobOverallStatus.FAILED);
      renderDetail('job1');

      expect(scheduleButton()).toBeInTheDocument();
    });

    // TZ is pinned ahead of and behind UTC: in UTC (the CI default) local time and toISOString() agree.
    it.each([
      ['Asia/Singapore', '2026-11-06T09:20', '2026-11-06T10:00', '2026-11-06T02:00:00.000Z'],
      ['America/New_York', '2026-11-06T09:20', '2026-11-06T10:00', '2026-11-06T15:00:00.000Z'],
      ['America/New_York', '2026-03-08T01:50', '2026-03-08T03:00', '2026-03-08T07:00:00.000Z'],
      ['Australia/Lord_Howe', '2026-10-04T01:50', '2026-10-04T03:00', '2026-10-03T16:00:00.000Z'],
    ])('defaults Send At to the next full local hour in %s at %s', async (zone, now, wallTime, instant) => {
      await withScheduleClock(zone, now, async () => {
        expect(screen.getByLabelText('Send At')).toHaveValue(wallTime);
        expect(screen.getByLabelText('Send At')).toHaveAttribute('min', now);
        const [, submit] = screen.getAllByRole('button', { name: 'Schedule' });
        expect(submit).toBeEnabled();
        fireEvent.click(submit);
        await confirmAction();

        expect(m.schedule).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ scheduledAt: new Date(instant) }));
        await waitFor(() => expect(screen.queryByLabelText('Send At')).toBeNull());
      });
    });

    it('rejects a nonexistent spring-forward time instead of scheduling it an hour later', async () => {
      await withScheduleClock('America/New_York', '2026-03-08T01:50', async () => {
        fireEvent.change(screen.getByLabelText('Send At'), { target: { value: '2026-03-08T02:30' } });

        expect(screen.getByText('This time does not exist in your time zone. Choose another time.')).toBeVisible();
        expect(screen.getAllByRole('button', { name: 'Schedule' })[1]).toBeDisabled();
        expect(m.schedule).not.toHaveBeenCalled();
      });
    });

    it('confirms the later occurrence of a repeated time that is still in the future', async () => {
      await withScheduleClock('America/New_York', '2026-11-01T05:50:00Z', async () => {
        const input = screen.getByLabelText('Send At');
        expect(input).not.toHaveAttribute('min');
        fireEvent.change(input, { target: { value: '2026-11-01T01:30' } });

        const [, submit] = screen.getAllByRole('button', { name: 'Schedule' });
        expect(submit).toBeEnabled();
        fireEvent.click(submit);
        expect(await screen.findByText(/1:30 AM your time \(GMT-5\)/)).toBeVisible();
        await confirmAction();

        expect(m.schedule).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({ scheduledAt: new Date('2026-11-01T06:30:00Z') })
        );
      });
    });

    it('refuses a time that expires while its confirmation is open', async () => {
      await withScheduleClock('Asia/Singapore', '2026-11-06T09:20', async () => {
        fireEvent.click(screen.getAllByRole('button', { name: 'Schedule' })[1]);
        vi.setSystemTime(new Date('2026-11-06T10:01'));
        await confirmAction();

        expect(await screen.findByText('Choose a future send time.')).toBeVisible();
        expect(m.schedule).not.toHaveBeenCalled();
      });
    });

    it('shows a rejected schedule inline, keeps the form open, and clears the error on cancel', async () => {
      m.schedule.mockRejectedValue(badRequest('Can only schedule jobs in draft status'));
      renderDetail('job1');
      await screen.findByRole('button', { name: 'View All 30 Recipients' });

      fireEvent.click(scheduleButton()!);
      fireEvent.change(screen.getByLabelText('Send At'), { target: { value: '2099-01-01T10:00' } });
      const [, submit] = screen.getAllByRole('button', { name: 'Schedule' });
      fireEvent.click(submit);
      await confirmAction();

      expect(await screen.findByTestId('email-job-schedule-error')).toHaveTextContent(
        'Can only schedule jobs in draft status'
      );
      expect(screen.getByLabelText('Send At')).toBeInTheDocument();

      fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
      expect(screen.queryByLabelText('Send At')).toBeNull();
      fireEvent.click(scheduleButton()!);
      expect(screen.queryByTestId('email-job-schedule-error')).toBeNull();
    });

    it('drops the Send At form when a refetch moves the job out of draft, keeping the schedule error', async () => {
      m.schedule.mockRejectedValue(badRequest('Can only schedule jobs in draft status'));
      const view = renderDetail('job1');
      await screen.findByRole('button', { name: 'View All 30 Recipients' });

      fireEvent.click(scheduleButton()!);
      fireEvent.change(screen.getByLabelText('Send At'), { target: { value: '2099-01-01T10:00' } });
      fireEvent.click(screen.getAllByRole('button', { name: 'Schedule' })[1]);
      await confirmAction();
      await screen.findByTestId('email-job-schedule-error');

      m.job = { ...draftJob(), status: EmailJobStatus.SCHEDULED };
      view.rerender(
        <CssVarsProvider theme={appTheme}>
          <EmailJobDetail jobId="job1" onBack={() => {}} />
        </CssVarsProvider>
      );

      expect(screen.queryByLabelText('Send At')).toBeNull();
      expect(scheduleButton()).toBeNull();
      expect(screen.getByTestId('email-job-schedule-error')).toHaveTextContent(
        'Can only schedule jobs in draft status'
      );
    });

    it('closes the Send At form and clears the error once a retried schedule succeeds', async () => {
      m.schedule.mockRejectedValueOnce(badRequest('Can only schedule jobs in draft status')).mockResolvedValue({});
      renderDetail('job1');
      await screen.findByRole('button', { name: 'View All 30 Recipients' });

      fireEvent.click(scheduleButton()!);
      fireEvent.change(screen.getByLabelText('Send At'), { target: { value: '2099-01-01T10:00' } });
      fireEvent.click(screen.getAllByRole('button', { name: 'Schedule' })[1]);
      await confirmAction();
      await screen.findByTestId('email-job-schedule-error');

      fireEvent.click(screen.getAllByRole('button', { name: 'Schedule' })[1]);
      await confirmAction();

      await waitFor(() => expect(screen.queryByLabelText('Send At')).toBeNull());
      expect(screen.queryByTestId('email-job-schedule-error')).toBeNull();
      expect(m.schedule).toHaveBeenCalledTimes(2);
    });

    it('saves the job variables and offer end rule, and blocks Save on an invalid key', async () => {
      m.job = {
        ...m.job,
        variables: { promoCode: 'SAVE10' },
        computedVariables: [{ key: 'offerEndsAt', kind: 'offerEndsAt', offsetHours: 48 }],
      };
      m.update.mockResolvedValue({});
      renderDetail('job1');
      await screen.findByRole('button', { name: 'View All 30 Recipients' });

      expect(screen.getByTestId('email-job-variable-key-0')).toHaveValue('promoCode');
      expect(screen.getByTestId('email-job-offer-ends-hours')).toHaveValue('48');
      fireEvent.change(screen.getByTestId('email-job-offer-ends-hours'), { target: { value: '72' } });
      fireEvent.click(screen.getByRole('button', { name: /^Save$/ }));
      await waitFor(() => expect(m.update).toHaveBeenCalled());
      expect(m.update.mock.calls[0][0]).toMatchObject({
        variables: { promoCode: 'SAVE10' },
        computedVariables: [{ key: 'offerEndsAt', kind: 'offerEndsAt', offsetHours: 72 }],
      });

      fireEvent.change(screen.getByTestId('email-job-variable-key-0'), { target: { value: 'promo.code' } });
      expect(screen.getByRole('button', { name: /^Save$/ })).toBeDisabled();
    });

    it('allows a scheduled rename with saved reserved variables and still blocks edits to them', async () => {
      m.job = {
        ...m.job,
        status: EmailJobStatus.SCHEDULED,
        variables: { bonusEndsAt: 'Saved text' },
        computedVariables: [{ key: 'bonusClaimBy', kind: 'offerEndsAt', offsetHours: 48 }],
      };
      m.update.mockResolvedValue({});
      renderDetail('job1');
      const save = screen.getByRole('button', { name: /^Save$/ });

      expect(screen.getByTestId('email-job-variable-key-0')).toHaveValue('bonusEndsAt');
      fireEvent.change(screen.getByDisplayValue('Draft job'), { target: { value: 'Renamed' } });
      expect(save).toBeEnabled();
      fireEvent.click(save);
      await waitFor(() =>
        expect(m.update).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ name: 'Renamed' }))
      );

      fireEvent.change(screen.getByTestId('email-job-variable-value-0'), { target: { value: 'Different value' } });
      expect(save).toBeDisabled();
    });

    it('clears a stored subject override on save', async () => {
      m.job = { ...m.job, subject: 'Old override' };
      m.update.mockResolvedValue({});
      renderDetail('job1');
      await screen.findByRole('button', { name: 'View All 30 Recipients' });

      fireEvent.change(screen.getByTestId('email-job-subject-input'), { target: { value: '' } });
      fireEvent.click(screen.getByRole('button', { name: /^Save$/ }));
      await waitFor(() => expect(m.update).toHaveBeenCalled());
      expect(m.update.mock.calls[0][0]).toHaveProperty('subject', '');
    });

    it('saves a queued job without the subject or variables the server locks mid-run', async () => {
      m.job = { ...m.job, status: EmailJobStatus.QUEUED, subject: 'Old override' };
      m.update.mockResolvedValue({});
      renderDetail('job1');
      await screen.findByRole('button', { name: 'View All 30 Recipients' });

      expect(screen.getByTestId('email-job-subject-input')).toBeDisabled();
      fireEvent.change(screen.getByDisplayValue('Draft job'), { target: { value: 'Renamed' } });
      fireEvent.click(screen.getByRole('button', { name: /^Save$/ }));
      await waitFor(() => expect(m.update).toHaveBeenCalled());
      const payload = m.update.mock.calls[0][0];
      expect(payload).toMatchObject({ name: 'Renamed' });
      expect(payload).not.toHaveProperty('subject');
      expect(payload).not.toHaveProperty('variables');
      expect(payload).not.toHaveProperty('computedVariables');
    });

    it('shows a failed save as an action error', async () => {
      m.update.mockRejectedValueOnce(badRequest('Template not found'));
      renderDetail('job1');
      await screen.findByRole('button', { name: 'View All 30 Recipients' });

      fireEvent.change(screen.getByDisplayValue('Draft job'), { target: { value: 'Renamed' } });
      fireEvent.click(screen.getByRole('button', { name: /^Save$/ }));

      expect(await screen.findByTestId('email-job-action-error')).toHaveTextContent('Template not found');
    });

    it('shows a failed auto-save before sending as an action error', async () => {
      m.update.mockRejectedValueOnce(badRequest('Template not found'));
      renderDetail('job1');
      await screen.findByRole('button', { name: 'View All 30 Recipients' });

      const [send] = screen
        .getAllByRole('button', { name: /^Send Campaign/ })
        .filter(el => !el.hasAttribute('aria-expanded'));
      fireEvent.click(send);
      await confirmAction();

      expect(await screen.findByTestId('email-job-action-error')).toHaveTextContent('Template not found');
      expect(m.send).not.toHaveBeenCalled();
    });

    it('keeps an action error when a refetch lands after it and moves the job to another status', async () => {
      m.job = { ...draftJob(), status: EmailJobStatus.SCHEDULED };
      m.cancel.mockRejectedValue(badRequest('Job is not scheduled'));
      const view = renderDetail('job1');

      fireEvent.click(screen.getByRole('button', { name: 'Cancel Schedule' }));
      await screen.findByTestId('email-job-action-error');

      m.job = { ...draftJob(), status: EmailJobStatus.CANCELLED };
      view.rerender(
        <CssVarsProvider theme={appTheme}>
          <EmailJobDetail jobId="job1" onBack={() => {}} />
        </CssVarsProvider>
      );

      expect(screen.getByTestId('email-job-action-error')).toHaveTextContent('Job is not scheduled');
    });

    it('shows a rejected send as an action error', async () => {
      m.update.mockResolvedValue({});
      m.send.mockRejectedValue(badRequest('Campaign has no eligible recipients'));
      renderDetail('job1');
      await screen.findByRole('button', { name: 'View All 30 Recipients' });

      // The accordion header shares the "Send Campaign" name, so pick the button that is not a disclosure.
      const [send] = screen
        .getAllByRole('button', { name: /^Send Campaign/ })
        .filter(el => !el.hasAttribute('aria-expanded'));
      fireEvent.click(send);
      await confirmAction();

      expect(await screen.findByTestId('email-job-action-error')).toHaveTextContent(
        'Campaign has no eligible recipients'
      );
    });

    it('shows a rejected schedule cancel as an action error', async () => {
      m.job = { ...draftJob(), status: EmailJobStatus.SCHEDULED };
      m.cancel.mockRejectedValue(badRequest('Job is not scheduled'));
      renderDetail('job1');

      fireEvent.click(screen.getByRole('button', { name: 'Cancel Schedule' }));

      expect(await screen.findByTestId('email-job-action-error')).toHaveTextContent('Job is not scheduled');
    });

    it('shows a failed cancel of pending emails as an action error, even without a server response', async () => {
      m.job = draftJob(EmailJobOverallStatus.SENDING);
      m.cancelPending.mockRejectedValue(new Error('Network Error'));
      renderDetail('job1');

      fireEvent.click(screen.getByRole('button', { name: 'Cancel All Pending' }));

      expect(await screen.findByTestId('email-job-action-error')).toHaveTextContent('Network Error');
    });
  });

  // jsdom's getComputedStyle ignores @media and @container rules, so read the declarations emitted for the
  // element's classes inside the at-rule with this condition.
  const declaredUnder = (element: Element, condition: string) => {
    const found: Record<string, string> = {};
    for (const sheet of Array.from(document.styleSheets)) {
      for (const rule of Array.from(sheet.cssRules)) {
        if (!('conditionText' in rule && 'cssRules' in rule)) continue;
        if (!String(rule.conditionText).replace(/\s/g, '').includes(condition)) continue;
        for (const inner of Array.from(rule.cssRules as CSSRuleList)) {
          if (!(inner instanceof CSSStyleRule)) continue;
          if (!Array.from(element.classList).some(c => inner.selectorText === `.${c}`)) continue;
          for (const name of Array.from(inner.style)) found[name] = inner.style.getPropertyValue(name);
        }
      }
    }
    return found;
  };
  // The `min-width` query for a breakpoint: 0px is the phone-first base, 900px is md.
  const declared = (testId: string, minWidth: string) =>
    declaredUnder(screen.getByTestId(testId), `(min-width:${minWidth})`);

  describe('send me a test', () => {
    beforeEach(() => {
      m.update.mockResolvedValue({});
      m.testSend.mockResolvedValue({ success: true, testRecipients: ['me@example.com'] });
      m.staffCount = { data: { eligibleCount: 4 }, isError: false };
    });

    it('sends an audience-free test of a draft with no audience and says where it went', async () => {
      m.job = { ...draftJob(), recipientFilter: {} };
      renderDetail('job1');

      expect(screen.getByTestId('email-job-send-btn')).toBeDisabled();
      const button = screen.getByTestId('email-job-send-me-test-btn');
      expect(button).not.toBeDisabled();
      fireEvent.click(button);

      await waitFor(() => expect(m.testSend).toHaveBeenCalledWith({ id: 'job1' }));
      expect(m.update).toHaveBeenCalled();
      expect(m.send).not.toHaveBeenCalled();
      expect(await screen.findByTestId('email-job-test-sent-notice')).toHaveTextContent('Test sent to me@example.com');
    });

    it('shows the server error when the test send is refused', async () => {
      m.job = { ...draftJob(), recipientFilter: {} };
      m.testSend.mockRejectedValue(badRequest('Job is currently being sent.'));
      renderDetail('job1');

      fireEvent.click(screen.getByTestId('email-job-send-me-test-btn'));

      expect(await screen.findByTestId('email-job-action-error')).toHaveTextContent('Job is currently being sent.');
      expect(screen.queryByTestId('email-job-test-sent-notice')).toBeNull();
    });
  });

  describe('audience and send confirmation', () => {
    const typedInput = () => screen.getByTestId('email-job-send-confirm-dialog-typed-input');
    const confirmButton = () => screen.getByTestId('email-job-send-confirm-dialog-confirm-btn');
    const previewOf = (count: number) =>
      m.preview.mockResolvedValue(
        previewResult({ totalCount: count, eligibleCount: count, excludedCount: 0, recipients: makeRecipients(count) })
      );

    beforeEach(() => {
      m.update.mockResolvedValue({});
      m.send.mockResolvedValue({});
      m.schedule.mockResolvedValue({});
      m.staffCount = { data: { eligibleCount: 4 }, isError: false };
      m.loggedInCount = { data: { eligibleCount: 812 }, isError: false };
    });

    it.each(['send', 'schedule'])('names the sender in the %s dialog when only the list has it', async kind => {
      m.templateDetail = 'error';
      m.templates.data[0].resolvedSender = { from: 'list@example.org', source: 'template' };
      renderDetail('job1');
      await screen.findByRole('button', { name: 'View All 30 Recipients' });

      if (kind === 'send') {
        fireEvent.click(screen.getByTestId('email-job-send-btn'));
      } else {
        fireEvent.click(screen.getByTestId('email-job-schedule-btn'));
        fireEvent.change(screen.getByLabelText('Send At'), { target: { value: '2099-01-01T10:00' } });
        fireEvent.click(screen.getAllByRole('button', { name: 'Schedule' })[1]);
      }

      expect(await screen.findByTestId('email-job-confirm-sender-from')).toHaveTextContent('list@example.org');
    });

    it('preselects no audience on a new campaign and says why Send is disabled', () => {
      m.job = undefined;
      renderDetail();

      expect(screen.getAllByRole('radio').filter(radio => (radio as HTMLInputElement).checked)).toHaveLength(0);
      expect(screen.getByTestId('email-job-send-btn')).toBeDisabled();
      expect(screen.getByTestId('email-job-send-hint')).toHaveTextContent('Pick an audience to send.');
      expect(m.preview).not.toHaveBeenCalled();
    });

    it('loads a stored campaign with no audience without picking one', () => {
      m.job = { ...draftJob(), recipientFilter: {} };
      renderDetail('job1');

      expect(screen.getByTestId('email-job-send-hint')).toHaveTextContent('Pick an audience to send.');
      expect(m.preview).not.toHaveBeenCalled();
    });

    it('shows the internal staff count in its slot, beside an unchanged label', () => {
      renderDetail('job1');
      expect(audienceCount('internal_staff').textContent).toBe('4 recipients');
      expect(audienceRadio('internal_staff')).toHaveAccessibleName('Internal staff, 4 recipients');
      expect(within(audienceCard('internal_staff')).getByText('Internal staff')).toBeInTheDocument();
    });

    it('says when the internal staff count is unavailable', () => {
      m.staffCount = { data: undefined, isError: true };
      renderDetail('job1');
      expect(audienceCount('internal_staff').textContent).toBe('Count unavailable');
      expect(within(audienceCount('internal_staff')).queryByRole('button')).toBeNull();
      expect(audienceRadio('internal_staff')).toHaveAccessibleName('Internal staff, Count unavailable');
      expect(within(audienceCard('internal_staff')).getByText('Internal staff')).toBeInTheDocument();
    });

    it('shows the active users count in its slot, beside an unchanged label', () => {
      renderDetail('job1');
      expect(audienceCount('logged_in_users').textContent).toBe('812 recipients');
      expect(audienceRadio('logged_in_users')).toHaveAccessibleName('Active users, 812 recipients');
      expect(within(audienceCard('logged_in_users')).getByText('Active users')).toBeInTheDocument();
    });

    it('says when the active users count is unavailable', () => {
      m.loggedInCount = { data: undefined, isError: true };
      renderDetail('job1');
      expect(audienceCount('logged_in_users').textContent).toBe('Count unavailable');
      expect(within(audienceCount('logged_in_users')).queryByRole('button')).toBeNull();
      expect(audienceRadio('logged_in_users')).toHaveAccessibleName('Active users, Count unavailable');
      expect(within(audienceCard('logged_in_users')).getByText('Active users')).toBeInTheDocument();
    });

    it('previews the active users segment when it is picked', async () => {
      renderDetail('job1');
      pickAudience('logged_in_users');

      await waitFor(() =>
        expect(m.preview).toHaveBeenLastCalledWith({
          recipientFilter: { segment: 'logged_in_users' },
          category: 'marketing',
        })
      );
    });

    it('keeps Send disabled, naming the tokens, while the preview has bonus tokens no bonus fills', async () => {
      const original = m.previewForUser.getMockImplementation();
      m.previewForUser.mockImplementation(() => ({
        data: {
          subject: 'S',
          preheader: '',
          html: '<p>{{bonusEndsAt}}</p>',
          text: '',
          unresolvedTokens: ['{{bonusEndsAt}}'],
        },
        isLoading: false,
        isError: false,
        refetch: vi.fn(),
      }));
      try {
        m.job = { ...draftJob(), recipientFilter: { segment: 'logged_in_users' } };
        previewOf(3);
        renderDetail('job1');
        await waitFor(() => expect(screen.getByTestId('email-job-send-hint')).toHaveTextContent('{{bonusEndsAt}}'));
        expect(screen.getByTestId('email-job-send-btn')).toBeDisabled();
      } finally {
        if (original) m.previewForUser.mockImplementation(original);
      }
    });

    it('asks for the typed recipient count before sending to active users from the threshold up', async () => {
      m.job = { ...draftJob(), recipientFilter: { segment: 'logged_in_users' } };
      previewOf(60);
      renderDetail('job1');
      await waitFor(() => expect(screen.getByTestId('email-job-send-btn')).not.toBeDisabled());

      fireEvent.click(screen.getByTestId('email-job-send-btn'));

      expect(await screen.findByTestId('email-job-send-confirm-dialog')).toHaveTextContent('60 recipients');
      expect(m.send).not.toHaveBeenCalled();
      fireEvent.change(typedInput(), { target: { value: '60' } });
      fireEvent.click(confirmButton());

      await waitFor(() =>
        expect(m.send).toHaveBeenCalledWith(
          expect.objectContaining({ recipientFilter: { segment: 'logged_in_users' }, confirmRecipientCount: 60 })
        )
      );
    });

    it('confirms a send to a few active users without a typed count', async () => {
      m.job = { ...draftJob(), recipientFilter: { segment: 'logged_in_users' } };
      previewOf(30);
      renderDetail('job1');
      await waitFor(() => expect(screen.getByTestId('email-job-send-btn')).not.toBeDisabled());

      fireEvent.click(screen.getByTestId('email-job-send-btn'));

      expect(await screen.findByTestId('email-job-send-confirm-dialog')).toHaveTextContent('30 recipients');
      expect(screen.queryByTestId('email-job-send-confirm-dialog-typed-input')).toBeNull();
      fireEvent.click(confirmButton());

      await waitFor(() => expect(m.send).toHaveBeenCalled());
    });

    it('previews the internal staff segment when it is picked', async () => {
      renderDetail('job1');
      pickAudience('internal_staff');

      await waitFor(() =>
        expect(m.preview).toHaveBeenLastCalledWith({
          recipientFilter: { segment: 'internal_staff' },
          category: 'marketing',
        })
      );
    });

    it('confirms a send to internal staff, with no typed count', async () => {
      m.job = { ...draftJob(), recipientFilter: { segment: 'internal_staff' } };
      m.preview.mockResolvedValue(previewResult({ internalOnly: true }));
      renderDetail('job1');
      await waitFor(() => expect(screen.getByTestId('email-job-send-btn')).not.toBeDisabled());

      fireEvent.click(screen.getByTestId('email-job-send-btn'));

      const dialog = await screen.findByTestId('email-job-send-confirm-dialog');
      expect(dialog).toHaveTextContent('emails 30 recipients, all on the team.');
      expect(screen.queryByTestId('email-job-send-confirm-dialog-typed-input')).toBeNull();
      expect(m.send).not.toHaveBeenCalled();
      fireEvent.click(confirmButton());

      await waitFor(() =>
        expect(m.send).toHaveBeenCalledWith(
          expect.objectContaining({ recipientFilter: { segment: 'internal_staff' }, confirmRecipientCount: undefined })
        )
      );
    });

    describe('audience cards', () => {
      const deferredPreviews = () => {
        const calls: { resolve: (value: PreviewResult) => void; reject: (error: Error) => void }[] = [];
        m.preview.mockImplementation(
          () => new Promise<PreviewResult>((resolve, reject) => void calls.push({ resolve, reject }))
        );
        return calls;
      };
      const settle = (run: () => void) =>
        act(async () => {
          run();
        });
      const skeleton = () => screen.queryByTestId('email-job-audience-count-skeleton');
      const sendButton = () => screen.getByTestId('email-job-send-btn');
      const emailsInput = () => screen.getByPlaceholderText(/john@example\.com/);

      it('selects through the radio alone, with no second handler on the card', () => {
        renderDetail('job1');
        fireEvent.click(audienceCard('both'));
        expect(audienceRadio('both')).not.toBeChecked();
        expect(audienceRadio('all_users')).toBeChecked();

        pickAudience('both');
        expect(audienceRadio('both')).toBeChecked();
        expect(audienceRadio('all_users')).not.toBeChecked();
      });

      it('keeps a border on the selected card so picking it does not change its height', () => {
        renderDetail('job1');
        const { borderWidth, borderStyle } = getComputedStyle(audienceCard('all_users'));
        expect({ borderWidth, borderStyle }).toEqual({ borderWidth: '1px', borderStyle: 'solid' });
      });

      it('takes Specific Emails while the picked template is still loading', async () => {
        m.job = undefined;
        m.templateDetail = 'loading';
        renderDetail();
        await pickTemplate(/Template one/);
        pickAudience('specific_emails');

        expect(audienceRadio('specific_emails')).toBeChecked();
        expect(emailsInput()).toBeInTheDocument();
        expect(audienceCount('specific_emails')).toHaveTextContent('0 recipients');
        expect(screen.getByTestId('email-job-send-hint')).toHaveTextContent('no eligible recipients');
      });

      it('shows no count before a template is picked', () => {
        m.job = undefined;
        renderDetail();
        pickAudience('all_users');
        expect(audienceCount('all_users')).toBeEmptyDOMElement();
      });

      it.each([
        [0, '0 recipients'],
        [1, '1 recipient'],
        [12480, '12,480 recipients'],
      ])('shows a count of %i on the selected card only and names the radio with it', async (count, text) => {
        m.preview.mockResolvedValue(previewResult({ eligibleCount: count, recipients: [] }));
        renderDetail('job1');

        await waitFor(() => expect(audienceCount('all_users').textContent).toBe(text));
        expect(audienceRadio('all_users')).toHaveAccessibleName(`All Users, ${text}`);
        expect(audienceRadio('all_users')).toHaveAccessibleDescription('All registered users with email addresses');
        expect(audienceCount('both')).toBeEmptyDOMElement();
        expect(audienceRadio('both')).toHaveAccessibleName('All users and waitlist');
      });

      it('keeps a segment count in the slot when the card is selected', async () => {
        renderDetail('job1');
        expect(audienceRadio('internal_staff')).toHaveAccessibleName('Internal staff, 4 recipients');

        previewOf(4);
        pickAudience('internal_staff');
        await waitFor(() => expect(audienceCount('internal_staff')).toHaveTextContent('4 recipients'));
        expect(audienceRadio('internal_staff')).toHaveAccessibleName('Internal staff, 4 recipients');
        expect(audienceCount('logged_in_users')).toHaveTextContent('812 recipients');
      });

      it('asks for a template instead of counting forever when none is picked', () => {
        m.job = undefined;
        renderDetail();
        pickAudience('all_users');
        expect(screen.getByTestId('email-job-send-hint')).toHaveTextContent('Pick a template from the list to send.');
      });

      it('asks for a template when the saved one is not in the list, but not while the list loads', () => {
        m.job = { ...draftJob(), templateId: 'gone' };
        m.templatesLoading = true;
        const { unmount } = renderDetail('job1');
        expect(screen.getByTestId('email-job-send-hint')).toHaveTextContent('Counting the audience.');
        unmount();

        m.templatesLoading = false;
        renderDetail('job1');
        expect(screen.getByTestId('email-job-send-hint')).toHaveTextContent('Pick a template from the list to send.');
      });

      it('does not ask for a template pick when the list failed to load', () => {
        m.templatesFailed = true;
        renderDetail('job1');
        expect(screen.getByTestId('email-job-send-hint')).toHaveTextContent(
          'Could not load the templates. Reload the page to send.'
        );
      });

      it.each([EmailJobStatus.SCHEDULED, EmailJobStatus.QUEUED, EmailJobStatus.PROCESSING])(
        'does not ask for a template pick while a %s campaign locks the picker',
        status => {
          m.job = { ...draftJob(), status, templateId: 'gone' };
          renderDetail('job1');
          expect(screen.getByTestId('email-job-template-select')).toBeDisabled();
          expect(screen.getByTestId('email-job-send-hint')).toHaveTextContent(
            "This campaign's template is not in the list, so its audience cannot be counted."
          );
        }
      );

      it("never shows or sends the previous audience's count while a new one loads", async () => {
        const calls = deferredPreviews();
        renderDetail('job1');
        await settle(() => calls[0].resolve(previewResult()));
        expect(audienceCount('all_users')).toHaveTextContent('30 recipients');
        expect(sendButton()).not.toBeDisabled();

        pickAudience('both');
        expect(skeleton()).toBeInTheDocument();
        expect(audienceCount('both')).not.toHaveTextContent('30');
        expect(screen.queryByText('Will send to 30 recipients')).toBeNull();
        expect(sendButton()).toBeDisabled();
        expect(screen.getByTestId('email-job-send-hint')).toHaveTextContent('Counting the audience.');
      });

      it("never estimates the reward from the previous audience's count", async () => {
        const calls = deferredPreviews();
        const rewardSection = () => screen.getByTestId('reward-section-stub');
        renderDetail('job1');
        await settle(() => calls[0].resolve(previewResult()));
        expect(rewardSection()).toHaveAttribute('data-recipient-estimate', '30');

        pickAudience('both');
        expect(rewardSection()).not.toHaveAttribute('data-recipient-estimate');
        await settle(() => calls[1].resolve(previewResult({ eligibleCount: 7 })));
        expect(rewardSection()).toHaveAttribute('data-recipient-estimate', '7');
      });

      it.each(['resolves', 'rejects'])('ignores an earlier audience that %s last', async outcome => {
        const calls = deferredPreviews();
        m.job = undefined;
        renderDetail();
        fireEvent.change(screen.getByPlaceholderText('Weekly Newsletter - Dec 2024'), { target: { value: 'News' } });
        await pickTemplate(/Template one/);
        pickAudience('all_users');
        pickAudience('both');
        expect(calls).toHaveLength(2);

        await settle(() => calls[1].resolve(previewResult({ eligibleCount: 7 })));
        await settle(() =>
          outcome === 'resolves' ? calls[0].resolve(previewResult()) : calls[0].reject(new Error('Too slow'))
        );

        expect(audienceCount('both')).toHaveTextContent('7 recipients');
        expect(sendButton()).not.toBeDisabled();
        fireEvent.click(sendButton());
        expect(await screen.findByTestId('email-job-send-confirm-dialog')).toHaveTextContent('emails 7 recipients');
      });

      it('says when the count failed and counts again on request', async () => {
        const calls = deferredPreviews();
        renderDetail('job1');
        await settle(() => calls[0].reject(new Error('Network Error')));
        expect(audienceCount('all_users')).toHaveTextContent('Count unavailable');
        expect(audienceRadio('all_users')).toHaveAccessibleName('All Users, Count unavailable');

        fireEvent.click(screen.getByTestId('email-job-audience-count-retry-btn'));
        expect(skeleton()).toBeInTheDocument();
        await settle(() => calls[1].resolve(previewResult()));
        expect(audienceCount('all_users')).toHaveTextContent('30 recipients');
      });

      it('keeps the count on a locked audience and disables its radios', async () => {
        m.job = { ...draftJob(), status: EmailJobStatus.SCHEDULED };
        renderDetail('job1');
        await waitFor(() => expect(audienceCount('all_users')).toHaveTextContent('30 recipients'));
        for (const radio of within(screen.getByTestId('email-job-audience-picker')).getAllByRole('radio')) {
          expect(radio).toBeDisabled();
        }
      });

      describe('with typed addresses', () => {
        const settleDebounce = () => act(() => vi.advanceTimersByTimeAsync(500));
        const type = (value: string) => fireEvent.change(emailsInput(), { target: { value } });

        beforeEach(() => {
          vi.useFakeTimers();
          m.job = { ...draftJob(), recipientFilter: { specificEmails: ['a@example.com'] } };
        });
        afterEach(() => {
          vi.useRealTimers();
        });

        it('drops the count as soon as the addresses change, before the next count is requested', async () => {
          previewOf(1);
          renderDetail('job1');
          await settleDebounce();
          expect(audienceCount('specific_emails')).toHaveTextContent('1 recipient');
          const requests = m.preview.mock.calls.length;

          type('a@example.com\nb@example.com');
          expect(m.preview).toHaveBeenCalledTimes(requests);
          expect(skeleton()).toBeInTheDocument();
          expect(sendButton()).toBeDisabled();

          previewOf(2);
          await settleDebounce();
          expect(audienceCount('specific_emails')).toHaveTextContent('2 recipients');
        });

        it('ignores a count that arrives after the addresses were cleared', async () => {
          const calls = deferredPreviews();
          renderDetail('job1');
          await settleDebounce();
          type('');
          await settleDebounce();
          await settle(() => calls.forEach(call => call.resolve(previewResult())));

          expect(audienceCount('specific_emails')).toHaveTextContent('0 recipients');
          expect(screen.queryByText('Eligible')).toBeNull();
        });
      });
    });

    describe('on a new, unsaved campaign', () => {
      const fillNewCampaign = async (segment: 'internal_staff' | 'logged_in_users') => {
        m.job = undefined;
        m.create.mockResolvedValue({ id: 'new-job' });
        const onBack = vi.fn();
        render(
          <CssVarsProvider theme={appTheme}>
            <EmailJobDetail onBack={onBack} />
          </CssVarsProvider>
        );
        fireEvent.change(screen.getByPlaceholderText('Weekly Newsletter - Dec 2024'), {
          target: { value: 'Newsletter' },
        });
        fireEvent.click(screen.getAllByRole('combobox').find(el => el.textContent?.includes('Select a template'))!);
        fireEvent.click(await screen.findByRole('option', { name: /Template one/ }));
        pickAudience(segment);
        await waitFor(() => expect(screen.getByTestId('email-job-send-btn')).not.toBeDisabled());
        expect(screen.getByTestId('email-job-send-btn')).toHaveTextContent('(Save & Send)');
        return { onBack };
      };

      it.each([
        ['internal_staff', true, 'all on the team'],
        ['logged_in_users', false, 'including people outside the team'],
      ] as const)('confirms Save & Send to %s before saving anything', async (segment, internalOnly, reach) => {
        m.preview.mockResolvedValue(previewResult({ internalOnly }));
        await fillNewCampaign(segment);

        fireEvent.click(screen.getByTestId('email-job-send-btn'));

        const dialog = await screen.findByTestId('email-job-send-confirm-dialog');
        expect(dialog).toHaveTextContent(`emails 30 recipients, ${reach}.`);
        expect(screen.getByTestId('email-job-confirm-sender-from')).toHaveTextContent('"News" <news@example.org>');
        expect(screen.getByTestId('email-job-confirm-sender-replyto')).toHaveTextContent('hello@example.net');
        expect(confirmButton()).toHaveTextContent('Send to 30 recipients');
        expect(m.create).not.toHaveBeenCalled();
        expect(m.send).not.toHaveBeenCalled();
      });

      it('creates and sends once when the confirm is double-clicked', async () => {
        m.preview.mockResolvedValue(previewResult({ internalOnly: true }));
        let finishSend: (value: unknown) => void = () => {};
        m.send.mockReturnValue(new Promise(resolve => (finishSend = resolve)));
        const { onBack } = await fillNewCampaign('internal_staff');

        fireEvent.click(screen.getByTestId('email-job-send-btn'));
        await screen.findByTestId('email-job-send-confirm-dialog');
        fireEvent.click(confirmButton());
        fireEvent.click(confirmButton());
        await waitFor(() => expect(m.send).toHaveBeenCalled());
        fireEvent.click(confirmButton());
        fireEvent.click(screen.getByTestId('email-job-send-btn'));
        finishSend({});

        await waitFor(() => expect(onBack).toHaveBeenCalled());
        expect(m.create).toHaveBeenCalledTimes(1);
        expect(m.create).toHaveBeenCalledWith(expect.objectContaining({ draftKey: expect.any(String) }));
        expect(m.send).toHaveBeenCalledTimes(1);
        expect(m.send).toHaveBeenCalledWith(expect.objectContaining({ id: 'new-job' }));
      });

      it('retries a failed send against the job it already created, with the same draft key', async () => {
        m.preview.mockResolvedValue(previewResult({ internalOnly: true }));
        m.send.mockRejectedValueOnce(badRequest('Queue unavailable')).mockResolvedValueOnce({});
        await fillNewCampaign('internal_staff');

        fireEvent.click(screen.getByTestId('email-job-send-btn'));
        await screen.findByTestId('email-job-send-confirm-dialog');
        fireEvent.click(confirmButton());
        expect(await screen.findByTestId('email-job-action-error')).toHaveTextContent('Queue unavailable');

        fireEvent.click(screen.getByTestId('email-job-send-btn'));
        await screen.findByTestId('email-job-send-confirm-dialog');
        fireEvent.click(confirmButton());

        await waitFor(() => expect(m.send).toHaveBeenCalledTimes(2));
        expect(m.create).toHaveBeenCalledTimes(1);
        expect(m.update).toHaveBeenCalledWith(expect.objectContaining({ id: 'new-job' }));
        expect(m.send).toHaveBeenLastCalledWith(expect.objectContaining({ id: 'new-job' }));
      });

      it('saves edits made after a failed send to the job it already created', async () => {
        m.preview.mockResolvedValue(previewResult({ internalOnly: true }));
        m.send.mockRejectedValueOnce(badRequest('Queue unavailable'));
        const { onBack } = await fillNewCampaign('internal_staff');

        fireEvent.click(screen.getByTestId('email-job-send-btn'));
        await screen.findByTestId('email-job-send-confirm-dialog');
        fireEvent.click(confirmButton());
        expect(await screen.findByTestId('email-job-action-error')).toHaveTextContent('Queue unavailable');

        fireEvent.change(screen.getByPlaceholderText('Weekly Newsletter - Dec 2024'), {
          target: { value: 'Renamed' },
        });
        fireEvent.click(screen.getByTestId('email-job-detail-save-btn'));

        await waitFor(() => expect(onBack).toHaveBeenCalled());
        expect(m.create).toHaveBeenCalledTimes(1);
        expect(m.update).toHaveBeenCalledWith(expect.objectContaining({ id: 'new-job', name: 'Renamed' }));
      });

      it('applies edits to the replayed job when a retried create follows one that failed', async () => {
        m.preview.mockResolvedValue(previewResult({ internalOnly: true }));
        await fillNewCampaign('internal_staff');
        m.create.mockRejectedValueOnce(badRequest('Network timeout'));

        fireEvent.click(screen.getByTestId('email-job-send-btn'));
        await screen.findByTestId('email-job-send-confirm-dialog');
        fireEvent.click(confirmButton());
        expect(await screen.findByTestId('email-job-action-error')).toHaveTextContent('Network timeout');

        fireEvent.change(screen.getByPlaceholderText('Weekly Newsletter - Dec 2024'), {
          target: { value: 'Renamed' },
        });
        fireEvent.click(screen.getByTestId('email-job-send-btn'));
        await screen.findByTestId('email-job-send-confirm-dialog');
        fireEvent.click(confirmButton());

        await waitFor(() => expect(m.send).toHaveBeenCalledTimes(1));
        expect(m.create).toHaveBeenCalledTimes(2);
        const [firstKey, secondKey] = m.create.mock.calls.map(([data]) => (data as { draftKey: string }).draftKey);
        expect(secondKey).toBe(firstKey);
        expect(m.update).toHaveBeenCalledWith(expect.objectContaining({ id: 'new-job', name: 'Renamed' }));
        expect(m.update.mock.invocationCallOrder[0]).toBeLessThan(m.send.mock.invocationCallOrder[0]);
      });
    });

    it.each([
      [1, '1 recipient', 'Send to 1 recipient'],
      [2, '2 recipients', 'Send to 2 recipients'],
      [49, '49 recipients', 'Send to 49 recipients'],
    ])('confirms a send to %i recipients with a plain button and no typed count', async (count, body, label) => {
      previewOf(count);
      renderDetail('job1');
      await waitFor(() => expect(screen.getByTestId('email-job-send-btn')).not.toBeDisabled());

      fireEvent.click(screen.getByTestId('email-job-send-btn'));

      const dialog = await screen.findByTestId('email-job-send-confirm-dialog');
      expect(dialog).toHaveTextContent(`emails ${body}, including`);
      expect(screen.queryByTestId('email-job-send-confirm-dialog-typed-input')).toBeNull();
      expect(screen.getByTestId('email-job-confirm-sender-from')).toHaveTextContent('"News" <news@example.org>');
      expect(confirmButton()).not.toBeDisabled();
      expect(confirmButton()).toHaveTextContent(label);
      expect(m.send).not.toHaveBeenCalled();

      fireEvent.click(confirmButton());
      await waitFor(() =>
        expect(m.send).toHaveBeenCalledWith(expect.objectContaining({ confirmRecipientCount: count }))
      );
    });

    it('requires the typed count at exactly 50 recipients', async () => {
      previewOf(50);
      renderDetail('job1');
      await waitFor(() => expect(screen.getByTestId('email-job-send-btn')).not.toBeDisabled());

      fireEvent.click(screen.getByTestId('email-job-send-btn'));

      await screen.findByTestId('email-job-send-confirm-dialog');
      expect(typedInput()).toBeInTheDocument();
      expect(confirmButton()).toBeDisabled();
      expect(confirmButton()).toHaveTextContent('Send to 50 recipients');
    });

    it('uses the singular in the schedule confirmation below the threshold', async () => {
      previewOf(1);
      renderDetail('job1');
      await waitFor(() => expect(screen.getByTestId('email-job-send-btn')).not.toBeDisabled());

      fireEvent.click(screen.getByRole('button', { name: 'Schedule' }));
      fireEvent.change(screen.getByLabelText('Send At'), { target: { value: '2099-01-01T10:00' } });
      fireEvent.click(screen.getAllByRole('button', { name: 'Schedule' })[1]);

      const dialog = await screen.findByTestId('email-job-send-confirm-dialog');
      expect(dialog).toHaveTextContent('schedules an email to 1 recipient, including');
      expect(screen.queryByTestId('email-job-send-confirm-dialog-typed-input')).toBeNull();
      expect(confirmButton()).toHaveTextContent('Schedule for 1 recipient');
      expect(confirmButton()).not.toBeDisabled();
    });

    it('asks for the typed recipient count before a send outside the staff domains', async () => {
      previewOf(50);
      renderDetail('job1');
      await waitFor(() => expect(screen.getByTestId('email-job-send-btn')).not.toBeDisabled());

      fireEvent.click(screen.getByTestId('email-job-send-btn'));

      expect(await screen.findByTestId('email-job-send-confirm-dialog')).toHaveTextContent('50 recipients');
      expect(m.send).not.toHaveBeenCalled();
      expect(screen.getByTestId('email-job-confirm-sender-from')).toHaveTextContent('"News" <news@example.org>');
      expect(screen.getByTestId('email-job-confirm-sender-replyto')).toHaveTextContent('hello@example.net');
      fireEvent.change(typedInput(), { target: { value: '49' } });
      expect(confirmButton()).toBeDisabled();

      fireEvent.change(typedInput(), { target: { value: '50' } });
      fireEvent.click(confirmButton());

      await waitFor(() => expect(m.send).toHaveBeenCalledWith(expect.objectContaining({ confirmRecipientCount: 50 })));
      await waitFor(() => expect(screen.queryByTestId('email-job-send-confirm-dialog')).toBeNull());
    });

    it('asks for the typed recipient count before scheduling outside the staff domains', async () => {
      previewOf(50);
      renderDetail('job1');
      await screen.findByRole('button', { name: 'View All 50 Recipients' });

      fireEvent.click(screen.getByRole('button', { name: 'Schedule' }));
      fireEvent.change(screen.getByLabelText('Send At'), { target: { value: '2099-01-01T10:00' } });
      fireEvent.click(screen.getAllByRole('button', { name: 'Schedule' })[1]);

      await screen.findByTestId('email-job-send-confirm-dialog');
      expect(m.schedule).not.toHaveBeenCalled();
      expect(screen.getByTestId('email-job-confirm-sender-from')).toHaveTextContent('"News" <news@example.org>');
      fireEvent.change(typedInput(), { target: { value: '50' } });
      fireEvent.click(confirmButton());

      await waitFor(() =>
        expect(m.schedule).toHaveBeenCalledWith(expect.objectContaining({ id: 'job1', confirmRecipientCount: 50 }))
      );
    });

    describe('with an unsaved template change', () => {
      const pickTemplateTwo = async () => {
        renderDetail('job1');
        await screen.findByRole('button', { name: 'View All 30 Recipients' });
        const templateSelect = screen.getAllByRole('combobox').find(el => el.textContent?.includes('Template one'));
        fireEvent.click(templateSelect!);
        fireEvent.click(await screen.findByRole('option', { name: /Template two/ }));
        await waitFor(() => expect(screen.getByTestId('email-job-sender-from')).toHaveTextContent('promo@example.com'));
        await screen.findByRole('button', { name: 'View All 30 Recipients' });
      };

      // Send and Schedule need a saved, previewed campaign, so a confirmation never shows an unsaved sender.
      it('holds Send and Schedule until the template change is saved', async () => {
        await pickTemplateTwo();

        expect(screen.getByTestId('email-job-send-btn')).toBeDisabled();
        expect(screen.getByTestId('email-job-schedule-btn')).toBeDisabled();
        expect(screen.getByTestId('email-job-send-hint')).toHaveTextContent(
          'Save the campaign, then check its preview to send.'
        );
        expect(screen.queryByTestId('email-job-send-confirm-dialog')).toBeNull();
      });
    });

    it('confirms a test send to the test addresses, with no typed count', async () => {
      m.job = { ...draftJob(), isTestMode: true, testEmailAddresses: ['tester@other.example'] };
      previewOf(60);
      renderDetail('job1');
      await waitFor(() => expect(screen.getByTestId('email-job-send-btn')).not.toBeDisabled());

      fireEvent.click(screen.getByTestId('email-job-send-btn'));

      expect(await screen.findByTestId('email-job-send-confirm-dialog')).toHaveTextContent(
        'This emails 1 test address.'
      );
      expect(screen.queryByTestId('email-job-send-confirm-dialog-typed-input')).toBeNull();
      expect(m.send).not.toHaveBeenCalled();
      fireEvent.click(confirmButton());

      await waitFor(() =>
        expect(m.send).toHaveBeenCalledWith(
          expect.objectContaining({ testMode: true, confirmRecipientCount: undefined })
        )
      );
    });
  });

  describe('compose steps', () => {
    const defaultPreview = m.previewForUser.getMockImplementation();
    afterEach(() => {
      if (defaultPreview) m.previewForUser.mockImplementation(defaultPreview);
    });

    beforeEach(() => {
      m.update.mockResolvedValue({});
      m.preview.mockResolvedValue(previewResult({ internalOnly: true }));
    });

    it('lays the form out as five numbered steps from template to send', () => {
      renderDetail('job1');

      const steps = ['template', 'content', 'preview', 'audience', 'send'];
      steps.forEach((id, i) =>
        expect(screen.getByTestId(`email-compose-step-${id}-number`)).toHaveTextContent(String(i + 1))
      );
      expect(screen.getByTestId('email-compose-step-send')).toContainElement(screen.getByTestId('email-job-send-btn'));
    });

    it('keeps Send and Schedule disabled until the saved campaign has a loaded preview', async () => {
      m.previewForUser.mockImplementation(
        () =>
          ({
            data: undefined,
            isLoading: true,
            isFetching: true,
            isError: false,
            refetch: vi.fn(),
          }) as never
      );
      renderDetail('job1');
      await screen.findByRole('button', { name: 'View All 30 Recipients' });

      expect(screen.getByTestId('email-job-send-btn')).toBeDisabled();
      expect(screen.getByTestId('email-job-schedule-btn')).toBeDisabled();
      expect(screen.getByTestId('email-job-send-hint')).toHaveTextContent('Waiting for the preview');
      expect(screen.getByTestId('email-compose-open-preview-btn')).toBeDisabled();
      expectPreviewStatus('loading');
    });

    it('does not show a new campaign as previewed', () => {
      renderDetail();

      expectPreviewStatus('unsaved');
      // One shared grid cell keeps the tallest status's height, so a status change cannot move the audience cards.
      const lines = Array.from(screen.getByTestId('email-compose-preview-status').children);
      expect(lines.map(line => getComputedStyle(line).getPropertyValue('grid-area'))).toEqual(Array(3).fill('1/1'));
      expect(screen.getByTestId('email-compose-step-preview')).not.toHaveTextContent('Checked');
      expect(screen.getByTestId('email-compose-open-preview-btn')).toBeDisabled();
    });

    it('enables Send once the preview loads and disables it again on an unsaved edit', async () => {
      renderDetail('job1');
      await waitFor(() => expect(screen.getByTestId('email-job-send-btn')).not.toBeDisabled());
      expect(screen.getByTestId('email-compose-open-preview-btn')).not.toBeDisabled();
      expectPreviewStatus('checked');
      expect(screen.queryByTestId('email-job-unsaved-chip')).toBeNull();

      fireEvent.change(screen.getByDisplayValue('Draft job'), { target: { value: 'Renamed' } });
      expectPreviewStatus('unsaved');
      expect(screen.getByTestId('email-job-unsaved-chip')).toBeVisible();

      expect(screen.getByTestId('email-job-send-btn')).toBeDisabled();
      expect(screen.getByTestId('email-job-send-hint')).toHaveTextContent(
        'Save the campaign, then check its preview to send.'
      );
    });

    it('says why Send is disabled when the audience count fails to load', async () => {
      m.preview.mockRejectedValue(new Error('No internal staff domains configured'));
      renderDetail('job1');
      await waitFor(() => expect(m.preview).toHaveBeenCalled());

      expect(screen.getByTestId('email-job-send-btn')).toBeDisabled();
      await waitFor(() =>
        expect(screen.getByTestId('email-job-send-hint')).toHaveTextContent(
          'Could not count this audience: No internal staff domains configured'
        )
      );
    });

    it('fills the admin address into the test addresses once', () => {
      m.job = { ...draftJob(), isTestMode: true, testEmailAddresses: ['tester@other.example'] };
      renderDetail('job1');

      fireEvent.click(screen.getByTestId('email-job-use-my-address-btn'));
      fireEvent.click(screen.getByTestId('email-job-use-my-address-btn'));

      expect(screen.getByDisplayValue(/tester@other\.example/)).toHaveValue('tester@other.example\nadmin@example.com');
    });
  });

  it('stacks the form and preview columns on a narrow page and splits them 50/50 on a wide one', () => {
    renderDetail('job1');

    const columns = screen.getByTestId('email-job-detail-columns');
    const form = screen.getByTestId('email-job-detail-form-column');
    const preview = screen.getByTestId('email-job-detail-preview-column');
    expect(getComputedStyle(columns).flexDirection).toBe('column');
    expect(getComputedStyle(form)).toMatchObject({ width: '100%', minWidth: '0px' });
    expect(getComputedStyle(preview)).toMatchObject({ width: '100%', minWidth: '0px' });

    expect(declaredUnder(columns, 'split(min-width:40rem)')['flex-direction']).toBe('row');
    expect(declaredUnder(form, 'split(min-width:40rem)').width).toBe('50%');
    expect(declaredUnder(preview, 'split(min-width:40rem)').width).toBe('50%');
    // The page is that container only from 900px (56.25rem) up, so a narrower window stacks whatever its page width.
    const page = screen.getByTestId('email-job-detail');
    expect(getComputedStyle(page).getPropertyValue('container-name')).toBe('none');
    expect(declaredUnder(page, '(min-width:56.25rem)')['container-name']).toBe('split');
  });

  it('fills the width with the recipient select on phones and floors it at 250px from sm up', () => {
    renderDetail('job1');

    expect(declared('email-job-preview-recipient-select', '0px')['min-width']).toBe('100%');
    expect(declared('email-job-preview-recipient-select', '600px')['min-width']).toBe('250px');
  });

  it('swaps the form column divider from the bottom edge to the right edge on a wide page', () => {
    renderDetail('job1');

    const form = screen.getByTestId('email-job-detail-form-column');
    expect(getComputedStyle(form).borderBottom).toMatch(/^1px solid/);
    expect(declaredUnder(form, 'split(min-width:40rem)')).toMatchObject({
      'border-bottom-style': 'none',
      'border-right-style': 'solid',
    });
  });

  it('shows the whole campaign name in the header, following the name field', () => {
    renderDetail('job1');

    const title = within(screen.getByTestId('email-job-detail-title')).getByRole('heading');
    expect(title).toHaveTextContent(/^Draft job$/);
    expect(getComputedStyle(title).whiteSpace).not.toBe('nowrap');
    expect(getComputedStyle(title).textOverflow).not.toBe('ellipsis');

    // Following the field, not the saved job, keeps the title from changing length when a save returns.
    fireEvent.change(screen.getByDisplayValue('Draft job'), { target: { value: 'Renamed' } });
    expect(title).toHaveTextContent(/^Renamed$/);
    fireEvent.change(screen.getByDisplayValue('Renamed'), { target: { value: '  ' } });
    expect(title).toHaveTextContent(/^Edit Campaign$/);
  });

  it('keeps the header height the same whatever chips and Save label it shows', () => {
    m.job = { ...draftJob(EmailJobOverallStatus.COMPLETE), isTestMode: true };
    renderDetail('job1');

    const title = screen.getByTestId('email-job-detail-title');
    const chips = within(title).getByText('TEST').closest('.MuiChip-root')?.parentElement as HTMLElement;
    expect(chips).not.toContainElement(within(title).getByRole('heading'));
    expect(getComputedStyle(chips).height).toBe('1.5rem');
    expect(declaredUnder(chips, '(max-width:16rem)').height).toBe('3rem');
    expect(getComputedStyle(title).flexBasis).toBe('100%');

    fireEvent.click(screen.getByTestId('reward-section-raise-stub'));
    const save = screen.getByTestId('email-job-detail-save-btn');
    expect(save).toHaveTextContent('Save (max spend 12,345,678 credits)');
    // The long label wraps inside its button, into room the row already keeps.
    expect(getComputedStyle(save).whiteSpace).not.toBe('nowrap');
    expect(getComputedStyle(save).lineHeight).toBe('1.25');
    const actions = screen.getByTestId('email-job-detail-actions');
    expect(getComputedStyle(actions)).toMatchObject({ flexBasis: '100%', minHeight: '3rem' });
    expect(declaredUnder(actions, '(max-width:16rem)')).toMatchObject({
      'flex-direction': 'column',
      'min-height': '6.75rem',
    });
  });

  it('puts the header on one row by its own width in rem, not by the window width', () => {
    renderDetail('job1');

    expect(getComputedStyle(screen.getByTestId('email-job-detail')).containerType).toBe('inline-size');
    const actions = screen.getByTestId('email-job-detail-actions');
    expect(declaredUnder(actions, '(min-width:40rem)')['flex-basis']).toBe('auto');
    expect(declaredUnder(screen.getByTestId('email-job-detail-title'), '(min-width:40rem)').order).toBe('1');
    for (const width of ['600px', '900px', '1200px']) {
      expect(declared('email-job-detail-actions', width)).toEqual({});
      expect(declared('email-job-detail-title', width)).toEqual({});
    }
  });

  it('explains the audience lock above the cards, with the same text before and during the lock', () => {
    const { unmount } = renderDetail('job1');
    const picker = screen.getByTestId('email-job-audience-picker');
    expect(screen.getByTestId('email-job-audience-lock-hint')).toBeVisible();
    const openText = screen.getByTestId('email-job-audience-lock-hint').textContent;
    expect(picker).not.toHaveAttribute('aria-describedby');
    unmount();

    m.job = { ...draftJob(EmailJobOverallStatus.DRAFT), status: EmailJobStatus.SCHEDULED };
    renderDetail('job1');

    const hint = screen.getByTestId('email-job-audience-lock-hint');
    expect(hint.textContent).toBe(openText);
    expect(hint.className).toContain('MuiAlert-variantSoft');
    const locked = screen.getByTestId('email-job-audience-picker');
    expect(hint.compareDocumentPosition(locked) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(locked).toHaveAccessibleDescription(/locked while the campaign is scheduled, queued or sending/);
  });

  describe('with the global radio styles loaded', () => {
    let globals: HTMLStyleElement;

    beforeEach(() => {
      globals = document.createElement('style');
      globals.textContent = readFileSync(path.resolve(__dirname, '../../../globals.css'), 'utf8');
      document.head.appendChild(globals);
    });
    afterEach(() => globals.remove());

    // jsdom ignores specificity, so rank the matching rules here: !important, then specificity. A tie goes to
    // globals.css, since the order of the two sheets is not guaranteed.
    const cascaded = (element: Element, property: string) => {
      let winner = { rank: -1, value: '' };
      for (const sheet of Array.from(document.styleSheets)) {
        for (const rule of Array.from(sheet.cssRules)) {
          if (!(rule instanceof CSSStyleRule) || !rule.style.getPropertyValue(property)) continue;
          for (const selector of rule.selectorText.split(/,(?![^(]*\))/)) {
            if (!element.matches(selector)) continue;
            const important = rule.style.getPropertyPriority(property) === 'important';
            const specificity = (selector.match(/\.[\w-]+|\[[^\]]+\]|:[\w-]+/g) ?? []).length;
            const rank = (important ? 1000 : 0) + specificity * 2 + (sheet === globals.sheet ? 1 : 0);
            if (rank >= winner.rank) winner = { rank, value: rule.style.getPropertyValue(property) };
          }
        }
      }
      return winner.value;
    };

    it('squares the overlay radio over the global round one', () => {
      renderDetail('job1');

      expect(globals.sheet?.cssRules.length).toBeGreaterThan(0);
      expect(cascaded(audienceRadio('both'), 'border-radius')).toMatch(/^0(px)?$/);
      expect(cascaded(audienceRadio('both'), 'cursor')).toBe('pointer');
    });

    it('drops the global pointer cursor on a locked card', () => {
      m.job = { ...draftJob(EmailJobOverallStatus.DRAFT), status: EmailJobStatus.SCHEDULED };
      renderDetail('job1');

      expect(cascaded(audienceRadio('both'), 'cursor')).toBe('default');
    });
  });

  it('rings the whole card on keyboard focus', () => {
    renderDetail('job1');

    const action = audienceRadio('both').parentElement as HTMLElement;
    expect(getComputedStyle(action).outlineStyle).not.toBe('solid');
    action.classList.add('Mui-focusVisible');
    expect(getComputedStyle(action).outline).toContain('2px solid');
  });

  describe('copy link', () => {
    const originalUrl = window.location.href;
    const originalClipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
    const setClipboard = (value: unknown) =>
      Object.defineProperty(navigator, 'clipboard', { configurable: true, value });
    const copyButton = () => screen.getByTestId('email-job-detail-copy-link-btn');

    afterEach(() => {
      if (originalClipboard) Object.defineProperty(navigator, 'clipboard', originalClipboard);
      else Reflect.deleteProperty(navigator, 'clipboard');
      window.history.replaceState(null, '', originalUrl);
    });

    it('sits just before Save on a saved campaign', () => {
      renderDetail('job1');

      expect(copyButton()).toHaveAccessibleName('Copy campaign link');
      expect(copyButton()).toHaveTextContent(/^Copy link$/);
      expect(Array.from(screen.getByTestId('email-job-detail-actions').children)).toEqual([
        copyButton(),
        screen.getByTestId('email-job-detail-save-btn'),
      ]);
    });

    it('explains the link in a tooltip on hover', async () => {
      renderDetail('job1');

      fireEvent.mouseOver(copyButton());

      expect(await screen.findByRole('tooltip')).toHaveTextContent(/^Copy a link to this campaign \(admins only\)$/);
    });

    it('is absent in create mode', () => {
      m.job = undefined;
      renderDetail();

      expect(screen.getByTestId('email-job-detail-save-btn')).toBeInTheDocument();
      expect(screen.queryByTestId('email-job-detail-copy-link-btn')).toBeNull();
    });

    it('stays while a campaign is sending and Save is hidden', () => {
      m.job = draftJob(EmailJobOverallStatus.SENDING);
      renderDetail('job1');

      expect(screen.queryByTestId('email-job-detail-save-btn')).toBeNull();
      expect(copyButton()).toBeEnabled();
    });

    it('copies the saved campaign link with unsaved edits', async () => {
      const writeText = vi.fn().mockResolvedValue(undefined);
      setClipboard({ writeText });
      // A path and query, so building from location.href instead of the origin fails here.
      window.history.replaceState(null, '', '/admin?tab=email-marketing');
      renderDetail('job1');
      fireEvent.change(screen.getByDisplayValue('Draft job'), { target: { value: 'Renamed' } });

      expect(copyButton()).toBeEnabled();
      fireEvent.click(copyButton());

      await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Campaign link copied'));
      expect(writeText).toHaveBeenCalledWith(`${window.location.origin}/admin?tab=email-marketing&emailCampaign=job1`);
      expect(toast.error).not.toHaveBeenCalled();
    });

    it.each([
      ['a rejected write', { writeText: () => Promise.reject(new Error('denied')) }],
      ['no clipboard', undefined],
    ])('shows the error toast on %s', async (_, clipboard) => {
      setClipboard(clipboard);
      renderDetail('job1');

      fireEvent.click(copyButton());

      await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Could not copy the link'));
      expect(toast.success).not.toHaveBeenCalled();
    });

    it('shows only the icon when the header is narrow', () => {
      renderDetail('job1');

      const label = screen.getByTestId('email-job-detail-copy-link-label');
      expect(getComputedStyle(label).display).toBe('none');
      expect(declaredUnder(label, '(min-width:40rem)').display).toBe('inline');
    });
  });

  it('lets the preview header wrap so the recipient select cannot force a sideways scroll', () => {
    renderDetail('job1');

    expect(getComputedStyle(screen.getByTestId('email-job-preview-header')).flexWrap).toBe('wrap');
  });
});
