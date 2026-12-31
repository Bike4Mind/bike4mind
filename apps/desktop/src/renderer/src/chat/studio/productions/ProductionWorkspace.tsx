import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode, type SetStateAction } from 'react';
import Box from '@mui/joy/Box';
import Button from '@mui/joy/Button';
import CircularProgress from '@mui/joy/CircularProgress';
import IconButton from '@mui/joy/IconButton';
import Slider from '@mui/joy/Slider';
import Stack from '@mui/joy/Stack';
import Tab from '@mui/joy/Tab';
import TabList from '@mui/joy/TabList';
import TabPanel from '@mui/joy/TabPanel';
import Tabs from '@mui/joy/Tabs';
import Tooltip from '@mui/joy/Tooltip';
import Typography from '@mui/joy/Typography';
import {
  STUDIO_OUTPUT_ASPECT_RATIOS,
  STUDIO_OUTPUT_DEFAULT_SIZES,
  shiftSyncedCaptions,
  type ProductionAction,
  type StudioCompositionResponse,
  type StudioTimeline,
  type StudioTimelineTrackKind,
} from '@bike4mind/common';
import type { ProductionDetail, ProductionEditorState, ProductionsEditingApi } from '@shared/productions';
import { PauseIcon, PlayIcon } from '../../icons';
import { studioColor, studioPanelSx } from '../design/studioTokens';
import { ClipInspector } from './ClipInspector';
import { buildClipMeta } from './clipMeta';
import { HookVariationButton } from './HookVariationButton';
import { InspectorPopover } from './InspectorPopover';
import { aspectTestId, aspectText, aspectTooltip, PreviewSizeTag, SizeChip } from './outputAspects';
import { defaultStage, PRODUCTION_STAGE_LABELS, PRODUCTION_STAGES, type ProductionStage } from './productionNavigation';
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
  timelineMediaFileIds,
  useProductionActions,
  useProductionAssets,
  useProductionEditorState,
  useTimelineFiles,
  type ProductionActions,
} from './useProductionEditing';

const NEW_CAPTION_TEXT = 'New caption';

/** What the workspace hands the editor's header row: the size chips, its save state and the live length. */
export type WorkspaceHeaderParts = { sizes: ReactNode; status: AutosaveStatus; durationMs: number };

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

/** The AI audio actions, placed in the timeline's lane headers. */
function useLaneActions(
  shots: readonly unknown[],
  hasVoiceLine: boolean,
  actions: ProductionActions,
  blocked?: string
) {
  if (shots.length === 0) return { laneAction: undefined, hiddenLaneActions: undefined };
  const button = (action: ProductionAction, label: string, testId: string, unavailable?: string) => (
    <Button
      key={testId}
      size="sm"
      variant="plain"
      color="neutral"
      sx={{ minHeight: 24, px: 0.75 }}
      loading={actions.running?.kind === action.kind}
      disabled={actions.running !== null || blocked !== undefined || unavailable !== undefined}
      title={unavailable ?? blocked}
      onClick={() => void actions.run(action)}
      data-testid={testId}
    >
      {label}
    </Button>
  );
  const noVoice = hasVoiceLine ? undefined : 'Give a shot a voice line first';
  const voice = (label: string) =>
    button({ kind: 'regenerate_voiceover' }, label, 'production-action-voiceover-btn', noVoice);
  const music = (label: string) => button({ kind: 'change_music' }, label, 'production-action-music-btn');
  const sfx = (label: string) => button({ kind: 'add_sound_effects' }, label, 'production-action-sfx-btn');
  return {
    laneAction: (kind: StudioTimelineTrackKind) =>
      kind === 'voice'
        ? voice('Regenerate')
        : kind === 'music'
          ? music('Change')
          : kind === 'sfx'
            ? sfx('Regenerate')
            : null,
    hiddenLaneActions: (kinds: StudioTimelineTrackKind[]) =>
      kinds.map(kind =>
        kind === 'voice'
          ? voice('+ Voiceover')
          : kind === 'music'
            ? music('+ Music')
            : kind === 'sfx'
              ? sfx('+ Sound effects')
              : null
      ),
  };
}

type StageProps = {
  renderHeader: (parts: WorkspaceHeaderParts | null) => ReactNode;
  /** Shown between the header and the stage tabs (the director lock, a save error). */
  notices?: ReactNode;
  /** Null until picked: the production then opens at its default stage. */
  stage: ProductionStage | null;
  onStageChange: (stage: ProductionStage) => void;
  /** The Brief stage's planning panels; `length` is the timeline's Length field, placed among them. */
  briefStage: (length: ReactNode) => ReactNode;
  exportStage: ReactNode;
};

