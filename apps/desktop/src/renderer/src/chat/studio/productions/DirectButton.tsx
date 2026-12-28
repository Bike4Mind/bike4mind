import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import Box from '@mui/joy/Box';
import Button from '@mui/joy/Button';
import Checkbox from '@mui/joy/Checkbox';
import DialogActions from '@mui/joy/DialogActions';
import DialogContent from '@mui/joy/DialogContent';
import DialogTitle from '@mui/joy/DialogTitle';
import FormControl from '@mui/joy/FormControl';
import FormHelperText from '@mui/joy/FormHelperText';
import FormLabel from '@mui/joy/FormLabel';
import Modal from '@mui/joy/Modal';
import ModalDialog from '@mui/joy/ModalDialog';
import Radio from '@mui/joy/Radio';
import RadioGroup from '@mui/joy/RadioGroup';
import Stack from '@mui/joy/Stack';
import Textarea from '@mui/joy/Textarea';
import Typography from '@mui/joy/Typography';
import { useTheme } from '@mui/joy/styles';
import { directorStepOn, type DirectorSteps } from '@bike4mind/common';
import { DIRECT_BRIEF_MAX_LENGTH } from '@shared/directPrompt';
import {
  DIRECT_STEPS,
  RENDERED_FRAMES_LABEL,
  allLocalDirectModes,
  directBalanceWarning,
  directEstimate,
  directShotPlan,
  formatDirectCredits,
  isDirectLocalStep,
  isOptionalDirectStep,
  localDirectSteps,
  localToolSteps,
  runsLocally,
  type DirectEstimate,
  type DirectLocalSteps,
  type DirectShotPlan,
  type DirectStepModes,
  type DirectorPricing,
} from '@shared/directSteps';
import type { AccountSelection, BillingAccount } from '@shared/account';
import { DEFAULT_KOKORO_VOICE } from '@shared/kokoroVoices';
import type { ProductionDetail, ProductionDirectApi, ProductionDirectState, ProductionsApi } from '@shared/productions';
import { ChevronIcon, ClapperIcon } from '../../icons';
import { desktopStudioVariables, studioColor } from '../design/studioTokens';
import { KokoroVoiceSelect } from './KokoroVoiceSelect';
import { ProductContextField, type ContextFile } from './ProductContextField';
import type { LocalProjectUse } from './ProjectReview';

/** The typed brief with the project's text added after it, once; an empty brief takes the project text. */
export function withProjectBrief(brief: string, project: string): string {
  const typed = brief.trim();
  if (!typed) return project.slice(0, DIRECT_BRIEF_MAX_LENGTH);
  if (typed.includes(project)) return brief;
  return `${typed}\n\n${project}`.slice(0, DIRECT_BRIEF_MAX_LENGTH);
}

const makesLocalClips = (modes: DirectStepModes, steps: DirectorSteps): boolean =>
  runsLocally(modes, 'clips') && directorStepOn(steps, 'clips');

/** What this run's local steps take from a linked folder. */
function localProjectUse(
  state: ProductionDirectState,
  modes: DirectStepModes,
  steps: DirectorSteps
): LocalProjectUse | undefined {
  if (makesLocalClips(modes, steps)) return 'authored';
  return runsLocally(modes, 'images') && state.localImageBackend === RENDERED_FRAMES_LABEL ? 'scenes' : undefined;
}

/** Exactly what of the linked folder reaches the director's model; must match tools/sceneTools.ts and projectKit.ts. */
export function folderSentText(writesScenes: boolean, director?: DirectorPricing): string {
  const model = director?.model ?? "the director's model";
  const to = director?.local ? `${model}, your local model` : `${model} through Bike4Mind`;
  if (!writesScenes) {
    return `The linked folder's path and a short summary of it (name, description, page text, colors, font and screenshot names) are sent to ${to}.`;
  }
  return (
    `To write the scenes, the director reads text files in the linked folder and looks at contact sheets of its images. ` +
    `The folder's path, the excerpts it reads, those sheets and frames of the scenes are sent to ${to}. ` +
    'Files that usually hold secrets, ignored files and build output are skipped. The scenes and clips are made on ' +
    'this computer and are not uploaded to your Files.'
  );
}

