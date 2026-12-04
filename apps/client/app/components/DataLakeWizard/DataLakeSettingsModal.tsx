import { useEffect, useMemo, useState } from 'react';
import {
  DialogContent,
  DialogTitle,
  Modal,
  ModalClose,
  ModalDialog,
  Stack,
  Tab,
  TabList,
  TabPanel,
  Tabs,
} from '@mui/joy';
import {
  useCreateDataLakeResearchConfig,
  useDataLakeSpend,
  useDeleteDataLakeResearchConfig,
  useLakeConfigHistory,
  useUndoLakeConfigChange,
  serverRefusalMessage,
  useStartDataLakeResearchRun,
  useUpdateDataLakeResearchConfig,
} from '@client/app/hooks/data/dataLakes';
import { useModelInfo } from '@client/app/hooks/data/useModelInfo';
import { useConfirmation } from '@client/app/hooks/useConfirmation';
import { researchDefaultModelLabel, researchJudgeModelOptions } from '@client/app/utils/researchJudgeModels';
import { DataLakeSpendPanel } from './DataLakeSpendPanel';
import { LakeConfigHistorySection } from './LakeConfigHistorySection';
import { DataLakeProposalsPanel } from './DataLakeProposalsPanel';
import { useLakeProposalsPanelProps } from './lakePage/useLakeProposalsPanelProps';
import { useLakeResearchData } from './lakePage/useLakeResearchData';
import { DataLakeResearchPanel } from './DataLakeResearchPanel';
import OpenLakePageLink from './lakePage/OpenLakePageLink';
import { useLakeSettingsForm, type EditableLake } from './lakePage/useLakeSettingsForm';
import {
  LakeSettingsForm,
  LakeSettingsFormActions,
  LakeSettingsFormDialogs,
  isEscapeFromOpenListbox,
} from './lakePage/LakeSettingsForm';

export type { EditableLake } from './lakePage/useLakeSettingsForm';

/** The modal's tabs. Settings is always present; the other four are each permission-gated - see
 *  showSpendTab / showHistoryTab / showProposalsTab / showResearchTab. */
export type DataLakeSettingsTab = 'settings' | 'spend' | 'history' | 'proposals' | 'research';

