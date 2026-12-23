import {
  useRef,
  type Dispatch,
  type KeyboardEvent,
  type PointerEvent,
  type ReactNode,
  type SetStateAction,
} from 'react';
import { styled } from '@mui/system';
import { Button } from '@mui/joy';
import {
  STUDIO_TIMELINE_TRACK_KINDS,
  isStudioLocalFileId,
  type StudioTimeline,
  type StudioTimelineClip,
  type StudioTimelineTrack,
  type StudioTimelineTrackKind,
} from '@bike4mind/common';
import { studioColor, studioFont, studioRadius } from '../design/studioTokens';
import type { ClipMeta } from './clipMeta';
import { moveClip, removeClip, trimClipEnd, trimClipStart } from './timelineEdits';
import { formatTimecode } from './timelinePlayback';
import { usePlaybackTime, type PlaybackClock } from './usePlaybackClock';
import type { TimelineFile } from './useTimelineFiles';

export type AddClipRequest = { kind: 'video' | 'image' | 'voice' | 'sfx' | 'music' | 'captions' };

const TRACK_LABELS: Record<StudioTimelineTrackKind, string> = {
  video: 'Video',
  voice: 'Voice',
  sfx: 'Sound effects',
  music: 'Music',
  captions: 'Captions',
};

const TRACK_TINTS: Record<StudioTimelineTrackKind, string> = {
  video: studioColor('accent-soft'),
  voice: studioColor('success-soft'),
  sfx: studioColor('warning-soft'),
  music: studioColor('raised'),
  captions: studioColor('selected'),
};

const ADD_ACTIONS: Record<StudioTimelineTrackKind, { request: AddClipRequest['kind']; label: string }[]> = {
  video: [
    { request: 'video', label: '+ Video' },
    { request: 'image', label: '+ Image' },
  ],
  voice: [{ request: 'voice', label: '+ Voice' }],
  sfx: [{ request: 'sfx', label: '+ Sound file' }],
  music: [{ request: 'music', label: '+ Music' }],
  captions: [{ request: 'captions', label: '+ Caption' }],
};

const KEYBOARD_NUDGE_MS = 100;
const RULER_STEP_CANDIDATES_MS = [1_000, 2_000, 5_000, 10_000, 15_000, 30_000, 60_000];
const MAX_RULER_MARKS = 16;
// A gap shorter than this is rounding, not music that stops early.
const MUSIC_GAP_MIN_MS = 500;

const Grid = styled('div')({
  display: 'grid',
  gridTemplateColumns: '140px minmax(0, 1fr)',
  rowGap: '6px',
  columnGap: '12px',
  alignItems: 'stretch',
  userSelect: 'none',
});

const LaneHead = styled('div')({
  display: 'flex',
  flexDirection: 'column',
  justifyContent: 'center',
  alignItems: 'flex-start',
  gap: '2px',
  minHeight: '44px',
});

const LaneLabel = styled('span')({
  fontFamily: studioFont('ui'),
  fontSize: '12px',
  fontWeight: 600,
  color: studioColor('text-secondary'),
});

const ActionRow = styled('div')({ display: 'flex', gap: '2px', flexWrap: 'wrap' });

const Lane = styled('div')({
  position: 'relative',
  minHeight: '44px',
  borderRadius: studioRadius('sm'),
  background: studioColor('sunken'),
  border: `1px solid ${studioColor('hairline')}`,
  // A clip left past the end after the timeline is shortened stays inside its lane.
  overflow: 'hidden',
});

const Ruler = styled('div')({
  position: 'relative',
  height: '24px',
  cursor: 'pointer',
  borderBottom: `1px solid ${studioColor('hairline')}`,
});

const RulerMark = styled('span')({
  position: 'absolute',
  top: 0,
  fontSize: '11px',
  color: studioColor('text-muted'),
  whiteSpace: 'nowrap',
  fontVariantNumeric: 'tabular-nums',
});

