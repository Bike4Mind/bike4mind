import { memo, useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import Box from '@mui/joy/Box';
import Button from '@mui/joy/Button';
import Dropdown from '@mui/joy/Dropdown';
import Menu from '@mui/joy/Menu';
import MenuButton from '@mui/joy/MenuButton';
import MenuItem from '@mui/joy/MenuItem';
import IconButton from '@mui/joy/IconButton';
import Input from '@mui/joy/Input';
import Stack from '@mui/joy/Stack';
import Textarea from '@mui/joy/Textarea';
import Tooltip from '@mui/joy/Tooltip';
import Typography from '@mui/joy/Typography';
import { isStudioLocalFileId, type ProductionAction, type StudioShot, type StudioTimeline } from '@bike4mind/common';
import type { ProductionAsset } from '@shared/productions';
import { ArrowUpIcon, CloseIcon, PlusIcon, SparkIcon, SpeakerIcon, TrashIcon, VideoIcon } from '../../icons';
import { studioColor, studioMicroLabelSx, studioPanelSx, studioRadius } from '../design/studioTokens';
import {
  addShot,
  chooseTake,
  moveShot,
  removeShot,
  removeTake,
  sendShotsToTimeline,
  shotTimelineFileId,
  takeFromFile,
  updateShot,
  type StudioShotPatch,
} from './shotListEdits';
import type { ProductionActions } from './useProductionEditing';

type ShotsChange = (change: (shots: StudioShot[]) => StudioShot[]) => void;

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** A text field that commits on blur (and Enter for one line), so typing does not save on every key. */
function CommitText({
  value,
  label,
  placeholder,
  multiline,
  disabled,
  testId,
  onCommit,
  startDecorator,
}: {
  value: string;
  label: string;
  placeholder?: string;
  multiline?: boolean;
  disabled: boolean;
  testId: string;
  onCommit: (value: string) => void;
  startDecorator?: ReactNode;
}) {
  const [draft, setDraft] = useState(value);
  useEffect(() => setDraft(value), [value]);
  const commit = () => {
    if (draft !== value) onCommit(draft);
  };
  const shared = {
    size: 'sm' as const,
    value: draft,
    disabled,
    placeholder,
    onBlur: commit,
    onChange: (event: { target: { value: string } }) => setDraft(event.target.value),
  };
  return multiline ? (
    <Textarea
      {...shared}
      minRows={2}
      maxRows={5}
      slotProps={{ textarea: { 'aria-label': label, 'data-testid': testId } }}
    />
  ) : (
    <Input
      {...shared}
      startDecorator={startDecorator}
      onKeyDown={event => {
        if (event.key === 'Enter') (event.target as HTMLInputElement).blur();
      }}
      slotProps={{ input: { 'aria-label': label, 'data-testid': testId } }}
    />
  );
}

function TakeView({ asset, testId }: { asset: ProductionAsset | undefined; testId: string }) {
  const frame = {
    width: 160,
    height: 100,
    flexShrink: 0,
    overflow: 'hidden',
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    borderRadius: studioRadius('sm'),
    border: `1px solid ${studioColor('hairline')}`,
    bgcolor: studioColor('sunken'),
    color: studioColor('text-muted'),
  };
  if (asset?.url && asset.mediaKind === 'image') {
    return (
      <Box sx={frame} data-testid={testId}>
        <Box component="img" src={asset.url} alt="" sx={{ width: '100%', height: '100%', objectFit: 'cover' }} />
      </Box>
    );
  }
  if (asset?.url && asset.mediaKind === 'video') {
    return (
      <Box sx={frame} data-testid={testId}>
        <Box
          component="video"
          src={asset.url}
          muted
          loop
          playsInline
          preload="metadata"
          onMouseEnter={event => void event.currentTarget.play().catch(() => undefined)}
          onMouseLeave={event => event.currentTarget.pause()}
          sx={{ width: '100%', height: '100%', objectFit: 'cover' }}
        />
      </Box>
    );
  }
  if (asset?.localOnly) {
    return (
      <Box
        sx={{ ...frame, flexDirection: 'column', gap: 0.5, p: 1, textAlign: 'center' }}
        data-testid={`${testId}-local-missing`}
      >
        <VideoIcon />
        <Typography level="body-xs" sx={{ color: studioColor('text-muted') }}>
          Only on the computer that made it
        </Typography>
      </Box>
    );
  }
  return (
    <Box sx={frame} data-testid={`${testId}-placeholder`}>
      <VideoIcon />
    </Box>
  );
}

type ShotRowProps = {
  shot: StudioShot;
  index: number;
  count: number;
  asset: ProductionAsset | undefined;
  disabled: boolean;
  actionsBlocked: string | undefined;
  running: ProductionAction | null;
  /** Project screenshots (Files ids), best first. */
  screens: readonly string[];
  onEdit: ShotsChange;
  onAction: (action: ProductionAction) => void;
};

const screenLabel = (index: number) => (index === 0 ? 'Project page, top' : `Project page, section ${index + 1}`);

const ShotRow = memo(function ShotRow({
  shot,
  index,
  count,
  asset,
  disabled,
  actionsBlocked,
  running,
  screens,
  onEdit,
  onAction,
}: ShotRowProps) {
  const testId = `production-shot-${shot.id}`;
  const shownFileId = shot.chosenFileId ?? shot.clipFileId;
  const takeIndex = shownFileId ? shot.fileIds.indexOf(shownFileId) : -1;
  const takeCount = shot.fileIds.length;
  const patch = (fields: StudioShotPatch) => onEdit(shots => updateShot(shots, shot.id, fields));
  const step = (offset: -1 | 1) => {
    const next = shot.fileIds[takeIndex + offset];
    if (next) onEdit(shots => chooseTake(shots, shot.id, next));
  };
  const isRunning = (kind: ProductionAction['kind']) =>
    running !== null && running.kind === kind && 'shotId' in running && running.shotId === shot.id;
  const actionDisabled = disabled || running !== null || actionsBlocked !== undefined;
  const localTake = !!shot.chosenFileId && isStudioLocalFileId(shot.chosenFileId);

  return (
    <Stack
      direction="row"
      spacing={1.5}
      sx={{ py: 1.5, borderTop: index === 0 ? 0 : `1px solid ${studioColor('hairline')}` }}
      data-testid={testId}
    >
      <Stack spacing={0.75} alignItems="center">
        <TakeView asset={asset} testId={`${testId}-take`} />
        <Stack direction="row" alignItems="center" spacing={0.5}>
          <IconButton
            size="sm"
            variant="plain"
            color="neutral"
            aria-label="Previous take"
            disabled={disabled || takeIndex <= 0}
            onClick={() => step(-1)}
            sx={{ '& svg': { transform: 'rotate(-90deg)' } }}
            data-testid={`${testId}-prev-take-btn`}
          >
            <ArrowUpIcon />
          </IconButton>
          <Typography level="body-xs" sx={{ color: studioColor('text-muted') }} data-testid={`${testId}-take-label`}>
            {takeCount === 0
              ? 'No takes'
              : takeIndex < 0
                ? `${takeCount} ${takeCount === 1 ? 'take' : 'takes'}`
                : `Take ${takeIndex + 1} of ${takeCount}`}
          </Typography>
          <IconButton
            size="sm"
            variant="plain"
            color="neutral"
            aria-label="Next take"
            disabled={disabled || takeIndex < 0 || takeIndex >= shot.fileIds.length - 1}
            onClick={() => step(1)}
            sx={{ '& svg': { transform: 'rotate(90deg)' } }}
            data-testid={`${testId}-next-take-btn`}
          >
            <ArrowUpIcon />
          </IconButton>
          {shot.chosenFileId && shot.fileIds.length > 1 && (
            <Tooltip title="Drop this take" size="sm">
              <IconButton
                size="sm"
                variant="plain"
                color="neutral"
                aria-label="Drop this take"
                disabled={disabled}
                onClick={() => {
                  const chosen = shot.chosenFileId;
                  if (chosen) onEdit(shots => removeTake(shots, shot.id, chosen));
                }}
                sx={{ color: studioColor('text-muted') }}
                data-testid={`${testId}-drop-take-btn`}
              >
                <CloseIcon />
              </IconButton>
            </Tooltip>
          )}
        </Stack>
      </Stack>
      <Stack spacing={1} sx={{ flex: 1, minWidth: 0 }}>
        <Stack direction="row" spacing={0.5} alignItems="center">
          <Typography level="body-xs" sx={{ color: studioColor('text-muted'), width: 20 }}>
            {index + 1}
          </Typography>
          <Box sx={{ flex: 1, minWidth: 0 }}>
            <CommitText
              value={shot.title}
              label="Shot title"
              disabled={disabled}
              testId={`${testId}-title-input`}
              onCommit={title => patch({ title })}
            />
          </Box>
          <IconButton
            size="sm"
            variant="plain"
            color="neutral"
            aria-label={`Move ${shot.title} earlier`}
            disabled={disabled || index === 0}
            onClick={() => onEdit(shots => moveShot(shots, shot.id, -1))}
            data-testid={`${testId}-up-btn`}
          >
            <ArrowUpIcon />
          </IconButton>
          <IconButton
            size="sm"
            variant="plain"
            color="neutral"
            aria-label={`Move ${shot.title} later`}
            disabled={disabled || index === count - 1}
            onClick={() => onEdit(shots => moveShot(shots, shot.id, 1))}
            sx={{ '& svg': { transform: 'rotate(180deg)' } }}
            data-testid={`${testId}-down-btn`}
          >
            <ArrowUpIcon />
          </IconButton>
          <IconButton
            size="sm"
            variant="plain"
            color="neutral"
            aria-label={`Remove ${shot.title}`}
            disabled={disabled}
            onClick={() => onEdit(shots => removeShot(shots, shot.id))}
            data-testid={`${testId}-remove-btn`}
          >
            <TrashIcon />
          </IconButton>
        </Stack>
        <CommitText
          value={shot.prompt ?? ''}
          label="Shot prompt"
          placeholder="What the AI should picture for this shot"
          multiline
          disabled={disabled}
          testId={`${testId}-prompt-input`}
          onCommit={prompt => patch({ prompt })}
        />
        <CommitText
          value={shot.voiceLine ?? ''}
          label="Voice line"
          placeholder="What is said over this shot (optional)"
          startDecorator={
            <Box component="span" sx={{ display: 'inline-flex', color: studioColor('text-muted') }} title="Voice line">
              <SpeakerIcon />
            </Box>
          }
          disabled={disabled}
          testId={`${testId}-voice-line-input`}
          onCommit={voiceLine => patch({ voiceLine })}
        />
        <Stack direction="row" spacing={1} flexWrap="wrap" useFlexGap alignItems="center">
          <Button
            size="sm"
            variant="soft"
            color="neutral"
            startDecorator={<PlusIcon />}
            loading={isRunning('regenerate_shot')}
            disabled={actionDisabled || !shot.prompt}
            title={shot.prompt ? actionsBlocked : 'Give this shot a prompt first'}
            onClick={() => onAction({ kind: 'regenerate_shot', shotId: shot.id })}
            data-testid={`${testId}-add-take-btn`}
          >
            Add a take
          </Button>
          <Button
            size="sm"
            variant="soft"
            color="neutral"
            startDecorator={<SparkIcon />}
            loading={isRunning('animate_shot')}
            disabled={actionDisabled || !shot.chosenFileId || localTake}
            title={
              !shot.chosenFileId
                ? 'Choose a take first'
                : localTake
                  ? 'This take is only on this computer, so Animate (credits) cannot read it. Use Direct with Local tools selected.'
                  : actionsBlocked
            }
            onClick={() => onAction({ kind: 'animate_shot', shotId: shot.id })}
            data-testid={`${testId}-animate-btn`}
          >
            {shot.clipFileId ? 'Animate again' : 'Animate'}
          </Button>
          {screens.length > 0 && (
            <Dropdown>
              <MenuButton
                size="sm"
                variant="soft"
                color="neutral"
                disabled={disabled}
                data-testid={`${testId}-use-screen-btn`}
              >
                Use a project screenshot
              </MenuButton>
              <Menu placement="bottom-start">
                {screens.map((fileId, screenIndex) => (
                  <MenuItem
                    key={fileId}
                    selected={shot.chosenFileId === fileId}
                    onClick={() => onEdit(shots => takeFromFile(shots, shot.id, fileId))}
                    data-testid={`${testId}-use-screen-${screenIndex}-btn`}
                  >
                    {screenLabel(screenIndex)}
                  </MenuItem>
                ))}
              </Menu>
            </Dropdown>
          )}
        </Stack>
      </Stack>
    </Stack>
  );
});

/**
 * The production's shot list: each shot shows its chosen take (or its animated clip), steps through its other takes,
 * and asks the AI for one more take or an animation. Every edit goes to `onShotsChange`, which autosaves.
 */
export function ShotsBoard({
  shots,
  timeline,
  assets,
  disabled,
  actions,
  actionsBlocked,
  onShotsChange,
  onTimelineChange,
  screens = [],
}: {
  /** Project screenshots a shot can use as its take, best first. */
  screens?: readonly string[];
  shots: StudioShot[];
  timeline: StudioTimeline;
  assets: ReadonlyMap<string, ProductionAsset>;
  disabled: boolean;
  actions: ProductionActions;
  /** Why the AI actions cannot run right now (unsaved edits), if they cannot. */
  actionsBlocked: string | undefined;
  onShotsChange: (shots: StudioShot[]) => void;
  onTimelineChange: (timeline: StudioTimeline) => void;
}) {
  const [error, setError] = useState<string | null>(null);
  // Read through a ref so `edit` keeps its identity and the memoized rows skip re-rendering.
  const shotsRef = useRef(shots);
  useEffect(() => {
    shotsRef.current = shots;
  }, [shots]);
  const edit: ShotsChange = useCallback(
    change => {
      setError(null);
      try {
        const next = change(shotsRef.current);
        shotsRef.current = next;
        onShotsChange(next);
      } catch (caught) {
        setError(errorText(caught));
      }
    },
    [onShotsChange]
  );
  const { run: runAction } = actions;
  const run = useCallback((action: ProductionAction) => void runAction(action), [runAction]);

  const sendToTimeline = () => {
    setError(null);
    try {
      // A take not loaded yet is assumed visual: takes are images or clips unless the file says otherwise.
      const isVisual = (fileId: string) => {
        const kind = assets.get(fileId)?.mediaKind;
        return kind === undefined || kind === 'image' || kind === 'video';
      };
      onTimelineChange(sendShotsToTimeline(timeline, shots, isVisual));
    } catch (caught) {
      setError(errorText(caught));
    }
  };

  return (
    <Stack spacing={1} sx={{ ...studioPanelSx, p: 2 }} data-testid="production-shots-board">
      <Stack direction="row" alignItems="center" spacing={1}>
        <Typography sx={{ ...studioMicroLabelSx, flex: 1 }}>Shots</Typography>
        <Button
          size="sm"
          variant="outlined"
          color="neutral"
          disabled={disabled || shots.length === 0}
          onClick={sendToTimeline}
          data-testid="production-shots-send-btn"
        >
          Send shots to timeline
        </Button>
        <Button
          size="sm"
          variant="soft"
          startDecorator={<PlusIcon />}
          disabled={disabled}
          onClick={() => edit(addShot)}
          data-testid="production-shots-add-btn"
        >
          Shot
        </Button>
      </Stack>
      {error && (
        <Typography level="body-sm" sx={{ color: studioColor('danger') }} data-testid="production-shots-error">
          {error}
        </Typography>
      )}
      {actions.outcome && (
        <Typography
          level="body-sm"
          sx={{ color: actions.outcome.kind === 'error' ? studioColor('danger') : studioColor('text-secondary') }}
          data-testid="production-action-outcome"
        >
          {actions.outcome.message}
        </Typography>
      )}
      {shots.length === 0 ? (
        <Typography level="body-sm" sx={{ color: studioColor('text-secondary') }} data-testid="production-shots-empty">
          No shots yet. Add one, give it a prompt, and let the AI make its takes.
        </Typography>
      ) : (
        shots.map((shot, index) => {
          const fileId = shotTimelineFileId(shot);
          const shown = fileId ? assets.get(fileId) : undefined;
          // A clip that is not on this computer falls back to the shot's key frame when that one is.
          const keyFrame = shot.chosenFileId ? assets.get(shot.chosenFileId) : undefined;
          const asset = shown?.localOnly && !shown.url && keyFrame?.url ? keyFrame : shown;
          return (
            <ShotRow
              key={shot.id}
              shot={shot}
              index={index}
              count={shots.length}
              asset={asset}
              disabled={disabled}
              actionsBlocked={actionsBlocked}
              running={actions.running}
              screens={screens}
              onEdit={edit}
              onAction={run}
            />
          );
        })
      )}
    </Stack>
  );
}
