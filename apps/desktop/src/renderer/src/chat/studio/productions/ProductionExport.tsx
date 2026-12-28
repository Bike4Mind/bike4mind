import { useState, type ReactNode } from 'react';
import Box from '@mui/joy/Box';
import Button from '@mui/joy/Button';
import CircularProgress from '@mui/joy/CircularProgress';
import IconButton from '@mui/joy/IconButton';
import Stack from '@mui/joy/Stack';
import Tooltip from '@mui/joy/Tooltip';
import Typography from '@mui/joy/Typography';
import type { GenerationJobState } from '@bike4mind/common';
import {
  isRenderInFlight,
  missingLocalClipsMessage,
  type ProductionDetail,
  type ProductionOutput,
  type ProductionRenderJob,
  type ProductionsApi,
  type ProductionsResult,
} from '@shared/productions';
import { REVEAL_LABEL } from '../../ImageContextMenu';
import { ChevronIcon, CloseIcon, FolderIcon, PlayIcon, ReloadIcon } from '../../icons';
import { studioColor, studioMicroLabelSx, studioPanelSx, studioRadius } from '../design/studioTokens';
import { AspectLabel, aspectText, aspectTooltip } from './outputAspects';
import { call, useRenderMedia } from './useProductions';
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

export const formatUpdated = (iso: string) =>
  new Date(iso).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });

type SizedOutput = Pick<ProductionOutput, 'aspectRatio' | 'width' | 'height'>;

const outputLabel = (output: SizedOutput) => `${aspectText(output.aspectRatio)} (${output.width}x${output.height})`;
const outputTooltip = (output: SizedOutput) =>
  `${aspectTooltip(output.aspectRatio)} (${output.width}x${output.height})`;

const captionSx = { color: studioColor('text-muted'), whiteSpace: 'nowrap' } as const;

function Section({
  label,
  action,
  children,
  testId,
}: {
  label: string;
  action?: ReactNode;
  children: ReactNode;
  testId: string;
}) {
  return (
    <Stack spacing={1.25} sx={{ ...studioPanelSx, p: 2, minWidth: 0 }} data-testid={testId}>
      <Stack direction="row" alignItems="center" spacing={1} sx={{ minHeight: 28 }}>
        <Typography sx={{ ...studioMicroLabelSx, flex: 1 }}>{label}</Typography>
        {action}
      </Stack>
      {children}
    </Stack>
  );
}

function IconAction({
  label,
  onClick,
  testId,
  children,
}: {
  label: string;
  onClick: () => void;
  testId: string;
  children: ReactNode;
}) {
  return (
    <Tooltip title={label} size="sm">
      <IconButton
        size="sm"
        variant="plain"
        color="neutral"
        aria-label={label}
        onClick={onClick}
        data-testid={testId}
        sx={{ '--IconButton-size': '28px', flexShrink: 0 }}
      >
        {children}
      </IconButton>
    </Tooltip>
  );
}

