import { fireEvent, render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { defaultStudioTimeline, type StudioRenderJob, type StudioTimeline } from '@bike4mind/common';
import { getThemeConfig } from '@client/app/utils/themes';

const h = vi.hoisted(() => ({
  jobs: [] as unknown[],
  mutate: vi.fn(),
  refetch: vi.fn(),
  mutation: { isPending: false, isError: false, error: null as unknown },
  getFile: vi.fn(),
}));

vi.mock('@client/app/hooks/data/studioRenders', () => ({
  isRenderInFlight: (job: { state: string }) => ['pending', 'running', 'storing'].includes(job.state),
  renderErrorMessage: () => 'Not enough credits for this export.',
  useStudioRenders: () => ({ data: h.jobs, isPending: false, isFetching: false, refetch: h.refetch }),
  useCreateStudioRenders: () => ({ mutate: h.mutate, ...h.mutation }),
}));
vi.mock('@client/app/hooks/data/settings', () => ({ useGetSettingsValue: () => undefined }));
vi.mock('@client/app/utils/filesAPICalls', () => ({
  getFabFileByIdFromServer: h.getFile,
}));

import { ExportPanel } from './ExportPanel';

const appTheme = extendTheme({ ...getThemeConfig() });

const withClip = (): StudioTimeline => {
  const timeline = defaultStudioTimeline('ad_campaign');
  return {
    ...timeline,
    tracks: [
      {
        id: 't1',
        kind: 'video',
        enabled: true,
        clips: [{ id: 'c1', fileId: 'a'.repeat(24), startMs: 0, durationMs: 1000 }],
      },
    ],
  } as unknown as StudioTimeline;
};

const job = (overrides: Partial<StudioRenderJob>): StudioRenderJob => ({
  id: 'j1',
  groupId: 'g1',
  compositionId: 'comp',
  state: 'pending',
  progress: null,
  output: { id: 'out-16x9', aspectRatio: '16:9', width: 1920, height: 1080 },
  heldCredits: 10,
  settledCredits: null,
  error: null,
  file: null,
  createdAt: '2026-11-17T00:00:00.000Z',
  ...overrides,
});

const renderPanel = (props: { timeline?: StudioTimeline; canExport?: boolean } = {}) => {
  const timeline = props.timeline ?? withClip();
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <CssVarsProvider theme={appTheme}>
        <ExportPanel compositionId="comp" timeline={timeline} canExport={props.canExport ?? true} />
      </CssVarsProvider>
    </QueryClientProvider>
  );
  return timeline;
};

const submit = () => screen.getByTestId('production-export-submit-btn');

beforeEach(() => {
  h.jobs = [];
  h.mutate.mockReset();
  h.refetch.mockReset();
  h.mutation = { isPending: false, isError: false, error: null };
  h.getFile.mockReset();
  h.getFile.mockResolvedValue({ fileName: 'out.mp4', presignedUrl: 'https://files.test/out.mp4' });
});

