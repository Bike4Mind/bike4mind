import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { useQuery } from '@tanstack/react-query';
import {
  Alert,
  Box,
  Button,
  Chip,
  CircularProgress,
  IconButton,
  LinearProgress,
  Link,
  Stack,
  Tooltip,
  Typography,
} from '@mui/joy';
import ExpandMoreRoundedIcon from '@mui/icons-material/ExpandMoreRounded';
import RefreshRoundedIcon from '@mui/icons-material/RefreshRounded';
import {
  DEFAULT_STUDIO_RENDER_PRICING,
  StudioRenderPricingSchema,
  estimateStudioRenderUsd,
  usdToCredits,
  type StudioRenderJob,
  type StudioTimeline,
} from '@bike4mind/common';
import { fabFileKeys } from '@client/app/hooks/data/fabFileKeys';
import { useGetSettingsValue } from '@client/app/hooks/data/settings';
import {
  isRenderInFlight,
  renderErrorMessage,
  useCreateStudioRenders,
  useStudioRenders,
} from '@client/app/hooks/data/studioRenders';
import { getFabFileByIdFromServer } from '@client/app/utils/filesAPICalls';
import { StudioPanel, StudioSectionLabel } from '../design/StudioPanel';
import { AspectGlyph, SizeChip, aspectText, aspectTooltip } from './outputAspects';

type ExportPanelProps = {
  compositionId: string;
  timeline: StudioTimeline;
  /** True once the editor's autosave has stored exactly what is on screen; the server renders the stored timeline. */
  canExport: boolean;
};

const STATE_LABEL: Record<StudioRenderJob['state'], string> = {
  pending: 'Queued',
  running: 'Rendering',
  storing: 'Saving',
  succeeded: 'Ready',
  failed: 'Failed',
  blocked: 'Blocked',
  cancelled: 'Cancelled',
};

const STATE_COLOR: Record<StudioRenderJob['state'], 'neutral' | 'primary' | 'success' | 'danger' | 'warning'> = {
  pending: 'neutral',
  running: 'primary',
  storing: 'primary',
  succeeded: 'success',
  failed: 'danger',
  blocked: 'warning',
  cancelled: 'neutral',
};

const hasClips = (timeline: StudioTimeline): boolean =>
  timeline.tracks.some(track => track.enabled && track.clips.length > 0);

export const useRenderPricing = () => {
  const setting = useGetSettingsValue('StudioRenderPricing');
  return useMemo(() => {
    const parsed = StudioRenderPricingSchema.safeParse(setting);
    return parsed.success ? parsed.data : DEFAULT_STUDIO_RENDER_PRICING;
  }, [setting]);
};

const groupByGroupId = (jobs: StudioRenderJob[]): StudioRenderJob[][] => {
  const groups = new Map<string, StudioRenderJob[]>();
  for (const job of jobs) groups.set(job.groupId, [...(groups.get(job.groupId) ?? []), job]);
  return [...groups.values()];
};

const exportedAt = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });

const DOWNLOAD_URL_RETRY_MS = 3000;

type DownloadableFile = { presignedUrl?: string | null; fileUrl?: string | null };

const downloadUrlOf = (file: DownloadableFile | undefined) => file?.presignedUrl ?? file?.fileUrl;

const DownloadLink = ({ job }: { job: StudioRenderJob }) => {
  const fileId = job.file?.fileId ?? null;
  const { data: file } = useQuery({
    queryKey: fabFileKeys.doc(fileId ?? ''),
    queryFn: () => getFabFileByIdFromServer(fileId ?? ''),
    enabled: fileId !== null,
    // The job can turn succeeded a moment before its file serves a URL; keep asking until it does.
    refetchInterval: query => (downloadUrlOf(query.state.data) ? false : DOWNLOAD_URL_RETRY_MS),
  });
  const url = downloadUrlOf(file);
  if (!url) return null;
  return (
    <Link
      href={url}
      download={file?.fileName}
      target="_blank"
      rel="noopener noreferrer"
      level="body-sm"
      data-testid={`production-export-download-link-${job.id}`}
    >
      Download
    </Link>
  );
};

