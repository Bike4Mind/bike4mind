import type { StudioShot, StudioTimeline, StudioTimelineClip, StudioTimelineTrackKind } from '@bike4mind/common';
import { shotTimelineFileId } from './shotListEdits';
import type { TimelineFile } from './useTimelineFiles';

/** What a clip shows on the timeline: its label and, for a video clip, a poster frame. */
export type ClipMeta = { label: string; poster?: string };

const FALLBACK_LABEL: Record<StudioTimelineTrackKind, string> = {
  video: 'Video clip',
  voice: 'Voiceover',
  sfx: 'Sound effect',
  music: 'Music',
  captions: 'Caption',
};

// Generated files carry ids and timestamps in their names; those tokens say nothing to a person.
const NOISE_TOKEN = /^(?:[0-9a-f]{6,}|\d+|[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$/i;

/** A readable name from a file name ("upbeat_summer-track-1699999999.mp3" -> "Upbeat summer track"), or undefined. */
export const friendlyFileName = (fileName: string | undefined): string | undefined => {
  if (!fileName) return undefined;
  const words = fileName
    .replace(/\.[a-z0-9]{2,5}$/i, '')
    .split(/[\s_\-.]+/)
    .filter(word => word && !NOISE_TOKEN.test(word));
  if (words.length === 0) return undefined;
  const text = words.join(' ').toLowerCase();
  return text.charAt(0).toUpperCase() + text.slice(1);
};

const imageUrl = (file: TimelineFile | undefined) => (file?.url && file.mediaKind === 'image' ? file.url : undefined);

/**
 * Labels for every clip: a video clip shows its shot's title and poster, a voice clip the line it speaks (its synced
 * caption, else the shots' voice lines in order), a caption its text, music and sound effects a readable track name.
 * One pass over clips and shots, so callers memoize it on the timeline, shots and files.
 */
export function buildClipMeta(
  timeline: StudioTimeline,
  shots: readonly StudioShot[],
  files: ReadonlyMap<string, TimelineFile>
): Map<string, ClipMeta> {
  const shotByFile = new Map<string, StudioShot>();
  for (const shot of shots) {
    for (const fileId of [shotTimelineFileId(shot), shot.chosenFileId]) {
      if (fileId && !shotByFile.has(fileId)) shotByFile.set(fileId, shot);
    }
  }
  const spoken = new Map<string, string>();
  for (const track of timeline.tracks) {
    if (track.kind !== 'captions') continue;
    for (const clip of track.clips) {
      if (clip.syncedVoiceClipId && !spoken.has(clip.syncedVoiceClipId)) spoken.set(clip.syncedVoiceClipId, clip.text);
    }
  }
  const lines = shots.flatMap(shot => (shot.voiceLine ? [shot.voiceLine] : []));

  const meta = new Map<string, ClipMeta>();
  let voiceIndex = 0;
  for (const track of timeline.tracks) {
    const clips = track.clips as readonly StudioTimelineClip[];
    if (track.kind === 'captions') {
      for (const clip of clips) meta.set(clip.id, { label: 'text' in clip ? clip.text : FALLBACK_LABEL.captions });
      continue;
    }
    if (track.kind === 'voice') {
      for (const clip of [...clips].sort((a, b) => a.startMs - b.startMs)) {
        const line = spoken.get(clip.id) ?? lines[voiceIndex];
        voiceIndex++;
        meta.set(clip.id, { label: line ? `"${line}"` : FALLBACK_LABEL.voice });
      }
      continue;
    }
    for (const clip of clips) {
      if (!('fileId' in clip)) continue;
      const file = files.get(clip.fileId);
      if (track.kind === 'video') {
        const shot = shotByFile.get(clip.fileId);
        const poster = imageUrl(files.get(shot?.chosenFileId ?? '')) ?? imageUrl(file);
        const label = shot?.title || friendlyFileName(file?.fileName) || FALLBACK_LABEL.video;
        meta.set(clip.id, { label, ...(poster ? { poster } : {}) });
      } else {
        meta.set(clip.id, { label: friendlyFileName(file?.fileName) ?? FALLBACK_LABEL[track.kind] });
      }
    }
  }
  return meta;
}
