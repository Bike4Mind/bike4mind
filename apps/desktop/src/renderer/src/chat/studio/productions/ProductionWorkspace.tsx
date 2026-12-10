import { useCallback, useEffect, useMemo, useRef, useState, type SetStateAction } from 'react';
import Box from '@mui/joy/Box';
import Button from '@mui/joy/Button';
import CircularProgress from '@mui/joy/CircularProgress';
import IconButton from '@mui/joy/IconButton';
import Slider from '@mui/joy/Slider';
import Stack from '@mui/joy/Stack';
import Tooltip from '@mui/joy/Tooltip';
import Typography from '@mui/joy/Typography';
import {
  STUDIO_OUTPUT_ASPECT_RATIOS,
  shiftSyncedCaptions,
  studioTimelineFileIds,
  type ProductionAction,
  type StudioCompositionResponse,
  type StudioShot,
  type StudioTimeline,
} from '@bike4mind/common';
import type { ProductionDetail, ProductionEditorState, ProductionsEditingApi } from '@shared/productions';
import { PauseIcon, PlayIcon } from '../../icons';
import { studioColor, studioMicroLabelSx, studioPanelSx } from '../design/studioTokens';
import { ClipInspector } from './ClipInspector';
import { HookVariationButton } from './HookVariationButton';
import { AspectButton, aspectTestId } from './outputAspects';
import { SecondsField } from './SecondsField';
import { shotTimelineFileId } from './shotListEdits';
import { ShotsBoard } from './ShotsBoard';
import { formatTimecode } from './timelinePlayback';
import { addCaptionClip, setClipCrop, setTimelineDuration, toggleOutput } from './timelineEdits';
import TimelinePreview from './TimelinePreview';
import TimelineTracks, { type AddClipRequest } from './TimelineTracks';
import { useAutosave, useTimelineAutosave, type AutosaveStatus, type TimelineEditorIssue } from './useAutosave';
import { usePlaybackClock, usePlaybackTime, type PlaybackClock } from './usePlaybackClock';
import {
  useProductionActions,
  useProductionAssets,
  useProductionEditorState,
  useTimelineFiles,
  type ProductionActions,
} from './useProductionEditing';

const NEW_CAPTION_TEXT = 'New caption';

const STATUS_LABEL: Record<AutosaveStatus['kind'], string> = {
  saved: 'Saved',
  pending: 'Unsaved changes',
  saving: 'Saving...',
  invalid: 'Fix the issues below to save',
  error: 'Not saved',
};

/** The clip ids an issue path (`tracks.<i>.clips.<j>...`) points at, so the timeline can outline them. */
const invalidClipIdsOf = (timeline: StudioTimeline, issues: TimelineEditorIssue[]): Set<string> => {
  const ids = new Set<string>();
  for (const { path } of issues) {
    const [root, trackIndex, clips, clipIndex] = path;
    if (root !== 'tracks' || clips !== 'clips' || typeof trackIndex !== 'number' || typeof clipIndex !== 'number')
      continue;
    const clip = timeline.tracks[trackIndex]?.clips[clipIndex];
    if (clip) ids.add(clip.id);
  }
  return ids;
};

const combinedStatus = (timeline: AutosaveStatus, shots: AutosaveStatus): AutosaveStatus => {
  for (const kind of ['invalid', 'error', 'saving', 'pending'] as const) {
    if (timeline.kind === kind) return timeline;
    if (shots.kind === kind) return shots;
  }
  return { kind: 'saved' };
};

// Play/pause, timecode and seek: the only controls here that re-render on every clock tick.
export function PlaybackTransport({ clock, durationMs }: { clock: PlaybackClock; durationMs: number }) {
  const timeMs = usePlaybackTime(clock);
  const label = clock.isPlaying ? 'Pause' : 'Play';
  return (
    <>
      <Tooltip title={label} size="sm">
        <IconButton
          size="sm"
          variant="solid"
          color="primary"
          aria-label={label}
          data-testid="production-play-btn"
          onClick={clock.isPlaying ? clock.pause : clock.play}
        >
          {clock.isPlaying ? <PauseIcon /> : <PlayIcon />}
        </IconButton>
      </Tooltip>
      <Typography level="body-sm" data-testid="production-timecode" sx={{ fontVariantNumeric: 'tabular-nums' }}>
        {formatTimecode(timeMs)} / {formatTimecode(durationMs)}
      </Typography>
      <Slider
        size="sm"
        min={0}
        max={durationMs}
        step={10}
        value={timeMs}
        onChange={(_, value) => typeof value === 'number' && clock.seek(value)}
        sx={{ flex: 1, minWidth: '160px' }}
        slotProps={{ input: { 'aria-label': 'Playhead', 'data-testid': 'production-seek-slider' } }}
      />
    </>
  );
}

