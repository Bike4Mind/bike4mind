import { useMemo, useState } from 'react';
import {
  useCreateDataLakeResearchConfig,
  useDeleteDataLakeResearchConfig,
  useStartDataLakeResearchRun,
  useUpdateDataLakeResearchConfig,
} from '@client/app/hooks/data/dataLakes';
import { useModelInfo } from '@client/app/hooks/data/useModelInfo';
import { useConfirmation } from '@client/app/hooks/useConfirmation';
import { useAdminSettings } from '@client/app/contexts/AdminSettingsContext';
import {
  researchDefaultModelLabel,
  researchJudgeModelOptions,
  resolveResearchDefaultModelId,
} from '@client/app/utils/researchJudgeModels';
import type { DataLakeResearchPanelProps } from '../DataLakeResearchPanel';
import type { LakeResearchData } from './useLakeResearchData';

/**
 * The controller behind `DataLakeResearchPanel`, shared by the settings modal and the lake page's
 * settings sheet. The configs and runs come in from `useLakeResearchData`, which owns those queries
 * and their `active` gate. `researchDirty` tracks the panel's unsaved configuration draft, so the
 * host can ask before closing; the host keeps the panel mounted across tab switches for the same reason.
 */
export function useLakeResearchPanelProps({
  lakeId,
  canManage,
  lakeIsDraft,
  lakeName,
  lakeDescription,
  research,
  onReviewProposals,
}: {
  lakeId: string | null;
  canManage: boolean;
  lakeIsDraft: boolean;
  lakeName?: string;
  lakeDescription?: string;
  research: LakeResearchData;
  /** Where "Review proposals" goes; undefined hides the button. */
  onReviewProposals?: () => void;
}) {
  const { researchConfigs, researchRuns } = research;
  const [researchDirty, setResearchDirty] = useState(false);
  const createResearchConfig = useCreateDataLakeResearchConfig(lakeId ?? '');
  const updateResearchConfig = useUpdateDataLakeResearchConfig(lakeId ?? '');
  const deleteResearchConfig = useDeleteDataLakeResearchConfig(lakeId ?? '');
  const startResearchRun = useStartDataLakeResearchRun(lakeId ?? '');
  // Shown to a manager even with no configuration: this tab is where one is CREATED.
  const showResearchTab = canManage && !researchConfigs.isForbidden;
  const { data: modelCatalog, isLoading: modelsLoading } = useModelInfo();
  const researchModelOptions = useMemo(() => researchJudgeModelOptions(modelCatalog ?? []), [modelCatalog]);
  const { getSetting } = useAdminSettings();
  const storedDefault = getSetting('ResearchJudgeDefaultModel');
  const defaultModelId = resolveResearchDefaultModelId(modelCatalog, storedDefault);
  const researchDefaultModel = useMemo(
    () => researchDefaultModelLabel(modelCatalog ?? [], defaultModelId),
    [modelCatalog, defaultModelId]
  );
  const confirm = useConfirmation();
  const confirmDeleteResearchConfig = (configId: string) => {
    const name = researchConfigs.data?.find(config => config.id === configId)?.name;
    confirm({
      type: 'danger',
      title: 'Delete research configuration',
      description: `${name ? `"${name}"` : 'This configuration'} will be deleted. Its past runs stay in the history.`,
      okLabel: 'Delete',
      onOk: () => deleteResearchConfig.mutate(configId),
    });
  };

  const panelProps: DataLakeResearchPanelProps = {
    configs: researchConfigs.data,
    runs: researchRuns.data,
    isLoading: researchConfigs.isLoading,
    error: researchConfigs.isForbidden ? null : (researchConfigs.error ?? researchRuns.error),
    pendingProposals: researchConfigs.pendingProposals,
    modelOptions: researchModelOptions,
    modelsLoading,
    defaultModelLabel: researchDefaultModel,
    defaultModelId,
    isCreating: createResearchConfig.isPending,
    savingConfigId: updateResearchConfig.isPending ? updateResearchConfig.variables?.configId : null,
    deletingConfigId: deleteResearchConfig.isPending ? deleteResearchConfig.variables : null,
    startingConfigId: startResearchRun.isPending ? startResearchRun.variables : null,
    onCreate: input => createResearchConfig.mutateAsync(input),
    onUpdate: (configId, input) => updateResearchConfig.mutateAsync({ configId, ...input }),
    onDelete: confirmDeleteResearchConfig,
    onStartRun: configId => startResearchRun.mutate(configId),
    onDirtyChange: setResearchDirty,
    onReviewProposals,
    lakeIsDraft,
    lakeName,
    lakeDescription,
  };

  return { showResearchTab, researchDirty, panelProps };
}
