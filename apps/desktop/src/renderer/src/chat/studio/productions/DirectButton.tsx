import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import Button from '@mui/joy/Button';
import Checkbox from '@mui/joy/Checkbox';
import DialogActions from '@mui/joy/DialogActions';
import DialogContent from '@mui/joy/DialogContent';
import DialogTitle from '@mui/joy/DialogTitle';
import FormHelperText from '@mui/joy/FormHelperText';
import Modal from '@mui/joy/Modal';
import ModalDialog from '@mui/joy/ModalDialog';
import Stack from '@mui/joy/Stack';
import Textarea from '@mui/joy/Textarea';
import ToggleButtonGroup from '@mui/joy/ToggleButtonGroup';
import Typography from '@mui/joy/Typography';
import { directorStepOn, type DirectorSteps } from '@bike4mind/common';
import { DIRECT_BRIEF_MAX_LENGTH } from '@shared/directPrompt';
import {
  DIRECT_STEPS,
  RENDERED_FRAMES_LABEL,
  directBalanceWarning,
  directEstimate,
  directShotPlan,
  formatDirectCredits,
  isDirectLocalStep,
  isOptionalDirectStep,
  localDirectSteps,
  runsLocally,
  usableDirectModes,
  type DirectStepModes,
  type DirectorPricing,
} from '@shared/directSteps';
import type { AccountSelection, BillingAccount } from '@shared/account';
import { DEFAULT_KOKORO_VOICE } from '@shared/kokoroVoices';
import type { ProductionDetail, ProductionDirectApi, ProductionDirectState, ProductionsApi } from '@shared/productions';
import { ClapperIcon } from '../../icons';
import { studioColor } from '../design/studioTokens';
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

function StepsPicker({
  state,
  steps,
  onChange,
  modes,
  onModesChange,
  disabled,
  voice,
  onVoiceChange,
  payer,
  folderLinked,
}: {
  folderLinked: boolean;
  /** The account that pays for the director's turns and the cloud steps. */
  payer: BillingAccount | null;
  state: ProductionDirectState;
  steps: DirectorSteps;
  onChange: (steps: DirectorSteps) => void;
  modes: DirectStepModes;
  onModesChange: (modes: DirectStepModes) => void;
  disabled: boolean;
  voice: string;
  onVoiceChange: (voice: string) => void;
}) {
  const plan = useMemo(() => directShotPlan(state.template, state.durationMs), [state.template, state.durationMs]);
  const writesScenes = folderLinked && makesLocalClips(modes, steps);
  const { estimate, unavailable } = useMemo(
    () => directEstimate(state.pricing, plan, steps, modes, writesScenes),
    [state.pricing, plan, steps, modes, writesScenes]
  );
  const director = state.pricing.director;
  const warning = directBalanceWarning(payer?.credits ?? null, estimate, director);
  const holder = (balance: number) =>
    payer && !payer.personal
      ? `${payer.name} has ${formatDirectCredits(balance)} credits`
      : `You have ${formatDirectCredits(balance)} credits`;
  const localNames = DIRECT_STEPS.filter(
    ({ key }) =>
      isDirectLocalStep(key) && runsLocally(modes, key) && (!isOptionalDirectStep(key) || directorStepOn(steps, key))
  ).map(({ label }) => label);
  return (
    <Stack spacing={1} data-testid="studio-production-direct-steps">
      <Typography level="title-sm">Steps</Typography>
      {DIRECT_STEPS.map(({ key, label, detail }) => {
        const optional = isOptionalDirectStep(key);
        const missing = optional && unavailable.has(key);
        const localStep = state.local && isDirectLocalStep(key) ? key : null;
        const localInfo = localStep ? state.local?.[localStep] : undefined;
        const local = localStep ? runsLocally(modes, localStep) : false;
        return (
          <Stack key={key} spacing={0}>
            <Checkbox
              size="sm"
              label={label}
              checked={optional ? !missing && directorStepOn(steps, key) : true}
              disabled={disabled || !optional || missing}
              onChange={event => optional && onChange({ ...steps, [key]: event.target.checked })}
              slotProps={{ input: { 'data-testid': `studio-production-direct-step-${key}-checkbox` } }}
            />
            <FormHelperText sx={{ ml: 3.5, mt: 0 }}>
              {missing ? 'Not available on your account' : optional ? detail : `${detail} (always runs)`}
            </FormHelperText>
            {key === 'images' && state.localImageBackend && (
              <FormHelperText sx={{ ml: 3.5, mt: 0 }} data-testid="studio-production-direct-images-backend">
                {`Locally: ${state.localImageBackend}`}
              </FormHelperText>
            )}
            {localStep && (
              <Stack direction="row" spacing={1} alignItems="center" sx={{ ml: 3.5, mt: 0.5 }}>
                <ToggleButtonGroup
                  size="sm"
                  value={local ? 'local' : 'cloud'}
                  disabled={disabled}
                  onChange={(_event, value) =>
                    (value === 'local' || value === 'cloud') && onModesChange({ ...modes, [localStep]: value })
                  }
                  aria-label={`Where ${label} runs`}
                >
                  <Button
                    type="button"
                    data-agent-dialog-setup=""
                    value="local"
                    disabled={!localInfo?.available}
                    data-testid={`studio-production-direct-step-${key}-local-btn`}
                  >
                    Generate locally (free)
                  </Button>
                  <Button
                    type="button"
                    data-agent-dialog-setup=""
                    value="cloud"
                    data-testid={`studio-production-direct-step-${key}-cloud-btn`}
                  >
                    Use Bike4Mind credits
                  </Button>
                </ToggleButtonGroup>
                {!localInfo?.available && (
                  <Typography
                    level="body-xs"
                    sx={{ color: studioColor('text-muted') }}
                    data-testid={`studio-production-direct-step-${key}-local-reason`}
                  >
                    {`Not available locally: ${localInfo?.reason ?? 'no local generator'}`}
                  </Typography>
                )}
              </Stack>
            )}
            {key === 'voiceover' && local && !missing && directorStepOn(steps, key) && (
              <KokoroVoiceSelect value={voice} onChange={onVoiceChange} disabled={disabled} />
            )}
          </Stack>
        );
      })}
      <Typography level="body-sm" data-testid="studio-production-direct-estimate">
        {estimate === null
          ? 'Cost estimate unavailable'
          : `Estimated cost: about ${formatDirectCredits(estimate.credits)} credits` +
            (estimate.partial ? ' (some steps could not be priced)' : '')}
      </Typography>
      {localNames.length > 0 && (
        <Typography level="body-xs" data-testid="studio-production-direct-local-steps">
          {`Runs locally on this computer (0 credits): ${localNames.join(', ')}`}
        </Typography>
      )}
      {director && (
        <Typography level="body-xs" data-testid="studio-production-direct-director-cost">
          {director.local
            ? `The director (storyboard and orchestration) runs on ${director.model} on this computer (0 credits).`
            : `The director (storyboard and orchestration) runs on ${director.model} and is not free: ` +
              (director.holdCredits === null
                ? 'its cost could not be priced.'
                : `allow about ${formatDirectCredits(director.holdCredits)} credits per request.`) +
              (writesScenes && typeof director.sceneCredits === 'number'
                ? ` Reading the project and writing the scenes adds roughly ${formatDirectCredits(director.sceneCredits * plan.shots)} credits.`
                : '')}
        </Typography>
      )}
      {folderLinked && (
        <Typography level="body-xs" data-testid="studio-production-direct-folder-sent">
          {folderSentText(writesScenes, director)}
        </Typography>
      )}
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
      <Typography level="body-xs" sx={{ color: studioColor('text-muted') }}>
        {`Based on about ${plan.shots} shots; the final cost depends on the storyboard and any retries.`}
      </Typography>
    </Stack>
  );
}