function AudioActions({
  shots,
  actions,
  blocked,
}: {
  shots: StudioShot[];
  actions: ProductionActions;
  blocked: string | undefined;
}) {
  if (shots.length === 0) return null;
  const hasVoiceLine = shots.some(shot => shot.voiceLine);
  const button = (action: ProductionAction, label: string, testId: string, unavailable?: string) => (
    <Button
      size="sm"
      variant="soft"
      color="neutral"
      loading={actions.running?.kind === action.kind}
      disabled={actions.running !== null || blocked !== undefined || unavailable !== undefined}
      title={unavailable ?? blocked}
      onClick={() => void actions.run(action)}
      data-testid={testId}
    >
      {label}
    </Button>
  );
  return (
    <Stack direction="row" spacing={1} flexWrap="wrap" useFlexGap data-testid="production-audio-actions">
      {button(
        { kind: 'regenerate_voiceover' },
        'Regenerate voiceover',
        'production-action-voiceover-btn',
        hasVoiceLine ? undefined : 'Give a shot a voice line first'
      )}
      {button({ kind: 'change_music' }, 'Change music', 'production-action-music-btn')}
      {button({ kind: 'add_sound_effects' }, 'Add sound effects', 'production-action-sfx-btn')}
    </Stack>
  );
}

type BodyProps = {
  api: ProductionsEditingApi;
  id: string;
  state: ProductionEditorState;
  syncs: number;
  actions: ProductionActions;
  onTimelineSaved: () => void;
  onDirtyChange: (dirty: boolean) => void;
  onUnsaveableChange: (unsaveable: boolean) => void;
  onCopyCreated: (copy: ProductionDetail) => void;
  onExitError: (message: string) => void;
  lockedByDirector: boolean;
};

