import { useCallback, useContext, useEffect, useMemo, useRef, useState, type SetStateAction } from 'react';
import { styled } from '@mui/system';
import { useBlocker } from '@tanstack/react-router';
import {
  Alert,
  Box,
  Button,
  CircularProgress,
  IconButton,
  Modal,
  ModalDialog,
  Slider,
  Stack,
  Tab,
  TabList,
  TabPanel,
  Tabs,
  Tooltip,
  Typography,
} from '@mui/joy';
import PauseRoundedIcon from '@mui/icons-material/PauseRounded';
import PlayArrowRoundedIcon from '@mui/icons-material/PlayArrowRounded';
import { toast } from 'sonner';
import {
  shiftSyncedCaptions,
  studioFileMediaKind,
  type IFabFileDocument,
  type StudioCompositionResponse,
  type StudioShot,
  type StudioTimeline,
  type StudioTimelineTrackKind,
} from '@bike4mind/common';
import EmbeddedFileBrowser, { type EmbeddedFileBrowserHandle } from '@client/app/components/Files/EmbeddedFileBrowser';
import { StudioPanel } from '../design/StudioPanel';
import { studioColor } from '../design/studioTokens';
import BrandKitPanel from './BrandKitPanel';
import BriefPanel, { PRODUCT_PHOTO_UPLOAD_KEY } from './BriefPanel';
import ClipInspector from './ClipInspector';
import { buildClipMeta } from './clipMeta';
import DirectButton from './DirectButton';
import { ExportPanel } from './ExportPanel';
import { mergeSaveStatus } from './ProductionSaveStatus';
import HookVariationButton from './HookVariationButton';
import InspectorPopover from './InspectorPopover';
import { PreviewSizeTag } from './outputAspects';
import { probeMediaDurationMs } from './probeMediaDuration';
import ProductionActionButton from './ProductionActionButton';
import { ProductionActionsContext, RUNNING_MESSAGE } from './productionActionsContext';
import ProductionHeader from './ProductionHeader';
import {
  PRODUCTION_STAGES,
  PRODUCTION_STAGE_LABELS,
  defaultStage,
  isProductionStage,
  rememberStage,
  rememberedStage,
  type ProductionStage,
} from './productionStages';
import SecondsField from './SecondsField';
import ShotsBoard from './ShotsBoard';
import { formatTimecode } from './timelinePlayback';
import {
  DEFAULT_IMAGE_CLIP_MS,
  addCaptionClip,
  addMediaClip,
  setClipCrop,
  setTimelineDuration,
  toggleOutput,
  type StudioMediaTrackKind,
} from './timelineEdits';
import TimelinePreview from './TimelinePreview';
import TimelineTracks, { type AddClipRequest } from './TimelineTracks';
import { usePlaybackClock, usePlaybackTime, type PlaybackClock } from './usePlaybackClock';
import { useTimelineAutosave, type TimelineEditorIssue } from './useTimelineAutosave';
import {
  AutosavePausedContext,
  FieldDirtyReporterContext,
  FieldStatusReporterContext,
  type FieldSaveStatus,
} from './useFieldAutosave';
import { useTimelineFiles } from './useTimelineFiles';

// Used when the browser cannot read a picked file's length; the clip can be trimmed to fit afterwards.
const FALLBACK_MEDIA_CLIP_MS = 5_000;
const NEW_CAPTION_TEXT = 'New caption';

type PickRequest = Exclude<AddClipRequest['kind'], 'captions'>;

const PICKER_FILTER: Record<PickRequest, 'video' | 'image' | 'audio'> = {
  video: 'video',
  image: 'image',
  voice: 'audio',
  sfx: 'audio',
  music: 'audio',
};

const PlanGrid = styled('div')({
  display: 'grid',
  gap: '20px',
  alignItems: 'start',
  gridTemplateColumns: 'minmax(0, 1fr)',
  '@media (min-width: 900px)': { gridTemplateColumns: 'minmax(0, 1fr) minmax(0, 1fr)' },
});

const IssueList = styled('ul')({
  margin: 0,
  paddingLeft: '18px',
  color: studioColor('danger'),
  fontSize: '13px',
});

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

