import { isStudioLocalFileId, type StudioCompositionResponse } from '@bike4mind/common';

export interface LocalClip {
  fileId: string;
  /** The shot the clip was cut from, else its lane. */
  label: string;
}

const LANE_LABELS = { video: 'Video clip', voice: 'Voiceover', sfx: 'Sound effect', music: 'Music' } as const;

/** The clips on enabled tracks whose file is kept only on the computer that made it. */
export function localClips({ shots, timeline }: Pick<StudioCompositionResponse, 'shots' | 'timeline'>): LocalClip[] {
  const titleByFile = new Map<string, string>();
  for (const shot of shots) {
    for (const fileId of [shot.clipFileId, shot.chosenFileId]) {
      if (fileId && !titleByFile.has(fileId)) titleByFile.set(fileId, shot.title);
    }
  }
  const found: LocalClip[] = [];
  for (const track of timeline.tracks) {
    if (track.kind === 'captions' || !track.enabled) continue;
    for (const { fileId } of track.clips) {
      if (isStudioLocalFileId(fileId))
        found.push({ fileId, label: titleByFile.get(fileId) ?? LANE_LABELS[track.kind] });
    }
  }
  return found;
}

/** The labels, each once, of the clips `locate` cannot find on this computer. */
export async function missingClipLabels(
  clips: readonly LocalClip[],
  locate: (fileId: string) => Promise<unknown>
): Promise<string[]> {
  const resolved = new Map<string, Promise<unknown>>();
  const missing = new Set<string>();
  for (const clip of clips) {
    const existing = resolved.get(clip.fileId) ?? locate(clip.fileId);
    resolved.set(clip.fileId, existing);
    if (!(await existing)) missing.add(clip.label);
  }
  return [...missing];
}
