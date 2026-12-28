import { useCallback, useId, useMemo, useRef, useState, type ReactNode } from 'react';
import Box from '@mui/joy/Box';
import Button from '@mui/joy/Button';
import Checkbox from '@mui/joy/Checkbox';
import FormControl from '@mui/joy/FormControl';
import FormHelperText from '@mui/joy/FormHelperText';
import FormLabel from '@mui/joy/FormLabel';
import Radio from '@mui/joy/Radio';
import RadioGroup from '@mui/joy/RadioGroup';
import Stack from '@mui/joy/Stack';
import Textarea from '@mui/joy/Textarea';
import Typography from '@mui/joy/Typography';
import { directorStepOn, type DirectorSteps } from '@bike4mind/common';
import { DIRECT_BRIEF_MAX_LENGTH } from '@shared/directPrompt';
import {
  DIRECT_STEPS,
  RENDERED_FRAMES_LABEL,
  allLocalDirectModes,
  directEstimate,
  directShotPlan,
  isDirectLocalStep,
  isOptionalDirectStep,
  localDirectSteps,
  localToolSteps,
  runsLocally,
  type DirectEstimate,
  type DirectLocalSteps,
  type DirectStepModes,
  type DirectorPricing,
} from '@shared/directSteps';
import type {
  ProductionContextFile,
  ProductionDetail,
  ProductionDirectApi,
  ProductionDirectSave,
  ProductionDirectState,
  ProductionsApi,
} from '@shared/productions';
import { ChevronIcon } from '../../icons';
import { studioColor } from '../design/studioTokens';
import { KokoroVoiceSelect } from './KokoroVoiceSelect';
import { ProductContextField } from './ProductContextField';
import type { LocalProjectUse } from './ProjectReview';
import { call } from './useProductions';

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

/** Where the run generates; null until chosen, when a saved local choice can no longer run here. */
export type Source = 'local' | 'cloud' | null;

function SourcePicker({
  idPrefix,
  local,
  source,
  onChange,
  disabled,
}: {
  idPrefix: string;
  /** Absent when main could not tell what runs here, so local tools are not offered. */
  local: DirectLocalSteps | undefined;
  source: Source;
  onChange: (source: Source) => void;
  disabled: boolean;
}) {
  const blocked = !!local && !local.images.available;
  const name = useId();
  return (
    <FormControl disabled={disabled} data-testid={`${idPrefix}-source`}>
      <FormLabel sx={{ typography: 'title-sm' }}>Generate using</FormLabel>
      <RadioGroup
        name={name}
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
              slotProps={{ input: { 'data-testid': `${idPrefix}-source-local-radio` } }}
            />
            {blocked && (
              <FormHelperText sx={{ ml: 3.5 }} data-testid={`${idPrefix}-source-local-reason`}>
                {local.images.reason ?? 'No local image generator'}
              </FormHelperText>
            )}
          </Box>
        )}
        <Radio
          size="sm"
          value="cloud"
          label="Bike4Mind"
          disabled={disabled}
          slotProps={{ input: { 'data-testid': `${idPrefix}-source-cloud-radio` } }}
        />
      </RadioGroup>
      {source === null && (
        <FormHelperText data-testid={`${idPrefix}-source-required`}>
          This production used local tools. Choose Bike4Mind to spend credits instead.
        </FormHelperText>
      )}
    </FormControl>
  );
}

