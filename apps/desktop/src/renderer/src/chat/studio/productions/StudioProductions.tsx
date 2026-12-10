import { useCallback, useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import Alert from '@mui/joy/Alert';
import Box from '@mui/joy/Box';
import Button from '@mui/joy/Button';
import Checkbox from '@mui/joy/Checkbox';
import CircularProgress from '@mui/joy/CircularProgress';
import DialogActions from '@mui/joy/DialogActions';
import DialogContent from '@mui/joy/DialogContent';
import DialogTitle from '@mui/joy/DialogTitle';
import IconButton from '@mui/joy/IconButton';
import Input from '@mui/joy/Input';
import LinearProgress from '@mui/joy/LinearProgress';
import Modal from '@mui/joy/Modal';
import ModalDialog from '@mui/joy/ModalDialog';
import Option from '@mui/joy/Option';
import Select from '@mui/joy/Select';
import Stack from '@mui/joy/Stack';
import Textarea from '@mui/joy/Textarea';
import Typography from '@mui/joy/Typography';
import {
  STUDIO_COMPOSITION_LIMITS,
  STUDIO_COMPOSITION_TEMPLATE_DEFINITIONS,
  STUDIO_COMPOSITION_TEMPLATES,
  type GenerationJobState,
  type StudioCompositionTemplate,
} from '@bike4mind/common';
import {
  isRenderInFlight,
  type ProductionDetail,
  type ProductionRenderJob,
  type ProductionsApi,
  type ProductionSummary,
} from '@shared/productions';
import type { ProductionsEditingApi } from '@shared/productions';
import { useAuthState } from '../../../auth/useAuthState';
import { ArrowLeftIcon, PlusIcon, TrashIcon, VideoIcon } from '../../icons';
import { studioColor, studioFocusSx, studioMicroLabelSx, studioPanelSx, studioRadius } from '../design/studioTokens';
import {
  call,
  useProduction,
  useProductionList,
  useProductionPoster,
  useRenderMedia,
  type ProductionsError,
} from './useProductions';
import { useRenderJobs } from './useRenderJobs';
import { DirectButton, useDirectLauncher, type OnDirected } from './DirectButton';
import { DirectPanel } from './DirectPanel';
import { BrandKitPanel } from './BrandKitPanel';
import { BriefPanel } from './BriefPanel';
import { initialShortFilmBrief, ShortFilmBriefFields, shortFilmCreateFields } from './ShortFilmBriefFields';
import { ProductionWorkspace } from './ProductionWorkspace';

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

const templateLabel = (template: ProductionSummary['template']) =>
  STUDIO_COMPOSITION_TEMPLATE_DEFINITIONS[template]?.label ?? template;

export const formatSeconds = (ms: number) => `${(ms / 1000).toFixed(ms % 1000 === 0 ? 0 : 1)}s`;

const formatUpdated = (iso: string) =>
  new Date(iso).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });

const toSummary = ({ id, title, template, updatedAt }: ProductionSummary): ProductionSummary => ({
  id,
  title,
  template,
  updatedAt,
});

function CenteredState({
  title,
  body,
  action,
  testId,
}: {
  title: string;
  body: string;
  action?: ReactNode;
  testId: string;
}) {
  return (
    <Stack
      spacing={0.75}
      sx={{
        maxWidth: 460,
        mx: 'auto',
        mt: 10,
        px: 3,
        py: 4,
        textAlign: 'center',
        alignItems: 'center',
        border: `1px dashed ${studioColor('border')}`,
        borderRadius: studioRadius('lg'),
      }}
      data-testid={testId}
    >
      <Typography level="title-md" sx={{ color: studioColor('text-strong') }}>
        {title}
      </Typography>
      <Typography level="body-sm" sx={{ color: studioColor('text-secondary') }}>
        {body}
      </Typography>
      {action}
    </Stack>
  );
}