// Play/pause, timecode and seek: the editor's only controls that re-render on every clock tick.
const PlaybackTransport = ({ clock, durationMs }: { clock: PlaybackClock; durationMs: number }) => {
  const timeMs = usePlaybackTime(clock);
  const label = clock.isPlaying ? 'Pause' : 'Play';
  return (
    <Stack direction="row" spacing={1.5} alignItems="center" data-testid="production-transport">
      <Tooltip title={label} size="sm">
        <IconButton
          size="sm"
          variant="solid"
          color="primary"
          aria-label={label}
          data-testid="production-play-btn"
          onClick={clock.isPlaying ? clock.pause : clock.play}
        >
          {clock.isPlaying ? <PauseRoundedIcon /> : <PlayArrowRoundedIcon />}
        </IconButton>
      </Tooltip>
      <Typography
        level="body-sm"
        noWrap
        data-testid="production-timecode"
        sx={{ fontVariantNumeric: 'tabular-nums', flexShrink: 0 }}
      >
        {formatTimecode(timeMs)} / {formatTimecode(durationMs)}
      </Typography>
      <Slider
        size="sm"
        min={0}
        max={durationMs}
        step={10}
        value={timeMs}
        onChange={(_, value) => typeof value === 'number' && clock.seek(value)}
        sx={{ flex: 1, minWidth: '120px' }}
        slotProps={{ input: { 'aria-label': 'Playhead', 'data-testid': 'production-seek-slider' } }}
      />
    </Stack>
  );
};

/**
 * The editor for one production: a one-row header (title, merged save state, output sizes, Direct), then one stage
 * at a time (Brief, Shots, Edit, Export). Every stage stays mounted, so a draft typed in one keeps autosaving while
 * another is shown. Timeline edits stay in a local draft that autosaves. While `locked` (a Direct run is editing the
 * production) nothing can be edited and nothing autosaves; the page remounts it on each server version.
 */
