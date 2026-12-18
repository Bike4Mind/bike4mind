import type {
  StudioAudioClip,
  StudioCaptionClip,
  StudioShot,
  StudioTimeline,
  StudioTimelineTrack,
  StudioVideoClip,
} from '@bike4mind/common';

/**
 * The director's timeline layout, ported from the server's production tools
 * (b4m-core/services/src/llm/tools/implementation/production/layout.ts); keep the track ids and clip shapes in sync,
 * so a production directed here and one directed on the web lay out the same cut.
 */
export const DIRECTOR_TRACK_IDS = {
  video: 'director-video',
  music: 'director-music',
  voice: 'director-voice',
  sfx: 'director-sfx',
  captions: 'director-captions',
} as const;
export type DirectorTrackKind = keyof typeof DIRECTOR_TRACK_IDS;

const TRACK_ORDER: readonly DirectorTrackKind[] = ['video', 'music', 'voice', 'sfx', 'captions'];
export const DEFAULT_SHOT_DURATION_MS = 4000;
export const VOICE_LEAD_IN_MS = 200;
const MUSIC_FADE_OUT_MS = 1000;

type Clips = StudioTimelineTrack['clips'];
export type ShotSlot = { shot: StudioShot; startMs: number; durationMs: number };

export function layoutShots(shots: readonly StudioShot[]): { slots: ShotSlot[]; totalMs: number } {
  let cursor = 0;
  const slots = shots.map(shot => {
    const durationMs = shot.durationMs ?? DEFAULT_SHOT_DURATION_MS;
    const slot = { shot, startMs: cursor, durationMs };
    cursor += durationMs;
    return slot;
  });
  return { slots, totalMs: cursor };
}

export const directorClips = (timeline: StudioTimeline, kind: DirectorTrackKind): Clips =>
  timeline.tracks.find(track => track.id === DIRECTOR_TRACK_IDS[kind])?.clips ?? [];

export const shotPicture = (shot: StudioShot, clipsOn = true): string | undefined =>
  clipsOn ? (shot.clipFileId ?? shot.chosenFileId) : (shot.chosenFileId ?? shot.clipFileId);

export function buildVideoClips(slots: readonly ShotSlot[], clipsOn = true): StudioVideoClip[] {
  return slots.flatMap(({ shot, startMs, durationMs }) => {
    const fileId = shotPicture(shot, clipsOn);
    if (!fileId) return [];
    // The music and voiceover carry the sound, so a generated clip's own audio is muted.
    return [
      {
        id: `${shot.id}-video`,
        startMs,
        durationMs,
        fileId,
        trimStartMs: 0,
        volume: 0,
        fadeInMs: 0,
        fadeOutMs: 0,
        fit: 'cover',
      },
    ];
  });
}

export function buildCaptionClips(slots: readonly ShotSlot[]): StudioCaptionClip[] {
  return slots.flatMap(({ shot, startMs, durationMs }) =>
    shot.voiceLine
      ? [
          {
            id: `${shot.id}-caption`,
            startMs,
            durationMs,
            text: shot.voiceLine,
            style: {
              position: 'bottom',
              align: 'center',
              fontSizePct: 5,
              maxWidthPct: 90,
              color: '#FFFFFF',
              backgroundColor: '#000000',
            },
          },
        ]
      : []
  );
}

/** The music bed trimmed to a re-timed cut; trimming only shortens, so it never plays past its source. */
export function keptMusic(timeline: StudioTimeline, timelineMs: number): StudioAudioClip[] {
  const track = timeline.tracks.find(candidate => candidate.id === DIRECTOR_TRACK_IDS.music);
  if (track?.kind !== 'music') return [];
  return track.clips.flatMap(clip => {
    const durationMs = Math.min(clip.durationMs, timelineMs - clip.startMs);
    if (durationMs <= 0) return [];
    const fadeOutMs = Math.min(MUSIC_FADE_OUT_MS, Math.floor(durationMs / 2));
    return [{ ...clip, durationMs, fadeOutMs, fadeInMs: Math.min(clip.fadeInMs, durationMs - fadeOutMs) }];
  });
}

function fitClips(clips: Clips, durationMs: number): Clips {
  return clips.flatMap(clip => {
    if (clip.startMs >= durationMs) return [];
    const length = Math.min(clip.durationMs, durationMs - clip.startMs);
    if (length === clip.durationMs) return [clip];
    if (!('fadeInMs' in clip)) return [{ ...clip, durationMs: length }];
    const fadeOutMs = Math.min(clip.fadeOutMs, Math.floor(length / 2));
    const fadeInMs = Math.min(clip.fadeInMs, length - fadeOutMs);
    return [{ ...clip, durationMs: length, fadeInMs, fadeOutMs }];
  }) as Clips;
}

/**
 * The timeline with the given director tracks replaced. The user's own tracks keep their place after the picture
 * track and are never changed; an empty director track is dropped.
 */
export function withDirectorTracks(
  timeline: StudioTimeline,
  replacements: Partial<Record<DirectorTrackKind, Clips>>,
  durationMs: number
): StudioTimeline {
  const directorIds = new Set<string>(Object.values(DIRECTOR_TRACK_IDS));
  const userTracks = timeline.tracks.filter(track => !directorIds.has(track.id));
  const build = (kind: DirectorTrackKind): StudioTimelineTrack =>
    ({
      id: DIRECTOR_TRACK_IDS[kind],
      kind,
      enabled: true,
      clips: fitClips(replacements[kind] ?? directorClips(timeline, kind), durationMs),
    }) as StudioTimelineTrack;
  const tracks = [build('video'), ...userTracks, ...TRACK_ORDER.filter(kind => kind !== 'video').map(build)].filter(
    track => track.clips.length > 0 || !directorIds.has(track.id)
  );
  const userEndMs = Math.max(
    0,
    ...userTracks.flatMap(track => track.clips.map(clip => clip.startMs + clip.durationMs))
  );
  return { ...timeline, durationMs: Math.max(durationMs, userEndMs), tracks };
}