export function DataLakeSettingsModal({
  lake,
  onClose,
  initialTab,
  showOpenPageLink = true,
}: {
  lake: EditableLake | null;
  onClose: () => void;
  /** Tab to open on when the lake changes. A tab the user cannot see falls back to Settings. */
  initialTab?: DataLakeSettingsTab;
  /** False where the modal already sits on the lake's own page. */
  showOpenPageLink?: boolean;
}) {
  const [tab, setTab] = useState<DataLakeSettingsTab>('settings');
  const [spendDays, setSpendDays] = useState<30 | 60 | 90>(30);
  // Presence (not value) of embeddingSpendMicroUsd is the manage-access signal (see
  // ManageableDataLakeConfig's doc comment) - a zero-spend manageable lake must show the tab too.
  const canViewSpend = !!lake && lake.embeddingSpendMicroUsd !== undefined;
  const spend = useDataLakeSpend(lake?.id ?? null, spendDays, { enabled: canViewSpend && tab === 'spend' });
  // Derived at render, not effect-synced: a 403 removes the tab retroactively and the panel
  // snaps back to Settings with no error paint, matching DataLakeManagerPanel's activeLake pattern.
  const showSpendTab = canViewSpend && !spend.isForbidden;
  // The config history is manage-gated server-side, so the tab follows `canManage` and retracts on a
  // rejection - same derive-at-render shape as the spend tab, for the same reason (no error paint).
  const history = useLakeConfigHistory(lake?.id ?? null, !!lake?.canManage && tab === 'history');
  const undoChange = useUndoLakeConfigChange(lake?.id ?? null);
  const showHistoryTab = !!lake?.canManage && !history.isForbidden;
  // The Proposals tab reads the research configs and runs too, to show which site list a card's
  // host is on; Research is fetched only while one of those tabs is open, like spend and history.
  const needsResearchData = tab === 'research' || tab === 'proposals';
  const research = useLakeResearchData({
    lakeId: lake?.id ?? null,
    canManage: !!lake?.canManage,
    active: needsResearchData,
  });
  const { researchConfigs, researchRuns } = research;
  // Fetched whenever a manager opens the modal, unlike spend (whose tab is decided by a field the
  // lake list already carries): there is no precomputed "has proposals" signal, and a queue tab
  // that only appears after you click it would never be found. One small read per modal open.
  const { proposals, panelProps: proposalsPanelProps } = useLakeProposalsPanelProps({
    lakeId: lake?.id ?? null,
    canManage: !!lake?.canManage,
    active: tab === 'proposals',
    research,
  });
  // Shown even while the queue is empty: the Research tab tells a curator its results land "in the
  // Proposals queue", so the queue has to be findable before the first proposal arrives. The empty
  // state explains how proposals get there.
  const showProposalsTab = !!lake?.canManage && !proposals.isForbidden;
  const createResearchConfig = useCreateDataLakeResearchConfig(lake?.id ?? '');
  const updateResearchConfig = useUpdateDataLakeResearchConfig(lake?.id ?? '');
  const deleteResearchConfig = useDeleteDataLakeResearchConfig(lake?.id ?? '');
  const startResearchRun = useStartDataLakeResearchRun(lake?.id ?? '');
  // Shown to a manager even with no configuration: this tab is where one is CREATED.
  const showResearchTab = !!lake?.canManage && !researchConfigs.isForbidden;
  const { data: modelCatalog, isLoading: modelsLoading } = useModelInfo();
  const researchModelOptions = useMemo(() => researchJudgeModelOptions(modelCatalog ?? []), [modelCatalog]);
  const researchDefaultModel = useMemo(() => researchDefaultModelLabel(modelCatalog ?? []), [modelCatalog]);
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
  // A tab that has just been retracted must not stay selected, or the panel renders blank.
  const activeTab: DataLakeSettingsTab =
    (tab === 'spend' && !showSpendTab) ||
    (tab === 'history' && !showHistoryTab) ||
    (tab === 'proposals' && !showProposalsTab) ||
    (tab === 'research' && !showResearchTab)
      ? 'settings'
      : tab;
  const showTabs = showSpendTab || showHistoryTab || showProposalsTab || showResearchTab;
  const dialogWidth = showTabs ? '44rem' : '28rem';
  // Research saves through its own per-configuration buttons, so the modal's Save must stay away
  // from it - it would submit the lake settings form the user is not looking at.
  const isReadOnlyTab =
    activeTab === 'spend' || activeTab === 'history' || activeTab === 'proposals' || activeTab === 'research';
  const [researchDirty, setResearchDirty] = useState(false);
  const form = useLakeSettingsForm({ lake, onClose, researchDirty });
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setTab(initialTab ?? 'settings');
    // Intentional id-keying: open on the requested tab once per lake, not on every live-object refetch.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [lake?.id]);

  return (
    <>
      <Modal
        open={!!lake}
        onClose={(event, reason) => {
          if (reason === 'escapeKeyDown' && isEscapeFromOpenListbox(event)) return;
          form.requestClose();
        }}
      >
        <ModalDialog
          data-testid="datalake-settings-modal"
          sx={{
            width: { xs: '95%', sm: dialogWidth },
            maxWidth: dialogWidth,
          }}
        >
          <ModalClose aria-label="Close data lake settings" data-testid="datalake-settings-close-btn" />
          <Stack direction="row" alignItems="center" gap={1} sx={{ pr: 4 }}>
            <DialogTitle>Data lake settings</DialogTitle>
            {lake && showOpenPageLink && <OpenLakePageLink lakeId={lake.id} testId="datalake-settings-open-page-btn" />}
          </Stack>
          <DialogContent>
            {showTabs ? (
              <Tabs
                value={activeTab}
                onChange={(_e, value) => setTab(value as DataLakeSettingsTab)}
                sx={{ mt: 1, background: 'transparent' }}
              >
                <TabList
                  sx={{
                    mb: 2,
                    overflowX: 'auto',
                    flexWrap: 'nowrap',
                    '& .MuiTab-root': { flexShrink: 0, whiteSpace: 'nowrap' },
                  }}
                  data-testid="datalake-settings-tablist"
                >
                  <Tab value="settings" data-testid="datalake-settings-tab-settings">
                    Settings
                  </Tab>
                  {showSpendTab && (
                    <Tab value="spend" data-testid="datalake-settings-tab-spend">
                      Spend
                    </Tab>
                  )}
                  {showHistoryTab && (
                    <Tab value="history" data-testid="datalake-settings-tab-history">
                      History
                    </Tab>
                  )}
                  {showProposalsTab && (
                    <Tab value="proposals" data-testid="datalake-settings-tab-proposals">
                      {proposals.data ? `Proposals (${proposals.data.length})` : 'Proposals'}
                    </Tab>
                  )}
                  {showResearchTab && (
                    <Tab value="research" data-testid="datalake-settings-tab-research">
                      Research
                    </Tab>
                  )}
                </TabList>
                <TabPanel value="settings" sx={{ p: 0 }}>
                  <LakeSettingsForm form={form} />
                </TabPanel>
                <TabPanel value="spend" sx={{ p: 0 }}>
                  <DataLakeSpendPanel
                    summary={spend.data}
                    days={spendDays}
                    onDaysChange={setSpendDays}
                    isLoading={spend.isLoading}
                    isFetching={spend.isFetching}
                    error={spend.isForbidden ? null : spend.error}
                    onRefetch={() => spend.refetch()}
                  />
                </TabPanel>
                <TabPanel value="history" sx={{ p: 0 }}>
                  {/* The one mount point for the config history (#1769). Relocating it into the owner
                      access panel (#1672) means moving these few lines, not rewriting the section. */}
                  <LakeConfigHistorySection
                    view={history.data}
                    isLoading={history.isLoading}
                    error={history.isForbidden ? null : history.error}
                    onUndo={eventId =>
                      undoChange.mutateAsync(eventId).catch((err: unknown) => {
                        throw new Error(serverRefusalMessage(err) ?? 'Could not undo this change.');
                      })
                    }
                  />
                </TabPanel>
                {/* Kept mounted like the Research panel below: a skipped card holds its decline for a
                    few seconds, and an unmount would send it early. */}
                {showProposalsTab && (
                  <TabPanel value="proposals" sx={{ p: 0 }} keepMounted>
                    <DataLakeProposalsPanel key={lake?.id} {...proposalsPanelProps} />
                  </TabPanel>
                )}
                {/* keepMounted: a tab switch would otherwise unmount the panel, silently dropping the
                    configuration draft AND resetting researchDirty, so the close confirm would not
                    fire either. A kept-mounted panel then needs two guards the unmounting ones do
                    not: rendered only when its tab is offered, so a reader cannot carry a hidden
                    copy, and keyed on the lake, so a draft cannot outlive the lake it belongs to -
                    the same seed-once-per-lake rule the settings form above uses. */}
                {showResearchTab && (
                  <TabPanel value="research" sx={{ p: 0 }} keepMounted>
                    <DataLakeResearchPanel
                      key={lake?.id}
                      configs={researchConfigs.data}
                      runs={researchRuns.data}
                      isLoading={researchConfigs.isLoading}
                      error={researchConfigs.isForbidden ? null : (researchConfigs.error ?? researchRuns.error)}
                      pendingProposals={researchConfigs.pendingProposals}
                      modelOptions={researchModelOptions}
                      modelsLoading={modelsLoading}
                      defaultModelLabel={researchDefaultModel}
                      isCreating={createResearchConfig.isPending}
                      savingConfigId={updateResearchConfig.isPending ? updateResearchConfig.variables?.configId : null}
                      deletingConfigId={deleteResearchConfig.isPending ? deleteResearchConfig.variables : null}
                      startingConfigId={startResearchRun.isPending ? startResearchRun.variables : null}
                      onCreate={input => createResearchConfig.mutateAsync(input)}
                      onUpdate={(configId, input) => updateResearchConfig.mutateAsync({ configId, ...input })}
                      onDelete={confirmDeleteResearchConfig}
                      onStartRun={configId => startResearchRun.mutate(configId)}
                      onDirtyChange={setResearchDirty}
                      onReviewProposals={showProposalsTab ? () => setTab('proposals') : undefined}
                      lakeIsDraft={lake?.status === 'draft'}
                    />
                  </TabPanel>
                )}
              </Tabs>
            ) : (
              <LakeSettingsForm form={form} />
            )}
          </DialogContent>
          {/* Save/Cancel apply to the Settings form only. Spend, History and Proposals have nothing
              to save; Research saves through the form inside its own panel, one configuration at a
              time. So these belong to the Settings tab, not to the modal. */}
          {!isReadOnlyTab && <LakeSettingsFormActions form={form} />}
        </ModalDialog>
      </Modal>
      <LakeSettingsFormDialogs form={form} />
    </>
  );
}