const ClipBox = styled('div')({
  position: 'absolute',
  top: '4px',
  bottom: '4px',
  display: 'flex',
  alignItems: 'center',
  borderRadius: studioRadius('xs'),
  border: `1px solid ${studioColor('border')}`,
  color: studioColor('text-strong'),
  fontSize: '12px',
  overflow: 'hidden',
  cursor: 'grab',
  touchAction: 'none',
  '&[data-selected="true"]': { outline: `2px solid ${studioColor('accent')}`, outlineOffset: '1px' },
  '&[data-invalid="true"]': { borderColor: studioColor('danger'), borderWidth: '2px' },
  '&:focus-visible': { outline: `2px solid ${studioColor('focus-ring')}`, outlineOffset: '1px' },
});

const ClipLabel = styled('span')({
  flex: 1,
  minWidth: 0,
  padding: '0 8px',
  overflow: 'hidden',
  textOverflow: 'ellipsis',
  whiteSpace: 'nowrap',
  pointerEvents: 'none',
});

const Poster = styled('img')({
  height: '100%',
  aspectRatio: '16 / 9',
  objectFit: 'cover',
  flexShrink: 0,
  pointerEvents: 'none',
});

const Handle = styled('span')({
  width: '8px',
  alignSelf: 'stretch',
  cursor: 'ew-resize',
  background: studioColor('border-strong'),
  flexShrink: 0,
});

const Playhead = styled('div')({
  position: 'absolute',
  top: 0,
  bottom: 0,
  width: '2px',
  marginLeft: '-1px',
  background: studioColor('accent-bright'),
  pointerEvents: 'none',
});

// A container, so the label can shorten itself when the block is narrow instead of being cut off.
const MusicGap = styled('div')({
  position: 'absolute',
  top: '4px',
  bottom: '4px',
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'center',
  containerType: 'inline-size',
  whiteSpace: 'nowrap',
  fontSize: '11px',
  fontWeight: 600,
  color: studioColor('warning'),
  border: `1px dashed ${studioColor('warning-border')}`,
  borderRadius: studioRadius('xs'),
  background: `repeating-linear-gradient(135deg, ${studioColor('warning-soft')} 0 6px, transparent 6px 12px)`,
  '& .gap-short, & .gap-none': { display: 'none' },
  '@container (max-width: 96px)': { '& .gap-long': { display: 'none' }, '& .gap-short': { display: 'inline' } },
  '@container (max-width: 28px)': { '& .gap-short': { display: 'none' } },
});

const WAVE_FILL = `repeating-linear-gradient(90deg, ${studioColor('border-strong')} 0 2px, transparent 2px 5px)`;

type DragMode = 'move' | 'trim-start' | 'trim-end';

type TimelineTracksProps = {
  timeline: StudioTimeline;
  files: ReadonlyMap<string, TimelineFile>;
  /** Per clip id; a clip without an entry falls back to its caption text or the lane name. */
  clipMeta?: ReadonlyMap<string, ClipMeta>;
  clock: PlaybackClock;
  selectedClipId: string | null;
  invalidClipIds: ReadonlySet<string>;
  onSelect: (clipId: string | null) => void;
  onChange: Dispatch<SetStateAction<StudioTimeline>>;
  onSeek: (ms: number) => void;
  onAdd: (request: AddClipRequest) => void;
  /** A lane header's own AI action (Regenerate on Voice, Change on Music). */
  laneAction?: (kind: StudioTimelineTrackKind) => ReactNode;
  /** AI actions for the kinds that have no lane yet, shown under the lanes. */
  hiddenLaneActions?: (kinds: StudioTimelineTrackKind[]) => ReactNode;
};

type LaneSpec = { kind: StudioTimelineTrackKind; track: StudioTimelineTrack | null; label: string };

