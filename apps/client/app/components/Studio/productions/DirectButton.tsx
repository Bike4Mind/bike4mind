import { useCallback, useMemo, useState } from 'react';
import { Button, FormControl, FormLabel, Modal, ModalDialog, Stack, Textarea, Tooltip, Typography } from '@mui/joy';
import MovieCreationOutlinedIcon from '@mui/icons-material/MovieCreationOutlined';
import { toast } from 'sonner';
import {
  normalizeDirectorSteps,
  sameDirectorSteps,
  studioDirectorBriefing,
  type DirectorSteps,
  type StudioCompositionResponse,
} from '@bike4mind/common';
import { compositionErrorMessage, useUpdateStudioComposition } from '@client/app/hooks/data/studioCompositions';
import { useFeatureEnabled } from '@client/app/hooks/useFeatureEnabled';
import { directShotPlan } from './directEstimate';
import DirectStepsPicker from './DirectStepsPicker';
import ProductPhotoField, { type ProductPhoto } from './ProductPhotoField';
import { useDirectLaunch } from './useDirectLaunch';

const BRIEF_MAX_LENGTH = 1000;

const productLines = (picked: Pick<ProductPhoto, 'id'> | null, brandProducts: readonly string[]): string[] => {
  if (picked) return [`Product photo (Files id): ${picked.id}`];
  const [onFile] = brandProducts;
  // The shots already take the brand kit's product as their reference; saying so keeps a re-direct from stalling
  // on a request for a photo the production already has.
  return onFile ? [`Product photo: already in the brand kit (${onFile}); every shot uses it.`] : [];
};

// Without the names the director cannot pass a shot's characters to production_storyboard.
const characterLines = (characters: readonly { name: string }[]): string[] =>
  characters.length > 0
    ? [
        `Saved characters: ${characters.map(character => character.name).join(', ')}. Name the ones who appear in ` +
          "a shot in that shot's characters.",
      ]
    : [];

type LaunchCopy = { piece: string; placeholder: string; productPhoto: boolean };

const AD_COPY: LaunchCopy = {
  piece: 'ad',
  placeholder: 'A 20 second launch ad for our new running shoe',
  productPhoto: true,
};
const FILM_COPY: LaunchCopy = {
  piece: 'film',
  placeholder: 'A lighthouse keeper finds a message in a bottle addressed to her',
  productPhoto: false,
};

const sameBrief = (a: string, b: string): boolean => a.trim().toLowerCase() === b.trim().toLowerCase();

type DirectedShot = NonNullable<StudioCompositionResponse['shots']>[number];

// A template's starter shots have only a title and intent; a shot is part of an earlier ad once it has a prompt, a
// voice line or takes.
export const isAuthoredShot = (shot: DirectedShot): boolean =>
  Boolean(shot.prompt?.trim() || shot.voiceLine?.trim() || (shot.fileIds?.length ?? 0) > 0);

// A Direct launch on a production that already has shots is the user asking for a new ad; without saying so the
// storyboard tool refuses the new lines and the director reads the brief as a follow-up that keeps every shot. The
// replace is scoped to this message: the director carries it into later turns otherwise (a swap rebuilt the ad).
const redirectLines = (
  shots: readonly DirectedShot[],
  brief: string,
  savedBrief: string | undefined,
  piece: string
): string[] => {
  const shotCount = shots.filter(isAuthoredShot).length;
  return shotCount > 0 && !sameBrief(brief, savedBrief ?? '')
    ? [
        `It already has ${shotCount} shot${shotCount === 1 ? '' : 's'} from an earlier brief. This brief replaces ` +
          `that ${piece}: write a new storyboard for it with production_storyboard, passing rewriteLines: true and ` +
          'replace: true and no keep. That applies to this message only; on every later message keep each shot ' +
          'the user does not ask to change.',
      ]
    : [];
};

export const DIRECT_LABEL = 'Direct with AI';

/**
 * Why Direct cannot start, or undefined when it can. Directing runs on the agent executor, which only the org-wide
 * Agent Mode switch turns off; the personal Agent Mode toggle does not apply. Empty while settings load.
 */
export const useDirectUnavailableReason = (): string | undefined => {
  const { isAdminFeatureEnabled, isLoading } = useFeatureEnabled();
  if (isAdminFeatureEnabled('EnableAgentMode')) return undefined;
  return isLoading ? '' : 'Agent Mode is turned off for your organization';
};

type DirectComposition = Pick<StudioCompositionResponse, 'id' | 'brief' | 'brandKit' | 'shots'> &
  Partial<Pick<StudioCompositionResponse, 'template' | 'timeline' | 'directorSteps'>>;

/**
 * Starts Direct on an existing production through useDirectLaunch, adding the product photo, character and re-direct
 * lines. Resolves false (after a toast) when it could not start.
 */
export const useStartDirect = () => {
  const launchDirect = useDirectLaunch();

  return useCallback(
    async (
      composition: DirectComposition,
      brief: string,
      product: Pick<ProductPhoto, 'id'> | null = null,
      steps: DirectorSteps | undefined = composition.directorSteps
    ) => {
      const trimmedBrief = brief.trim();
      const copy = composition.template === 'short_film' ? FILM_COPY : AD_COPY;
      const { template, timeline } = composition;
      const briefing =
        template && timeline
          ? studioDirectorBriefing({ template, brief: composition.brief, timeline, directorSteps: steps })
          : steps && { template: 'ad_campaign' as const, steps };
      try {
        await launchDirect({
          compositionId: composition.id,
          brief: trimmedBrief,
          briefing,
          extraLines: [
            ...(copy.productPhoto ? productLines(product, composition.brandKit?.productFileIds ?? []) : []),
            ...characterLines(composition.brandKit?.characters ?? []),
            ...redirectLines(composition.shots ?? [], trimmedBrief, composition.brief?.summary, copy.piece),
          ],
        });
        return true;
      } catch (error) {
        toast.error(error instanceof Error ? error.message : 'Could not start directing. Please try again.');
        return false;
      }
    },
    [launchDirect]
  );
};