/** The gate, sign-in and not-found answers each get their own state; anything else is a retryable error. */
function ErrorState({
  error,
  onRetry,
  testIdPrefix,
}: {
  error: ProductionsError;
  onRetry: () => void;
  testIdPrefix: string;
}) {
  if (error.kind === 'not-enabled') {
    return (
      <CenteredState
        title="Productions is not enabled for your account"
        body="Productions is rolling out gradually. Once it is turned on for your account, your productions show up here and on the web."
        testId="studio-productions-not-enabled"
      />
    );
  }
  return (
    <CenteredState
      title={
        error.kind === 'signed-out'
          ? 'Sign in to see Productions'
          : error.kind === 'not-found'
            ? 'Production not found'
            : 'Could not load Productions'
      }
      body={error.message}
      action={
        error.kind === 'failed' ? (
          <Button
            size="sm"
            variant="outlined"
            color="neutral"
            onClick={onRetry}
            data-testid={`${testIdPrefix}-retry-btn`}
          >
            Try again
          </Button>
        ) : undefined
      }
      testId={`${testIdPrefix}-error`}
    />
  );
}

/** True once the element has come near the viewport; always true where IntersectionObserver is missing. */
function useNearViewport<T extends Element>() {
  const ref = useRef<T | null>(null);
  const [near, setNear] = useState(() => typeof IntersectionObserver === 'undefined');
  useEffect(() => {
    const node = ref.current;
    if (near || !node) return;
    const observer = new IntersectionObserver(
      entries => {
        if (entries.some(entry => entry.isIntersecting)) {
          setNear(true);
          observer.disconnect();
        }
      },
      { rootMargin: '200px' }
    );
    observer.observe(node);
    return () => observer.disconnect();
  }, [near]);
  return { ref, near };
}

function ProductionPoster({ api, id }: { api: Pick<ProductionsApi, 'poster'>; id: string }) {
  const { ref, near } = useNearViewport<HTMLDivElement>();
  const poster = useProductionPoster(api, id, near);
  return (
    <Box
      ref={ref}
      sx={{
        width: 72,
        height: 44,
        flexShrink: 0,
        overflow: 'hidden',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        borderRadius: studioRadius('sm'),
        border: `1px solid ${studioColor('hairline')}`,
        bgcolor: studioColor('sunken'),
        color: studioColor('text-muted'),
      }}
      data-testid={`studio-productions-poster-${id}`}
    >
      {poster.status === 'ready' ? (
        <Box
          component="img"
          src={poster.media.url}
          alt=""
          sx={{ width: '100%', height: '100%', objectFit: 'cover' }}
          data-testid={`studio-productions-poster-img-${id}`}
        />
      ) : poster.status === 'none' ? (
        <Box component="span" sx={{ display: 'flex' }} data-testid={`studio-productions-poster-placeholder-${id}`}>
          <VideoIcon />
        </Box>
      ) : null}
    </Box>
  );
}

function ProductionRow({
  api,
  item,
  onOpen,
  onDelete,
}: {
  api: Pick<ProductionsApi, 'poster'>;
  item: ProductionSummary;
  onOpen: () => void;
  onDelete: () => void;
}) {
  return (
    <Box
      sx={{
        display: 'flex',
        alignItems: 'center',
        pr: 1,
        borderBottom: `1px solid ${studioColor('hairline')}`,
        '&:last-of-type': { borderBottom: 0 },
        '&:hover': { bgcolor: studioColor('hover') },
      }}
    >
      <Box
        component="button"
        type="button"
        onClick={onOpen}
        sx={{
          ...studioFocusSx,
          display: 'flex',
          alignItems: 'center',
          gap: 2,
          flex: 1,
          minWidth: 0,
          textAlign: 'left',
          font: 'inherit',
          cursor: 'pointer',
          px: 2,
          py: 1.25,
          border: 0,
          bgcolor: 'transparent',
          color: studioColor('text'),
        }}
        data-testid={`studio-productions-row-${item.id}`}
      >
        <ProductionPoster api={api} id={item.id} />
        <Stack sx={{ flex: 1, minWidth: 0 }}>
          <Typography level="title-sm" noWrap sx={{ color: studioColor('text-strong') }}>
            {item.title}
          </Typography>
          <Typography level="body-xs" sx={{ color: studioColor('text-muted') }}>
            {templateLabel(item.template)}
          </Typography>
        </Stack>
        <Typography level="body-xs" sx={{ color: studioColor('text-muted'), flexShrink: 0 }}>
          Updated {formatUpdated(item.updatedAt)}
        </Typography>
      </Box>
      <IconButton
        size="sm"
        variant="plain"
        color="neutral"
        aria-label={`Delete ${item.title}`}
        onClick={onDelete}
        data-testid={`studio-productions-delete-btn-${item.id}`}
      >
        <TrashIcon />
      </IconButton>
    </Box>
  );
}

