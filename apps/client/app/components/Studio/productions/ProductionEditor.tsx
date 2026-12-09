import { useCallback, useContext, useEffect, useMemo, useRef, useState, type SetStateAction } from 'react';
import { styled } from '@mui/system';
import { useBlocker } from '@tanstack/react-router';
import { Alert, Button, Chip, CircularProgress, Input, Modal, ModalDialog, Slider, Stack, Typography } from '@mui/joy';
import { toast } from 'sonner';
import {
  STUDIO_COMPOSITION_LIMITS,
  STUDIO_OUTPUT_ASPECT_RATIOS,
  shiftSyncedCaptions,
  studioFileMediaKind,
  type IFabFileDocument,
  type StudioCompositionResponse,
  type StudioTimeline,
} from '@bike4mind/common';
import EmbeddedFileBrowser, { type EmbeddedFileBrowserHandle } from '@client/app/components/Files/EmbeddedFileBrowser';
import { compositionErrorMessage, useUpdateStudioComposition } from '@client/app/hooks/data/studioCompositions';
import StudioChip from '../design/StudioChip';
import { StudioPanel, StudioSectionLabel } from '../design/StudioPanel';
import StudioSegmentedControl from '../design/StudioSegmentedControl';
import { studioColor } from '../design/studioTokens';
import BrandKitPanel from './BrandKitPanel';
import BriefPanel from './BriefPanel';
import ClipInspector from './ClipInspector';
import DirectButton from './DirectButton';
import HookVariationButton from './HookVariationButton';
import { probeMediaDurationMs } from './probeMediaDuration';
import ProductionActionButton from './ProductionActionButton';
import { ProductionActionsContext, RUNNING_MESSAGE } from './productionActionsContext';
import { ExportPanel } from './ExportPanel';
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
import { useTimelineAutosave, type TimelineEditorIssue, type TimelineSaveStatus } from './useTimelineAutosave';
import { AutosavePausedContext, FieldDirtyReporterContext } from './useFieldAutosave';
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

const Workspace = styled('div')({
  display: 'grid',
  gap: '20px',
  gridTemplateColumns: 'minmax(0, 1fr)',
  '@media (min-width: 1100px)': { gridTemplateColumns: 'minmax(0, 1fr) 320px' },
});

const PlanGrid = styled('div')({
  display: 'grid',
  gap: '20px',
  gridTemplateColumns: 'minmax(0, 1fr)',
  '@media (min-width: 900px)': { gridTemplateColumns: 'minmax(0, 1fr) minmax(0, 1fr)' },
});

const Toolbar = styled('div')({
  display: 'flex',
  flexWrap: 'wrap',
  alignItems: 'flex-end',
  gap: '12px 20px',
});

const IssueList = styled('ul')({
  margin: 0,
  paddingLeft: '18px',
  color: studioColor('danger'),
  fontSize: '13px',
});

const STATUS_LABEL: Record<TimelineSaveStatus['kind'], string> = {
  saved: 'Saved',
  pending: 'Unsaved changes',
  saving: 'Saving...',
  invalid: 'Fix the issues below to save',
  error: 'Not saved',
};

const STATUS_COLOR = {
  saved: 'success',
  pending: 'neutral',
  saving: 'neutral',
  invalid: 'warning',
  error: 'danger',
} as const;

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
  return (
    <>
      <Button size="sm" data-testid="production-play-btn" onClick={clock.isPlaying ? clock.pause : clock.play}>
        {clock.isPlaying ? 'Pause' : 'Play'}
      </Button>
      <Typography level="body-sm" data-testid="production-timecode" sx={{ fontVariantNumeric: 'tabular-nums' }}>
        {formatTimecode(timeMs)} / {formatTimecode(durationMs)}
      </Typography>
      <Slider
        size="sm"
        aria-label="Seek"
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
};

/**
 * The editor for one production, top to bottom: its title, length and output shapes; the plan (brief, brand kit and
 * shots board, each autosaving on its own); the live preview with transport and output switch; the tracks; and the
 * selected clip's inspector. Timeline edits stay in a local draft that autosaves. While `locked` (a Direct run is
 * editing the production) nothing can be edited and nothing autosaves; the page remounts it on each server version.
 */
