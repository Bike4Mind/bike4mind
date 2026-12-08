import type { StudioCompositionResponse } from '@bike4mind/common';
import { DIRECT_STEP_KEYS, type DirectProgress, type DirectStepKey } from './useDirectRunProgress';

export type DirectFollowUp = { id: string; label: string } & ({ message: string } | { action: 'export' });

const STEP_NAME: Record<DirectStepKey, string> = {
  storyboard: 'storyboard',
  shots: 'shot generation',
  audio: 'audio',
  assemble: 'assembly',
};

/** The next things to ask Direct after a finished run, picked from the production's state and the run's steps. */
export function directFollowUps(
  composition: Pick<StudioCompositionResponse, 'shots' | 'timeline'>,
  progress: DirectProgress
): DirectFollowUp[] {
  const chips: DirectFollowUp[] = [];
  const failed = DIRECT_STEP_KEYS.find(key => progress.steps[key].state === 'failed');
  const assembled = progress.steps.assemble.state === 'done';
  if (failed) {
    chips.push({ id: 'retry', label: 'Try again', message: `The ${STEP_NAME[failed]} step failed. Try it again.` });
  } else if (!assembled) {
    chips.push({
      id: 'finish',
      label: 'Finish the video',
      message: 'Carry on: make whatever is still missing, add the audio and assemble the video.',
    });
  }
  const { shots } = composition;
  if (shots.length > 0) {
    chips.push({
      id: 'shorter',
      label: 'Shorter',
      message: 'Make the video shorter: tighten the cut by about a third.',
    });
    const untaken = shots.findIndex(shot => !shot.chosenFileId && !shot.clipFileId);
    const index = untaken >= 0 ? untaken : Math.min(1, shots.length - 1);
    chips.push({
      id: 'redo-shot',
      label: `Redo shot ${index + 1}`,
      message: `Redo shot ${index + 1} ("${shots[index].title}") with a fresh take.`,
    });
  }
  chips.push({ id: 'music', label: 'Different music mood', message: 'Try a different music mood for the soundtrack.' });
  const hasCaptions = composition.timeline.tracks.some(track => track.kind === 'captions' && track.clips.length > 0);
  if (!hasCaptions) chips.push({ id: 'captions', label: 'Add captions', message: 'Add captions for the voiceover.' });
  if (assembled) chips.push({ id: 'export', label: 'Export', action: 'export' });
  return chips;
}
