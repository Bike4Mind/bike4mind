import { useCallback, useMemo, useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { isAxiosError } from 'axios';
import { toast } from 'sonner';
import {
  ProductionActionResponseSchema,
  productReferenceFileIds,
  randomUuid,
  type ProductionAction,
  type ProductionActionKind,
  type StudioCompositionResponse,
} from '@bike4mind/common';
import { api } from '@client/app/contexts/ApiContext';
import { useMusicModels } from '@client/app/hooks/data/musicGenerations';
import { compositionErrorMessage, studioCompositionKeys } from '@client/app/hooks/data/studioCompositions';
import { useImageModels } from '@client/app/hooks/data/studioImageJobs';
import { useVideoModels } from '@client/app/hooks/data/videoGenerations';
import { actionImageCredits, estimateActionCredits } from './productionActionEstimate';
import type { ProductionActions } from './productionActionsContext';

// Each call waits up to ~40 s server-side, so this covers a clip that renders for several minutes. Audio is the
// exception: its calls return in ~2 s while the worker renders, so an unfinished audio action is resumed by a re-click.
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

const actionKey = (action: ProductionAction): string =>
  'shotId' in action ? `${action.kind}:${action.shotId}` : action.kind;

/** A 4xx other than 429: the server refused the action, so nothing of it is left running. */
const isRefusal = (error: unknown): boolean => {
  const status = isAxiosError(error) ? error.response?.status : undefined;
  return status !== undefined && status >= 400 && status < 500 && status !== 429;
};

/**
 * Runs one-click AI actions on a production (POST .../actions), calling again while jobs are pending or a call failed
 * in transit, and re-fetches the production after each call so finished takes, clips and tracks land without a reload.
 * An action that has not finished keeps its run id, so clicking it again attaches to its jobs instead of paying again.
 */
export function useProductionActions(
  compositionId: string,
  composition: StudioCompositionResponse | undefined
): ProductionActions {
  const queryClient = useQueryClient();
  const [running, setRunning] = useState<ProductionAction | null>(null);
  const busy = useRef(false);
  const unfinishedRuns = useRef(new Map<string, string>());
  const { data: videoModels } = useVideoModels();
  const { data: musicModels } = useMusicModels();
  const { data: imageModels } = useImageModels();

  const refresh = useCallback(
    () => queryClient.invalidateQueries({ queryKey: studioCompositionKeys.detail(compositionId) }),
    [queryClient, compositionId]
  );

  const run = useCallback(
    async (action: ProductionAction) => {
      if (busy.current) return;
      busy.current = true;
      setRunning(action);
      const key = actionKey(action);
      const runId = unfinishedRuns.current.get(key) ?? randomUuid();
      unfinishedRuns.current.set(key, runId);
      let lastError: unknown;
      try {
        for (let call = 0; call < MAX_ACTION_CALLS; call++) {
          if (call > 0) await sleep(RESUME_DELAY_MS);
          try {
            const { data } = await api.post(`/api/studio/compositions/${compositionId}/actions`, { action, runId });
            const result = ProductionActionResponseSchema.parse(data);
            lastError = undefined;
            await refresh();
            if (result.status === 'done') {
              unfinishedRuns.current.delete(key);
              if (result.message) toast.warning(result.message);
              else toast.success(DONE_MESSAGE[action.kind]);
              return;
            }
          } catch (error) {
            if (isRefusal(error)) {
              unfinishedRuns.current.delete(key);
              toast.error(compositionErrorMessage(error));
              await refresh();
              return;
            }
            lastError = error;
          }
        }
        if (lastError) {
          toast.error(`${compositionErrorMessage(lastError)} Try the action again to pick up where it left off.`);
          await refresh();
        } else {
          toast.info('Still generating. Try the action again in a minute to pick up the result.');
        }
      } finally {
        busy.current = false;
        setRunning(null);
      }
    },
    [compositionId, refresh]
  );

  const shots = composition?.shots;
  const needsProductLook =
    !!composition && productReferenceFileIds(composition).length === 0 && !!composition.brief.summary?.trim();
  const imageCredits = imageModels ? actionImageCredits(imageModels) : null;
  const aspectRatio = composition?.timeline.outputs[0]?.aspectRatio;
  const creditsFor = useCallback(
    (action: ProductionAction) =>
      estimateActionCredits(action, shots ?? [], {
        imageCredits,
        needsProductLook,
        videoModelIds: videoModels?.map(model => model.id),
        musicModelIds: musicModels?.map(model => model.id),
        aspectRatio,
      }),
    [shots, imageCredits, needsProductLook, videoModels, musicModels, aspectRatio]
  );

  return useMemo(() => ({ running, run, creditsFor }), [running, run, creditsFor]);
}
