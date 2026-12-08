import { useMemo } from 'react';
import type { DirectorOptionalStep, DirectorSteps } from '@bike4mind/common';
import { useImageToolPrice } from '@client/app/components/Session/AISettings/useImageToolPrice';
import { useMusicModels } from '@client/app/hooks/data/musicGenerations';
import { useVideoModels } from '@client/app/hooks/data/videoGenerations';
import {
  estimateDirectCredits,
  pickDirectMusicModel,
  pickDirectVideoModel,
  type DirectShotPlan,
} from './directEstimate';

export type DirectEstimate = {
  estimate: { credits: number; partial: boolean } | null;
  /** Steps with no usable model for this user; a list still loading counts as usable. */
  unavailable: ReadonlySet<DirectorOptionalStep>;
};

export function useDirectEstimate(plan: DirectShotPlan, steps: DirectorSteps): DirectEstimate {
  const { data: videoModels } = useVideoModels();
  const { data: musicModels } = useMusicModels();
  const imagePrice = useImageToolPrice(undefined);
  return useMemo(() => {
    const videoModel = videoModels && pickDirectVideoModel(videoModels.map(model => model.id));
    const musicModel =
      musicModels &&
      pickDirectMusicModel(
        musicModels.map(model => model.id),
        plan.seconds
      );
    const unavailable = new Set<DirectorOptionalStep>();
    if (videoModels && !videoModel) unavailable.add('clips');
    if (musicModels && !musicModel) unavailable.add('music');
    return {
      unavailable,
      estimate: estimateDirectCredits({
        plan,
        steps,
        imageCredits: imagePrice?.credits ?? null,
        videoModel: videoModel || undefined,
        musicModel: musicModel || undefined,
      }),
    };
  }, [videoModels, musicModels, imagePrice?.credits, plan, steps]);
}