function WorkspaceBody({
  api,
  id,
  state,
  syncs,
  actions,
  onTimelineSaved,
  onDirtyChange,
  onUnsaveableChange,
  onCopyCreated,
  onExitError,
  lockedByDirector,
}: BodyProps) {
  const [shots, setShots] = useState(state.shots);
  const [timeline, setTimelineState] = useState(state.timeline);
  // Every edit goes through here, so captions synced to a voice clip follow its audio when it moves.
  const setTimeline = useCallback(
    (update: SetStateAction<StudioTimeline>) =>
      setTimelineState(current =>
        shiftSyncedCaptions(current, typeof update === 'function' ? update(current) : update)
      ),
    []
  );
  const [editError, setEditError] = useState<string | null>(null);

  const assetIds = useMemo(() => {
    const ids = new Set(studioTimelineFileIds(timeline));
    for (const shot of shots) {
      const fileId = shotTimelineFileId(shot);
      if (fileId) ids.add(fileId);
    }
    return [...ids];
  }, [timeline, shots]);
  const assets = useProductionAssets(api, assetIds, syncs);
  const { files, context, reportDuration } = useTimelineFiles(timeline, assets);

  const paused = actions.running !== null || lockedByDirector;
  const timelineSave = useTimelineAutosave(
    timeline,
    state.timeline,
    context,
    async next => {
      const result = await api.saveTimeline({ id, timeline: next });
      if (result.ok) onTimelineSaved();
      return result;
    },
    { paused, onExitError }
  );
  const shotsSave = useAutosave(shots, state.shots, next => api.saveShots({ id, shots: next }), {
    paused,
    onExitError,
  });
  // A re-read copy replaces only a draft with no edits; the autosaves move their baseline in the same commit, so the
  // merged copy is never sent back.
  const merged = useRef(state);
  useEffect(() => {
    if (merged.current === state) return;
    merged.current = state;
    if (!shotsSave.isDirty) setShots(state.shots);
    if (!timelineSave.isDirty) setTimelineState(state.timeline);
  }, [state, shotsSave.isDirty, timelineSave.isDirty]);
  const dirty = timelineSave.isDirty || shotsSave.isDirty;
  useEffect(() => onDirtyChange(dirty), [dirty, onDirtyChange]);
  useEffect(() => () => onDirtyChange(false), [onDirtyChange]);
  // An invalid draft is never sent on the way out, so leaving has to ask first.
  const unsaveable = timelineSave.unsaveable;
  useEffect(() => onUnsaveableChange(unsaveable), [unsaveable, onUnsaveableChange]);
  useEffect(() => () => onUnsaveableChange(false), [onUnsaveableChange]);
  const actionsBlocked = dirty ? 'Saving your latest edits first' : undefined;

  const clock = usePlaybackClock(timeline.durationMs);
  const [selectedClipId, setSelectedClipId] = useState<string | null>(null);
  const [outputId, setOutputId] = useState(timeline.outputs[0].id);
  const output = timeline.outputs.find(candidate => candidate.id === outputId) ?? timeline.outputs[0];
  const invalidClipIds = useMemo(
    () => invalidClipIdsOf(timeline, timelineSave.issues),
    [timeline, timelineSave.issues]
  );
  const status = combinedStatus(timelineSave.status, shotsSave.status);

  const onAdd = ({ kind }: AddClipRequest) => {
    if (kind !== 'captions') return;
    setEditError(null);
    try {
      const added = addCaptionClip(timeline, NEW_CAPTION_TEXT);
      setTimeline(added.timeline);
      setSelectedClipId(added.clipId);
    } catch (error) {
      setEditError(error instanceof Error ? error.message : String(error));
    }
  };

  const source = (): StudioCompositionResponse => ({
    ...state,
    shots,
    timeline,
    createdAt: new Date(state.createdAt),
    updatedAt: new Date(state.updatedAt),
  });

  return (
    <Stack spacing={2} data-testid="production-workspace" data-paused={paused}>
      <Stack direction="row" flexWrap="wrap" useFlexGap spacing={2} alignItems="flex-end">
        <SecondsField
          label="Length"
          valueMs={timeline.durationMs}
          disabled={paused}
          testId="production-length-input"
          onCommit={durationMs => setTimeline(current => setTimelineDuration(current, durationMs))}
        />
        <Stack spacing={0.5} sx={{ minWidth: 0 }}>
          <Typography sx={studioMicroLabelSx}>Output sizes</Typography>
          <Stack direction="row" spacing={0.5} flexWrap="wrap" useFlexGap role="group" aria-label="Output sizes">
            {STUDIO_OUTPUT_ASPECT_RATIOS.map(aspectRatio => (
              <AspectButton
                key={aspectRatio}
                ratio={aspectRatio}
                selected={timeline.outputs.some(candidate => candidate.aspectRatio === aspectRatio)}
                disabled={paused}
                onClick={() => setTimeline(current => toggleOutput(current, aspectRatio))}
                testId={`production-output-toggle-${aspectTestId(aspectRatio)}`}
              />
            ))}
          </Stack>
        </Stack>
        <HookVariationButton api={api} source={source} disabled={paused || dirty} onCreated={onCopyCreated} />
        <Typography
          level="body-xs"
          sx={{
            ml: 'auto',
            color:
              status.kind === 'error' || status.kind === 'invalid' ? studioColor('danger') : studioColor('text-muted'),
          }}
          data-testid="production-autosave-status"
          data-status={status.kind}
        >
          {status.kind === 'error' ? `${STATUS_LABEL.error}: ${status.message}` : STATUS_LABEL[status.kind]}
        </Typography>
      </Stack>

      <ShotsBoard
        shots={shots}
        timeline={timeline}
        assets={assets}
        disabled={paused}
        actions={actions}
        actionsBlocked={actionsBlocked}
        onShotsChange={setShots}
        onTimelineChange={setTimeline}
      />

      <Box
        sx={{
          display: 'grid',
          gap: 2,
          gridTemplateColumns: { xs: 'minmax(0, 1fr)', lg: 'minmax(0, 1fr) 300px' },
          alignItems: 'start',
          pointerEvents: paused ? 'none' : undefined,
          opacity: paused ? 0.6 : 1,
        }}
      >
        <Stack spacing={1.5}>
          <TimelinePreview
            timeline={timeline}
            output={output}
            files={files}
            clock={clock}
            onSourceDuration={reportDuration}
            selectedClipId={selectedClipId}
            onCropChange={(clipId, rect) =>
              setTimeline(current => setClipCrop(current, clipId, output.aspectRatio, rect))
            }
          />
          <Stack direction="row" spacing={2} alignItems="center" flexWrap="wrap" useFlexGap>
            <PlaybackTransport clock={clock} durationMs={timeline.durationMs} />
            <Stack direction="row" spacing={0.5} flexWrap="wrap" useFlexGap role="group" aria-label="Preview size">
              {timeline.outputs.map(candidate => (
                <AspectButton
                  key={candidate.id}
                  ratio={candidate.aspectRatio}
                  selected={candidate.id === output.id}
                  onClick={() => setOutputId(candidate.id)}
                  testId={`production-preview-size-${aspectTestId(candidate.aspectRatio)}`}
                />
              ))}
            </Stack>
          </Stack>
        </Stack>
        <ClipInspector
          api={api}
          timeline={timeline}
          clipId={selectedClipId}
          files={files}
          sourceDurationsMs={context.sourceDurationsMs}
          onChange={setTimeline}
          onDeselect={() => setSelectedClipId(null)}
        />
      </Box>

      <Stack spacing={1.5} sx={{ ...studioPanelSx, p: 2 }} data-testid="production-timeline-panel">
        <AudioActions shots={shots} actions={actions} blocked={actionsBlocked} />
        {editError && (
          <Typography level="body-sm" sx={{ color: studioColor('danger') }} data-testid="production-timeline-error">
            {editError}
          </Typography>
        )}
        <Box sx={{ pointerEvents: paused ? 'none' : undefined }}>
          <TimelineTracks
            timeline={timeline}
            files={files}
            clock={clock}
            selectedClipId={selectedClipId}
            invalidClipIds={invalidClipIds}
            onSelect={setSelectedClipId}
            onChange={setTimeline}
            onSeek={clock.seek}
            onAdd={onAdd}
          />
        </Box>
        {timelineSave.issues.length > 0 && (
          <Box
            component="ul"
            sx={{ m: 0, pl: 2.25, color: studioColor('danger'), fontSize: '13px' }}
            data-testid="production-issues"
          >
            {timelineSave.issues.map((issue, index) => (
              <li key={`${issue.code}-${index}`}>{issue.message}</li>
            ))}
          </Box>
        )}
      </Stack>
    </Stack>
  );
}

