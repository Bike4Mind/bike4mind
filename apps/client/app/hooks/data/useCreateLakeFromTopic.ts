import { useMutation, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import type { IDataLakeResearchConfigResponse } from '@bike4mind/common';
import { submittedTagPrefix } from '@bike4mind/common';
import { api } from '@client/app/contexts/ApiContext';
import { dataLakeKeys } from '@client/app/hooks/data/dataLakeKeys';
import { serverRefusalMessage } from '@client/app/hooks/data/dataLakes';
import { createWizardLake, OFFLINE_MESSAGE } from '@client/app/hooks/data/dataLakeUploadPipeline';
import { invalidateGearsStatusWhileLocked } from '@client/app/hooks/useGearsStatus';
import { getLakeTopicTemplate, topicResearchInput } from '@client/app/components/datalake/lakeTopicTemplates';
import { useDataLakeWizardStore, type TopicCreateStep } from '@client/app/stores/useDataLakeWizardStore';

export const TOPIC_STEP_FAILURE: Record<TopicCreateStep, string> = {
  create: 'Could not create the lake.',
  goLive: 'The lake was created as a draft, but going live failed.',
  config: 'The lake was created, but saving its research setup failed.',
  run: 'The lake and its research are set up, but the first run did not start.',
};

/**
 * Create lake, go live (when chosen), save the research config, start the first run. Each id is
 * recorded as its step lands, so a rerun after a failure resumes at the failed step and never
 * creates a second lake. A failure leaves the lake in place.
 */
export async function runTopicCreate(): Promise<{ lakeId: string }> {
  const { config, topic, topicProgress, updateTopicProgress } = useDataLakeWizardStore.getState();
  const template = getLakeTopicTemplate(topic.templateId);
  if (!template) throw new Error('Pick what this lake should keep up with first.');

  updateTopicProgress({ status: 'running', failedStep: undefined, errorMessage: undefined });
  let step: TopicCreateStep = 'create';
  try {
    if (typeof navigator !== 'undefined' && !navigator.onLine) throw new Error(OFFLINE_MESSAGE);

    let { lakeId, lakeStatus } = topicProgress;
    if (!lakeId) {
      const created = await createWizardLake(config, submittedTagPrefix(config.tagPrefix));
      lakeId = created.id;
      lakeStatus = created.status;
      updateTopicProgress({ lakeId, lakeStatus });
    }

    if (topic.goLive && lakeStatus !== 'active') {
      step = 'goLive';
      await api.post(`/api/data-lakes/${lakeId}/lifecycle`, { action: 'promote' });
      lakeStatus = 'active';
      updateTopicProgress({ lakeStatus });
    }

    if (template.research) {
      let { configId } = topicProgress;
      if (!configId) {
        step = 'config';
        const { data } = await api.post<{ data: IDataLakeResearchConfigResponse }>(
          `/api/data-lakes/${lakeId}/research/configs`,
          topicResearchInput(config.name.trim(), topic)
        );
        configId = data.data.id;
        updateTopicProgress({ configId });
      }
      if (!topicProgress.runStarted) {
        step = 'run';
        await api.post(`/api/data-lakes/${lakeId}/research/runs`, { configId });
        updateTopicProgress({ runStarted: true });
      }
    }

    updateTopicProgress({ status: 'complete' });
    return { lakeId };
  } catch (error) {
    const detail = serverRefusalMessage(error) ?? (error instanceof Error ? error.message : undefined);
    updateTopicProgress({
      status: 'error',
      failedStep: step,
      errorMessage: detail ? `${TOPIC_STEP_FAILURE[step]} ${detail}` : TOPIC_STEP_FAILURE[step],
    });
    throw error;
  }
}

export function useCreateLakeFromTopic() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: runTopicCreate,
    onSettled: () => {
      const { lakeId } = useDataLakeWizardStore.getState().topicProgress;
      if (!lakeId) return;
      queryClient.invalidateQueries({ queryKey: dataLakeKeys.list });
      queryClient.invalidateQueries({ queryKey: dataLakeKeys.researchConfigs(lakeId) });
      queryClient.invalidateQueries({ queryKey: dataLakeKeys.researchRunsOf(lakeId) });
      invalidateGearsStatusWhileLocked(queryClient, ['datalakes']);
    },
    onSuccess: () => {
      const { config } = useDataLakeWizardStore.getState();
      toast.success(`Data lake "${config.name.trim()}" created`);
    },
  });
}