/** Opens a directed session beside the editor; `prompt` is its first turn, absent when continuing one. */
export type OnDirected = (sessionId: string, prompt?: string) => void | Promise<void>;

type Dialog = { status: 'loading' } | { status: 'ready'; state: ProductionDirectState } | { status: 'closed' };

const errorText = (cause: unknown) => (cause instanceof Error ? cause.message : String(cause));

export type DirectLauncher = {
  /** Opens the production's directed session when it has one, else the dialog; `fresh` always asks for a new brief. */
  open: (options?: { fresh?: boolean }) => Promise<void>;
  loading: boolean;
  error: string | null;
  element: ReactNode;
};

/** Where the run generates; null until chosen, when a saved local choice can no longer run here. */
type Source = 'local' | 'cloud' | null;

function SourcePicker({
  local,
  source,
  onChange,
  disabled,
}: {
  /** Absent when main could not tell what runs here, so local tools are not offered. */
  local: DirectLocalSteps | undefined;
  source: Source;
  onChange: (source: Source) => void;
  disabled: boolean;
}) {
  const blocked = !!local && !local.images.available;
  return (
    <FormControl disabled={disabled} data-testid="studio-production-direct-source">
      <FormLabel sx={{ typography: 'title-sm' }}>Generate using</FormLabel>
      <RadioGroup
        name="studio-production-direct-source"
        value={source ?? ''}
        onChange={event => onChange(event.target.value === 'local' ? 'local' : 'cloud')}
        sx={{ gap: 0.75 }}
      >
        {local && (
          <Box>
            <Radio
              size="sm"
              value="local"
              label="Local tools"
              disabled={disabled || blocked}
              slotProps={{ input: { 'data-testid': 'studio-production-direct-source-local-radio' } }}
            />
            {blocked && (
              <FormHelperText sx={{ ml: 3.5 }} data-testid="studio-production-direct-source-local-reason">
                {local.images.reason ?? 'No local image generator'}
              </FormHelperText>
            )}
          </Box>
        )}
        <Radio
          size="sm"
          value="cloud"
          label="Bike4Mind"
          slotProps={{ input: { 'data-testid': 'studio-production-direct-source-cloud-radio' } }}
        />
      </RadioGroup>
      {source === null && (
        <FormHelperText data-testid="studio-production-direct-source-required">
          This production used local tools. Choose Bike4Mind to spend credits instead.
        </FormHelperText>
      )}
    </FormControl>
  );
}

function StepsPicker({
  steps,
  onChange,
  localSteps,
  unavailable,
  disabled,
}: {
  steps: DirectorSteps;
  onChange: (steps: DirectorSteps) => void;
  /** Set while local tools are selected. */
  localSteps: DirectLocalSteps | undefined;
  unavailable: DirectEstimate['unavailable'];
  disabled: boolean;
}) {
  const [open, setOpen] = useState(false);
  const listId = useId();
  const rows = DIRECT_STEPS.map(({ key, label }) => {
    const optional = isOptionalDirectStep(key);
    const local = isDirectLocalStep(key) ? localSteps?.[key] : undefined;
    let reason: string | null = null;
    if (optional && local && !local.available) reason = local.reason ?? 'No local generator';
    else if (optional && unavailable.has(key)) reason = 'Not available on your account';
    const checked = !optional || (!reason && directorStepOn(steps, key));
    return { key, label, optional, reason, checked };
  });
  const on = rows.filter(row => row.checked).length;
  const missing = rows.filter(row => row.reason).length;
  return (
    <Stack spacing={0.75} data-testid="studio-production-direct-steps">
      <Button
        variant="plain"
        color="neutral"
        size="sm"
        aria-expanded={open}
        aria-controls={open ? listId : undefined}
        onClick={() => setOpen(current => !current)}
        startDecorator={<ChevronIcon open={open} />}
        sx={{ justifyContent: 'flex-start', mx: -0.5, px: 0.5 }}
        data-testid="studio-production-direct-steps-toggle-btn"
      >
        <Typography component="span" level="title-sm">
          Steps
        </Typography>
        <Typography
          component="span"
          level="body-xs"
          sx={{ ml: 1, color: studioColor('text-muted') }}
          data-testid="studio-production-direct-steps-summary"
        >
          {on === rows.length ? 'All steps' : `${on} of ${rows.length} steps`}
          {missing > 0 && <Typography color="warning">{`, ${missing} unavailable`}</Typography>}
        </Typography>
      </Button>
      {open && (
        <Stack id={listId} spacing={0.75}>
          {rows.map(({ key, label, optional, reason, checked }) => (
            <Stack key={key} direction="row" spacing={1} alignItems="baseline" flexWrap="wrap" useFlexGap>
              <Checkbox
                size="sm"
                label={label}
                checked={checked}
                disabled={disabled || !optional || !!reason}
                onChange={event => optional && onChange({ ...steps, [key]: event.target.checked })}
                slotProps={{ input: { 'data-testid': `studio-production-direct-step-${key}-checkbox` } }}
              />
              {reason && (
                <Typography
                  level="body-xs"
                  sx={{ color: studioColor('text-muted') }}
                  data-testid={`studio-production-direct-step-${key}-reason`}
                >
                  {reason}
                </Typography>
              )}
            </Stack>
          ))}
        </Stack>
      )}
    </Stack>
  );
}

