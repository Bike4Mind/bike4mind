import { useEffect, useRef, useState, type ReactNode } from 'react';
import Button from '@mui/joy/Button';
import DialogActions from '@mui/joy/DialogActions';
import DialogContent from '@mui/joy/DialogContent';
import DialogTitle from '@mui/joy/DialogTitle';
import Modal from '@mui/joy/Modal';
import ModalDialog from '@mui/joy/ModalDialog';
import Stack from '@mui/joy/Stack';
import Typography from '@mui/joy/Typography';
import { useTheme } from '@mui/joy/styles';
import { sameDirectorSteps, type DirectorSteps } from '@bike4mind/common';
import {
  LOCAL_TOOLS_MODES,
  directBalanceWarning,
  formatDirectCredits,
  localToolSteps,
  type DirectEstimate,
  type DirectorPricing,
} from '@shared/directSteps';
import type { AccountSelection, BillingAccount } from '@shared/account';
import { DEFAULT_KOKORO_VOICE } from '@shared/kokoroVoices';
import type { ProductionTemplateId } from '@shared/productionTemplates';
import type {
  ProductionContextFile,
  ProductionDetail,
  ProductionDirectApi,
  ProductionDirectState,
} from '@shared/productions';
import { ClapperIcon } from '../../icons';
import { desktopStudioVariables, studioColor } from '../design/studioTokens';
import {
  DirectFields,
  initialSource,
  runChoices,
  useDirectSaver,
  withProjectBrief,
  type ProductContextApi,
  type Source,
} from './DirectFields';

/** Opens a directed session beside the editor; `prompt` is its first turn, absent when continuing one. */
export type OnDirected = (sessionId: string, prompt?: string) => void | Promise<void>;

type Dialog = { status: 'loading' } | { status: 'ready'; state: ProductionDirectState } | { status: 'closed' };

const errorText = (cause: unknown) => (cause instanceof Error ? cause.message : String(cause));

export type DirectLauncher = {
  /** Opens the production's directed session when it has one, else the dialog; `fresh` always asks for a new brief. */
  open: (options?: { fresh?: boolean }) => Promise<void>;
  loading: boolean;
  active: boolean;
  error: string | null;
  /** The dialog. Render it outside the editor's keyed workspace, which a project import remounts. */
  element: ReactNode;
};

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

/**
 * Direct with AI: a brief, for an ad optional product context, where to generate, and the steps with a cost estimate.
 * A production already being directed reopens that session instead, as web Studio's stored Direct chat; a fresh open
 * starts a new direction.
 */