/** Nothing for a ready export: only a state the user has to notice gets a label. */
function RowStatus({ job }: { job: ProductionRenderJob }) {
  if (job.state === 'succeeded') return null;
  if (isRenderInFlight(job)) {
    const percent = job.progress !== null ? ` ${Math.round(job.progress * 100)}%` : '';
    return (
      <Stack
        direction="row"
        spacing={0.75}
        alignItems="center"
        sx={{ flexShrink: 0 }}
        data-testid={`studio-production-render-progress-${job.id}`}
      >
        <CircularProgress
          size="sm"
          determinate={job.progress !== null}
          value={job.progress !== null ? job.progress * 100 : undefined}
          sx={{
            '--CircularProgress-size': '14px',
            '--CircularProgress-trackThickness': '2px',
            '--CircularProgress-progressThickness': '2px',
            '--CircularProgress-progressColor': studioColor('accent'),
          }}
        />
        <Typography level="body-xs" sx={{ color: studioColor('text-secondary'), whiteSpace: 'nowrap' }}>
          {STATE_LABEL[job.state]}
          {percent}
        </Typography>
      </Stack>
    );
  }
  const danger = job.state === 'failed' || job.state === 'blocked';
  const label = (
    <Typography
      level="body-xs"
      tabIndex={job.errorMessage ? 0 : undefined}
      sx={{
        flexShrink: 0,
        fontWeight: 600,
        whiteSpace: 'nowrap',
        color: danger ? studioColor('danger') : studioColor('text-muted'),
      }}
      data-testid={`studio-production-render-state-${job.state}`}
    >
      {STATE_LABEL[job.state]}
    </Typography>
  );
  return job.errorMessage ? (
    <Tooltip title={job.errorMessage} size="sm">
      {label}
    </Tooltip>
  ) : (
    label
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

export type ExportApi = Pick<ProductionsApi, 'renders' | 'render' | 'media'> &
  Partial<
    Pick<
      ProductionsApi,
      'reveal' | 'cancelLocalExport' | 'revealLocalExport' | 'saveLocalExport' | 'onLocalExportChanged'
    >
  >;

function RowLabel({ output }: { output: SizedOutput }) {
  return (
    <Tooltip title={outputTooltip(output)} size="sm">
      <Typography
        level="body-sm"
        component="span"
        sx={{
          flex: 1,
          minWidth: 0,
          overflow: 'hidden',
          textOverflow: 'ellipsis',
          whiteSpace: 'nowrap',
          color: studioColor('text-strong'),
        }}
      >
        <AspectLabel ratio={output.aspectRatio} named={false} />
      </Typography>
    </Tooltip>
  );
}

const DELETED_FILE = 'This file is no longer on this computer. Export again to make a new one.';

/** An export made on this computer: its file is already here, so it plays, shows and copies without a download. */
function LocalRenderRow({
  job,
  url,
  productionId,
  api,
  playing,
  onPlay,
  onStale,
}: {
  job: ProductionRenderJob;
  url: string | null;
  productionId: string;
  api: ExportApi;
  playing: boolean;
  onPlay: () => void;
  /** An action found the file gone, so the list should be read again. */
  onStale: () => void;
}) {
  const [note, setNote] = useState<{ text: string; error: boolean } | null>(null);
  const ref = { id: productionId, exportId: job.id };
  const act = async <T,>(send: (() => Promise<ProductionsResult<T>>) | undefined, done?: (value: T) => void) => {
    if (!send) return;
    setNote(null);
    const result = await call(send);
    if (result.ok) return done?.(result.value);
    setNote({ text: result.error.message, error: true });
    onStale();
  };
  const action = (label: string, name: string, onClick: () => void) => (
    <Button
      size="sm"
      variant="plain"
      color="neutral"
      onClick={onClick}
      sx={{ minHeight: 28, px: 1, flexShrink: 0 }}
      data-testid={`studio-production-render-${name}-${job.id}`}
    >
      {label}
    </Button>
  );
  const finished = job.state === 'succeeded';
  const { cancelLocalExport, revealLocalExport, saveLocalExport } = api;
  const problem = finished && !url ? DELETED_FILE : job.errorMessage;
  return (
    <Stack spacing={0.75} data-testid={`studio-production-render-${job.id}`}>
      <Stack direction="row" alignItems="center" useFlexGap flexWrap="wrap" sx={{ minHeight: 32, columnGap: 1 }}>
        <RowLabel output={job.output} />
        <RowStatus job={job} />
        {(job.state === 'pending' || job.state === 'running') &&
          action('Cancel', 'cancel', () => void act(cancelLocalExport && (() => cancelLocalExport(ref))))}
        {finished && url && (
          <>
            {action(playing ? 'Hide' : 'Play', 'play', onPlay)}
            {action(REVEAL_LABEL, 'reveal', () => void act(revealLocalExport && (() => revealLocalExport(ref))))}
            {action(
              'Save a copy',
              'save',
              () =>
                void act(saveLocalExport && (() => saveLocalExport(ref)), saved => {
                  if (saved) setNote({ text: 'Copy saved.', error: false });
                })
            )}
          </>
        )}
      </Stack>
      {problem && (
        <Typography
          level="body-xs"
          sx={{ color: studioColor('danger') }}
          data-testid={`studio-production-render-problem-${job.id}`}
        >
          {problem}
        </Typography>
      )}
      {note && !problem && (
        <Typography
          level="body-xs"
          role="status"
          sx={{ color: studioColor(note.error ? 'danger' : 'text-muted') }}
          data-testid={`studio-production-render-note-${job.id}`}
        >
          {note.text}
        </Typography>
      )}
      {playing && url && (
        <Box
          component="video"
          src={url}
          controls
          autoPlay
          onError={() => {
            setNote({ text: 'The file could not be played.', error: true });
            onStale();
          }}
          sx={{ width: '100%', maxHeight: '26rem', borderRadius: studioRadius('md'), bgcolor: '#000' }}
          data-testid="studio-production-render-video"
        />
      )}
    </Stack>
  );
}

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
  const ready = job.state === 'succeeded' && job.fileId !== null;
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
    <Stack spacing={0.75} data-testid={`studio-production-render-${job.id}`}>
      <Stack direction="row" alignItems="center" spacing={1} sx={{ minHeight: 32, minWidth: 0 }}>
        <RowLabel output={job.output} />
        <RowStatus job={job} />
        {ready && (
          <IconAction
            label={playing ? 'Hide preview' : 'Play preview'}
            onClick={onPlay}
            testId={`studio-production-render-play-${job.id}`}
          >
            {playing ? <CloseIcon /> : <PlayIcon />}
          </IconAction>
        )}
        {ready && reveal && (
          <IconAction
            label={REVEAL_LABEL}
            onClick={() => job.fileId && void show(job.fileId)}
            testId={`studio-production-render-reveal-${job.id}`}
          >
            <FolderIcon />
          </IconAction>
        )}
      </Stack>
      {revealError && (
        <Typography level="body-xs" sx={{ color: studioColor('danger') }}>
          {revealError}
        </Typography>
      )}
      {playing && job.fileId && <RenderPlayer api={api} fileId={job.fileId} />}
    </Stack>
  );
}