type BodyProps = StageProps & {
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
  screens: readonly string[];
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
  screens,
  renderHeader,
  notices,
  stage,
  onStageChange,
  briefStage,
  exportStage,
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
    const ids = new Set(timelineMediaFileIds(timeline));
    for (const shot of shots) {
      const fileId = shotTimelineFileId(shot);
      if (fileId) ids.add(fileId);
      if (shot.chosenFileId) ids.add(shot.chosenFileId);
    }
    return [...ids];
  }, [timeline, shots]);
  const assets = useProductionAssets(api, assetIds, syncs, id);
  const { files, context, reportDuration } = useTimelineFiles(timeline, assets);
  const clipMeta = useMemo(() => buildClipMeta(timeline, shots, assets), [timeline, shots, assets]);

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
  const actionsBlocked = lockedByDirector
    ? 'The production is being changed'
    : dirty
      ? 'Saving your latest edits first'
      : undefined;

  // Fixed once from the stored production, so adding a clip does not move the user to another stage.
  const shown = stage ?? defaultStage(state.timeline, state.shots);
  useEffect(() => {
    if (stage === null) onStageChange(shown);
  }, [stage, shown, onStageChange]);

  const clock = usePlaybackClock(timeline.durationMs);
  const [selectedClipId, setSelectedClipId] = useState<string | null>(null);
  const [outputId, setOutputId] = useState(timeline.outputs[0].id);
  const output = timeline.outputs.find(candidate => candidate.id === outputId) ?? timeline.outputs[0];
  const invalidClipIds = useMemo(
    () => invalidClipIdsOf(timeline, timelineSave.issues),
    [timeline, timelineSave.issues]
  );
  const status = combinedStatus(timelineSave.status, shotsSave.status);
  const [timelineBox, setTimelineBox] = useState<HTMLDivElement | null>(null);
  const lanes = useLaneActions(
    shots,
    shots.some(shot => shot.voiceLine),
    actions,
    actionsBlocked
  );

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

  const sizes = (
    <Stack direction="row" spacing={0.75} role="group" aria-label="Output sizes" data-testid="production-output-sizes">
      {STUDIO_OUTPUT_ASPECT_RATIOS.map(aspectRatio => {
        const size =
          timeline.outputs.find(candidate => candidate.aspectRatio === aspectRatio) ??
          STUDIO_OUTPUT_DEFAULT_SIZES[aspectRatio];
        const pixels = `(${size.width}x${size.height})`;
        return (
          <SizeChip
            key={aspectRatio}
            ratio={aspectRatio}
            selected={timeline.outputs.some(candidate => candidate.aspectRatio === aspectRatio)}
            label={`${aspectText(aspectRatio)} ${pixels}`}
            tooltip={`${aspectTooltip(aspectRatio)} ${pixels}`}
            disabled={paused}
            onClick={() => setTimeline(current => toggleOutput(current, aspectRatio))}
            testId={`production-output-toggle-${aspectTestId(aspectRatio)}`}
          />
        );
      })}
    </Stack>
  );

  const length = (
    <SecondsField
      label="Length"
      valueMs={timeline.durationMs}
      disabled={paused}
      testId="production-length-input"
      onCommit={durationMs => setTimeline(current => setTimelineDuration(current, durationMs))}
    />
  );

  return (
    <Stack spacing={2} data-testid="production-workspace" data-paused={paused}>
      {renderHeader({ sizes, status, durationMs: timeline.durationMs })}
      {notices}
      <Tabs
        value={shown}
        onChange={(_, value) => typeof value === 'string' && onStageChange(value as ProductionStage)}
        sx={{ bgcolor: 'transparent', overflow: 'visible' }}
      >
        <TabList
          size="sm"
          variant="plain"
          aria-label="Production stages"
          sx={{ overflow: 'visible', pb: '2px' }}
          data-testid="production-stage-tabs"
        >
          {PRODUCTION_STAGES.map(value => (
            <Tab key={value} value={value} data-testid={`production-stage-tab-${value}`}>
              {PRODUCTION_STAGE_LABELS[value]}
            </Tab>
          ))}
        </TabList>
        {/* Every stage stays mounted: a draft typed in one keeps autosaving while another is shown. */}
        <TabPanel value="brief" keepMounted sx={{ px: 0 }} data-testid="production-stage-brief">
          {briefStage(length)}
        </TabPanel>
        <TabPanel value="shots" keepMounted sx={{ px: 0 }} data-testid="production-stage-shots">
          <ShotsBoard
            shots={shots}
            timeline={timeline}
            assets={assets}
            disabled={paused}
            actions={actions}
            actionsBlocked={actionsBlocked}
            onShotsChange={setShots}
            onTimelineChange={setTimeline}
            screens={screens}
          />
        </TabPanel>
        <TabPanel value="edit" keepMounted sx={{ px: 0 }} data-testid="production-stage-edit">
          <Stack spacing={1.5} sx={{ pointerEvents: paused ? 'none' : undefined, opacity: paused ? 0.6 : 1 }}>
            <Box sx={{ position: 'relative' }}>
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
              <PreviewSizeTag outputs={timeline.outputs} outputId={output.id} onChange={setOutputId} />
            </Box>
            <Stack direction="row" spacing={2} alignItems="center">
              <PlaybackTransport clock={clock} durationMs={timeline.durationMs} />
              <HookVariationButton api={api} source={source} disabled={paused || dirty} onCreated={onCopyCreated} />
            </Stack>
            <Stack
              ref={setTimelineBox}
              spacing={1.5}
              sx={{ ...studioPanelSx, p: 2, position: 'relative' }}
              data-testid="production-timeline-panel"
            >
              {editError && (
                <Typography
                  level="body-sm"
                  sx={{ color: studioColor('danger') }}
                  data-testid="production-timeline-error"
                >
                  {editError}
                </Typography>
              )}
              <TimelineTracks
                timeline={timeline}
                files={files}
                clipMeta={clipMeta}
                clock={clock}
                selectedClipId={selectedClipId}
                invalidClipIds={invalidClipIds}
                onSelect={setSelectedClipId}
                onChange={setTimeline}
                onSeek={clock.seek}
                onAdd={onAdd}
                laneAction={lanes.laneAction}
                hiddenLaneActions={lanes.hiddenLaneActions}
              />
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
              {selectedClipId && (
                <InspectorPopover
                  container={timelineBox}
                  clipId={selectedClipId}
                  layoutKey={timeline}
                  focusOnOpen
                  onClose={() => setSelectedClipId(null)}
                >
                  <ClipInspector
                    api={api}
                    timeline={timeline}
                    clipId={selectedClipId}
                    files={files}
                    sourceDurationsMs={context.sourceDurationsMs}
                    onChange={setTimeline}
                    onDeselect={() => setSelectedClipId(null)}
                  />
                </InspectorPopover>
              )}
            </Stack>
          </Stack>
        </TabPanel>
        <TabPanel value="export" keepMounted sx={{ px: 0 }} data-testid="production-stage-export">
          {exportStage}
        </TabPanel>
      </Tabs>
    </Stack>
  );
}

