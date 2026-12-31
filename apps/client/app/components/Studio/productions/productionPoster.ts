import { isStudioLocalFileId, type StudioCompositionResponse } from '@bike4mind/common';

/**
 * The image a production's card shows: the chosen take of the shot behind the first video clip, else the first
 * shot with a chosen take, else the brief's product photo, else the first brand kit product.
 *
 * Must stay in sync with posterFileId in apps/desktop/src/main/chat/productions/ProductionsService.ts. The one
 * difference: files kept only on a desktop are passed over, because the web cannot read them.
 */
export function posterFileId(composition: StudioCompositionResponse): string | null {
  const takeByFile = new Map<string, string>();
  for (const shot of composition.shots) {
    if (!shot.chosenFileId) continue;
    for (const fileId of [shot.clipFileId, shot.chosenFileId]) {
      if (fileId && !takeByFile.has(fileId)) takeByFile.set(fileId, shot.chosenFileId);
    }
  }
  const clipTakes = composition.timeline.tracks
    .filter(track => track.kind === 'video')
    .flatMap(track => track.clips)
    .sort((a, b) => a.startMs - b.startMs)
    .map(clip => takeByFile.get(clip.fileId));
  const candidates = [
    ...clipTakes,
    ...composition.shots.map(shot => shot.chosenFileId),
    composition.brief.productFileId,
    ...composition.brandKit.productFileIds,
  ];
  return candidates.find((id): id is string => typeof id === 'string' && !isStudioLocalFileId(id)) ?? null;
}