function CreateProductionForm({
  api,
  onCreated,
  onCancel,
}: {
  api: Pick<ProductionsApi, 'create'>;
  onCreated: (detail: ProductionDetail) => void;
  onCancel: () => void;
}) {
  const [title, setTitle] = useState('');
  const [template, setTemplate] = useState<StudioCompositionTemplate>('ad_campaign');
  const [brief, setBrief] = useState('');
  const [shortFilm, setShortFilm] = useState(initialShortFilmBrief);
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const isShortFilm = template === 'short_film';
  const canCreate = Boolean(title.trim()) && (!isShortFilm || shortFilm.aspects.length > 0);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    const trimmed = title.trim();
    if (!canCreate || creating) return;
    setCreating(true);
    setError(null);
    const summary = brief.trim();
    const result = await call(() =>
      api.create({
        title: trimmed,
        template,
        ...(isShortFilm ? shortFilmCreateFields(shortFilm) : summary ? { brief: { summary } } : {}),
      })
    );
    setCreating(false);
    if (result.ok) onCreated(result.value);
    else setError(result.error.message);
  };

  return (
    <Stack
      component="form"
      onSubmit={event => void submit(event)}
      spacing={1.25}
      sx={{ ...studioPanelSx, p: 2 }}
      data-testid="studio-productions-create-form"
    >
      <Typography sx={studioMicroLabelSx}>New production</Typography>
      <Stack direction="row" spacing={1} flexWrap="wrap" useFlexGap>
        <Input
          autoFocus
          value={title}
          disabled={creating}
          placeholder="Title"
          onChange={event => setTitle(event.target.value)}
          slotProps={{ input: { maxLength: 200, 'aria-label': 'New production title' } }}
          sx={{ flex: 1, minWidth: 200 }}
          data-testid="studio-productions-create-title-input"
        />
        <Select
          value={template}
          disabled={creating}
          onChange={(_event, next) => next && setTemplate(next)}
          slotProps={{ button: { 'aria-label': 'Template' } }}
          sx={{ minWidth: 180 }}
          data-testid="studio-productions-create-template-select"
        >
          {STUDIO_COMPOSITION_TEMPLATES.map(option => (
            <Option key={option} value={option}>
              {templateLabel(option)}
            </Option>
          ))}
        </Select>
      </Stack>
      <Typography level="body-xs" sx={{ color: studioColor('text-muted') }}>
        {STUDIO_COMPOSITION_TEMPLATE_DEFINITIONS[template].description}
      </Typography>
      {isShortFilm ? (
        <ShortFilmBriefFields value={shortFilm} disabled={creating} onChange={setShortFilm} />
      ) : (
        <Textarea
          size="sm"
          minRows={2}
          maxRows={6}
          value={brief}
          disabled={creating}
          placeholder="Brief (optional): what is it about, who is it for?"
          onChange={event => setBrief(event.target.value)}
          slotProps={{
            textarea: {
              maxLength: STUDIO_COMPOSITION_LIMITS.briefSummaryMaxLength,
              'aria-label': 'Brief',
              'data-testid': 'studio-productions-create-brief-input',
            },
          }}
        />
      )}
      {error && (
        <Typography level="body-sm" sx={{ color: studioColor('danger') }} data-testid="studio-productions-create-error">
          {error}
        </Typography>
      )}
      <Stack direction="row" spacing={1} justifyContent="flex-end">
        <Button
          variant="plain"
          color="neutral"
          size="sm"
          disabled={creating}
          onClick={onCancel}
          data-testid="studio-productions-create-cancel-btn"
        >
          Cancel
        </Button>
        <Button
          type="submit"
          size="sm"
          loading={creating}
          disabled={!canCreate}
          sx={{ bgcolor: studioColor('accent'), '&:hover': { bgcolor: studioColor('accent-hover') } }}
          data-testid="studio-productions-create-submit-btn"
        >
          Create
        </Button>
      </Stack>
    </Stack>
  );
}