function CostLines({
  estimate,
  director,
  payer,
}: {
  estimate: DirectEstimate['estimate'];
  director: DirectorPricing | undefined;
  /** The account that pays for the director's turns and the cloud steps. */
  payer: BillingAccount | null;
}) {
  const warning = directBalanceWarning(payer?.credits ?? null, estimate, director);
  const holder = (balance: number) =>
    payer && !payer.personal
      ? `${payer.name} has ${formatDirectCredits(balance)} credits`
      : `You have ${formatDirectCredits(balance)} credits`;
  return (
    <Stack spacing={0.75}>
      <Typography level="body-sm" data-testid="studio-production-direct-estimate">
        {estimate === null
          ? 'Cost estimate unavailable'
          : `Estimated cost: about ${formatDirectCredits(estimate.credits)} credits` +
            (estimate.partial ? ' (some steps could not be priced)' : '')}
      </Typography>
      {warning && (
        <Typography
          level="body-sm"
          sx={{ color: studioColor('danger') }}
          data-testid="studio-production-direct-balance-warning"
        >
          {warning.kind === 'below-director-estimate'
            ? `${holder(warning.balance)}. The first director request is estimated to need ` +
              `${formatDirectCredits(warning.needed)} credits. Add credits or pick a cheaper or local chat model.`
            : `${holder(warning.balance)}, less than the estimate; the run may stop ` + 'part way.'}
        </Typography>
      )}
    </Stack>
  );
}

const NO_PLAN: DirectShotPlan = { shots: 0, seconds: 0 };

/**
 * Direct with AI: a brief, for an ad optional product context, where to generate, and the steps with a cost estimate.
 * A production already being directed reopens that session instead, as web Studio's stored
 * Direct chat; a fresh open starts a new direction.
 */