const NO_SCREENS: readonly string[] = [];

/**
 * A production's editor below its title: the header's size chips and save state, then one stage at a time (Brief,
 * Shots, Edit, Export). Shots and timeline are local drafts that autosave on their own. While an AI action runs
 * nothing can be edited or saved; each call re-reads the production and, when the server copy changed, the drafts
 * start over from it. A new `syncSignal` (a director tool call) re-reads it in place.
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
  screens = NO_SCREENS,
  ...stageProps
}: StageProps & {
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
  /** Project screenshots (Files ids) a shot can use as its take, best first. */
  screens?: readonly string[];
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
      <Stack spacing={2}>
        {stageProps.renderHeader(null)}
        <Stack direction="row" spacing={1} alignItems="center" data-testid="production-workspace-error">
          <Typography level="body-sm" sx={{ color: studioColor('danger') }}>
            {editor.error.message}
          </Typography>
          <Button size="sm" variant="plain" color="neutral" onClick={editor.retry}>
            Try again
          </Button>
        </Stack>
      </Stack>
    );
  }
  if (!editor.state) {
    return (
      <Stack spacing={2}>
        {stageProps.renderHeader(null)}
        <Stack alignItems="center" sx={{ py: 4 }} data-testid="production-workspace-loading">
          <CircularProgress size="sm" />
        </Stack>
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
      screens={screens}
      {...stageProps}
    />
  );
}