const ProductionEditor = ({
  composition,
  locked = false,
  exportSignal = 0,
}: {
  composition: StudioCompositionResponse;
  locked?: boolean;
  /** Bumped from outside (the Ready to export banner) to show the Export stage. */
  exportSignal?: number;
}) => {
  const [timeline, setTimelineState] = useState(composition.timeline);
  // Every edit goes through here, so captions synced to a voice clip follow its audio when it moves.
  const setTimeline = useCallback(
    (update: SetStateAction<StudioTimeline>) =>
      setTimelineState(current =>
        shiftSyncedCaptions(current, typeof update === 'function' ? update(current) : update)
      ),
    []
  );
  const timelineRef = useRef(timeline);
  useEffect(() => {
    timelineRef.current = timeline;
  }, [timeline]);
  const [shots, setShots] = useState<readonly StudioShot[]>(composition.shots);
  const { files, context, reportDuration } = useTimelineFiles(timeline);
  const { status, isDirty, blocksNavigation } = useTimelineAutosave(
    composition.id,
    timeline,
    composition.timeline,
    context,
    locked
  );
  const [dirtyFields, setDirtyFields] = useState<ReadonlySet<string>>(new Set());
  const reportFieldDirty = useCallback(
    (field: string, fieldIsDirty: boolean) =>
      setDirtyFields(current => {
        if (current.has(field) === fieldIsDirty) return current;
        const next = new Set(current);
        if (fieldIsDirty) next.add(field);
        else next.delete(field);
        return next;
      }),
    []
  );
  const [fieldStatuses, setFieldStatuses] = useState<ReadonlyMap<string, FieldSaveStatus>>(new Map());
  const reportFieldStatus = useCallback(
    (field: string, fieldStatus: FieldSaveStatus | null) =>
      setFieldStatuses(current => {
        const known = current.get(field);
        if (
          known?.kind === fieldStatus?.kind &&
          (known?.kind !== 'error' || fieldStatus?.kind !== 'error' || known.message === fieldStatus.message)
        )
          return current;
        const next = new Map(current);
        if (fieldStatus) next.set(field, fieldStatus);
        else next.delete(field);
        return next;
      }),
    []
  );
  const savedStatus = useMemo(() => mergeSaveStatus([status, ...fieldStatuses.values()]), [status, fieldStatuses]);

  const [stage, setStage] = useState<ProductionStage>(
    () => rememberedStage(composition.id) ?? defaultStage(composition.timeline, composition.shots)
  );
  const changeStage = (next: ProductionStage) => {
    rememberStage(composition.id, next);
    setStage(next);
  };
  const [seenExportSignal, setSeenExportSignal] = useState(exportSignal);
  if (exportSignal !== seenExportSignal) {
    setSeenExportSignal(exportSignal);
    rememberStage(composition.id, 'export');
    setStage('export');
  }

  const clock = usePlaybackClock(timeline.durationMs);
  const [selectedClipId, setSelectedClipId] = useState<string | null>(null);
  const [outputId, setOutputId] = useState(timeline.outputs[0].id);
  const output = timeline.outputs.find(candidate => candidate.id === outputId) ?? timeline.outputs[0];
  const pickerRef = useRef<EmbeddedFileBrowserHandle>(null);
  const [pickRequest, setPickRequest] = useState<PickRequest>('video');
  const [timelineBox, setTimelineBox] = useState<HTMLDivElement | null>(null);
  const statusIssues = useMemo(
    () => (status.kind === 'invalid' || status.kind === 'error' ? status.issues : []),
    [status]
  );
  // statusIssues covers the server's 422 issues too (a file the user cannot read), so those clips are outlined.
  const invalidClipIds = useMemo(() => invalidClipIdsOf(timeline, statusIssues), [timeline, statusIssues]);
  const clipMeta = useMemo(() => buildClipMeta(timeline, shots, files), [timeline, shots, files]);

  const onAdd = ({ kind }: AddClipRequest) => {
    if (kind === 'captions') {
      try {
        const added = addCaptionClip(timeline, NEW_CAPTION_TEXT);
        setTimeline(added.timeline);
        setSelectedClipId(added.clipId);
      } catch (error) {
        toast.error(error instanceof Error ? error.message : String(error));
      }
      return;
    }
    setPickRequest(kind);
    pickerRef.current?.handleOpen();
  };

  const clipLengthFor = async (file: IFabFileDocument): Promise<number> => {
    if (studioFileMediaKind(file.mimeType) === 'image') return DEFAULT_IMAGE_CLIP_MS;
    const url = file.presignedUrl ?? file.fileUrl;
    const probed = url ? await probeMediaDurationMs(url) : undefined;
    if (probed !== undefined) reportDuration(file.id, probed);
    return probed ?? FALLBACK_MEDIA_CLIP_MS;
  };

  const appendFiles = async (picked: IFabFileDocument[], trackKind: StudioMediaTrackKind) => {
    const lengths = await Promise.all(picked.map(clipLengthFor));
    // Applied to the latest draft, not the one from when the picker opened: probing takes a moment.
    let next = timelineRef.current;
    let lastClipId: string | null = null;
    try {
      picked.forEach((file, index) => {
        const added = addMediaClip(next, trackKind, { fileId: file.id, durationMs: lengths[index] });
        next = added.timeline;
        lastClipId = added.clipId;
      });
    } catch (error) {
      toast.error(error instanceof Error ? error.message : String(error));
    }
    setTimeline(next);
    if (lastClipId) setSelectedClipId(lastClipId);
  };

  const onFilesPicked = (picked: IFabFileDocument[]) =>
    appendFiles(picked, pickRequest === 'image' ? 'video' : pickRequest);

  const pageActions = useContext(ProductionActionsContext);
  const hasUnsavedEdits = isDirty || dirtyFields.size > 0 || blocksNavigation;
  const actions = useMemo(
    () =>
      pageActions && {
        ...pageActions,
        blockedReason: pageActions.blockedReason ?? (hasUnsavedEdits ? 'Saving your latest edits first' : undefined),
      },
    [pageActions, hasUnsavedEdits]
  );
  const noShots = shots.length === 0 ? 'Add shots first' : undefined;
  const noVoiceLine = noShots ?? (shots.some(shot => shot.voiceLine) ? undefined : 'Give a shot a voice line first');
  // Read from the page's context, not `actions`: the lock is never the editor's own unsaved-edits reason.
  const lock = ((): { reason: string; text: string } => {
    if (pageActions?.blockedReason) return { reason: 'direct', text: pageActions.blockedReason };
    if (pageActions?.running)
      return { reason: pageActions.running.kind, text: RUNNING_MESSAGE[pageActions.running.kind] };
    return { reason: 'unknown', text: 'AI is editing' };
  })();

  const aiButton = (kind: 'regenerate_voiceover' | 'change_music' | 'add_sound_effects', label: string) => (
    <ProductionActionButton
      key={kind}
      compact
      action={{ kind }}
      label={label}
      testId={
        kind === 'regenerate_voiceover'
          ? 'production-action-voiceover-btn'
          : kind === 'change_music'
            ? 'production-action-music-btn'
            : 'production-action-sfx-btn'
      }
      unavailableReason={kind === 'regenerate_voiceover' ? noVoiceLine : noShots}
    />
  );
  const laneAction = actions
    ? (kind: StudioTimelineTrackKind) =>
        kind === 'voice'
          ? aiButton('regenerate_voiceover', 'Regenerate')
          : kind === 'music'
            ? aiButton('change_music', 'Change')
            : kind === 'sfx'
              ? aiButton('add_sound_effects', 'Regenerate')
              : null
    : undefined;
  const hiddenLaneActions = actions
    ? (kinds: StudioTimelineTrackKind[]) => [
        ...(kinds.includes('voice') ? [aiButton('regenerate_voiceover', 'Generate voiceover')] : []),
        ...(kinds.includes('music') ? [aiButton('change_music', 'Generate music')] : []),
        ...(kinds.includes('sfx') ? [aiButton('add_sound_effects', '+ Sound effects')] : []),
      ]
    : undefined;

  const timelineIsEmpty = timeline.tracks.every(track => track.clips.length === 0);
  const selectedLabel = selectedClipId ? clipMeta.get(selectedClipId)?.label : undefined;

  return (
    <AutosavePausedContext.Provider value={locked}>
      <ProductionActionsContext.Provider value={actions}>
        <FieldDirtyReporterContext.Provider value={reportFieldDirty}>
          <FieldStatusReporterContext.Provider value={reportFieldStatus}>
            <Stack spacing={2} data-testid="production-editor" data-locked={locked}>
              <ProductionHeader
                compositionId={composition.id}
                title={composition.title}
                template={composition.template}
                durationMs={timeline.durationMs}
                outputs={timeline.outputs}
                status={savedStatus}
                locked={locked}
                onToggleOutput={ratio => setTimeline(current => toggleOutput(current, ratio))}
                direct={
                  <DirectButton
                    composition={composition}
                    blocked={blocksNavigation || locked || dirtyFields.has(PRODUCT_PHOTO_UPLOAD_KEY)}
                    label="Direct"
                  />
                }
              />
              {locked && (
                <Alert
                  color="primary"
                  variant="soft"
                  startDecorator={<CircularProgress size="sm" />}
                  data-testid="production-ai-editing"
                  data-reason={lock.reason}
                >
                  {lock.text}... Changes appear here as they land; you can edit again when it finishes.
                </Alert>
              )}
              <Box
                inert={locked}
                data-testid="production-editor-content"
                sx={{ opacity: locked ? 0.6 : 1, transition: 'opacity 150ms' }}
              >
                <Tabs
                  value={stage}
                  onChange={(_, value) => isProductionStage(value) && changeStage(value)}
                  sx={{ bgcolor: 'transparent', overflow: 'visible' }}
                >
                  <TabList
                    size="sm"
                    variant="plain"
                    aria-label="Production stages"
                    sx={{ overflow: 'visible', pb: '2px', bgcolor: 'transparent' }}
                    data-testid="production-stage-tabs"
                  >
                    {PRODUCTION_STAGES.map(value => (
                      <Tab key={value} value={value} data-testid={`production-stage-tab-${value}`}>
                        {PRODUCTION_STAGE_LABELS[value]}
                      </Tab>
                    ))}
                  </TabList>

                  <TabPanel value="brief" keepMounted sx={{ px: 0 }} data-testid="production-stage-brief">
                    <PlanGrid>
                      <BriefPanel
                        composition={composition}
                        length={
                          <SecondsField
                            label="Length"
                            valueMs={timeline.durationMs}
                            testId="production-length-input"
                            onCommit={durationMs => setTimeline(current => setTimelineDuration(current, durationMs))}
                          />
                        }
                      />
                      <BrandKitPanel composition={composition} />
                    </PlanGrid>
                  </TabPanel>

                  <TabPanel value="shots" keepMounted sx={{ px: 0 }} data-testid="production-stage-shots">
                    <Stack spacing={2}>
                      <ShotsBoard
                        composition={composition}
                        timeline={timeline}
                        onTimelineChange={setTimeline}
                        onShotsChange={setShots}
                        onSendTake={file => void appendFiles([file], 'video')}
                      />
                      <Stack
                        direction="row"
                        spacing={1.5}
                        alignItems="center"
                        flexWrap="wrap"
                        useFlexGap
                        data-testid="production-hook-variation-row"
                      >
                        <Typography level="body-sm" textColor="text.secondary">
                          Test another opening: copy this production with a different first shot.
                        </Typography>
                        <HookVariationButton composition={composition} hasUnsavedEdits={hasUnsavedEdits} />
                      </Stack>
                    </Stack>
                  </TabPanel>

                  <TabPanel value="edit" keepMounted sx={{ px: 0 }} data-testid="production-stage-edit">
                    <Stack spacing={1.5}>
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
                      <PlaybackTransport clock={clock} durationMs={timeline.durationMs} />
                      <Box ref={setTimelineBox} sx={{ position: 'relative' }}>
                        <StudioPanel testId="production-timeline-panel" aria-label="Timeline">
                          {timelineIsEmpty && (
                            <Typography level="body-sm" data-testid="production-timeline-empty">
                              Use Direct above, or add clips to the timeline below yourself.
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
                            laneAction={laneAction}
                            hiddenLaneActions={hiddenLaneActions}
                          />
                          {statusIssues.length > 0 && (
                            <IssueList data-testid="production-issues">
                              {statusIssues.map((issue, index) => (
                                <li key={`${issue.code}-${index}`}>{issue.message}</li>
                              ))}
                            </IssueList>
                          )}
                        </StudioPanel>
                        {selectedClipId &&
                          timeline.tracks.some(track => track.clips.some(clip => clip.id === selectedClipId)) && (
                            <InspectorPopover
                              container={timelineBox}
                              clipId={selectedClipId}
                              layoutKey={timeline}
                              onClose={() => setSelectedClipId(null)}
                            >
                              <ClipInspector
                                timeline={timeline}
                                clipId={selectedClipId}
                                files={files}
                                title={selectedLabel}
                                sourceDurationsMs={context.sourceDurationsMs}
                                onChange={setTimeline}
                                onDeselect={() => setSelectedClipId(null)}
                              />
                            </InspectorPopover>
                          )}
                      </Box>
                    </Stack>
                  </TabPanel>

                  <TabPanel value="export" keepMounted sx={{ px: 0 }} data-testid="production-stage-export">
                    <ExportPanel
                      compositionId={composition.id}
                      timeline={timeline}
                      canExport={status.kind === 'saved' && dirtyFields.size === 0}
                    />
                  </TabPanel>
                </Tabs>

                <EmbeddedFileBrowser
                  ref={pickerRef}
                  lockedFilters={{ type: PICKER_FILTER[pickRequest] }}
                  addButtonLabelKey="file_browser.add_files_to_production"
                  onAdd={picked => void onFilesPicked(picked)}
                />
              </Box>
              <LeaveGuard isDirty={!locked && (isDirty || dirtyFields.size > 0)} blocksNavigation={blocksNavigation} />
            </Stack>
          </FieldStatusReporterContext.Provider>
        </FieldDirtyReporterContext.Provider>
      </ProductionActionsContext.Provider>
    </AutosavePausedContext.Provider>
  );
};

/**
 * Closing the tab with unsaved edits (timeline or a plan field) asks first. In-app navigation asks only when the
 * timeline edits cannot be sent on the way out (an invalid or rejected draft); otherwise the autosave hooks send them
 * as the editor unmounts.
 */
const LeaveGuard = ({ isDirty, blocksNavigation }: { isDirty: boolean; blocksNavigation: boolean }) => {
  const blocker = useBlocker({
    // Opening or closing the Direct chat changes only the search; the editor stays mounted with its draft.
    shouldBlockFn: ({ current, next }) => blocksNavigation && current.pathname !== next.pathname,
    enableBeforeUnload: isDirty,
    withResolver: true,
  });
  return (
    <Modal open={blocker.status === 'blocked'} onClose={() => blocker.reset?.()}>
      <ModalDialog data-testid="production-leave-dialog">
        <Typography level="title-md">Leave without saving?</Typography>
        <Typography>Your latest edits cannot be saved until the issues listed in the editor are fixed.</Typography>
        <Stack direction="row" gap={1} justifyContent="flex-end">
          <Button variant="plain" onClick={() => blocker.reset?.()} data-testid="production-leave-cancel-btn">
            Keep editing
          </Button>
          <Button color="danger" onClick={() => blocker.proceed?.()} data-testid="production-leave-discard-btn">
            Discard edits
          </Button>
        </Stack>
      </ModalDialog>
    </Modal>
  );
};

export default ProductionEditor;