/**
 * Direct with AI, as web Studio's Direct dialog: a brief, the steps to run with a cost estimate, and for an ad an
 * optional product photo. A production already being directed reopens that session instead, as web Studio's stored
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
  const [dialog, setDialog] = useState<Dialog>({ status: 'closed' });
  const [brief, setBrief] = useState('');
  const [steps, setSteps] = useState<DirectorSteps>({});
  const [modes, setModes] = useState<DirectStepModes>({});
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
    setModes(result.value.local ? usableDirectModes(result.value.modes, result.value.local) : {});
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
    if (!trimmed || starting) return;
    setStarting(true);
    setError(null);
    try {
      const result = await api.start({
        id: productionId,
        brief: trimmed,
        steps,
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
  const localUse = state ? localProjectUse(state, modes, steps) : undefined;

  const element = (
    <>
      {state && (
        <Modal open onClose={close}>
          <ModalDialog
            sx={{ width: 520, maxWidth: '100%', overflowY: 'auto' }}
            data-testid="studio-production-direct-dialog"
          >
            <DialogTitle>Direct this production</DialogTitle>
            <DialogContent>
              <Stack spacing={1.5}>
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
                <StepsPicker
                  state={state}
                  steps={steps}
                  onChange={setSteps}
                  modes={modes}
                  onModesChange={setModes}
                  disabled={starting}
                  voice={voice}
                  onVoiceChange={setVoice}
                  payer={payer}
                  folderLinked={folder !== null}
                />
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
                    <Typography level="body-xs" sx={{ color: studioColor('text-muted') }}>
                      Images become the product photo. Other files and a project folder give the director ideas for the
                      shots.
                    </Typography>
                  </Stack>
                )}
                <Typography level="body-xs" sx={{ color: studioColor('text-muted') }}>
                  {localDirectSteps(modes).length > 0
                    ? 'The director writes the shots, then asks before each cloud step that spends credits; local steps run without asking.'
                    : 'The director writes the shots, then asks before each step that spends credits.'}
                </Typography>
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
                disabled={!brief.trim() || photoBusy}
                onClick={() => void start()}
                data-agent-approval="Start directing this production with the selected settings."
                data-testid="studio-production-direct-submit-btn"
              >
                {existing ? 'Start a new direction' : 'Direct'}
              </Button>
              <Button
                variant="plain"
                color="neutral"
                disabled={starting || photoBusy}
                type="button"
                data-agent-dialog-setup=""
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
