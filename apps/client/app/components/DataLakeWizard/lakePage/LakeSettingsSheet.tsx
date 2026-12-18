import { useEffect, useState } from 'react';
import { Box, DialogTitle, Drawer, IconButton, Stack, Tab, TabList, TabPanel, Tabs } from '@mui/joy';
import CloseIcon from '@mui/icons-material/Close';
import { DataLakeSpendPanel } from '../DataLakeSpendPanel';
import { LakeConfigHistorySection } from '../LakeConfigHistorySection';
import { DataLakeResearchPanel } from '../DataLakeResearchPanel';
import { DataLakeAccessContent } from '../DataLakeAccessModal';
import { useLakeSettingsForm, type EditableLake } from './useLakeSettingsForm';
import { LakeSettingsForm, LakeSettingsFormActions, LakeSettingsFormDialogs } from './LakeSettingsForm';
import { isEscapeFromOpenListbox } from '@client/app/utils/escapeFromOpenPopup';
import type { LakeSettingsSheetTab } from './lakePageSearch';
import { useLakeResearchData } from './useLakeResearchData';
import { useLakeResearchPanelProps } from './useLakeResearchPanelProps';
import { useLakeHistoryPanelProps, useLakeSpendPanelProps } from './useLakeSpendAndHistoryPanelProps';

export type { LakeSettingsSheetTab };

/**
 * The lake page's settings: the same form and panels as `DataLakeSettingsModal`, through the same hooks,
 * in a right-hand sheet. There is no proposals tab, since the page has its own; Research's "Review
 * proposals" closes the sheet (asking first about unsaved edits) and hands off to `onReviewProposals`.
 */
export default function LakeSettingsSheet({
  lake,
  onClose,
  onReviewProposals,
  initialTab = 'settings',
}: {
  /** Open while non-null. */
  lake: EditableLake | null;
  onClose: () => void;
  onReviewProposals?: () => void;
  /** The tab each open starts on. */
  initialTab?: LakeSettingsSheetTab;
}) {
  const [tab, setTab] = useState<LakeSettingsSheetTab>(initialTab);
  const lakeId = lake?.id ?? null;
  const canManage = !!lake?.canManage;

  const { showTab: showSpendTab, panelProps: spendPanelProps } = useLakeSpendPanelProps({
    lakeId,
    canViewSpend: !!lake && lake.embeddingSpendMicroUsd !== undefined,
    active: tab === 'spend',
  });
  const { showTab: showHistoryTab, panelProps: historyPanelProps } = useLakeHistoryPanelProps({
    lakeId,
    canManage,
    active: tab === 'history',
  });
  const research = useLakeResearchData({ lakeId, canManage, active: tab === 'research' });
  const {
    showResearchTab,
    researchDirty,
    panelProps: researchPanelProps,
  } = useLakeResearchPanelProps({
    lakeId,
    canManage,
    lakeIsDraft: lake?.status === 'draft',
    lakeName: lake?.name,
    lakeDescription: lake?.description,
    research,
    onReviewProposals: onReviewProposals ? () => form.requestClose(onReviewProposals) : undefined,
  });
  const showAccessTab = canManage;
  const form = useLakeSettingsForm({ lake, onClose, researchDirty });

  useEffect(() => {
    // Every open starts on initialTab (Settings by default), as the modal does.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setTab(initialTab);
  }, [lake?.id, initialTab]);

  // A tab that has just been retracted must not stay selected, or the panel renders blank.
  const activeTab: LakeSettingsSheetTab =
    (tab === 'spend' && !showSpendTab) ||
    (tab === 'history' && !showHistoryTab) ||
    (tab === 'research' && !showResearchTab) ||
    (tab === 'access' && !showAccessTab)
      ? 'settings'
      : tab;

  return (
    <>
      <Drawer
        open={!!lake}
        anchor="right"
        onClose={(event, reason) => {
          if (reason === 'escapeKeyDown' && isEscapeFromOpenListbox(event)) return;
          form.requestClose();
        }}
        slotProps={{
          content: {
            // Full width on a phone, a side sheet from `sm` up.
            sx: { width: '100%', maxWidth: { sm: '44rem' }, display: 'flex', flexDirection: 'column' },
            'data-testid': 'lake-settings-sheet',
          },
        }}
      >
        {lake && (
          <>
            <Stack
              direction="row"
              alignItems="center"
              justifyContent="space-between"
              sx={{ px: 2, pt: 2, pb: 1, gap: 1 }}
            >
              <DialogTitle level="title-lg" sx={{ overflowWrap: 'anywhere' }}>
                Settings - {lake.name}
              </DialogTitle>
              <IconButton
                aria-label="Close lake settings"
                onClick={() => form.requestClose()}
                data-testid="lake-settings-sheet-close-btn"
              >
                <CloseIcon />
              </IconButton>
            </Stack>
            <Tabs
              value={activeTab}
              onChange={(_e, value) => setTab(value as LakeSettingsSheetTab)}
              sx={{ flex: 1, minHeight: 0, background: 'transparent' }}
            >
              <TabList
                data-testid="lake-settings-sheet-tablist"
                sx={{
                  px: 1,
                  overflowX: 'auto',
                  flexWrap: 'nowrap',
                  '& .MuiTab-root': { flexShrink: 0, whiteSpace: 'nowrap' },
                }}
              >
                <Tab value="settings" data-testid="lake-settings-sheet-tab-settings">
                  Settings
                </Tab>
                {showResearchTab && (
                  <Tab value="research" data-testid="lake-settings-sheet-tab-research">
                    Research
                  </Tab>
                )}
                {showSpendTab && (
                  <Tab value="spend" data-testid="lake-settings-sheet-tab-spend">
                    Spend
                  </Tab>
                )}
                {showHistoryTab && (
                  <Tab value="history" data-testid="lake-settings-sheet-tab-history">
                    History
                  </Tab>
                )}
                {showAccessTab && (
                  <Tab value="access" data-testid="lake-settings-sheet-tab-access">
                    Access
                  </Tab>
                )}
              </TabList>
              <Box sx={{ flex: 1, minHeight: 0, overflow: 'auto', px: 2, py: 1 }}>
                <TabPanel value="settings" sx={{ p: 0 }}>
                  <LakeSettingsForm form={form} />
                </TabPanel>
                {/* keepMounted, as in the modal: an unmount on a tab switch would drop the
                    configuration draft and reset researchDirty, so the close confirm would not fire. */}
                {showResearchTab && (
                  <TabPanel value="research" sx={{ p: 0 }} keepMounted>
                    <DataLakeResearchPanel key={lake.id} {...researchPanelProps} />
                  </TabPanel>
                )}
                <TabPanel value="spend" sx={{ p: 0 }}>
                  <DataLakeSpendPanel {...spendPanelProps} />
                </TabPanel>
                <TabPanel value="history" sx={{ p: 0 }}>
                  <LakeConfigHistorySection {...historyPanelProps} />
                </TabPanel>
                {showAccessTab && (
                  <TabPanel value="access" sx={{ p: 0 }}>
                    <DataLakeAccessContent lakeId={lake.id} />
                  </TabPanel>
                )}
              </Box>
            </Tabs>
            {activeTab === 'settings' && (
              <Box sx={{ px: 2, pb: 2, borderTop: '1px solid', borderColor: 'divider' }}>
                <LakeSettingsFormActions form={form} />
              </Box>
            )}
          </>
        )}
      </Drawer>
      <LakeSettingsFormDialogs form={form} />
    </>
  );
}