type DirectDialogProps = {
  composition: DirectComposition;
  open: boolean;
  onClose: () => void;
};

export const DirectDialog = ({ composition, open, onClose }: DirectDialogProps) => {
  const startDirect = useStartDirect();
  const [brief, setBrief] = useState(composition.brief?.summary ?? '');
  const [product, setProduct] = useState<ProductPhoto | null>(null);
  const [creating, setCreating] = useState(false);
  // Starting or closing mid-upload would drop the photo, or set it into a dialog already gone.
  const [photoBusy, setPhotoBusy] = useState(false);
  const [steps, setSteps] = useState<DirectorSteps>(composition.directorSteps ?? {});
  const updateComposition = useUpdateStudioComposition(composition.id);

  const trimmedBrief = brief.trim();
  const copy = composition.template === 'short_film' ? FILM_COPY : AD_COPY;
  const { template, timeline } = composition;
  const plan = useMemo(() => directShotPlan(template, timeline?.durationMs), [template, timeline?.durationMs]);

  const submit = async () => {
    if (!trimmedBrief || creating || photoBusy) return;
    setCreating(true);
    const directorSteps = normalizeDirectorSteps(steps);
    // The tools read the choices from the production on every call, so they must be saved before the run starts.
    if (!sameDirectorSteps(steps, composition.directorSteps)) {
      try {
        await updateComposition.mutateAsync({ directorSteps });
      } catch (error) {
        toast.error(compositionErrorMessage(error));
        setCreating(false);
        return;
      }
    }
    if (await startDirect(composition, trimmedBrief, product, directorSteps)) onClose();
    else setCreating(false);
  };

  return (
    <Modal open={open} onClose={creating || photoBusy ? undefined : onClose}>
      <ModalDialog
        data-testid="production-direct-dialog"
        sx={{ width: 480, maxWidth: '100%', maxHeight: '90vh', overflowY: 'auto' }}
      >
        <Typography level="title-md">Direct this production</Typography>
        <Stack spacing={2}>
          <FormControl required>
            <FormLabel>Brief</FormLabel>
            <Textarea
              minRows={3}
              value={brief}
              onChange={event => setBrief(event.target.value.slice(0, BRIEF_MAX_LENGTH))}
              placeholder={copy.placeholder}
              slotProps={{ textarea: { 'data-testid': 'production-direct-brief-input' } }}
            />
          </FormControl>
          <DirectStepsPicker steps={steps} onChange={setSteps} plan={plan} disabled={creating} />
          {copy.productPhoto && (
            <FormControl>
              <FormLabel>Product photo (optional)</FormLabel>
              <ProductPhotoField
                fileId={product?.id ?? null}
                thumbSize={56}
                disabled={creating}
                pickLabels={{ empty: 'Choose photo', set: 'Change photo' }}
                onChange={setProduct}
                onBusyChange={setPhotoBusy}
                testIdPrefix="production-direct-product"
                pickTestId="production-direct-product-pick-btn"
              />
            </FormControl>
          )}
          <Stack direction="row" spacing={1} justifyContent="flex-end">
            <Button
              variant="plain"
              color="neutral"
              onClick={onClose}
              disabled={creating || photoBusy}
              data-testid="production-direct-cancel-btn"
            >
              Cancel
            </Button>
            <Button
              onClick={() => void submit()}
              disabled={!trimmedBrief || photoBusy}
              loading={creating}
              data-testid="production-direct-submit-btn"
            >
              Direct
            </Button>
          </Stack>
        </Stack>
      </ModalDialog>
    </Modal>
  );
};

type DirectButtonProps = Pick<DirectDialogProps, 'composition'> & {
  /** The editor holds edits it cannot save on the way out, so leaving it would ask first. */
  blocked: boolean;
  label?: string;
  testId?: string;
};

/**
 * Opens Direct. Shown whenever Productions is; disabled with the reason while the org-wide Agent Mode switch is off
 * or while the editor's draft cannot be saved (leaving is blocked).
 */
const DirectButton = ({
  composition,
  blocked,
  label = DIRECT_LABEL,
  testId = 'production-direct-btn',
}: DirectButtonProps) => {
  const unavailableReason = useDirectUnavailableReason();
  const [open, setOpen] = useState(false);
  return (
    <>
      <Tooltip title={blocked ? 'Fix the issues in the editor before directing' : (unavailableReason ?? '')}>
        <span>
          <Button
            variant="solid"
            color="primary"
            size="sm"
            disabled={blocked || unavailableReason !== undefined}
            startDecorator={<MovieCreationOutlinedIcon fontSize="small" />}
            onClick={() => setOpen(true)}
            data-testid={testId}
          >
            {label}
          </Button>
        </span>
      </Tooltip>
      {open && <DirectDialog composition={composition} open onClose={() => setOpen(false)} />}
    </>
  );
};

export default DirectButton;
