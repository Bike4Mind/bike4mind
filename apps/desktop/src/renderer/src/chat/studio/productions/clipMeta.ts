import type { StudioShot, StudioTimeline, StudioTimelineClip } from '@bike4mind/common';
import type { ProductionAsset } from '@shared/productions';
import { shotTimelineFileId } from './shotListEdits';
import type { ClipMeta } from './TimelineTracks';

const imageUrl = (asset: ProductionAsset | undefined) =>
  asset?.url && asset.mediaKind === 'image' ? asset.url : undefined;

/**
 * Labels for the timeline's clips: a video clip shows its shot's title and poster, a voice clip the line it speaks
 * (from its synced caption, else the shots' voice lines in order). One pass over clips and shots, so callers memoize
 * it on the timeline, shots and assets.
 */
export function buildClipMeta(
  timeline: StudioTimeline,
  shots: readonly StudioShot[],
  assets: ReadonlyMap<string, ProductionAsset>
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
    if (track.kind === 'video') {
      for (const clip of clips) {
        if (!('fileId' in clip)) continue;
        const shot = shotByFile.get(clip.fileId);
        const poster =
          (shot && (imageUrl(assets.get(shot.chosenFileId ?? '')) ?? imageUrl(assets.get(shot.clipFileId ?? '')))) ??
          imageUrl(assets.get(clip.fileId));
        meta.set(clip.id, { label: shot?.title ?? 'Video clip', ...(poster ? { poster } : {}) });
      }
    }
    if (track.kind === 'voice') {
      for (const clip of [...clips].sort((a, b) => a.startMs - b.startMs)) {
        const line = spoken.get(clip.id) ?? lines[voiceIndex];
        voiceIndex++;
        meta.set(clip.id, { label: line ? `"${line}"` : 'Voiceover' });
      }
    }
  }
  return meta;
}