export function useDirectLauncher({
  productionId,
  onDirected,
  api = window.b4m.productionDirect,
  library = window.b4m.productions,
  onProjectImported,
  selection = () => window.b4m.account.getSelection(true),
}: {
  /** The selected payer and its balance, to warn before a run it cannot cover. */
  selection?: () => Promise<AccountSelection>;
  productionId: string;
  onDirected: OnDirected;
  api?: ProductionDirectApi;
  library?: Pick<ProductionsApi, 'image' | 'addContext' | 'clearLinkedFolder' | 'linkedFolder'> &
    Partial<Pick<ProductionsApi, 'projectScan' | 'importProject'>>;
  /** The production as saved after the user applied the linked folder's scan to the brand kit. */
  onProjectImported?: (detail: ProductionDetail) => void;
}): DirectLauncher {
  const mode = useTheme().palette.mode;
  const [dialog, setDialog] = useState<Dialog>({ status: 'closed' });
  const [brief, setBrief] = useState('');
  const [steps, setSteps] = useState<DirectorSteps>({});
  const [source, setSource] = useState<Source>('cloud');
  const [voice, setVoice] = useState(DEFAULT_KOKORO_VOICE);
  const [contextFiles, setContextFiles] = useState<ContextFile[]>([]);
  const [folder, setFolder] = useState<string | null>(null);
  const [starting, setStarting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // A start or close mid-upload would drop the photo, or set it into a dialog already gone.
  const [photoBusy, setPhotoBusy] = useState(false);
  const [payer, setPayer] = useState<BillingAccount | null>(null);
  const dialogOpen = dialog.status === 'ready';
  // Read once per open; `selection` is a fresh closure every render.
  const readSelection = useRef(selection);
  readSelection.current = selection;

  useEffect(() => {
    if (!dialogOpen) return;
    let current = true;
    void Promise.resolve()
      .then(() => readSelection.current())
      .then(
        read => current && setPayer(read.selected),
        () => current && setPayer(null)
      );
    return () => {
      current = false;
    };
  }, [dialogOpen]);

  const open = async ({ fresh = false }: { fresh?: boolean } = {}) => {
    setError(null);
    setPayer(null);
    setContextFiles([]);
    setDialog({ status: 'loading' });
    const result = await api.state({ id: productionId }).catch((cause: unknown) => ({
      ok: false as const,
      error: { kind: 'failed' as const, message: errorText(cause) },
    }));
    if (!result.ok) {
      setError(result.error.message);
      setDialog({ status: 'closed' });
      return;
    }
    const existing = result.value.session;
    if (existing && !fresh) {
      try {
        await onDirected(existing.sessionId);
      } catch (cause) {
        setError(errorText(cause));
      }
      setDialog({ status: 'closed' });
      return;
    }
    setBrief(result.value.brief);
    setSteps(result.value.steps);
    const { local, modes: saved } = result.value;
    const wasLocal = !!local && localDirectSteps(saved).length > 0;
    setSource(!wasLocal ? 'cloud' : local.images.available ? 'local' : null);
    setVoice(result.value.voice ?? DEFAULT_KOKORO_VOICE);
    const linked = await (library as Partial<typeof library> | undefined)
      ?.linkedFolder?.({ id: productionId })
      .catch(() => null);
    setFolder(linked?.ok ? linked.value : null);
    setDialog({ status: 'ready', state: result.value });
  };

  const close = () => {
    if (!starting && !photoBusy) setDialog({ status: 'closed' });
  };

  const start = async () => {
    const trimmed = brief.trim();
    if (!trimmed || starting || !source) return;
    setStarting(true);
    setError(null);
    try {
      const result = await api.start({
        id: productionId,
        brief: trimmed,
        steps: runSteps,
        ...(state?.local ? { modes, voice } : {}),
        ...(isAd && contextFiles.some(file => file.image)
          ? { productFileIds: contextFiles.filter(file => file.image).map(file => file.fileId) }
          : {}),
        ...(contextFiles.some(file => !file.image)
          ? { contextFileIds: contextFiles.filter(file => !file.image).map(file => file.fileId) }
          : {}),
      });
      if (!result.ok) {
        setError(result.error.message);
        return;
      }
      // The session exists now; its first send is shown beside the button if it fails, not behind a spinner.
      setDialog({ status: 'closed' });
      setStarting(false);
      await onDirected(result.value.sessionId, result.value.prompt);
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      setStarting(false);
    }
  };

  const state = dialog.status === 'ready' ? dialog.state : null;
  const existing = state?.session ?? null;
  const isAd = state?.template !== 'short_film';
  const localSteps = source === 'local' ? state?.local : undefined;
  const modes = localSteps ? allLocalDirectModes(localSteps) : {};
  const runSteps = localSteps ? localToolSteps(steps, localSteps) : steps;
  const localUse = state ? localProjectUse(state, modes, runSteps) : undefined;
  const writesScenes = folder !== null && makesLocalClips(modes, runSteps);
  const plan = state ? directShotPlan(state.template, state.durationMs) : NO_PLAN;
  const priced = state ? directEstimate(state.pricing, plan, runSteps, modes, writesScenes) : null;

  const element = (
    <>
      {state && priced && (
        <Modal open onClose={close}>
          <ModalDialog
            // Portalled out of StudioScope, so the dialog declares the tokens itself.
            sx={{ ...desktopStudioVariables(mode), width: '32.5rem', maxWidth: '100%', overflow: 'hidden' }}
            data-testid="studio-production-direct-dialog"
          >
            <DialogTitle>Direct this production</DialogTitle>
            <DialogContent sx={{ overflowY: 'auto', minHeight: 0, mx: -0.5, px: 0.5 }}>
              <Stack spacing={2}>
                <Stack spacing={0.75}>
                  <Typography level="title-sm">Brief</Typography>
                  <Textarea
                    minRows={3}
                    value={brief}
                    disabled={starting}
                    placeholder="A 20 second launch ad for our new running shoe"
                    onChange={event => setBrief(event.target.value.slice(0, DIRECT_BRIEF_MAX_LENGTH))}
                    slotProps={{
                      textarea: { 'aria-label': 'Brief', 'data-testid': 'studio-production-direct-brief-input' },
                    }}
                  />
                </Stack>
                {(isAd || folder !== null) && (
                  <Stack spacing={0.75}>
                    {isAd && (
                      <Stack spacing={0.75} data-testid="studio-production-direct-product">
                        <Typography level="title-sm">Product context (optional)</Typography>
                        <ProductContextField
                          productionId={productionId}
                          api={library}
                          disabled={starting}
                          files={contextFiles}
                          {...(localUse ? { localUse } : {})}
                          onChange={setContextFiles}
                          onBusyChange={setPhotoBusy}
                          onFolderChange={setFolder}
                          onProjectBrief={project => setBrief(current => withProjectBrief(current, project))}
                          {...(onProjectImported ? { onProjectImported } : {})}
                        />
                      </Stack>
                    )}
                    {folder !== null && (
                      <Typography
                        level="body-xs"
                        sx={{ color: studioColor('text-muted') }}
                        data-testid="studio-production-direct-folder-sent"
                      >
                        {folderSentText(writesScenes, state.pricing.director)}
                      </Typography>
                    )}
                  </Stack>
                )}
                <Stack spacing={0.75}>
                  <SourcePicker local={state.local} source={source} onChange={setSource} disabled={starting} />
                  {localSteps && directorStepOn(runSteps, 'voiceover') && (
                    <KokoroVoiceSelect value={voice} onChange={setVoice} disabled={starting} />
                  )}
                </Stack>
                <StepsPicker
                  steps={steps}
                  onChange={setSteps}
                  localSteps={localSteps}
                  unavailable={priced.unavailable}
                  disabled={starting}
                />
                <CostLines estimate={priced.estimate} director={state.pricing.director} payer={payer} />
                {error && (
                  <Typography
                    level="body-sm"
                    sx={{ color: studioColor('danger') }}
                    data-testid="studio-production-direct-error"
                  >
                    {error}
                  </Typography>
                )}
              </Stack>
            </DialogContent>
            <DialogActions>
              <Button
                loading={starting}
                disabled={!brief.trim() || photoBusy || !source}
                onClick={() => void start()}
                data-testid="studio-production-direct-submit-btn"
              >
                {existing ? 'Start a new direction' : 'Direct'}
              </Button>
              <Button
                variant="plain"
                color="neutral"
                disabled={starting || photoBusy}
                onClick={close}
                data-testid="studio-production-direct-cancel-btn"
              >
                Cancel
              </Button>
            </DialogActions>
          </ModalDialog>
        </Modal>
      )}
    </>
  );

  return {
    open,
    loading: dialog.status === 'loading',
    error: dialog.status === 'closed' ? error : null,
    element,
  };
}

/** Opens the Direct panel, or closes it when `open`. */
export function DirectButton({
  launcher,
  disabled,
  open = false,
  onClose,
}: {
  launcher: DirectLauncher;
  disabled?: boolean;
  open?: boolean;
  onClose?: () => void;
}) {
  return (
    <>
      <Button
        size="sm"
        variant={open ? 'soft' : 'solid'}
        disabled={disabled && !open}
        loading={launcher.loading}
        startDecorator={<ClapperIcon />}
        aria-pressed={open}
        onClick={() => (open && onClose ? onClose() : void launcher.open())}
        sx={
          open
            ? { flexShrink: 0, minHeight: 32 }
            : {
                flexShrink: 0,
                minHeight: 32,
                bgcolor: studioColor('accent'),
                '&:hover': { bgcolor: studioColor('accent-hover') },
              }
        }
        data-testid="studio-production-direct-btn"
      >
        Direct
      </Button>
      {launcher.error && (
        <Typography level="body-xs" sx={{ color: studioColor('danger') }} data-testid="studio-production-direct-error">
          {launcher.error}
        </Typography>
      )}
      {launcher.element}
    </>
  );
}