/** Only lanes with clips, so empty tracks do not repeat as blank rows. Captions always keep a lane to add to. */
const laneRows = (timeline: StudioTimeline): LaneSpec[] =>
  STUDIO_TIMELINE_TRACK_KINDS.flatMap((kind): LaneSpec[] => {
    const tracks = timeline.tracks.filter(track => track.kind === kind && track.clips.length > 0);
    if (tracks.length === 0) {
      if (kind !== 'captions') return [];
      return [{ kind, track: timeline.tracks.find(track => track.kind === kind) ?? null, label: TRACK_LABELS[kind] }];
    }
    return tracks.map((track, index) => ({
      kind,
      track,
      label: tracks.length > 1 ? `${TRACK_LABELS[kind]} ${index + 1}` : TRACK_LABELS[kind],
    }));
  });

// Widens a track's clip array off the per-kind union so array methods type-check.
const clipsOf = (track: StudioTimelineTrack): readonly StudioTimelineClip[] => track.clips;

const rulerStepMs = (durationMs: number) =>
  RULER_STEP_CANDIDATES_MS.find(step => durationMs / step <= MAX_RULER_MARKS) ?? 60_000;

const percent = (ms: number, durationMs: number) => `${(ms / durationMs) * 100}%`;

/** How long before the cut ends the music stops, or 0 when it runs to the end (or there is none). */
const musicShortfallMs = (timeline: StudioTimeline): number => {
  let end = -1;
  for (const track of timeline.tracks) {
    if (track.kind !== 'music' || !track.enabled) continue;
    for (const clip of clipsOf(track)) end = Math.max(end, clip.startMs + clip.durationMs);
  }
  if (end < 0) return 0;
  const gap = timeline.durationMs - end;
  return gap >= MUSIC_GAP_MIN_MS ? gap : 0;
};

// The only part of the timeline that re-renders on every clock tick.
const ClockPlayhead = ({ clock, durationMs }: { clock: PlaybackClock; durationMs: number }) => {
  const timeMs = usePlaybackTime(clock);
  return <Playhead style={{ left: percent(timeMs, durationMs) }} />;
};

const clipLabel = (
  kind: StudioTimelineTrackKind,
  clip: StudioTimelineClip,
  files: ReadonlyMap<string, TimelineFile>,
  clipMeta: ReadonlyMap<string, ClipMeta> | undefined
) => {
  const meta = clipMeta?.get(clip.id);
  if (meta) return meta.label;
  if ('text' in clip) return clip.text;
  if (isStudioLocalFileId(clip.fileId)) return 'Only on the desktop that made it';
  return files.has(clip.fileId) ? `${TRACK_LABELS[kind]} clip` : 'Loading...';
};

const laneButtonSx = { minHeight: 24, px: 0.75, fontSize: '12px' } as const;

/**
 * The timeline: a ruler to seek, then a lane per track with clips, each placed by time. Drag a clip to move it, drag
 * its edges to trim. A focused clip opens in the inspector on Enter or Space, arrow keys nudge it and Delete
 * removes it. Edits go straight to `onChange`, and the shared validator flags any overlap they cause (outlined in
 * red) rather than the drag refusing it.
 */
