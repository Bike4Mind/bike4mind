import { useState, type ReactNode } from 'react';
import Box from '@mui/joy/Box';
import Button from '@mui/joy/Button';
import Checkbox from '@mui/joy/Checkbox';
import CircularProgress from '@mui/joy/CircularProgress';
import LinearProgress from '@mui/joy/LinearProgress';
import Stack from '@mui/joy/Stack';
import Typography from '@mui/joy/Typography';
import type { GenerationJobState } from '@bike4mind/common';
import {
  isRenderInFlight,
  type ProductionDetail,
  type ProductionRenderJob,
  type ProductionsApi,
} from '@shared/productions';
import { studioColor, studioMicroLabelSx, studioPanelSx, studioRadius } from '../design/studioTokens';
import { AspectLabel, aspectText, aspectTooltip } from './outputAspects';
import { useRenderMedia } from './useProductions';
import { useRenderJobs } from './useRenderJobs';

const STATE_LABEL: Record<GenerationJobState, string> = {
  pending: 'Queued',
  running: 'Rendering',
  storing: 'Saving',
  succeeded: 'Ready',
  failed: 'Failed',
  blocked: 'Blocked',
  cancelled: 'Cancelled',
};

const STATE_TONE: Partial<Record<GenerationJobState, 'success' | 'danger' | 'accent'>> = {
  succeeded: 'success',
  failed: 'danger',
  blocked: 'danger',
  running: 'accent',
  storing: 'accent',
};

export const formatUpdated = (iso: string) =>
  new Date(iso).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });

function Section({ label, children, testId }: { label: string; children: ReactNode; testId: string }) {
  return (
    <Stack spacing={1.25} sx={{ ...studioPanelSx, p: 2 }} data-testid={testId}>
      <Typography sx={studioMicroLabelSx}>{label}</Typography>
      {children}
    </Stack>
  );
}

function StateChip({ state }: { state: GenerationJobState }) {
  const tone = STATE_TONE[state];
  return (
    <Box
      component="span"
      sx={{
        px: 1,
        py: '2px',
        fontSize: '11.5px',
        fontWeight: 600,
        borderRadius: studioRadius('sm'),
        border: `1px solid ${tone ? studioColor(`${tone}-border`) : studioColor('border')}`,
        bgcolor: tone ? studioColor(`${tone}-soft`) : studioColor('sunken'),
        color:
          tone === 'accent' ? studioColor('accent-on-soft') : tone ? studioColor(tone) : studioColor('text-secondary'),
      }}
      data-testid={`studio-production-render-state-${state}`}
    >
      {STATE_LABEL[state]}
    </Box>
  );
}

function RenderPlayer({ api, fileId }: { api: Pick<ProductionsApi, 'media'>; fileId: string }) {
  const media = useRenderMedia(api, fileId);
  if (media.status === 'ready') {
    return (
      <Box
        component="video"
        src={media.media.url}
        controls
        autoPlay
        sx={{ width: '100%', maxHeight: 420, borderRadius: studioRadius('md'), bgcolor: '#000' }}
        data-testid="studio-production-render-video"
      />
    );
  }
  if (media.status === 'error') {
    return (
      <Stack direction="row" spacing={1} alignItems="center">
        <Typography level="body-sm" sx={{ color: studioColor('danger') }}>
          {media.message}
        </Typography>
        <Button size="sm" variant="plain" color="neutral" onClick={media.retry}>
          Retry
        </Button>
      </Stack>
    );
  }
  return (
    <Stack direction="row" spacing={1} alignItems="center" data-testid="studio-production-render-video-loading">
      <CircularProgress size="sm" />
      <Typography level="body-sm" sx={{ color: studioColor('text-secondary') }}>
        Downloading the export...
      </Typography>
    </Stack>
  );
}

export type ExportApi = Pick<ProductionsApi, 'renders' | 'render' | 'media'> & Partial<Pick<ProductionsApi, 'reveal'>>;

function RenderRow({
  job,
  api,
  playing,
  onPlay,
}: {
  job: ProductionRenderJob;
  api: Pick<ExportApi, 'media' | 'reveal'>;
  playing: boolean;
  onPlay: () => void;
}) {
  const [revealError, setRevealError] = useState<string | null>(null);
  const { reveal } = api;
  const show = async (fileId: string) => {
    setRevealError(null);
    try {
      const result = await reveal?.({ fileId });
      if (result && !result.ok) setRevealError(result.error.message);
    } catch (error) {
      setRevealError(error instanceof Error ? error.message : String(error));
    }
  };
  return (
    <Stack spacing={0.75} sx={{ py: 1 }} data-testid={`studio-production-render-${job.id}`}>
      <Stack direction="row" alignItems="center" spacing={1}>
        <Typography level="body-sm" sx={{ color: studioColor('text-strong'), minWidth: 120 }}>
          <AspectLabel ratio={job.output.aspectRatio} detail={`(${job.output.width}x${job.output.height})`} />
        </Typography>
        <StateChip state={job.state} />
        <Box sx={{ flex: 1 }} />
        {job.state === 'succeeded' && job.fileId && (
          <Button
            size="sm"
            variant={playing ? 'soft' : 'outlined'}
            color="neutral"
            onClick={onPlay}
            data-testid={`studio-production-render-play-${job.id}`}
          >
            {playing ? 'Hide' : 'Play'}
          </Button>
        )}
        {job.state === 'succeeded' && job.fileId && reveal && (
          <Button
            size="sm"
            variant="plain"
            color="neutral"
            onClick={() => job.fileId && void show(job.fileId)}
            data-testid={`studio-production-render-reveal-${job.id}`}
          >
            Show in folder
          </Button>
        )}
      </Stack>
      {isRenderInFlight(job) && (
        <LinearProgress
          determinate={job.progress !== null}
          value={job.progress !== null ? job.progress * 100 : undefined}
          sx={{ '--LinearProgress-progressColor': studioColor('accent') }}
          data-testid={`studio-production-render-progress-${job.id}`}
        />
      )}
      {job.errorMessage && (job.state === 'failed' || job.state === 'blocked') && (
        <Typography level="body-xs" sx={{ color: studioColor('danger') }}>
          {job.errorMessage}
        </Typography>
      )}
      {revealError && (
        <Typography level="body-xs" sx={{ color: studioColor('danger') }}>
          {revealError}
        </Typography>
      )}
      {playing && job.fileId && <RenderPlayer api={api} fileId={job.fileId} />}
    </Stack>
  );
}