const JobRow = ({ job }: { job: StudioRenderJob }) => (
  <Stack spacing={0.5} data-testid={`production-export-job-row-${job.id}`}>
    <Stack direction="row" spacing={1} alignItems="center" sx={{ minHeight: 32 }}>
      <Tooltip title={`${aspectTooltip(job.output.aspectRatio)} (${job.output.width}x${job.output.height})`} size="sm">
        <Typography
          level="body-sm"
          startDecorator={<AspectGlyph ratio={job.output.aspectRatio} />}
          sx={{ flex: 1, minWidth: 0, fontVariantNumeric: 'tabular-nums' }}
        >
          {job.output.aspectRatio}
        </Typography>
      </Tooltip>
      <Chip
        size="sm"
        variant="soft"
        color={STATE_COLOR[job.state]}
        data-testid={`production-export-job-state-${job.id}`}
      >
        {STATE_LABEL[job.state]}
      </Chip>
      {job.state === 'succeeded' && <DownloadLink job={job} />}
    </Stack>
    {job.state === 'running' && (
      <LinearProgress
        determinate={job.progress !== null}
        value={(job.progress ?? 0) * 100}
        data-testid={`production-export-job-progress-${job.id}`}
      />
    )}
    {(job.state === 'failed' || job.state === 'blocked') && (
      <Typography level="body-xs" color="danger" data-testid={`production-export-job-error-${job.id}`}>
        {/* The server's public message already states the refund (studioRenderJobResponse.ts). */}
        {job.error?.message ?? 'The render did not finish. Held credits are refunded.'}
      </Typography>
    )}
  </Stack>
);

const Batch = ({ jobs }: { jobs: StudioRenderJob[] }) => (
  <Stack spacing={0.5} data-testid={`production-export-group-${jobs[0].groupId}`}>
    <Typography level="body-xs" textColor="text.tertiary">
      {exportedAt.format(new Date(jobs[0].createdAt))}
    </Typography>
    {jobs.map(job => (
      <JobRow key={job.id} job={job} />
    ))}
  </Stack>
);

const Card = ({
  label,
  action,
  testId,
  children,
}: {
  label: string;
  action?: ReactNode;
  testId: string;
  children: ReactNode;
}) => (
  <StudioPanel testId={testId} aria-label={label}>
    <Stack direction="row" alignItems="center" spacing={1} sx={{ minHeight: 28 }}>
      <Box sx={{ flex: 1 }}>
        <StudioSectionLabel>{label}</StudioSectionLabel>
      </Box>
      {action}
    </Stack>
    {children}
  </StudioPanel>
);

const ExportsList = ({ compositionId }: { compositionId: string }) => {
  const renders = useStudioRenders(compositionId);
  const [showEarlier, setShowEarlier] = useState(false);
  const batches = groupByGroupId(renders.data ?? []);
  const [latest, ...earlier] = batches;
  const polling = batches.some(batch => batch.some(isRenderInFlight));
  return (
    <Card
      label="Exports"
      testId="production-export-recent"
      action={
        polling ? (
          <CircularProgress size="sm" sx={{ '--CircularProgress-size': '16px' }} aria-label="Checking exports" />
        ) : (
          <Tooltip title="Check exports again" size="sm">
            <IconButton
              size="sm"
              variant="plain"
              color="neutral"
              aria-label="Check exports again"
              loading={renders.isFetching}
              onClick={() => void renders.refetch()}
              data-testid="production-export-refresh-btn"
            >
              <RefreshRoundedIcon fontSize="small" />
            </IconButton>
          </Tooltip>
        )
      }
    >
      {renders.isPending ? (
        <CircularProgress size="sm" />
      ) : !latest ? (
        <Typography level="body-sm" textColor="text.tertiary" data-testid="production-export-recent-empty">
          No exports yet.
        </Typography>
      ) : (
        <Stack spacing={1}>
          <Batch jobs={latest} />
          {earlier.length > 0 && (
            <Button
              size="sm"
              variant="plain"
              color="neutral"
              aria-expanded={showEarlier}
              endDecorator={
                <ExpandMoreRoundedIcon
                  fontSize="small"
                  sx={{ transform: showEarlier ? 'rotate(180deg)' : undefined, transition: 'transform 120ms' }}
                />
              }
              onClick={() => setShowEarlier(open => !open)}
              sx={{ alignSelf: 'flex-start', px: 0.5 }}
              data-testid="production-export-earlier-btn"
            >
              Earlier exports ({earlier.length})
            </Button>
          )}
          {showEarlier && earlier.map(jobs => <Batch key={jobs[0].groupId} jobs={jobs} />)}
        </Stack>
      )}
    </Card>
  );
};

