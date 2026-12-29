import {
  STUDIO_FULL_FRAME_CROP,
  studioClipCropFor,
  studioClipFrameWindow,
  studioCropRegion,
  studioTotalFrames,
  type StudioAudioClip,
  type StudioCaptionClip,
  type StudioClipFrameWindow,
  type StudioOutputAspectRatio,
  type StudioPixelSize,
  type StudioTimeline,
  type StudioVideoClip,
} from '@bike4mind/common';
import { isSameShape, keepsWholePicture, type Placement } from '../clipFraming';
import { enabledTracks } from '../timelinePlayback';

/** A clip snapped to the output's frames: `clip`'s times are the window's, so the playback helpers read it as is. */
export type PlacedClip<Clip> = { clip: Clip; window: StudioClipFrameWindow };

export type ExportPlan = {
  totalFrames: number;
  /** Bottom to top. */
  video: PlacedClip<StudioVideoClip>[];
  /** Audio tracks, and video clips for their own sound; silent clips are left out. */
  audio: PlacedClip<StudioVideoClip | StudioAudioClip>[];
  /** Bottom to top, all above the picture. */
  captions: PlacedClip<StudioCaptionClip>[];
};

export function buildExportPlan(timeline: StudioTimeline): ExportPlan {
  const place = <Clip extends { startMs: number; durationMs: number }>(clips: readonly Clip[]): PlacedClip<Clip>[] =>
    clips.flatMap(clip => {
      const window = studioClipFrameWindow(timeline, clip);
      if (!window) return [];
      return [{ clip: { ...clip, startMs: window.startSec * 1000, durationMs: window.durationSec * 1000 }, window }];
    });
  const plan: ExportPlan = { totalFrames: studioTotalFrames(timeline), video: [], audio: [], captions: [] };
  for (const track of enabledTracks(timeline)) {
    if (track.kind === 'captions') {
      plan.captions.push(...place(track.clips));
      continue;
    }
    if (track.kind === 'video') plan.video.push(...place(track.clips));
    plan.audio.push(...place<StudioVideoClip | StudioAudioClip>(track.clips).filter(({ clip }) => clip.volume > 0));
  }
  return plan;
}

export const isShownAt = ({ window }: PlacedClip<unknown>, frame: number): boolean =>
  frame >= window.startFrame && frame < window.endFrame;

/** H.264 4:2:0 needs even edges; the server export rounds down the same way. */
export const encodedSize = ({ width, height }: StudioPixelSize): StudioPixelSize => ({
  width: width - (width % 2),
  height: height - (height % 2),
});

/** Where the clip's picture goes on the frame; `backdrop` when the space it leaves is filled with a copy of it. */
export function clipPlacement(
  clip: Pick<StudioVideoClip, 'fileId' | 'fit' | 'crop'>,
  aspectRatio: StudioOutputAspectRatio,
  source: StudioPixelSize,
  frame: StudioPixelSize
): Placement & { backdrop?: boolean } {
  const backdrop = keepsWholePicture(clip, aspectRatio) && !isSameShape(source, frame);
  if (clip.fit === 'contain' || backdrop) {
    const scale = Math.min(frame.width / source.width, frame.height / source.height);
    const width = source.width * scale;
    const height = source.height * scale;
    return {
      from: { x: 0, y: 0, ...source },
      to: { x: (frame.width - width) / 2, y: (frame.height - height) / 2, width, height },
      ...(backdrop ? { backdrop } : {}),
    };
  }
  return {
    from: studioCropRegion(studioClipCropFor(clip, aspectRatio) ?? STUDIO_FULL_FRAME_CROP, source, frame),
    to: { x: 0, y: 0, ...frame },
  };
}