/**
 * A production's shots, preview, timeline and clip inspector. Shots and timeline are local drafts that autosave on
 * their own. While an AI action runs nothing can be edited or saved; each call re-reads the production and, when the
 * server copy changed, the drafts start over from it. A new `syncSignal` (a director tool call) re-reads it in place.
 */
export function ProductionWorkspace({
  api,
  id,
  onTimelineSaved,
  onDirtyChange,
  onUnsaveableChange,
  onCopyCreated,
  onExitError,
  lockedByDirector = false,
  syncSignal = 0,
}: {
  api: ProductionsEditingApi;
  id: string;
  onTimelineSaved: () => void;
  onDirtyChange: (dirty: boolean) => void;
  /** The timeline draft has edits that cannot be saved until its issues are fixed. */
  onUnsaveableChange: (unsaveable: boolean) => void;
  onCopyCreated: (copy: ProductionDetail) => void;
  /** A save sent as the editor closed failed; this component is gone by then, so the caller shows it. */
  onExitError: (message: string) => void;
  /** The director is changing the production, so nothing here may be edited or saved. */
  lockedByDirector?: boolean;
  syncSignal?: number;
}) {
  const editor = useProductionEditorState(api, id);
  const actions = useProductionActions(api, id, editor.refresh);
  const { sync } = editor;
  const lastSignal = useRef(syncSignal);
  useEffect(() => {
    if (lastSignal.current === syncSignal) return;
    lastSignal.current = syncSignal;
    void sync();
  }, [syncSignal, sync]);

  if (editor.error) {
    return (
      <Stack direction="row" spacing={1} alignItems="center" data-testid="production-workspace-error">
        <Typography level="body-sm" sx={{ color: studioColor('danger') }}>
          {editor.error.message}
        </Typography>
        <Button size="sm" variant="plain" color="neutral" onClick={editor.retry}>
          Try again
        </Button>
      </Stack>
    );
  }
  if (!editor.state) {
    return (
      <Stack alignItems="center" sx={{ py: 4 }} data-testid="production-workspace-loading">
        <CircularProgress size="sm" />
      </Stack>
    );
  }
  return (
    <WorkspaceBody
      key={editor.version}
      api={api}
      id={id}
      state={editor.state}
      syncs={editor.syncs}
      actions={actions}
      onTimelineSaved={onTimelineSaved}
      onDirtyChange={onDirtyChange}
      onUnsaveableChange={onUnsaveableChange}
      onCopyCreated={onCopyCreated}
      onExitError={onExitError}
      lockedByDirector={lockedByDirector}
    />
  );
}