const TimelineTracks = ({
  timeline,
  files,
  clipMeta,
  clock,
  selectedClipId,
  invalidClipIds,
  onSelect,
  onChange,
  onSeek,
  onAdd,
  laneAction,
  hiddenLaneActions,
}: TimelineTracksProps) => {
  const dragRef = useRef<{
    mode: DragMode;
    clipId: string;
    originX: number;
    originStartMs: number;
    originEndMs: number;
    laneWidth: number;
  } | null>(null);
  const { durationMs } = timeline;
  const step = rulerStepMs(durationMs);
  const marks = Array.from({ length: Math.floor(durationMs / step) + 1 }, (_, index) => index * step);
  const rows = laneRows(timeline);
  const hiddenKinds = STUDIO_TIMELINE_TRACK_KINDS.filter(kind => !rows.some(row => row.kind === kind));
  const shortfallMs = musicShortfallMs(timeline);

  const seekFromPointer = (event: PointerEvent<HTMLDivElement>) => {
    const box = event.currentTarget.getBoundingClientRect();
    if (box.width === 0) return;
    onSeek(((event.clientX - box.left) / box.width) * durationMs);
  };

  const startDrag = (event: PointerEvent<HTMLElement>, clip: StudioTimelineClip, mode: DragMode) => {
    event.stopPropagation();
    const lane = event.currentTarget.closest('[data-lane]');
    const laneWidth = lane?.getBoundingClientRect().width ?? 0;
    onSelect(clip.id);
    if (laneWidth === 0) return;
    event.currentTarget.setPointerCapture?.(event.pointerId);
    dragRef.current = {
      mode,
      clipId: clip.id,
      originX: event.clientX,
      originStartMs: clip.startMs,
      originEndMs: clip.startMs + clip.durationMs,
      laneWidth,
    };
  };

  const continueDrag = (event: PointerEvent<HTMLElement>) => {
    const drag = dragRef.current;
    if (!drag) return;
    const deltaMs = ((event.clientX - drag.originX) / drag.laneWidth) * durationMs;
    const { clipId, originStartMs, originEndMs } = drag;
    // Applied to the live timeline, not a pointer-down snapshot, so a clip added mid-drag (a slow probe) survives.
    if (drag.mode === 'move') onChange(current => moveClip(current, clipId, originStartMs + deltaMs));
    if (drag.mode === 'trim-start') onChange(current => trimClipStart(current, clipId, originStartMs + deltaMs));
    if (drag.mode === 'trim-end') onChange(current => trimClipEnd(current, clipId, originEndMs + deltaMs));
  };

  const endDrag = () => {
    dragRef.current = null;
  };

  const onClipKeyDown = (event: KeyboardEvent<HTMLDivElement>, clip: StudioTimelineClip) => {
    if (event.target !== event.currentTarget) return;
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      onSelect(clip.id);
      return;
    }
    if (event.key === 'Delete' || event.key === 'Backspace') {
      event.preventDefault();
      onChange(removeClip(timeline, clip.id));
      onSelect(null);
      return;
    }
    const direction = event.key === 'ArrowLeft' ? -1 : event.key === 'ArrowRight' ? 1 : 0;
    if (direction === 0) return;
    event.preventDefault();
    onChange(moveClip(timeline, clip.id, clip.startMs + direction * KEYBOARD_NUDGE_MS));
  };

  const addButtons = (kind: StudioTimelineTrackKind) =>
    ADD_ACTIONS[kind].map(action => (
      <Button
        key={action.request}
        size="sm"
        variant="plain"
        sx={laneButtonSx}
        data-testid={`production-add-${action.request}-btn`}
        onClick={() => onAdd({ kind: action.request })}
      >
        {action.label}
      </Button>
    ));

  const renderClip = (track: StudioTimelineTrack, clip: StudioTimelineClip) => {
    const label = clipLabel(track.kind, clip, files, clipMeta);
    const poster = clipMeta?.get(clip.id)?.poster;
    return (
      <ClipBox
        key={clip.id}
        role="button"
        tabIndex={0}
        aria-label={`${TRACK_LABELS[track.kind]} clip ${label}, ${formatTimecode(clip.startMs)} to ${formatTimecode(clip.startMs + clip.durationMs)}`}
        aria-pressed={clip.id === selectedClipId}
        title={label}
        data-testid={`production-clip-${clip.id}`}
        data-clip-id={clip.id}
        data-selected={clip.id === selectedClipId}
        data-invalid={invalidClipIds.has(clip.id)}
        style={{
          left: percent(clip.startMs, durationMs),
          width: percent(clip.durationMs, durationMs),
          background: track.kind === 'music' ? `${WAVE_FILL}, ${TRACK_TINTS.music}` : TRACK_TINTS[track.kind],
          opacity: track.enabled ? 1 : 0.4,
        }}
        onPointerDown={event => startDrag(event, clip, 'move')}
        onPointerMove={continueDrag}
        onPointerUp={endDrag}
        onPointerCancel={endDrag}
        onKeyDown={event => onClipKeyDown(event, clip)}
      >
        <Handle
          data-testid={`production-clip-${clip.id}-trim-start`}
          onPointerDown={event => startDrag(event, clip, 'trim-start')}
        />
        {poster && <Poster src={poster} alt="" data-testid={`production-clip-${clip.id}-poster`} />}
        <ClipLabel data-testid={`production-clip-${clip.id}-label`}>{label}</ClipLabel>
        <Handle
          data-testid={`production-clip-${clip.id}-trim-end`}
          onPointerDown={event => startDrag(event, clip, 'trim-end')}
        />
      </ClipBox>
    );
  };

  const shortfallS = Math.round(shortfallMs / 1000);
  const seenKinds = new Set<StudioTimelineTrackKind>();
  const hiddenAi = hiddenKinds.length > 0 ? hiddenLaneActions?.(hiddenKinds) : null;
  return (
    <Grid data-testid="production-timeline">
      <div />
      <Ruler
        data-testid="production-timeline-ruler"
        onPointerDown={seekFromPointer}
        onPointerMove={event => event.buttons === 1 && seekFromPointer(event)}
      >
        {marks.map((mark, index) => (
          <RulerMark
            key={mark}
            style={{
              left: percent(mark, durationMs),
              // The first label sits clear of the playhead at 0; the last stays inside the ruler.
              transform:
                index === 0
                  ? 'translateX(6px)'
                  : index === marks.length - 1 && mark === durationMs
                    ? 'translateX(calc(-100% - 4px))'
                    : 'translateX(-50%)',
            }}
          >
            {`${mark / 1000}s`}
          </RulerMark>
        ))}
        <ClockPlayhead clock={clock} durationMs={durationMs} />
      </Ruler>
      {rows.map(({ kind, track, label }) => {
        const first = !seenKinds.has(kind);
        seenKinds.add(kind);
        return (
          <LaneRow key={track?.id ?? `empty-${kind}`}>
            <LaneHead>
              <LaneLabel>{label}</LaneLabel>
              {first && (
                <ActionRow>
                  {addButtons(kind)}
                  {laneAction?.(kind)}
                </ActionRow>
              )}
            </LaneHead>
            <Lane data-lane={kind} data-testid={`production-lane-${kind}`} onPointerDown={() => onSelect(null)}>
              {track && clipsOf(track).map(clip => renderClip(track, clip))}
              {kind === 'music' && first && shortfallMs > 0 && (
                <MusicGap
                  role="img"
                  aria-label={`Music ends ${shortfallS}s early`}
                  title={`Music ends ${shortfallS}s before the cut`}
                  data-testid="production-music-gap"
                  style={{
                    left: percent(durationMs - shortfallMs, durationMs),
                    width: percent(shortfallMs, durationMs),
                  }}
                >
                  <span className="gap-long">Ends {shortfallS}s early</span>
                  <span className="gap-short">-{shortfallS}s</span>
                </MusicGap>
              )}
              <ClockPlayhead clock={clock} durationMs={durationMs} />
            </Lane>
          </LaneRow>
        );
      })}
      {hiddenKinds.length > 0 && (
        <>
          <div />
          <ActionRow data-testid="production-timeline-add-row">
            {hiddenKinds.flatMap(addButtons)}
            {hiddenAi}
          </ActionRow>
        </>
      )}
    </Grid>
  );
};

// A lane's head and body are two grid cells; `display: contents` keeps them a pair in the DOM.
const LaneRow = styled('div')({ display: 'contents' });

export default TimelineTracks;