/** The Export stage: the export form and the list of exports, side by side, stacking when narrow. */
export function ExportPanel({
  api,
  detail,
  disabled,
}: {
  api: ExportApi;
  detail: Pick<ProductionDetail, 'id' | 'outputs' | 'videoTracks'> &
    Partial<Pick<ProductionDetail, 'localOnlyClips' | 'missingLocalClips'>>;
  disabled: boolean;
}) {
  const renders = useRenderJobs(api, detail.id);
  const local = (detail.localOnlyClips ?? []).length > 0;
  const missing = detail.missingLocalClips ?? [];
  const [selected, setSelected] = useState<string[]>(() => detail.outputs.map(output => output.id));
  const [startError, setStartError] = useState<string | null>(null);
  const [playing, setPlaying] = useState<string | null>(null);
  const [showEarlier, setShowEarlier] = useState(false);
  const hasClips = local || detail.videoTracks.some(track => track.enabled && track.clips.length > 0);

  const grouped = new Map<string, ProductionRenderJob[]>();
  for (const job of renders.jobs) grouped.set(job.groupId, [...(grouped.get(job.groupId) ?? []), job]);
  const batches = [...grouped.values()];
  const collapsible = batches.length > 2;
  const [latest, ...earlier] = batches;

  // A size dropped in the header since this panel opened is not exported.
  const chosen = selected.filter(id => detail.outputs.some(output => output.id === id));
  const start = async () => {
    setStartError(null);
    const result = await renders.start(chosen, local);
    if (!result.ok) setStartError(result.message);
  };
  const toggle = (id: string) =>
    setSelected(previous => (previous.includes(id) ? previous.filter(other => other !== id) : [...previous, id]));
  const exportTitle =
    chosen.length === 0
      ? 'Pick at least one size'
      : `Export ${chosen.length} ${chosen.length === 1 ? 'size' : 'sizes'}`;

  const batchRows = (jobs: ProductionRenderJob[]) =>
    jobs.map(job => {
      const row = {
        job,
        api,
        playing: playing === job.id,
        onPlay: () => setPlaying(current => (current === job.id ? null : job.id)),
      };
      return job.local ? (
        <LocalRenderRow key={job.id} {...row} url={job.local.url} productionId={detail.id} onStale={renders.refresh} />
      ) : (
        <RenderRow key={job.id} {...row} />
      );
    });
  const batch = (jobs: ProductionRenderJob[]) => (
    <Box key={jobs[0].groupId} sx={{ pt: 0.75 }}>
      <Typography level="body-xs" sx={captionSx}>
        {formatUpdated(jobs[0].createdAt)}
      </Typography>
      {batchRows(jobs)}
    </Box>
  );

  return (
    <Box
      sx={{
        display: 'grid',
        gap: 2,
        gridTemplateColumns: { xs: 'minmax(0, 1fr)', md: 'minmax(0, 1fr) minmax(0, 1fr)' },
        alignItems: 'start',
      }}
      data-testid="studio-production-export"
    >
      <Section label="Export the cut" testId="studio-production-export-form">
        <Stack direction="row" alignItems="center" spacing={1} useFlexGap flexWrap="wrap">
          <Stack direction="row" spacing={0.75} role="group" aria-label="Export sizes">
            {detail.outputs.map(output => {
              const on = selected.includes(output.id);
              return (
                <Tooltip key={output.id} title={outputTooltip(output)} size="sm" describeChild>
                  <Button
                    size="sm"
                    variant={on ? 'soft' : 'outlined'}
                    color={on ? 'primary' : 'neutral'}
                    aria-pressed={on}
                    aria-label={outputLabel(output)}
                    onClick={() => toggle(output.id)}
                    data-testid={`studio-production-output-${output.id}`}
                    sx={{
                      minHeight: 30,
                      px: 1,
                      border: '1px solid',
                      borderColor: on ? studioColor('accent') : studioColor('hairline'),
                      color: on ? studioColor('accent') : studioColor('text-secondary'),
                    }}
                  >
                    <AspectLabel ratio={output.aspectRatio} named={false} />
                  </Button>
                </Tooltip>
              );
            })}
          </Stack>
          <Tooltip title={exportTitle} size="sm">
            {/* A disabled button gets no pointer events, so the wrapper carries the hover. */}
            <Box component="span" sx={{ display: 'inline-flex', ml: 'auto' }}>
              <Button
                size="sm"
                aria-label={exportTitle}
                disabled={disabled || !hasClips || chosen.length === 0 || missing.length > 0}
                loading={renders.starting}
                onClick={() => void start()}
                sx={{ bgcolor: studioColor('accent'), '&:hover': { bgcolor: studioColor('accent-hover') } }}
                data-testid="studio-production-export-btn"
              >
                Export
              </Button>
            </Box>
          </Tooltip>
        </Stack>
        <Typography
          level="body-xs"
          sx={{ color: studioColor('text-muted') }}
          data-testid="studio-production-export-cost"
        >
          {local
            ? 'Made on this computer. Free, and nothing is uploaded.'
            : 'Billed per second of output. Refunded if an export fails.'}
        </Typography>
        {missing.length > 0 && (
          <Typography
            level="body-sm"
            sx={{ color: studioColor('warning') }}
            data-testid="studio-production-export-missing"
          >
            {missingLocalClipsMessage(missing)}
          </Typography>
        )}
        {startError && (
          <Typography
            level="body-sm"
            sx={{ color: studioColor('danger') }}
            data-testid="studio-production-export-error"
          >
            {startError}
          </Typography>
        )}
      </Section>
      <Section
        label="Exports"
        testId="studio-production-renders"
        action={
          renders.status === 'polling' ? (
            <CircularProgress size="sm" sx={{ '--CircularProgress-size': '14px' }} />
          ) : renders.status === 'idle' || renders.status === 'stalled' ? (
            <IconAction
              label="Check exports again"
              onClick={renders.refresh}
              testId="studio-production-renders-refresh-btn"
            >
              <ReloadIcon />
            </IconAction>
          ) : null
        }
      >
        <Box>
          <Typography
            level="body-xs"
            sx={captionSx}
            data-testid={!latest && renders.status !== 'loading' ? 'studio-production-renders-empty' : undefined}
          >
            {latest ? formatUpdated(latest[0].createdAt) : renders.status === 'loading' ? '' : 'No exports yet.'}
          </Typography>
          {renders.status === 'stalled' && (
            <Typography level="body-xs" sx={captionSx} data-testid="studio-production-renders-stalled">
              Still rendering. Stopped checking for now; the export keeps going.
            </Typography>
          )}
          {renders.error && (
            <Typography level="body-sm" sx={{ color: studioColor('danger') }}>
              {renders.error.message}
            </Typography>
          )}
          {renders.status === 'loading' && <CircularProgress size="sm" />}
          {latest && batchRows(latest)}
          {collapsible && (
            <Button
              size="sm"
              variant="plain"
              color="neutral"
              startDecorator={<ChevronIcon open={showEarlier} />}
              aria-expanded={showEarlier}
              onClick={() => setShowEarlier(open => !open)}
              sx={{ mt: 0.5, px: 0.5, color: studioColor('text-secondary') }}
              data-testid="studio-production-renders-earlier-btn"
            >
              Earlier exports ({earlier.length})
            </Button>
          )}
          {(!collapsible || showEarlier) && earlier.map(batch)}
        </Box>
      </Section>
    </Box>
  );
}
