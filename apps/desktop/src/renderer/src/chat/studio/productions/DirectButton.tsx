import { useMemo, useState } from 'react';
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
import Typography from '@mui/joy/Typography';
import { directorStepOn, type DirectorSteps } from '@bike4mind/common';
import { DIRECT_BRIEF_MAX_LENGTH } from '@shared/directPrompt';
import {
  DIRECT_STEPS,
  directEstimate,
  directShotPlan,
  formatDirectCredits,
  isOptionalDirectStep,
} from '@shared/directSteps';
import type { ProductionDirectApi, ProductionDirectState, ProductionsApi } from '@shared/productions';
import { studioColor } from '../design/studioTokens';
import { LibraryThumb } from './LibraryThumb';
import { useLibraryPicker } from './LibraryPicker';

/** Opens a directed session beside the editor; `prompt` is its first turn, absent when continuing one. */
export type OnDirected = (sessionId: string, prompt?: string) => void | Promise<void>;

type Dialog = { status: 'loading' } | { status: 'ready'; state: ProductionDirectState } | { status: 'closed' };

function StepsPicker({
  state,
  steps,
  onChange,
  disabled,
}: {
  state: ProductionDirectState;
  steps: DirectorSteps;
  onChange: (steps: DirectorSteps) => void;
  disabled: boolean;
}) {
  const plan = useMemo(() => directShotPlan(state.template, state.durationMs), [state.template, state.durationMs]);
  const { estimate, unavailable } = useMemo(
    () => directEstimate(state.pricing, plan, steps),
    [state.pricing, plan, steps]
  );
  return (
    <Stack spacing={1} data-testid="studio-production-direct-steps">
      <Typography level="title-sm">Steps</Typography>
      {DIRECT_STEPS.map(({ key, label, detail }) => {
        const optional = isOptionalDirectStep(key);
        const missing = optional && unavailable.has(key);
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
          </Stack>
        );
      })}
      <Typography level="body-sm" data-testid="studio-production-direct-estimate">
        {estimate === null
          ? 'Cost estimate unavailable'
          : `Estimated cost: about ${formatDirectCredits(estimate.credits)} credits` +
            (estimate.partial ? ' (some steps could not be priced)' : '')}
      </Typography>
      <Typography level="body-xs" sx={{ color: studioColor('text-muted') }}>
        {`Based on about ${plan.shots} shots; the final cost depends on the storyboard and any retries.`}
      </Typography>
    </Stack>
  );
}

/**
 * Direct with AI, as web Studio's Direct dialog: a brief, the steps to run with a cost estimate, and for an ad an
 * optional product photo. Starts a directed session for this production; one already directing it can be continued.
 */