export function useDirectLauncher({
  productionId,
  onDirected,
  api = window.b4m.productionDirect,
  library = window.b4m.productions,
  onProjectImported,
  beforeOpen,
  onClosed,
  selection = () => window.b4m.account.getSelection(true),
}: {
  /** The selected payer and its balance, to warn before a run it cannot cover. */
  selection?: () => Promise<AccountSelection>;
  productionId: string;
  onDirected: OnDirected;
  api?: ProductionDirectApi;
  library?: ProductContextApi;
  /** The production as saved after the user applied the linked folder's scan to the brand kit. */
  onProjectImported?: (detail: ProductionDetail) => void;
  /** Saves edits pending elsewhere, so the dialog never opens with older ones; resolves to why it could not. */
  beforeOpen?: () => Promise<string | null>;
  /** The dialog closed, by a cancel or a started run; what it shows may have changed. */
  onClosed?: () => void;
}): DirectLauncher {
  const mode = useTheme().palette.mode;
  const [dialog, setDialog] = useState<Dialog>({ status: 'closed' });
  const [brief, setBrief] = useState('');
  const [steps, setSteps] = useState<DirectorSteps>({});
  const [source, setSource] = useState<Source>('cloud');
  const [voice, setVoice] = useState(DEFAULT_KOKORO_VOICE);
  const [look, setLook] = useState<ProductionTemplateId | null>(null);
  const [contextFiles, setContextFiles] = useState<ProductionContextFile[]>([]);
  const [productIds, setProductIds] = useState<string[]>([]);
  const [folder, setFolder] = useState<string | null>(null);
  const [starting, setStarting] = useState(false);
  const [closing, setClosing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // A start or close mid-upload would drop the photo, or set it into a dialog already gone.
  const [photoBusy, setPhotoBusy] = useState(false);
  const [payer, setPayer] = useState<BillingAccount | null>(null);
  const saver = useDirectSaver(api, productionId, setError);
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
    if (dialog.status !== 'closed') return;
    setError(null);
    setPayer(null);
    setDialog({ status: 'loading' });
    const unsaved = beforeOpen ? await beforeOpen() : null;
    const dialogSaveError = await saver.settled();
    const saveError = unsaved ?? dialogSaveError;
    if (saveError) {
      setError(`Your last edit was not saved: ${saveError}`);
      setDialog({ status: 'closed' });
      return;
    }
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
    setSource(initialSource(result.value));
    setVoice(result.value.voice ?? DEFAULT_KOKORO_VOICE);
    setLook(result.value.look ?? null);
    setContextFiles(result.value.files ?? []);
    setProductIds(result.value.productFileIds ?? []);
    const linked = await (library as Partial<ProductContextApi> | undefined)
      ?.linkedFolder?.({ id: productionId })
      .catch(() => null);
    setFolder(linked?.ok ? linked.value : null);
    setDialog({ status: 'ready', state: result.value });
  };

  const state = dialog.status === 'ready' ? dialog.state : null;
  const existing = state?.session ?? null;
  const run = state
    ? runChoices(state, steps, source, { folder, look, files: contextFiles, savedProductIds: productIds })
    : null;

  // The Brief tab shows these too, so closing without a run keeps what was typed and chosen.
  const close = async () => {
    if (starting || closing || photoBusy || !state || !run) return;
    setClosing(true);
    try {
      const sourceChanged = !!source && source !== initialSource(state);
      const stepsChanged = !sameDirectorSteps(steps, state.steps);
      const nextSteps = source === 'local' && state.local ? localToolSteps(steps, state.local) : steps;
      const edited = {
        ...(brief.trim() !== state.brief.trim() ? { brief: brief.trim() } : {}),
        ...((stepsChanged || sourceChanged) && !sameDirectorSteps(nextSteps, state.steps) ? { steps: nextSteps } : {}),
        ...(voice !== (state.voice ?? DEFAULT_KOKORO_VOICE) ? { voice } : {}),
        ...(sourceChanged ? { modes: source === 'local' ? LOCAL_TOOLS_MODES : {} } : {}),
        ...(look !== (state.look ?? null) ? { look } : {}),
      };
      if (Object.keys(edited).length > 0) void saver.save(edited);
      const failure = await saver.settled();
      if (failure) {
        setError(failure);
        return;
      }
      setDialog({ status: 'closed' });
      onClosed?.();
    } finally {
      setClosing(false);
    }
  };

  const start = async () => {
    const trimmed = brief.trim();
    if (!trimmed || starting || closing || photoBusy || !source || !state || !run) return;
    setStarting(true);
    setError(null);
    try {
      // Start only ever sets a look, so clearing one is a save that has to land first.
      if (!look && state.look) void saver.save({ look: null });
      const failure = await saver.settled();
      if (failure) {
        setError(failure);
        return;
      }
      const images = contextFiles.filter(file => file.image).map(file => file.fileId);
      const others = contextFiles.filter(file => !file.image).map(file => file.fileId);
      const result = await api.start({
        id: productionId,
        brief: trimmed,
        steps: run.runSteps,
        ...(state.local || state.modes ? { modes: source === 'local' ? LOCAL_TOOLS_MODES : {} } : {}),
        ...(source === 'local' ? { voice } : {}),
        ...(look ? { look } : {}),
        ...(state.template !== 'short_film' && images.length > 0 ? { productFileIds: images } : {}),
        ...(others.length > 0 ? { contextFileIds: others } : {}),
      });
      if (!result.ok) {
        setError(result.error.message);
        return;
      }
      // The session exists now; its first send is shown beside the button if it fails, not behind a spinner.
      setDialog({ status: 'closed' });
      setStarting(false);
      onClosed?.();
      await onDirected(result.value.sessionId, result.value.prompt);
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      setStarting(false);
    }
  };

  const element = (
    <>
      {state && run && (
        <Modal open onClose={() => void close()}>
          <ModalDialog
            // Portalled out of StudioScope, so the dialog declares the tokens itself.
            sx={{ ...desktopStudioVariables(mode), width: '32.5rem', maxWidth: '100%', overflow: 'hidden' }}
            data-testid="studio-production-direct-dialog"
          >
            <DialogTitle>Direct this production</DialogTitle>
            <DialogContent sx={{ overflowY: 'auto', minHeight: 0, mx: -0.5, px: 0.5 }}>
              <Stack spacing={2}>
                <DirectFields
                  idPrefix="studio-production-direct"
                  briefTestId="studio-production-direct-brief-input"
                  brief={brief}
                  onBrief={setBrief}
                  disabled={starting || closing}
                  productionId={productionId}
                  library={library}
                  state={state}
                  steps={steps}
                  onSteps={setSteps}
                  source={source}
                  onSource={setSource}
                  voice={voice}
                  onVoice={setVoice}
                  look={look}
                  onLook={setLook}
                  files={contextFiles}
                  onFiles={files => {
                    setContextFiles(files);
                    void saver.save({ files }).then(result => {
                      if (!result.ok) setContextFiles(current => (current === files ? contextFiles : current));
                    });
                  }}
                  savedProductIds={productIds}
                  onRemoveProduct={fileId => {
                    setProductIds(ids => ids.filter(id => id !== fileId));
                    void saver.save({ removeProductId: fileId }).then(result => {
                      if (!result.ok) setProductIds(ids => [...ids, fileId]);
                    });
                  }}
                  folder={folder}
                  onFolder={setFolder}
                  onBusyChange={setPhotoBusy}
                  onProjectBrief={project => setBrief(current => withProjectBrief(current, project))}
                  {...(onProjectImported ? { onProjectImported } : {})}
                />
                <CostLines estimate={run.estimate} director={state.pricing.director} payer={payer} />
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
                disabled={!brief.trim() || photoBusy || closing || !source}
                onClick={() => void start()}
                data-testid="studio-production-direct-submit-btn"
              >
                {existing ? 'Start a new direction' : 'Direct'}
              </Button>
              <Button
                variant="plain"
                color="neutral"
                disabled={starting || photoBusy}
                loading={closing}
                onClick={() => void close()}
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
    active: dialog.status !== 'closed',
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
    </>
  );
}