/** The Export stage: the export form and the list of exports side by side, stacking when narrow. */
export const ExportPanel = ({ compositionId, timeline, canExport }: ExportPanelProps) => {
  // Ids the user turned off; every size picked in the header starts selected, including one added later.
  const [deselected, setDeselected] = useState<ReadonlySet<string>>(new Set());
  // A size removed in the header comes back selected if it is added again.
  useEffect(() => {
    const ids = new Set(timeline.outputs.map(output => output.id));
    setDeselected(previous => {
      const next = new Set([...previous].filter(id => ids.has(id)));
      return next.size === previous.size ? previous : next;
    });
  }, [timeline.outputs]);
  const pricing = useRenderPricing();
  const create = useCreateStudioRenders(compositionId);

  const disabledReason = !hasClips(timeline)
    ? 'Add a clip to export.'
    : !canExport
      ? 'Wait for the production to save.'
      : null;
  const creditsFor = (aspectRatio: StudioTimeline['outputs'][number]['aspectRatio']) =>
    usdToCredits(estimateStudioRenderUsd(timeline, aspectRatio, pricing));
  const selected = timeline.outputs.filter(output => !deselected.has(output.id));
  const totalCredits = selected.reduce((sum, output) => sum + creditsFor(output.aspectRatio), 0);

  const toggle = (outputId: string) =>
    setDeselected(previous => {
      const next = new Set(previous);
      if (!next.delete(outputId)) next.add(outputId);
      return next;
    });

  const exportLabel =
    selected.length === 0 ? 'Pick at least one size' : `Export ${selected.length} (about ${totalCredits} credits)`;

  return (
    <Box
      sx={{
        display: 'grid',
        gap: 2,
        gridTemplateColumns: { xs: 'minmax(0, 1fr)', md: 'minmax(0, 1fr) minmax(0, 1fr)' },
        alignItems: 'start',
      }}
      data-testid="production-export"
    >
      <Card label="Export the cut" testId="production-export-form">
        <Stack direction="row" alignItems="center" spacing={1} useFlexGap flexWrap="wrap">
          <Stack direction="row" spacing={0.75} role="group" aria-label="Export sizes" useFlexGap flexWrap="wrap">
            {timeline.outputs.map(output => {
              const pixels = `(${output.width}x${output.height})`;
              return (
                <SizeChip
                  key={output.id}
                  ratio={output.aspectRatio}
                  selected={!deselected.has(output.id)}
                  label={`${aspectText(output.aspectRatio)} ${pixels}, about ${creditsFor(output.aspectRatio)} credits`}
                  tooltip={`${aspectTooltip(output.aspectRatio)} ${pixels} - about ${creditsFor(output.aspectRatio)} credits`}
                  onClick={() => toggle(output.id)}
                  testId={`production-export-size-chip-${output.id}`}
                />
              );
            })}
          </Stack>
          <Tooltip title={disabledReason ?? exportLabel} size="sm">
            <Box component="span" sx={{ display: 'inline-flex', ml: 'auto' }}>
              <Button
                size="sm"
                aria-label={disabledReason ?? exportLabel}
                loading={create.isPending}
                disabled={selected.length === 0 || disabledReason !== null}
                onClick={() => create.mutate(selected.map(output => output.id))}
                data-testid="production-export-submit-btn"
              >
                {selected.length > 0 ? `Export ${selected.length}` : 'Export'}
              </Button>
            </Box>
          </Tooltip>
        </Stack>
        <Typography level="body-xs" textColor="text.tertiary" data-testid="production-export-billing-note">
          About {totalCredits} credits, billed per second of output. Refunded if an export fails.
        </Typography>
        {disabledReason && (
          <Typography level="body-xs" data-testid="production-export-disabled-reason">
            {disabledReason}
          </Typography>
        )}
        {create.isError && (
          <Typography level="body-sm" color="danger" role="alert" data-testid="production-export-error">
            {renderErrorMessage(create.error)}
          </Typography>
        )}
      </Card>
      <ExportsList compositionId={compositionId} />
    </Box>
  );
};

/** Shown once Direct has assembled the video: what exporting every size costs, and a button into the Export stage. */
export const ReadyToExportBanner = ({
  timeline,
  onExport,
  onDismiss,
}: {
  timeline: StudioTimeline;
  onExport: () => void;
  onDismiss: () => void;
}) => {
  const pricing = useRenderPricing();
  const credits = timeline.outputs.reduce(
    (sum, output) => sum + usdToCredits(estimateStudioRenderUsd(timeline, output.aspectRatio, pricing)),
    0
  );
  const sizes = timeline.outputs.length;
  return (
    <Alert
      color="success"
      variant="soft"
      data-testid="production-ready-to-export"
      endDecorator={
        <Stack direction="row" spacing={1}>
          <Button size="sm" color="success" onClick={onExport} data-testid="production-ready-to-export-btn">
            Export
          </Button>
          <Button
            size="sm"
            variant="plain"
            color="neutral"
            onClick={onDismiss}
            data-testid="production-ready-to-export-dismiss-btn"
          >
            Later
          </Button>
        </Stack>
      }
    >
      <Typography level="body-sm" data-testid="production-ready-to-export-cost">
        Ready to export. All {sizes} size{sizes === 1 ? '' : 's'} cost about {credits} credits.
      </Typography>
    </Alert>
  );
};