function StepsPicker({
  idPrefix,
  steps,
  onChange,
  localSteps,
  unavailable,
  disabled,
}: {
  idPrefix: string;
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
    <Stack spacing={0.75} useFlexGap data-testid={`${idPrefix}-steps`}>
      <Button
        variant="plain"
        color="neutral"
        size="sm"
        aria-expanded={open}
        aria-controls={open ? listId : undefined}
        onClick={() => setOpen(current => !current)}
        startDecorator={<ChevronIcon open={open} />}
        sx={{ justifyContent: 'flex-start', mx: -0.5, px: 0.5 }}
        data-testid={`${idPrefix}-steps-toggle-btn`}
      >
        <Typography component="span" level="title-sm">
          Steps
        </Typography>
        <Typography
          component="span"
          level="body-xs"
          sx={{ ml: 1, color: studioColor('text-muted') }}
          data-testid={`${idPrefix}-steps-summary`}
        >
          {on === rows.length ? 'All steps' : `${on} of ${rows.length} steps`}
          {missing > 0 && <Typography color="warning">{`, ${missing} unavailable`}</Typography>}
        </Typography>
      </Button>
      {open && (
        <Stack id={listId} spacing={0.75}>
          {rows.map(({ key, label, optional, reason, checked }) => (
            <Stack key={key} direction="row" spacing={1} alignItems="center" flexWrap="wrap" useFlexGap>
              <Checkbox
                size="sm"
                label={label}
                checked={checked}
                disabled={disabled || !optional || !!reason}
                onChange={event => optional && onChange({ ...steps, [key]: event.target.checked })}
                slotProps={{ input: { 'data-testid': `${idPrefix}-step-${key}-checkbox` } }}
              />
              {reason && (
                <Typography
                  level="body-xs"
                  sx={{ color: studioColor('text-muted') }}
                  data-testid={`${idPrefix}-step-${key}-reason`}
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

/** The saved choice; null when it was local and local tools can no longer run here. */
export function initialSource({ local, modes }: Pick<ProductionDirectState, 'local' | 'modes'>): Source {
  if (!local || localDirectSteps(modes).length === 0) return 'cloud';
  return local.images.available ? 'local' : null;
}

/** What a run with these choices sends, and what it costs. */
export function runChoices(state: ProductionDirectState, steps: DirectorSteps, source: Source, folderLinked: boolean) {
  const localSteps = source === 'local' ? state.local : undefined;
  const modes: DirectStepModes = localSteps ? allLocalDirectModes(localSteps) : {};
  const runSteps = localSteps ? localToolSteps(steps, localSteps) : steps;
  const writesScenes = folderLinked && makesLocalClips(modes, runSteps);
  const plan = directShotPlan(state.template, state.durationMs);
  return {
    localSteps,
    modes,
    runSteps,
    writesScenes,
    localUse: localProjectUse(state, modes, runSteps),
    ...directEstimate(state.pricing, plan, runSteps, modes, writesScenes),
  };
}

export type ProductContextApi = Pick<ProductionsApi, 'image' | 'addContext' | 'clearLinkedFolder' | 'linkedFolder'> &
  Partial<Pick<ProductionsApi, 'projectScan' | 'importProject'>>;

/** Saves Direct's choices one at a time; `settled` waits for the last and resolves once to why it failed. */
export function useDirectSaver(
  api: ProductionDirectApi | undefined,
  productionId: string,
  onError: (message: string | null) => void
) {
  const queue = useRef<Promise<string | null>>(Promise.resolve(null));
  const report = useRef(onError);
  report.current = onError;
  const save = useCallback(
    (patch: Omit<ProductionDirectSave, 'id'>, after?: Promise<unknown>) => {
      const run = queue.current
        .then(() => after)
        .then(() => call(async () => api!.save({ id: productionId, ...patch })));
      queue.current = run.then(result => {
        const failed = result.ok ? null : result.error.message;
        report.current(failed);
        return failed;
      });
      return run;
    },
    [api, productionId]
  );
  // Reported once, or one refused save would block every later open of the dialog.
  const settled = useCallback(() => {
    const pending = queue.current;
    queue.current = pending.then(() => null);
    return pending;
  }, []);
  return useMemo(() => ({ save, settled }), [save, settled]);
}

/**
 * Direct's fields in order, shared by the dialog and the Brief tab: brief, product context (ads), where to
 * generate, and the steps.
 */
export function DirectFields({
  idPrefix,
  briefTestId,
  brief,
  onBrief,
  disabled,
  productionId,
  library,
  state,
  steps,
  onSteps,
  source,
  onSource,
  voice,
  onVoice,
  files,
  onFiles,
  savedProductIds,
  onRemoveProduct,
  folder,
  onFolder,
  onBusyChange,
  onProjectBrief,
  onProjectImported,
  extra,
}: {
  idPrefix: string;
  briefTestId: string;
  brief: string;
  onBrief: (brief: string) => void;
  disabled: boolean;
  productionId: string;
  library: ProductContextApi;
  /** Null while loading, or without the Direct bridge; only the brief shows then. */
  state: ProductionDirectState | null;
  steps: DirectorSteps;
  onSteps: (steps: DirectorSteps) => void;
  source: Source;
  onSource: (source: Source) => void;
  voice: string;
  onVoice: (voice: string) => void;
  /** Context files remembered on this computer. */
  files: ProductionContextFile[];
  onFiles: (files: ProductionContextFile[]) => void;
  /** Product images already saved on the production. */
  savedProductIds: string[];
  onRemoveProduct: (fileId: string) => void;
  folder: string | null;
  onFolder: (folder: string | null) => void;
  onBusyChange?: (busy: boolean) => void;
  onProjectBrief: (project: string) => void;
  onProjectImported?: (detail: ProductionDetail) => void;
  /** Fields only the Brief tab has, placed under the brief. */
  extra?: ReactNode;
}) {
  const briefId = useId();
  const run = state ? runChoices(state, steps, source, folder !== null) : null;
  const isAd = !!state && state.template !== 'short_film';
  const saved = isAd ? savedProductIds : [];
  const shown = [
    ...saved.map(
      fileId => files.find(file => file.fileId === fileId) ?? { fileId, name: 'Product image', image: true }
    ),
    ...files.filter(file => !saved.includes(file.fileId)),
  ];
  const changeFiles = (next: ProductionContextFile[]) => {
    const kept = new Set(next.map(file => file.fileId));
    saved.filter(fileId => !kept.has(fileId)).forEach(onRemoveProduct);
    onFiles([
      ...files.filter(file => saved.includes(file.fileId) && kept.has(file.fileId)),
      ...next.filter(file => !saved.includes(file.fileId)),
    ]);
  };
  return (
    <Stack spacing={2}>
      <Stack spacing={0.75}>
        <Typography component="label" htmlFor={briefId} level="title-sm">
          Brief
        </Typography>
        <Textarea
          minRows={3}
          maxRows={8}
          value={brief}
          disabled={disabled}
          placeholder="A 20 second launch ad for our new running shoe"
          onChange={event => onBrief(event.target.value.slice(0, DIRECT_BRIEF_MAX_LENGTH))}
          slotProps={{ textarea: { id: briefId, 'data-testid': briefTestId } }}
        />
      </Stack>
      {extra}
      {state && run && (
        <>
          {(isAd || folder !== null) && (
            <Stack spacing={0.75}>
              {isAd && (
                <Stack spacing={0.75} data-testid={`${idPrefix}-product`}>
                  <Typography level="title-sm">Product context (optional)</Typography>
                  <ProductContextField
                    idPrefix={idPrefix}
                    productionId={productionId}
                    api={library}
                    disabled={disabled}
                    files={shown}
                    {...(run.localUse ? { localUse: run.localUse } : {})}
                    onChange={changeFiles}
                    {...(onBusyChange ? { onBusyChange } : {})}
                    onFolderChange={onFolder}
                    onProjectBrief={onProjectBrief}
                    {...(onProjectImported ? { onProjectImported } : {})}
                  />
                </Stack>
              )}
              {folder !== null && (
                <Typography
                  level="body-xs"
                  sx={{ color: studioColor('text-muted') }}
                  data-testid={`${idPrefix}-folder-sent`}
                >
                  {folderSentText(run.writesScenes, state.pricing.director)}
                </Typography>
              )}
            </Stack>
          )}
          <Stack spacing={0.75}>
            <SourcePicker
              idPrefix={idPrefix}
              local={state.local}
              source={source}
              onChange={onSource}
              disabled={disabled}
            />
            {run.localSteps && directorStepOn(run.runSteps, 'voiceover') && (
              <KokoroVoiceSelect
                testId={`${idPrefix}-voice-select`}
                value={voice}
                onChange={onVoice}
                disabled={disabled}
              />
            )}
          </Stack>
          <StepsPicker
            idPrefix={idPrefix}
            steps={steps}
            onChange={onSteps}
            localSteps={run.localSteps}
            unavailable={run.unavailable}
            disabled={disabled}
          />
        </>
      )}
    </Stack>
  );
}