function DeleteProductionDialog({
  api,
  item,
  onDeleted,
  onClose,
}: {
  api: Pick<ProductionsApi, 'remove'>;
  item: ProductionSummary;
  onDeleted: (id: string) => void;
  onClose: () => void;
}) {
  const [deleting, setDeleting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const confirm = async () => {
    setDeleting(true);
    setError(null);
    const result = await call(() => api.remove({ id: item.id }));
    setDeleting(false);
    // Already gone (deleted on the web, say) is as good as deleted here.
    if (result.ok || result.error.kind === 'not-found') onDeleted(item.id);
    else setError(result.error.message);
  };

  return (
    <Modal open onClose={deleting ? undefined : onClose}>
      <ModalDialog sx={{ maxWidth: 440 }} data-testid="studio-productions-delete-dialog">
        <DialogTitle>Delete production?</DialogTitle>
        <DialogContent>{`"${item.title}" will be deleted. The Library files it uses are kept.`}</DialogContent>
        {error && (
          <Alert color="danger" data-testid="studio-productions-delete-error">
            {error}
          </Alert>
        )}
        <DialogActions>
          <Button
            color="danger"
            loading={deleting}
            onClick={() => void confirm()}
            data-testid="studio-productions-delete-confirm-btn"
          >
            Delete
          </Button>
          <Button
            variant="outlined"
            color="neutral"
            disabled={deleting}
            onClick={onClose}
            data-testid="studio-productions-delete-cancel-btn"
          >
            Cancel
          </Button>
        </DialogActions>
      </ModalDialog>
    </Modal>
  );
}

function ProductionsList({
  api,
  list,
  onOpen,
  onCreated,
}: {
  api: Pick<ProductionsApi, 'create' | 'remove' | 'poster'>;
  list: ReturnType<typeof useProductionList>;
  onOpen: (id: string) => void;
  onCreated: (detail: ProductionDetail) => void;
}) {
  const [creating, setCreating] = useState(false);
  const [deleting, setDeleting] = useState<ProductionSummary | null>(null);
  if (list.error && list.items.length === 0) {
    return <ErrorState error={list.error} onRetry={list.refresh} testIdPrefix="studio-productions" />;
  }
  if (list.loading && list.items.length === 0) {
    return (
      <Stack alignItems="center" sx={{ mt: 10 }} data-testid="studio-productions-loading">
        <CircularProgress size="sm" />
      </Stack>
    );
  }
  return (
    <Stack spacing={2} sx={{ maxWidth: 960, mx: 'auto' }} data-testid="studio-productions-list">
      <Stack direction="row" alignItems="flex-start" spacing={2}>
        <Stack spacing={0.5} sx={{ flex: 1, minWidth: 0 }}>
          <Typography level="title-lg" sx={{ color: studioColor('text-strong'), fontWeight: 700 }}>
            Productions
          </Typography>
          <Typography level="body-sm" sx={{ color: studioColor('text-secondary') }}>
            Cut your takes into a finished piece, then export it for every screen.
          </Typography>
        </Stack>
        {!creating && (
          <Button
            size="sm"
            startDecorator={<PlusIcon />}
            onClick={() => setCreating(true)}
            sx={{ flexShrink: 0, bgcolor: studioColor('accent'), '&:hover': { bgcolor: studioColor('accent-hover') } }}
            data-testid="studio-productions-new-btn"
          >
            New production
          </Button>
        )}
      </Stack>
      {creating && <CreateProductionForm api={api} onCreated={onCreated} onCancel={() => setCreating(false)} />}
      {list.items.length === 0 ? (
        !creating && (
          <CenteredState
            title="No productions yet"
            body="Start one with New production, add its shots, and let the AI make the takes. Cut and export it here."
            testId="studio-productions-empty"
          />
        )
      ) : (
        <Box sx={{ ...studioPanelSx, overflow: 'hidden' }}>
          {list.items.map(item => (
            <ProductionRow
              key={item.id}
              api={api}
              item={item}
              onOpen={() => onOpen(item.id)}
              onDelete={() => setDeleting(item)}
            />
          ))}
        </Box>
      )}
      {deleting && (
        <DeleteProductionDialog
          api={api}
          item={deleting}
          onDeleted={id => {
            list.remove(id);
            setDeleting(null);
          }}
          onClose={() => setDeleting(null)}
        />
      )}
      {list.error && list.items.length > 0 && (
        <Typography level="body-sm" sx={{ color: studioColor('danger') }}>
          {list.error.message}
        </Typography>
      )}
      {list.hasMore && (
        <Button
          variant="outlined"
          color="neutral"
          loading={list.loading}
          onClick={() => void list.loadMore()}
          sx={{ alignSelf: 'center' }}
          data-testid="studio-productions-more-btn"
        >
          Load more
        </Button>
      )}
    </Stack>
  );
}

function Section({ label, children, testId }: { label: string; children: ReactNode; testId: string }) {
  return (
    <Stack spacing={1.25} sx={{ ...studioPanelSx, p: 2 }} data-testid={testId}>
      <Typography sx={studioMicroLabelSx}>{label}</Typography>
      {children}
    </Stack>
  );
}

function TitleField({
  title,
  disabled,
  onRename,
}: {
  title: string;
  disabled: boolean;
  onRename: (title: string) => void;
}) {
  const [draft, setDraft] = useState(title);
  useEffect(() => setDraft(title), [title]);
  const commit = () => {
    const next = draft.trim();
    if (!next) return setDraft(title);
    if (next !== title) onRename(next);
  };
  return (
    <Input
      value={draft}
      disabled={disabled}
      onChange={event => setDraft(event.target.value)}
      onBlur={commit}
      onKeyDown={event => {
        if (event.key === 'Enter') (event.target as HTMLInputElement).blur();
        if (event.key === 'Escape') setDraft(title);
      }}
      slotProps={{ input: { maxLength: 200, 'aria-label': 'Production title' } }}
      sx={{ flex: 1, minWidth: 0, fontWeight: 600 }}
      data-testid="studio-production-title-input"
    />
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

function RenderRow({
  job,
  api,
  playing,
  onPlay,
}: {
  job: ProductionRenderJob;
  api: Pick<ProductionsApi, 'media'>;
  playing: boolean;
  onPlay: () => void;
}) {
  return (
    <Stack spacing={0.75} sx={{ py: 1 }} data-testid={`studio-production-render-${job.id}`}>
      <Stack direction="row" alignItems="center" spacing={1}>
        <Typography level="body-sm" sx={{ color: studioColor('text-strong'), minWidth: 120 }}>
          {job.output.aspectRatio} ({job.output.width}x{job.output.height})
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
      {playing && job.fileId && <RenderPlayer api={api} fileId={job.fileId} />}
    </Stack>
  );
}

function ExportPanel({
  api,
  detail,
  disabled,
}: {
  api: Pick<ProductionsApi, 'renders' | 'render' | 'media'>;
  detail: ProductionDetail;
  disabled: boolean;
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
    <Section label="Export" testId="studio-production-export">
      <Stack direction="row" flexWrap="wrap" useFlexGap spacing={1.5}>
        {detail.outputs.map(output => (
          <Checkbox
            key={output.id}
            size="sm"
            label={`${output.aspectRatio} (${output.width}x${output.height})`}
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

const PLANNING_FIELDSET_STYLE = { border: 0, padding: 0, margin: 0, minWidth: 0 } as const;

function ProductionEditor({
  api,
  id,
  onBack,
  onSaved,
  onCopyCreated,
  onExitError,
  onDirected,
  onOpenInChat,
  directorRunning = false,
}: {
  api: ProductionsApi & ProductionsEditingApi;
  id: string;
  onBack: () => void;
  onSaved: (summary: ProductionSummary) => void;
  onCopyCreated: (copy: ProductionDetail) => void;
  onExitError: (message: string) => void;
  onDirected?: OnDirected;
  onOpenInChat?: (sessionId: string) => void;
  /** Main reports a turn open in a session directing this production, whether or not its panel is shown. */
  directorRunning?: boolean;
}) {
  const production = useProduction(api, id);
  const { detail, refresh } = production;
  const [editsUnsaved, setEditsUnsaved] = useState(false);
  const [unsaveable, setUnsaveable] = useState(false);
  const [leaving, setLeaving] = useState(false);
  const [directSessionId, setDirectSessionId] = useState<string | null>(null);
  const [panelRunning, setPanelRunning] = useState(false);
  const directing = panelRunning || directorRunning;
  // Bumped once the reload after a director change lands, so the drafts start again from what it saved; saves stay
  // paused until that reload settles, or a draft typed during the run would overwrite the director's work.
  const [revision, setRevision] = useState(0);
  const [syncing, setSyncing] = useState(false);
  const syncRun = useRef(0);
  const productionChanged = useCallback(() => {
    const run = ++syncRun.current;
    setSyncing(true);
    void refresh().then(next => {
      if (run !== syncRun.current) return;
      setSyncing(false);
      if (next) setRevision(value => value + 1);
    });
  }, [refresh]);
  const wasDirecting = useRef(directing);
  useEffect(() => {
    const was = wasDirecting.current;
    wasDirecting.current = directing;
    if (was && !directing) productionChanged();
  }, [directing, productionChanged]);
  // Each director tool call re-reads the editor in place; the full reload above waits for the turn to end.
  const [syncSignal, setSyncSignal] = useState(0);
  const toolChanged = useCallback(() => {
    setSyncSignal(value => value + 1);
    void refresh();
  }, [refresh]);
  useEffect(
    () =>
      api.onChanged?.(event => {
        if (event.id === id) toolChanged();
      }),
    [api, id, toolChanged]
  );
  const planningPaused = directing || syncing;
  const direct: OnDirected | undefined = onDirected
    ? async (sessionId, prompt) => {
        setDirectSessionId(sessionId);
        await onDirected(sessionId, prompt);
      }
    : undefined;
  const launcher = useDirectLauncher({ productionId: id, onDirected: direct ?? (() => undefined) });

  const saved = (next: ProductionDetail | null) => {
    if (next) onSaved(toSummary(next));
  };

  const plannedSave = (next: ProductionDetail) => {
    production.applySaved(next);
    saved(next);
  };

  const header = (
    <Stack direction="row" alignItems="center" spacing={1}>
      <IconButton
        size="sm"
        variant="plain"
        color="neutral"
        aria-label="Back to Productions"
        onClick={() => (unsaveable ? setLeaving(true) : onBack())}
        data-testid="studio-production-back-btn"
      >
        <ArrowLeftIcon />
      </IconButton>
      {detail ? (
        <TitleField
          title={detail.title}
          disabled={production.saving}
          onRename={title => void production.rename(title).then(saved)}
        />
      ) : (
        <Typography level="title-lg" sx={{ color: studioColor('text-strong') }}>
          Production
        </Typography>
      )}
      {detail && (
        <Typography
          level="body-xs"
          sx={{ color: production.saveError ? studioColor('danger') : studioColor('text-muted'), flexShrink: 0 }}
          data-testid="studio-production-save-status"
        >
          {production.saving ? 'Saving...' : production.saveError ? 'Not saved' : 'Saved'}
        </Typography>
      )}
      {detail && direct && <DirectButton launcher={launcher} disabled={production.saving || panelRunning} />}
    </Stack>
  );

  if (production.error) {
    return (
      <Stack spacing={2} sx={{ maxWidth: 960, mx: 'auto' }}>
        {header}
        <ErrorState error={production.error} onRetry={production.reload} testIdPrefix="studio-production" />
      </Stack>
    );
  }
  if (!detail) {
    return (
      <Stack spacing={2} sx={{ maxWidth: 960, mx: 'auto' }}>
        {header}
        <Stack alignItems="center" sx={{ mt: 6 }}>
          <CircularProgress size="sm" />
        </Stack>
      </Stack>
    );
  }
  const editor = (
    <Stack spacing={2} sx={{ maxWidth: 960, mx: 'auto', flex: 1, minWidth: 0 }} data-testid="studio-production-editor">
      {header}
      {directing && (
        <Typography level="body-xs" sx={{ color: studioColor('text-muted') }} data-testid="studio-production-locked">
          The director is changing this production; editing resumes when it finishes.
        </Typography>
      )}
      <Typography level="body-xs" sx={{ color: studioColor('text-muted'), pl: 5 }}>
        {templateLabel(detail.template)} - {formatSeconds(detail.durationMs)}
      </Typography>
      {production.saveError && (
        <Typography level="body-sm" sx={{ color: studioColor('danger') }} data-testid="studio-production-save-error">
          {production.saveError}
        </Typography>
      )}
      <ProductionWorkspace
        key={`workspace-${revision}`}
        api={api}
        id={detail.id}
        lockedByDirector={planningPaused}
        syncSignal={syncSignal}
        onTimelineSaved={() => void refresh().then(saved)}
        onDirtyChange={setEditsUnsaved}
        onUnsaveableChange={setUnsaveable}
        onCopyCreated={onCopyCreated}
        onExitError={onExitError}
      />
      <Box
        sx={{
          display: 'grid',
          gap: 2,
          gridTemplateColumns: { xs: '1fr', md: 'minmax(0, 1fr) minmax(0, 1fr)' },
          alignItems: 'start',
        }}
      >
        {/* A disabled fieldset locks every control inside: the panels remount when the director's change lands, so
            anything typed during the run would be thrown away. */}
        <fieldset disabled={planningPaused} style={PLANNING_FIELDSET_STYLE}>
          <BriefPanel
            key={`brief-${revision}`}
            api={api}
            detail={detail}
            onSaved={plannedSave}
            paused={planningPaused}
          />
        </fieldset>
        <fieldset disabled={planningPaused} style={PLANNING_FIELDSET_STYLE}>
          <BrandKitPanel
            key={`kit-${revision}`}
            api={api}
            detail={detail}
            onSaved={plannedSave}
            paused={planningPaused}
          />
        </fieldset>
      </Box>
      <ExportPanel api={api} detail={detail} disabled={production.saving || editsUnsaved} />
      {leaving && <LeaveDialog onStay={() => setLeaving(false)} onDiscard={onBack} />}
    </Stack>
  );
  if (!directSessionId) return editor;
  return (
    <Box
      sx={{ display: 'flex', flexDirection: { xs: 'column', lg: 'row' }, alignItems: { lg: 'flex-start' }, gap: 2 }}
      data-testid="studio-production-direct-layout"
    >
      {editor}
      <DirectPanel
        key={directSessionId}
        sessionId={directSessionId}
        onRunningChange={setPanelRunning}
        onProductionChanged={toolChanged}
        onClose={() => {
          setDirectSessionId(null);
          setPanelRunning(false);
        }}
        onOpenInChat={onOpenInChat}
        onNewDirection={() => void launcher.open({ fresh: true })}
      />
    </Box>
  );
}

/** Mirrors web Studio's leave guard: only an edit that cannot be sent on the way out asks first. */
function LeaveDialog({ onStay, onDiscard }: { onStay: () => void; onDiscard: () => void }) {
  return (
    <Modal open onClose={onStay}>
      <ModalDialog sx={{ maxWidth: 440 }} data-testid="production-leave-dialog">
        <DialogTitle>Leave without saving?</DialogTitle>
        <DialogContent>
          Your latest edits cannot be saved until the issues listed in the editor are fixed.
        </DialogContent>
        <DialogActions>
          <Button color="danger" onClick={onDiscard} data-testid="production-leave-discard-btn">
            Discard edits
          </Button>
          <Button variant="outlined" color="neutral" onClick={onStay} data-testid="production-leave-cancel-btn">
            Keep editing
          </Button>
        </DialogActions>
      </ModalDialog>
    </Modal>
  );
}

/**
 * The Studio place's Productions tab: the account's productions, then one opened to edit its shots
 * and timeline, plan its brief and brand kit, and export it. Mirrors web Studio's list-then-editor flow.
 */
export function StudioProductions({
  api = window.b4m.productions,
  onDirected,
  onOpenInChat,
  directingProductionIds,
}: {
  api?: ProductionsApi & ProductionsEditingApi;
  /** Sends a directed session's first turn; the editor shows its chat beside it. Without it there is no Direct. */
  onDirected?: OnDirected;
  onOpenInChat?: (sessionId: string) => void;
  /** Productions with a directed session mid-turn, from main's session statuses. */
  directingProductionIds?: ReadonlySet<string>;
}) {
  const auth = useAuthState();
  const accountKey = `${auth?.environment.url ?? ''}:${auth?.user?.id ?? ''}:${auth?.status ?? ''}`;
  const list = useProductionList(api, accountKey);
  const [openId, setOpenId] = useState<string | null>(null);
  const [exitError, setExitError] = useState<string | null>(null);
  useEffect(() => setOpenId(null), [accountKey]);

  return (
    <Box sx={{ color: studioColor('text') }} data-testid="studio-productions">
      {exitError && (
        <Alert
          color="danger"
          sx={{ maxWidth: 960, mx: 'auto', mb: 2 }}
          data-testid="studio-productions-exit-error"
          endDecorator={
            <Button
              size="sm"
              variant="plain"
              color="danger"
              onClick={() => setExitError(null)}
              data-testid="studio-productions-exit-error-dismiss-btn"
            >
              Dismiss
            </Button>
          }
        >
          {exitError}
        </Alert>
      )}
      {openId ? (
        <ProductionEditor
          key={openId}
          api={api}
          id={openId}
          onBack={() => setOpenId(null)}
          onSaved={list.update}
          onCopyCreated={copy => {
            list.add(toSummary(copy));
            setOpenId(copy.id);
          }}
          onExitError={setExitError}
          onDirected={onDirected}
          onOpenInChat={onOpenInChat}
          directorRunning={directingProductionIds?.has(openId) ?? false}
        />
      ) : (
        <ProductionsList
          api={api}
          list={list}
          onOpen={setOpenId}
          onCreated={detail => {
            list.add(toSummary(detail));
            setOpenId(detail.id);
          }}
        />
      )}
    </Box>
  );
}