export function DirectButton({
  productionId,
  disabled,
  onDirected,
  api = window.b4m.productionDirect,
  library = window.b4m.productions,
}: {
  productionId: string;
  disabled?: boolean;
  onDirected: OnDirected;
  api?: ProductionDirectApi;
  library?: Pick<ProductionsApi, 'libraryImages' | 'image'>;
}) {
  const [dialog, setDialog] = useState<Dialog>({ status: 'closed' });
  const [brief, setBrief] = useState('');
  const [steps, setSteps] = useState<DirectorSteps>({});
  const [product, setProduct] = useState<{ id: string; fileName: string } | null>(null);
  const [starting, setStarting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const { pick, picker } = useLibraryPicker(library);

  const open = async () => {
    setError(null);
    setProduct(null);
    setDialog({ status: 'loading' });
    const result = await api.state({ id: productionId }).catch((cause: unknown) => ({
      ok: false as const,
      error: { kind: 'failed' as const, message: cause instanceof Error ? cause.message : String(cause) },
    }));
    if (!result.ok) {
      setError(result.error.message);
      setDialog({ status: 'closed' });
      return;
    }
    setBrief(result.value.brief);
    setSteps(result.value.steps);
    setDialog({ status: 'ready', state: result.value });
  };

  const close = () => {
    if (!starting) setDialog({ status: 'closed' });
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
        ...(product ? { productFileId: product.id } : {}),
      });
      if (!result.ok) {
        setError(result.error.message);
        return;
      }
      await onDirected(result.value.sessionId, result.value.prompt);
      setDialog({ status: 'closed' });
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setStarting(false);
    }
  };

  const state = dialog.status === 'ready' ? dialog.state : null;
  const existing = state?.session ?? null;
  const isAd = state?.template !== 'short_film';

  return (
    <>
      <Button
        size="sm"
        disabled={disabled}
        loading={dialog.status === 'loading'}
        onClick={() => void open()}
        sx={{ flexShrink: 0, bgcolor: studioColor('accent'), '&:hover': { bgcolor: studioColor('accent-hover') } }}
        data-testid="studio-production-direct-btn"
      >
        Direct with AI
      </Button>
      {error && dialog.status === 'closed' && (
        <Typography level="body-xs" sx={{ color: studioColor('danger') }} data-testid="studio-production-direct-error">
          {error}
        </Typography>
      )}
      {state && (
        <Modal open onClose={close}>
          <ModalDialog
            sx={{ width: 520, maxWidth: '100%', overflowY: 'auto' }}
            data-testid="studio-production-direct-dialog"
          >
            <DialogTitle>Direct this production</DialogTitle>
            <DialogContent>
              <Stack spacing={1.5}>
                {existing && (
                  <Stack
                    direction="row"
                    spacing={1}
                    alignItems="center"
                    data-testid="studio-production-direct-existing"
                  >
                    <Typography level="body-sm" sx={{ flex: 1, minWidth: 0 }} noWrap>
                      Already directing in &quot;{existing.title}&quot;.
                    </Typography>
                    <Button
                      size="sm"
                      variant="outlined"
                      color="neutral"
                      disabled={starting}
                      onClick={() => {
                        setDialog({ status: 'closed' });
                        void onDirected(existing.sessionId);
                      }}
                      data-testid="studio-production-direct-continue-btn"
                    >
                      Continue it
                    </Button>
                  </Stack>
                )}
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
                <StepsPicker state={state} steps={steps} onChange={setSteps} disabled={starting} />
                {isAd && (
                  <Stack spacing={0.75} data-testid="studio-production-direct-product">
                    <Typography level="title-sm">Product photo (optional)</Typography>
                    <Stack direction="row" spacing={1} alignItems="center">
                      {product && (
                        <LibraryThumb
                          api={library}
                          fileId={product.id}
                          label={product.fileName}
                          size={48}
                          onRemove={starting ? undefined : () => setProduct(null)}
                          testId="studio-production-direct-product-thumb"
                        />
                      )}
                      <Button
                        size="sm"
                        variant="outlined"
                        color="neutral"
                        disabled={starting}
                        onClick={() =>
                          pick({
                            title: 'Choose the product photo',
                            multiple: false,
                            onPicked: ([image]) => image && setProduct({ id: image.id, fileName: image.fileName }),
                          })
                        }
                        data-testid="studio-production-direct-product-btn"
                      >
                        {product ? 'Change photo' : 'Choose photo'}
                      </Button>
                    </Stack>
                  </Stack>
                )}
                <Typography level="body-xs" sx={{ color: studioColor('text-muted') }}>
                  The director writes the shots, then asks before each step that spends credits.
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
                disabled={!brief.trim()}
                onClick={() => void start()}
                data-testid="studio-production-direct-submit-btn"
              >
                {existing ? 'Start a new direction' : 'Direct'}
              </Button>
              <Button
                variant="plain"
                color="neutral"
                disabled={starting}
                onClick={close}
                data-testid="studio-production-direct-cancel-btn"
              >
                Cancel
              </Button>
            </DialogActions>
          </ModalDialog>
        </Modal>
      )}
      {picker}
    </>
  );
}
