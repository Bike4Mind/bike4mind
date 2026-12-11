import { useCallback, useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import Alert from '@mui/joy/Alert';
import Box from '@mui/joy/Box';
import Button from '@mui/joy/Button';
import CircularProgress from '@mui/joy/CircularProgress';
import DialogActions from '@mui/joy/DialogActions';
import DialogContent from '@mui/joy/DialogContent';
import DialogTitle from '@mui/joy/DialogTitle';
import IconButton from '@mui/joy/IconButton';
import Input from '@mui/joy/Input';
import Modal from '@mui/joy/Modal';
import ModalDialog from '@mui/joy/ModalDialog';
import Option from '@mui/joy/Option';
import Select from '@mui/joy/Select';
import Stack from '@mui/joy/Stack';
import Textarea from '@mui/joy/Textarea';
import Typography from '@mui/joy/Typography';
import type { MarketingApi, MarketingState } from '@shared/marketing';
import {
  STUDIO_COMPOSITION_LIMITS,
  STUDIO_COMPOSITION_TEMPLATE_DEFINITIONS,
  STUDIO_COMPOSITION_TEMPLATES,
  type StudioCompositionTemplate,
} from '@bike4mind/common';
import type { ProductionDetail, ProductionsApi, ProductionSummary } from '@shared/productions';
import type { ProductionsEditingApi } from '@shared/productions';
import { useAuthState } from '../../../auth/useAuthState';
import { ArrowLeftIcon, PlusIcon, TrashIcon, VideoIcon } from '../../icons';
import { studioColor, studioFocusSx, studioMicroLabelSx, studioPanelSx, studioRadius } from '../design/studioTokens';
import { call, useProduction, useProductionList, useProductionPoster, type ProductionsError } from './useProductions';
import { ExportPanel, formatUpdated } from './ProductionExport';
import { DirectButton, useDirectLauncher, type OnDirected } from './DirectButton';
import { DirectPanel } from './DirectPanel';
import { BrandKitPanel } from './BrandKitPanel';
import { BriefPanel } from './BriefPanel';
import { initialShortFilmBrief, ShortFilmBriefFields, shortFilmCreateFields } from './ShortFilmBriefFields';
import { ProductionWorkspace, type WorkspaceHeaderParts } from './ProductionWorkspace';
import {
  onOpenProduction,
  rememberedStage,
  rememberStage,
  takePendingProduction,
  type ProductionStage,
} from './productionNavigation';
import type { AutosaveStatus } from './useAutosave';
import type { FieldSaveStatus } from './useFieldAutosave';
import { NewProductionMenu } from './NewProductionMenu';
import { ProductStoryDraft } from './ProductStoryDraft';
import { ProductsStrip } from './ProductsStrip';
import { useMarketing, type MarketingAct } from './useMarketing';

const templateLabel = (template: ProductionSummary['template']) =>
  STUDIO_COMPOSITION_TEMPLATE_DEFINITIONS[template]?.label ?? template;

export const formatSeconds = (ms: number) => `${(ms / 1000).toFixed(ms % 1000 === 0 ? 0 : 1)}s`;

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
/** What the product-marketing experiment adds to the list: the Products strip, the New production menu and the Needs review filter. */
type MarketingPanel = {
  state: MarketingState;
  act: MarketingAct;
  /** The count of drafts awaiting review, from the server (one page's worth at most, so `+` when more). */
  needsReview: { count: number; more: boolean };
  filterOn: boolean;
  onToggleFilter: () => void;
  onOpenSession?: (sessionId: string) => void;
};

function ProductionsList({
  api,
  list,
  onOpen,
  onCreated,
  marketing,
  productsPending = false,
}: {
  api: Pick<ProductionsApi, 'create' | 'remove' | 'poster'>;
  list: ReturnType<typeof useProductionList>;
  onOpen: (id: string) => void;
  onCreated: (detail: ProductionDetail) => void;
  marketing?: MarketingPanel;
  /** The experiment is on but main has not answered yet: hold the Products section's place so the page does not jump. */
  productsPending?: boolean;
}) {
  const [creating, setCreating] = useState(false);
  const [deleting, setDeleting] = useState<ProductionSummary | null>(null);
  const errorState =
    list.error && list.items.length === 0 ? (
      <ErrorState error={list.error} onRetry={list.refresh} testIdPrefix="studio-productions" />
    ) : null;
  const loadingState =
    list.loading && list.items.length === 0 ? (
      <Stack alignItems="center" sx={{ mt: 10 }} data-testid="studio-productions-loading">
        <CircularProgress size="sm" />
      </Stack>
    ) : null;
  // Without the experiment these replace the whole page, as they always have. With it they sit under the
  // strip and the filter, so switching the filter does not tear the strip (and an open dialog) down.
  if (!marketing && (errorState || loadingState)) return errorState ?? loadingState;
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
        {!creating &&
          (marketing ? (
            <NewProductionMenu state={marketing.state} act={marketing.act} onCreateByHand={() => setCreating(true)} />
          ) : (
            <Button
              size="sm"
              startDecorator={<PlusIcon />}
              onClick={() => setCreating(true)}
              sx={{
                flexShrink: 0,
                bgcolor: studioColor('accent'),
                '&:hover': { bgcolor: studioColor('accent-hover') },
              }}
              data-testid="studio-productions-new-btn"
            >
              New production
            </Button>
          ))}
      </Stack>
      {creating && <CreateProductionForm api={api} onCreated={onCreated} onCancel={() => setCreating(false)} />}
      {!marketing && productsPending && (
        <Stack alignItems="center" sx={{ py: 3 }} data-testid="studio-products-loading">
          <CircularProgress size="sm" />
        </Stack>
      )}
      {marketing && (
        <>
          <ProductsStrip state={marketing.state} act={marketing.act} onOpenSession={marketing.onOpenSession} />
          <Stack direction="row" alignItems="center" spacing={1}>
            <Button
              size="sm"
              variant={marketing.filterOn ? 'soft' : 'outlined'}
              color="neutral"
              aria-pressed={marketing.filterOn}
              onClick={marketing.onToggleFilter}
              data-testid="studio-productions-needs-review-filter"
            >
              Needs review ({marketing.needsReview.count}
              {marketing.needsReview.more ? '+' : ''})
            </Button>
          </Stack>
        </>
      )}
      {errorState ??
        loadingState ??
        (list.items.length === 0 ? (
          marketing?.filterOn ? (
            <CenteredState
              title="Nothing to review"
              body="Drafts waiting for your review show up here."
              testId="studio-productions-review-empty"
            />
          ) : (
            !creating && (
              <CenteredState
                title="No productions yet"
                body="Start one with New production, add its shots, and let the AI make the takes. Cut and export it here."
                testId="studio-productions-empty"
              />
            )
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
        ))}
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
      size="sm"
      slotProps={{ input: { maxLength: 200, 'aria-label': 'Production title' } }}
      sx={{ flex: 1, minWidth: 120, minHeight: HEADER_CONTROL_HEIGHT, fontWeight: 600 }}
      data-testid="studio-production-title-input"
    />
  );
}

const PLANNING_FIELDSET_STYLE = { border: 0, padding: 0, margin: 0, minWidth: 0 } as const;

/** Shared by every header control so the row has one centre line (px). */
const HEADER_CONTROL_HEIGHT = 32;

type AnyStatus = AutosaveStatus | FieldSaveStatus;

/** One save state for the whole production: a problem first, then work in flight, else Saved. */
const headerStatus = (statuses: AnyStatus[]): { text: string; danger: boolean } => {
  if (statuses.some(status => status.kind === 'invalid'))
    return { text: 'Fix the timeline issues to save', danger: true };
  for (const status of statuses) {
    if (status.kind === 'error') return { text: `Not saved: ${status.message}`, danger: true };
  }
  if (statuses.some(status => status.kind === 'saving')) return { text: 'Saving...', danger: false };
  if (statuses.some(status => status.kind === 'pending')) return { text: 'Unsaved changes', danger: false };
  return { text: 'Saved', danger: false };
};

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
  initialDirectSessionId,
  marketing,
  onDecided,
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
  /** The production's existing directed session, shown beside the editor when it opens. */
  initialDirectSessionId?: string;
  /** Passed only while the product-marketing experiment is on; a product story is read-only without it. */
  marketing?: MarketingApi;
  onDecided?: () => void;
}) {
  const production = useProduction(api, id);
  const { detail, refresh } = production;
  const [editsUnsaved, setEditsUnsaved] = useState(false);
  const [unsaveable, setUnsaveable] = useState(false);
  const [leaving, setLeaving] = useState(false);
  // Seeded once per opened production, so closing the panel keeps it closed.
  const [directSessionId, setDirectSessionId] = useState<string | null>(
    onDirected ? (initialDirectSessionId ?? null) : null
  );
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
  const [stage, setStage] = useState<ProductionStage | null>(() => rememberedStage(id) ?? null);
  const changeStage = useCallback(
    (next: ProductionStage) => {
      rememberStage(id, next);
      setStage(next);
    },
    [id]
  );
  useEffect(
    () =>
      onOpenProduction(request => {
        if (request.id === id) setStage(request.stage);
      }),
    [id]
  );
  const [briefStatus, setBriefStatus] = useState<FieldSaveStatus>({ kind: 'saved' });
  const [kitStatus, setKitStatus] = useState<FieldSaveStatus>({ kind: 'saved' });
  const closeDirect = () => {
    setDirectSessionId(null);
    setPanelRunning(false);
  };

  const saved = (next: ProductionDetail | null) => {
    if (next) onSaved(toSummary(next));
  };

  const plannedSave = (next: ProductionDetail) => {
    production.applySaved(next);
    saved(next);
  };

  const renderHeader = (parts: WorkspaceHeaderParts | null) => {
    const status = headerStatus([
      ...(production.saving ? [{ kind: 'saving' } as const] : []),
      ...(production.saveError ? [{ kind: 'error', message: production.saveError } as const] : []),
      ...(parts ? [parts.status] : []),
      briefStatus,
      kitStatus,
    ]);
    return (
      <Stack
        direction="row"
        alignItems="center"
        columnGap={1.5}
        rowGap={1}
        useFlexGap
        flexWrap="wrap"
        data-testid="studio-production-header"
      >
        <Stack direction="row" alignItems="center" columnGap={1} useFlexGap sx={{ flex: '1 1 360px', minWidth: 0 }}>
          <IconButton
            size="sm"
            variant="plain"
            color="neutral"
            aria-label="Back to Productions"
            onClick={() => (unsaveable ? setLeaving(true) : onBack())}
            sx={{ minHeight: HEADER_CONTROL_HEIGHT, minWidth: HEADER_CONTROL_HEIGHT, flexShrink: 0 }}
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
            <Typography level="title-lg" sx={{ flex: 1, color: studioColor('text-strong') }}>
              Production
            </Typography>
          )}
          {detail && (
            <Typography
              level="body-xs"
              noWrap
              sx={{ color: studioColor('text-muted'), flexShrink: 0 }}
              data-testid="studio-production-meta"
            >
              {templateLabel(detail.template)}, {formatSeconds(parts?.durationMs ?? detail.durationMs)}
            </Typography>
          )}
          {detail && (
            <Typography
              level="body-xs"
              noWrap
              sx={{
                color: status.danger ? studioColor('danger') : studioColor('text-muted'),
                minWidth: 0,
                flexShrink: 1,
              }}
              data-testid="studio-production-save-status"
            >
              {status.text}
            </Typography>
          )}
        </Stack>
        {(parts?.sizes || (detail && direct)) && (
          <Stack direction="row" alignItems="center" columnGap={1.5} useFlexGap sx={{ flexShrink: 0, ml: 'auto' }}>
            {parts?.sizes}
            {detail && direct && (
              <DirectButton
                launcher={launcher}
                disabled={production.saving || panelRunning}
                open={directSessionId !== null}
                onClose={closeDirect}
              />
            )}
          </Stack>
        )}
      </Stack>
    );
  };

  if (production.error) {
    return (
      <Stack spacing={2} sx={{ maxWidth: 960, mx: 'auto' }}>
        {renderHeader(null)}
        <ErrorState error={production.error} onRetry={production.reload} testIdPrefix="studio-production" />
      </Stack>
    );
  }
  if (!detail) {
    return (
      <Stack spacing={2} sx={{ maxWidth: 960, mx: 'auto' }}>
        {renderHeader(null)}
        <Stack alignItems="center" sx={{ mt: 6 }}>
          <CircularProgress size="sm" />
        </Stack>
      </Stack>
    );
  }
  if (detail.template === 'product_story') {
    return (
      <Stack spacing={2} sx={{ maxWidth: 960, mx: 'auto' }} data-testid="studio-production-editor">
        {renderHeader(null)}
        <ProductStoryDraft detail={detail} productions={api} marketing={marketing} onDecided={onDecided} />
      </Stack>
    );
  }
  const editor = (
    <Stack spacing={2} sx={{ maxWidth: 960, mx: 'auto', flex: 1, minWidth: 0 }} data-testid="studio-production-editor">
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
        renderHeader={renderHeader}
        stage={stage}
        onStageChange={changeStage}
        notices={
          <>
            {directing && (
              <Typography
                level="body-xs"
                sx={{ color: studioColor('text-muted') }}
                data-testid="studio-production-locked"
              >
                The director is changing this production; editing resumes when it finishes.
              </Typography>
            )}
            {production.saveError && (
              <Typography
                level="body-sm"
                sx={{ color: studioColor('danger') }}
                data-testid="studio-production-save-error"
              >
                {production.saveError}
              </Typography>
            )}
          </>
        }
        briefStage={length => (
          <Stack spacing={2}>
            {length}
            <Box
              sx={{
                display: 'grid',
                gap: 2,
                gridTemplateColumns: { xs: '1fr', md: 'minmax(0, 1fr) minmax(0, 1fr)' },
                alignItems: 'start',
              }}
            >
              {/* A disabled fieldset locks every control inside: the panels remount when the director's change
                  lands, so anything typed during the run would be thrown away. */}
              <fieldset disabled={planningPaused} style={PLANNING_FIELDSET_STYLE}>
                <BriefPanel
                  key={`brief-${revision}`}
                  api={api}
                  detail={detail}
                  onSaved={plannedSave}
                  paused={planningPaused}
                  onStatusChange={setBriefStatus}
                />
              </fieldset>
              <fieldset disabled={planningPaused} style={PLANNING_FIELDSET_STYLE}>
                <BrandKitPanel
                  key={`kit-${revision}`}
                  api={api}
                  detail={detail}
                  onSaved={plannedSave}
                  paused={planningPaused}
                  onStatusChange={setKitStatus}
                />
              </fieldset>
            </Box>
          </Stack>
        )}
        exportStage={<ExportPanel api={api} detail={detail} disabled={production.saving || editsUnsaved} />}
      />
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
        onClose={closeDirect}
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
  directedSessions,
  marketing,
  onOpenSession,
}: {
  api?: ProductionsApi & ProductionsEditingApi;
  /** Sends a directed session's first turn; the editor shows its chat beside it. Without it there is no Direct. */
  onDirected?: OnDirected;
  onOpenInChat?: (sessionId: string) => void;
  /** Productions with a directed session mid-turn, from main's session statuses. */
  directingProductionIds?: ReadonlySet<string>;
  /** Each production's newest unarchived directed session id, from the session list. */
  directedSessions?: ReadonlyMap<string, string>;
  /** Passed only while the product-marketing experiment is on; without it the tab is exactly as before. */
  marketing?: MarketingApi;
  onOpenSession?: (sessionId: string) => void;
}) {
  const auth = useAuthState();
  const accountKey = `${auth?.environment.url ?? ''}:${auth?.user?.id ?? ''}:${auth?.status ?? ''}`;
  const [needsReviewOnly, setNeedsReviewOnly] = useState(false);
  const filterOn = !!marketing && needsReviewOnly;
  const list = useProductionList(api, accountKey, filterOn ? { review: 'needs_review' } : {});
  const needsReviewList = useProductionList(api, accountKey, { review: 'needs_review', enabled: !!marketing });
  const [openId, setOpenId] = useState<string | null>(null);
  const [exitError, setExitError] = useState<string | null>(null);
  useEffect(() => setOpenId(null), [accountKey]);
  useEffect(() => {
    const pending = takePendingProduction();
    if (pending) setOpenId(pending.id);
    return onOpenProduction(request => {
      takePendingProduction();
      setOpenId(request.id);
    });
  }, []);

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
          onSaved={summary => {
            list.update(summary);
            needsReviewList.update(summary);
          }}
          onCopyCreated={copy => {
            list.add(toSummary(copy));
            setOpenId(copy.id);
          }}
          onExitError={setExitError}
          onDirected={onDirected}
          onOpenInChat={onOpenInChat}
          directorRunning={directingProductionIds?.has(openId) ?? false}
          initialDirectSessionId={directedSessions?.get(openId)}
          marketing={marketing}
          onDecided={() => {
            // The list is unmounted while a draft is open, so its drafts-waiting watcher misses the decision.
            list.refresh();
            needsReviewList.refresh();
          }}
        />
      ) : marketing ? (
        <MarketingProductionsList
          api={api}
          marketing={marketing}
          list={list}
          needsReviewList={needsReviewList}
          filterOn={filterOn}
          onToggleFilter={() => setNeedsReviewOnly(on => !on)}
          onOpen={setOpenId}
          onOpenSession={onOpenSession}
          onCreated={detail => {
            list.add(toSummary(detail));
            setOpenId(detail.id);
          }}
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

/** Loads the marketing state (a hook, so only mounted while the experiment is on) and hands the list its panel. */
function MarketingProductionsList({
  api,
  marketing,
  list,
  needsReviewList,
  filterOn,
  onToggleFilter,
  onOpen,
  onOpenSession,
  onCreated,
}: {
  api: Pick<ProductionsApi, 'create' | 'remove' | 'poster'>;
  marketing: MarketingApi;
  list: ReturnType<typeof useProductionList>;
  needsReviewList: ReturnType<typeof useProductionList>;
  filterOn: boolean;
  onToggleFilter: () => void;
  onOpen: (id: string) => void;
  onOpenSession?: (sessionId: string) => void;
  onCreated: (detail: ProductionDetail) => void;
}) {
  const { state, error, act } = useMarketing(marketing);
  // Drafts waiting change when a run saves one or a decision lands, and main pushes the state then:
  // reload both lists so the Needs review count and the rows follow, but not for the first state.
  const refreshLists = useRef(() => {});
  refreshLists.current = () => {
    list.refresh();
    needsReviewList.refresh();
  };
  const draftsSignature = state
    ? `${state.activeRun?.productId ?? ''}|${state.products.map(item => `${item.id}:${item.draftsWaiting}`).join(',')}`
    : null;
  const lastSignature = useRef<string | null>(null);
  useEffect(() => {
    if (draftsSignature === null) return;
    if (lastSignature.current !== null && lastSignature.current !== draftsSignature) refreshLists.current();
    lastSignature.current = draftsSignature;
  }, [draftsSignature]);
  // Until main answers there is nothing to show beyond the plain list.
  const panel: MarketingPanel | undefined = state
    ? {
        state,
        act,
        needsReview: { count: needsReviewList.items.length, more: needsReviewList.hasMore },
        filterOn,
        onToggleFilter,
        onOpenSession,
      }
    : undefined;
  return (
    <>
      {error && (
        <Typography
          level="body-sm"
          sx={{ color: studioColor('danger'), maxWidth: 960, mx: 'auto', mb: 1 }}
          data-testid="studio-products-load-error"
        >
          {error}
        </Typography>
      )}
      <ProductionsList
        api={api}
        list={list}
        onOpen={onOpen}
        onCreated={onCreated}
        marketing={panel}
        productsPending={!panel && !error}
      />
    </>
  );
}