export function ExportPanel({
  api,
  detail,
  disabled,
  label = 'Export',
}: {
  api: ExportApi;
  detail: Pick<ProductionDetail, 'id' | 'outputs' | 'videoTracks'>;
  disabled: boolean;
  label?: string;
}) {
  const renders = useRenderJobs(api, detail.id);
  const [selected, setSelected] = useState<string[]>(() => detail.outputs.map(output => output.id));
  const [startError, setStartError] = useState<string | null>(null);
  const [playing, setPlaying] = useState<string | null>(null);
  const hasClips = detail.videoTracks.some(track => track.clips.length > 0);

  const groups = new Map<string, ProductionRenderJob[]>();
  for (const job of renders.jobs) groups.set(job.groupId, [...(groups.get(job.groupId) ?? []), job]);

  const start = async () => {
    setStartError(null);
    const result = await renders.start(selected);
    if (!result.ok) setStartError(result.message);
  };

  return (
    <Section label={label} testId="studio-production-export">
      <Stack direction="row" flexWrap="wrap" useFlexGap spacing={1.5}>
        {detail.outputs.map(output => (
          <Checkbox
            key={output.id}
            size="sm"
            label={<AspectLabel ratio={output.aspectRatio} named={false} />}
            title={`${aspectTooltip(output.aspectRatio)} (${output.width}x${output.height})`}
            slotProps={{
              input: { 'aria-label': `${aspectText(output.aspectRatio)} (${output.width}x${output.height})` },
            }}
            checked={selected.includes(output.id)}
            onChange={event =>
              setSelected(previous =>
                event.target.checked ? [...previous, output.id] : previous.filter(id => id !== output.id)
              )
            }
            data-testid={`studio-production-output-${output.id}`}
          />
        ))}
      </Stack>
      <Stack direction="row" alignItems="center" spacing={1.5} flexWrap="wrap" useFlexGap>
        <Button
          size="sm"
          disabled={disabled || !hasClips || selected.length === 0}
          loading={renders.starting}
          onClick={() => void start()}
          sx={{ bgcolor: studioColor('accent'), '&:hover': { bgcolor: studioColor('accent-hover') } }}
          data-testid="studio-production-export-btn"
        >
          Export {selected.length} {selected.length === 1 ? 'size' : 'sizes'}
        </Button>
        <Typography level="body-xs" sx={{ color: studioColor('text-muted'), flex: 1, minWidth: 200 }}>
          Billed per second of output to the payer you picked. Credits are refunded if an export fails.
        </Typography>
      </Stack>
      {startError && (
        <Typography level="body-sm" sx={{ color: studioColor('danger') }} data-testid="studio-production-export-error">
          {startError}
        </Typography>
      )}
      <Stack direction="row" alignItems="center" spacing={1} sx={{ pt: 0.5 }}>
        <Typography sx={{ ...studioMicroLabelSx, flex: 1 }}>Recent exports</Typography>
        {renders.status === 'polling' && <CircularProgress size="sm" sx={{ '--CircularProgress-size': '14px' }} />}
        {(renders.status === 'idle' || renders.status === 'stalled') && (
          <Button
            size="sm"
            variant="plain"
            color="neutral"
            onClick={renders.refresh}
            data-testid="studio-production-renders-refresh-btn"
          >
            Check again
          </Button>
        )}
      </Stack>
      {renders.status === 'stalled' && (
        <Typography
          level="body-xs"
          sx={{ color: studioColor('text-muted') }}
          data-testid="studio-production-renders-stalled"
        >
          Still rendering. Stopped checking for now; the export keeps going.
        </Typography>
      )}
      {renders.error && (
        <Typography level="body-sm" sx={{ color: studioColor('danger') }}>
          {renders.error.message}
        </Typography>
      )}
      {renders.status === 'loading' ? (
        <CircularProgress size="sm" />
      ) : renders.jobs.length === 0 ? (
        <Typography
          level="body-sm"
          sx={{ color: studioColor('text-secondary') }}
          data-testid="studio-production-renders-empty"
        >
          No exports yet.
        </Typography>
      ) : (
        [...groups.values()].map(jobs => (
          <Box key={jobs[0].groupId} sx={{ borderTop: `1px solid ${studioColor('hairline')}` }}>
            <Typography level="body-xs" sx={{ color: studioColor('text-muted'), pt: 1 }}>
              {formatUpdated(jobs[0].createdAt)}
            </Typography>
            {jobs.map(job => (
              <RenderRow
                key={job.id}
                job={job}
                api={api}
                playing={playing === job.id}
                onPlay={() => setPlaying(current => (current === job.id ? null : job.id))}
              />
            ))}
          </Box>
        ))
      )}
    </Section>
  );
}