describe('ExportPanel', () => {
  it('shows the form and the exports list side by side, every header size preselected', () => {
    const timeline = renderPanel();
    expect(screen.getByTestId('production-export-form')).toBeInTheDocument();
    expect(screen.getByTestId('production-export-recent')).toBeInTheDocument();
    for (const output of timeline.outputs) {
      expect(screen.getByTestId(`production-export-size-chip-${output.id}`)).toHaveAttribute('aria-pressed', 'true');
    }
    expect(submit()).toHaveTextContent(`Export ${timeline.outputs.length}`);
    expect(screen.getByTestId('production-export-billing-note')).toHaveTextContent('billed per second');
    expect(screen.getByTestId('production-export-recent-empty')).toBeInTheDocument();
  });

  it('disables Export until the production is saved', () => {
    renderPanel({ canExport: false });
    expect(submit()).toBeDisabled();
    expect(screen.getByTestId('production-export-disabled-reason')).toHaveTextContent('Wait for the production');
  });

  it('disables Export while the timeline has no clips', () => {
    renderPanel({ timeline: defaultStudioTimeline('blank') });
    expect(submit()).toBeDisabled();
  });

  it('disables Export while every track with clips is disabled', () => {
    const timeline = withClip();
    renderPanel({ timeline: { ...timeline, tracks: timeline.tracks.map(track => ({ ...track, enabled: false })) } });
    expect(submit()).toBeDisabled();
  });

  it('submits only the sizes left selected', () => {
    const timeline = renderPanel();
    const [first, ...rest] = timeline.outputs;
    fireEvent.click(screen.getByTestId(`production-export-size-chip-${first.id}`));
    expect(screen.getByTestId(`production-export-size-chip-${first.id}`)).toHaveAttribute('aria-pressed', 'false');
    fireEvent.click(submit());
    expect(h.mutate).toHaveBeenCalledWith(rest.map(output => output.id));
  });

  it('disables Export when no size is selected', () => {
    const timeline = renderPanel();
    for (const output of timeline.outputs)
      fireEvent.click(screen.getByTestId(`production-export-size-chip-${output.id}`));
    expect(submit()).toBeDisabled();
  });

  it('shows progress for a running job', () => {
    h.jobs = [job({ state: 'running', progress: 0.4 })];
    renderPanel();
    expect(screen.getByTestId('production-export-job-row-j1')).toBeInTheDocument();
    expect(screen.getByTestId('production-export-job-progress-j1')).toBeInTheDocument();
  });

  it('refreshes the exports list from its icon button', () => {
    h.jobs = [job({ state: 'succeeded' })];
    renderPanel();
    fireEvent.click(screen.getByTestId('production-export-refresh-btn'));
    expect(h.refetch).toHaveBeenCalledTimes(1);
  });

  it('folds earlier export batches behind a counted toggle', () => {
    h.jobs = [
      job({ id: 'j1', groupId: 'g1', state: 'succeeded' }),
      job({ id: 'j2', groupId: 'g2', state: 'succeeded' }),
      job({ id: 'j3', groupId: 'g3', state: 'succeeded' }),
    ];
    renderPanel();
    expect(screen.getByTestId('production-export-job-row-j1')).toBeInTheDocument();
    expect(screen.queryByTestId('production-export-job-row-j2')).toBeNull();
    const earlier = screen.getByTestId('production-export-earlier-btn');
    expect(earlier).toHaveTextContent('Earlier exports (2)');
    fireEvent.click(earlier);
    expect(screen.getByTestId('production-export-job-row-j3')).toBeInTheDocument();
  });

  it('links the download of a succeeded job', async () => {
    h.jobs = [job({ state: 'succeeded', file: { fileId: 'b'.repeat(24), bytes: 10, durationSeconds: 1 } })];
    renderPanel();
    const link = await screen.findByTestId('production-export-download-link-j1');
    expect(link).toHaveAttribute('href', 'https://files.test/out.mp4');
  });

  it('keeps fetching the file until it serves a download URL', async () => {
    h.getFile.mockResolvedValueOnce({ fileName: 'out.mp4', presignedUrl: null, fileUrl: null });
    h.jobs = [job({ state: 'succeeded', file: { fileId: 'b'.repeat(24), bytes: 10, durationSeconds: 1 } })];
    renderPanel();
    const link = await screen.findByTestId('production-export-download-link-j1', {}, { timeout: 5000 });
    expect(link).toHaveAttribute('href', 'https://files.test/out.mp4');
    expect(h.getFile).toHaveBeenCalledTimes(2);
  });

  it('shows the server error message once, without appending a second refund note', () => {
    const message = 'The export failed. Your credits were refunded.';
    h.jobs = [job({ state: 'failed', error: { code: 'provider_error', message } })];
    renderPanel();
    expect(screen.getByTestId('production-export-job-error-j1')).toHaveTextContent(new RegExp(`^${message}$`));
  });

  it('falls back to a refund note when a failed job carries no message', () => {
    h.jobs = [job({ state: 'failed', error: null })];
    renderPanel();
    expect(screen.getByTestId('production-export-job-error-j1')).toHaveTextContent('refunded');
  });

  it('shows the refusal message when the export is refused', () => {
    h.mutation = { isPending: false, isError: true, error: new Error('refused') };
    renderPanel();
    expect(screen.getByTestId('production-export-error')).toHaveTextContent('Not enough credits for this export.');
  });
});
