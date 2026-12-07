import { useCallback, useMemo, useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import {
  ProductionActionResponseSchema,
  randomUuid,
  type ProductionAction,
  type ProductionActionKind,
  type StudioCompositionResponse,
} from '@bike4mind/common';
import { api } from '@client/app/contexts/ApiContext';
import { useImageToolPrice } from '@client/app/components/Session/AISettings/useImageToolPrice';
import { useMusicModels } from '@client/app/hooks/data/musicGenerations';
import { compositionErrorMessage, studioCompositionKeys } from '@client/app/hooks/data/studioCompositions';
import { useVideoModels } from '@client/app/hooks/data/videoGenerations';
import { estimateActionCredits } from './productionActionEstimate';
import type { ProductionActions } from './productionActionsContext';

// Each call waits up to ~40 s server-side, so this covers a clip that renders for several minutes.
export const MAX_ACTION_CALLS = 20;
const RESUME_DELAY_MS = 2_000;

const DONE_MESSAGE: Record<ProductionActionKind, string> = {
  regenerate_shot: 'New takes added to the shot',
  animate_shot: 'Shot animated',
  regenerate_voiceover: 'Voiceover regenerated',
  change_music: 'Music changed',
  add_sound_effects: 'Sound effects added',
};

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

/**
 * Runs one-click AI actions on a production (POST .../actions), calling again while jobs are pending, and re-fetches
 * the production after each call so finished takes, clips and tracks land without a reload.
 */
export function useProductionActions(
  compositionId: string,
  composition: StudioCompositionResponse | undefined
): ProductionActions {
  const queryClient = useQueryClient();
  const [running, setRunning] = useState<ProductionAction | null>(null);
  const busy = useRef(false);
  const { data: videoModels } = useVideoModels();
  const { data: musicModels } = useMusicModels();
  const imagePrice = useImageToolPrice(undefined);

  const refresh = useCallback(
    () => queryClient.invalidateQueries({ queryKey: studioCompositionKeys.detail(compositionId) }),
    [queryClient, compositionId]
  );

  const run = useCallback(
    async (action: ProductionAction) => {
      if (busy.current) return;
      busy.current = true;
      setRunning(action);
      const runId = randomUuid();
      try {
        for (let call = 0; call < MAX_ACTION_CALLS; call++) {
          if (call > 0) await sleep(RESUME_DELAY_MS);
          const { data } = await api.post(`/api/studio/compositions/${compositionId}/actions`, {
            action,
            runId,
            ...(call > 0 && { resume: true }),
          });
          const result = ProductionActionResponseSchema.parse(data);
          await refresh();
          if (result.status === 'done') {
            if (result.message) toast.warning(result.message);
            else toast.success(DONE_MESSAGE[action.kind]);
            return;
          }
        }
        toast.info('Still generating. Try the action again in a minute to pick up the result.');
      } catch (error) {
        toast.error(compositionErrorMessage(error));
        await refresh();
      } finally {
        busy.current = false;
        setRunning(null);
      }
    },
    [compositionId, refresh]
  );

  const shots = composition?.shots;
  const creditsFor = useCallback(
    (action: ProductionAction) =>
      estimateActionCredits(action, shots ?? [], {
        imageCredits: imagePrice?.credits ?? null,
        videoModelIds: videoModels?.map(model => model.id),
        musicModelIds: musicModels?.map(model => model.id),
      }),
    [shots, imagePrice?.credits, videoModels, musicModels]
  );

  return useMemo(() => ({ running, run, creditsFor }), [running, run, creditsFor]);
}