const ProductionEditor = ({
  composition,
  locked = false,
  exportOpen,
  onExportOpenChange,
}: {
  composition: StudioCompositionResponse;
  locked?: boolean;
  /** The export dialog, opened from outside by the Ready to export banner. */
  exportOpen?: boolean;
  onExportOpenChange?: (open: boolean) => void;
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
  const clock = usePlaybackClock(timeline.durationMs);
  const [selectedClipId, setSelectedClipId] = useState<string | null>(null);
  const [outputId, setOutputId] = useState(timeline.outputs[0].id);
  const output = timeline.outputs.find(candidate => candidate.id === outputId) ?? timeline.outputs[0];
  const pickerRef = useRef<EmbeddedFileBrowserHandle>(null);
  const [pickRequest, setPickRequest] = useState<PickRequest>('video');
  const statusIssues = status.kind === 'invalid' || status.kind === 'error' ? status.issues : [];
  // statusIssues covers the server's 422 issues too (a file the user cannot read), so those clips are outlined.
  const invalidClipIds = invalidClipIdsOf(timeline, statusIssues);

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
  const noShots = composition.shots.length === 0 ? 'Add shots first' : undefined;
  const noVoiceLine =
    noShots ?? (composition.shots.some(shot => shot.voiceLine) ? undefined : 'Give a shot a voice line first');
  const showAudioActions = actions !== null;
  // Read from the page's context, not `actions`: the lock is never the editor's own unsaved-edits reason.
  const lock = ((): { reason: string; text: string } => {
    if (pageActions?.blockedReason) return { reason: 'direct', text: pageActions.blockedReason };
    if (pageActions?.running)
      return { reason: pageActions.running.kind, text: RUNNING_MESSAGE[pageActions.running.kind] };
    return { reason: 'unknown', text: 'AI is editing' };
  })();

  const timelineIsEmpty = timeline.tracks.every(track => track.clips.length === 0);

  return (
    <AutosavePausedContext.Provider value={locked}>
      <ProductionActionsContext.Provider value={actions}>
        <FieldDirtyReporterContext.Provider value={reportFieldDirty}>
          <Stack spacing={2.5} data-testid="production-editor" data-locked={locked}>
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
            <Stack
              spacing={2.5}
              inert={locked}
              data-testid="production-editor-content"
              sx={{ opacity: locked ? 0.6 : 1, transition: 'opacity 150ms' }}
            >
              <Toolbar>
                <DirectButton composition={composition} blocked={blocksNavigation || locked} />
                <TitleField compositionId={composition.id} initialTitle={composition.title} />
                <HookVariationButton composition={composition} hasUnsavedEdits={hasUnsavedEdits} />
                <SecondsField
                  label="Length"
                  valueMs={timeline.durationMs}
                  testId="production-length-input"
                  onCommit={durationMs => setTimeline(current => setTimelineDuration(current, durationMs))}
                />
                <Stack spacing={0.5}>
                  <StudioSectionLabel>Output sizes</StudioSectionLabel>
                  <Stack direction="row" spacing={0.75}>
                    {STUDIO_OUTPUT_ASPECT_RATIOS.map(aspectRatio => (
                      <StudioChip
                        key={aspectRatio}
                        selected={timeline.outputs.some(candidate => candidate.aspectRatio === aspectRatio)}
                        onClick={() => setTimeline(current => toggleOutput(current, aspectRatio))}
                        testId={`production-output-toggle-${aspectRatio.replace(':', 'x')}`}
                      >
                        {aspectRatio}
                      </StudioChip>
                    ))}
                  </Stack>
                </Stack>
                <Stack direction="row" spacing={1} alignItems="center" sx={{ marginLeft: 'auto' }}>
                  <Chip
                    variant="soft"
                    color={STATUS_COLOR[status.kind]}
                    data-testid="production-save-status"
                    data-status={status.kind}
                  >
                    {status.kind === 'error' ? `${STATUS_LABEL.error}: ${status.message}` : STATUS_LABEL[status.kind]}
                  </Chip>
                </Stack>
                <ExportPanel
                  compositionId={composition.id}
                  timeline={timeline}
                  canExport={status.kind === 'saved' && dirtyFields.size === 0}
                  open={exportOpen}
                  onOpenChange={onExportOpenChange}
                />
              </Toolbar>

              <PlanGrid>
                <BriefPanel composition={composition} />
                <BrandKitPanel composition={composition} />
              </PlanGrid>
              <ShotsBoard
                composition={composition}
                timeline={timeline}
                onTimelineChange={setTimeline}
                onSendTake={file => void appendFiles([file], 'video')}
              />

              <Workspace>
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
                    <StudioSegmentedControl
                      aria-label="Preview size"
                      value={output.id}
                      onChange={setOutputId}
                      testId="production-preview-size"
                      options={timeline.outputs.map(candidate => ({
                        value: candidate.id,
                        label: candidate.aspectRatio,
                        testId: `production-preview-size-${candidate.aspectRatio.replace(':', 'x')}`,
                      }))}
                    />
                  </Stack>
                </Stack>
                <ClipInspector
                  timeline={timeline}
                  clipId={selectedClipId}
                  files={files}
                  sourceDurationsMs={context.sourceDurationsMs}
                  onChange={setTimeline}
                  onDeselect={() => setSelectedClipId(null)}
                />
              </Workspace>

              <StudioPanel testId="production-timeline-panel">
                {timelineIsEmpty && (
                  <Typography level="body-sm" data-testid="production-timeline-empty">
                    Use Direct with AI above, or add clips to the tracks below yourself.
                  </Typography>
                )}
                {showAudioActions && (
                  <Stack direction="row" spacing={1} flexWrap="wrap" useFlexGap data-testid="production-audio-actions">
                    <ProductionActionButton
                      action={{ kind: 'regenerate_voiceover' }}
                      label="Regenerate voiceover"
                      testId="production-action-voiceover-btn"
                      unavailableReason={noVoiceLine}
                    />
                    <ProductionActionButton
                      action={{ kind: 'change_music' }}
                      label="Change music"
                      testId="production-action-music-btn"
                      unavailableReason={noShots}
                    />
                    <ProductionActionButton
                      action={{ kind: 'add_sound_effects' }}
                      label="Add sound effects"
                      testId="production-action-sfx-btn"
                      unavailableReason={noShots}
                    />
                  </Stack>
                )}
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
              </StudioPanel>

              {statusIssues.length > 0 && (
                <IssueList data-testid="production-issues">
                  {statusIssues.map((issue, index) => (
                    <li key={`${issue.code}-${index}`}>{issue.message}</li>
                  ))}
                </IssueList>
              )}

              <EmbeddedFileBrowser
                ref={pickerRef}
                lockedFilters={{ type: PICKER_FILTER[pickRequest] }}
                addButtonLabelKey="file_browser.add_files_to_production"
                onAdd={picked => void onFilesPicked(picked)}
              />
            </Stack>
            <LeaveGuard isDirty={!locked && (isDirty || dirtyFields.size > 0)} blocksNavigation={blocksNavigation} />
          </Stack>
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

/** The production's name, saved when the field loses focus or on Enter. */
const TitleField = ({ compositionId, initialTitle }: { compositionId: string; initialTitle: string }) => {
  const [title, setTitle] = useState(initialTitle);
  const [savedTitle, setSavedTitle] = useState(initialTitle);
  const update = useUpdateStudioComposition(compositionId);
  // An empty title resets on blur, so only a real new title counts as an unsaved edit.
  const isDirty = title.trim() !== savedTitle.trim() && title.trim() !== '';
  const reportDirty = useContext(FieldDirtyReporterContext);
  useEffect(() => {
    reportDirty?.('title', isDirty);
  }, [reportDirty, isDirty]);
  useEffect(() => () => reportDirty?.('title', false), [reportDirty]);

  const commit = () => {
    const trimmed = title.trim();
    if (trimmed.length === 0) {
      setTitle(savedTitle);
      return;
    }
    if (trimmed === savedTitle) return;
    update.mutate(
      { title: trimmed },
      {
        onSuccess: composition => setSavedTitle(composition.title),
        onError: error => toast.error(compositionErrorMessage(error)),
      }
    );
  };

  return (
    <Stack spacing={0.5} sx={{ minWidth: '220px', flex: '1 1 220px', maxWidth: '420px' }}>
      <StudioSectionLabel>Title</StudioSectionLabel>
      <Input
        size="sm"
        value={title}
        onChange={event => setTitle(event.target.value)}
        onBlur={commit}
        onKeyDown={event => event.key === 'Enter' && event.currentTarget.blur()}
        slotProps={{
          input: {
            maxLength: STUDIO_COMPOSITION_LIMITS.titleMaxLength,
            'aria-label': 'Production title',
            'data-testid': 'production-title-input',
          },
        }}
      />
    </Stack>
  );
};

export default ProductionEditor;
