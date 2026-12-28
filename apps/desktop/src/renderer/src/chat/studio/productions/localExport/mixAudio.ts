import type { StudioAudioClip, StudioVideoClip } from '@bike4mind/common';
import { clipFadeGain } from '../timelinePlayback';
import type { PlacedClip } from './exportPlan';

export const EXPORT_SAMPLE_RATE = 48_000;

export type StereoBlock = [left: Float32Array<ArrayBuffer>, right: Float32Array<ArrayBuffer>];

/** One clip's decoded sound. Reads only move forward, so a reader keeps no more than it still needs. */
export interface StereoReader {
  sampleRate: number;
  /** Source samples [start, end); silence wherever the source has none. */
  read(start: number, end: number): Promise<StereoBlock>;
}

export type MixInput = PlacedClip<StudioVideoClip | StudioAudioClip> & { reader: StereoReader };

/**
 * Mixes output samples [startSample, startSample + length) of the timeline: each clip from its trim point, at its
 * volume and fades, summed as the server's amix does (no normalizing). Mixed a block at a time, so a long cut never
 * sits in memory whole.
 */
export async function mixAudioBlock(
  inputs: readonly MixInput[],
  startSample: number,
  length: number
): Promise<StereoBlock> {
  const left = new Float32Array(length);
  const right = new Float32Array(length);
  for (const { clip, window, reader } of inputs) {
    const clipStart = Math.round(window.startSec * EXPORT_SAMPLE_RATE);
    const clipEnd = clipStart + Math.round(window.durationSec * EXPORT_SAMPLE_RATE);
    const from = Math.max(startSample, clipStart);
    const to = Math.min(startSample + length, clipEnd);
    if (to <= from) continue;
    const sourceAt = (sample: number) =>
      (clip.trimStartMs / 1000 + (sample - clipStart) / EXPORT_SAMPLE_RATE) * reader.sampleRate;
    const first = Math.floor(sourceAt(from));
    // Two past the last position: one for the interpolation's right neighbour, one because the end is exclusive.
    const [sourceLeft, sourceRight] = await reader.read(first, Math.floor(sourceAt(to - 1)) + 2);
    for (let sample = from; sample < to; sample++) {
      const position = sourceAt(sample) - first;
      const index = Math.floor(position);
      const blend = position - index;
      const gain = clip.volume * clipFadeGain(clip, (sample * 1000) / EXPORT_SAMPLE_RATE);
      const at = sample - startSample;
      left[at] += gain * (sourceLeft[index] * (1 - blend) + sourceLeft[index + 1] * blend);
      right[at] += gain * (sourceRight[index] * (1 - blend) + sourceRight[index + 1] * blend);
    }
  }
  for (const channel of [left, right]) {
    for (let at = 0; at < length; at++) channel[at] = Math.max(-1, Math.min(1, channel[at]));
  }
  return [left, right];
}
