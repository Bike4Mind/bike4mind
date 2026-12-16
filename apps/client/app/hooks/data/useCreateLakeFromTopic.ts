import { useRef } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import type { IDataLakeResearchConfigResponse } from '@bike4mind/common';
import { randomUuid, submittedTagPrefix } from '@bike4mind/common';
import { api } from '@client/app/contexts/ApiContext';
import { dataLakeKeys } from '@client/app/hooks/data/dataLakeKeys';
import { serverRefusalMessage } from '@client/app/hooks/data/dataLakes';
import { createWizardLake, OFFLINE_MESSAGE } from '@client/app/hooks/data/dataLakeUploadPipeline';
import { invalidateGearsStatusWhileLocked } from '@client/app/hooks/useGearsStatus';
import { getLakeTopicTemplate, topicResearchInput } from '@client/app/components/datalake/lakeTopicTemplates';
import {
  useDataLakeWizardStore,
  type TopicCreateProgress,
  type TopicCreateStep,
} from '@client/app/stores/useDataLakeWizardStore';

export const TOPIC_STEP_FAILURE: Record<TopicCreateStep, string> = {
  create: 'Could not create the lake.',
  goLive: 'The lake was created as a draft, but going live failed.',
  config: 'The lake was created, but saving its research setup failed.',
  run: 'The lake and its research are set up, but the first run did not start.',
};

/** The first step a run still has to do, so a failure before any request names the right step. */
function firstUnfinishedStep(progress: TopicCreateProgress, goLive: boolean, research: boolean): TopicCreateStep {
  if (!progress.lakeId) return 'create';
  if (goLive && progress.lakeStatus !== 'active') return 'goLive';
  if (research && !progress.configId) return 'config';
  if (research && !progress.runStarted) return 'run';
  return 'create';
}

/**
 * Create lake, go live (when chosen), save the research config, start the first run. Each id is
 * recorded as its step lands, so a rerun after a failure resumes at the failed step and never
 * creates a second lake. A failure leaves the lake in place.
 *
 * Every run stamps its own `runToken` on the progress. Writes after an await only apply while the
 * store still carries that token, so a run outlived by a reset (or a newer run) cannot write into it.
 */
export async function runTopicCreate(
  options: { onLakeId?: (lakeId: string) => void } = {}
): Promise<{ lakeId: string; name: string }> {
  const { config, topic, topicProgress, createSource } = useDataLakeWizardStore.getState();
  const template = getLakeTopicTemplate(topic.templateId);
  if (!template) throw new Error('Pick what this lake should keep up with first.');

  const name = config.name.trim();
  const runToken = randomUuid();
  const update = (patch: Partial<TopicCreateProgress>) => {
    const { topicProgress: current, updateTopicProgress } = useDataLakeWizardStore.getState();
    if (current.runToken === runToken) updateTopicProgress(patch);
  };

  useDataLakeWizardStore
    .getState()
    .updateTopicProgress({ status: 'running', runToken, failedStep: undefined, errorMessage: undefined });
  let step: TopicCreateStep = firstUnfinishedStep(topicProgress, topic.goLive, !!template.research);
  if (topicProgress.lakeId) options.onLakeId?.(topicProgress.lakeId);
  try {
    if (typeof navigator !== 'undefined' && !navigator.onLine) throw new Error(OFFLINE_MESSAGE);

    let { lakeId, lakeStatus } = topicProgress;
    if (!lakeId) {
      const created = await createWizardLake(config, submittedTagPrefix(config.tagPrefix), createSource);
      lakeId = created.id;
      lakeStatus = created.status;
      options.onLakeId?.(lakeId);
      update({ lakeId, lakeSlug: created.slug, lakeStatus });
    }

    if (topic.goLive && lakeStatus !== 'active') {
      step = 'goLive';
      await api.post(`/api/data-lakes/${lakeId}/lifecycle`, { action: 'promote' });
      lakeStatus = 'active';
      update({ lakeStatus });
    }

    if (template.research) {
      let { configId } = topicProgress;
      if (!configId) {
        step = 'config';
        const { data } = await api.post<{ data: IDataLakeResearchConfigResponse }>(
          `/api/data-lakes/${lakeId}/research/configs`,
          topicResearchInput(name, topic)
        );
        configId = data.data.id;
        update({ configId });
      }
      if (!topicProgress.runStarted) {
        step = 'run';
        await api.post(`/api/data-lakes/${lakeId}/research/runs`, { configId });
        update({ runStarted: true });
      }
    }

    update({ status: 'complete' });
    return { lakeId, name };
  } catch (error) {
    const detail = serverRefusalMessage(error) ?? (error instanceof Error ? error.message : undefined);
    update({
      status: 'error',
      failedStep: step,
      errorMessage: detail ? `${TOPIC_STEP_FAILURE[step]} ${detail}` : TOPIC_STEP_FAILURE[step],
    });
    throw error;
  }
}

export function useCreateLakeFromTopic() {
  const queryClient = useQueryClient();
  // The lake a run reached, kept outside the store so a partial failure (or a reset) still refreshes the list.
  const reachedLakeId = useRef<string | undefined>(undefined);
  return useMutation({
    mutationFn: () => {
      reachedLakeId.current = undefined;
      return runTopicCreate({ onLakeId: id => (reachedLakeId.current = id) });
    },
    onSettled: () => {
      const lakeId = reachedLakeId.current;
      if (!lakeId) return;
      queryClient.invalidateQueries({ queryKey: dataLakeKeys.list });
      queryClient.invalidateQueries({ queryKey: dataLakeKeys.researchConfigs(lakeId) });
      queryClient.invalidateQueries({ queryKey: dataLakeKeys.researchRunsOf(lakeId) });
      invalidateGearsStatusWhileLocked(queryClient, ['datalakes']);
    },
    onSuccess: ({ name }) => {
      toast.success(`Data lake "${name}" created`);
    },
  });
}
