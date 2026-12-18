import { useEffect, useMemo, useState } from 'react';
import { isAxiosError } from 'axios';
import { Alert, Box, Button, Chip, CircularProgress, Stack, Tab, TabList, TabPanel, Tabs, Typography } from '@mui/joy';
import ChatBubbleOutlineIcon from '@mui/icons-material/ChatBubbleOutline';
import SettingsOutlinedIcon from '@mui/icons-material/SettingsOutlined';
import { useGetDataLake, useGetDataLakes, useLakeFeed } from '@client/app/hooks/data/dataLakes';
import { useAdminSettingsCache, useFeatureFlags } from '@client/app/hooks/useAdminSettingsCache';
import { useDocumentTitle } from '@client/app/hooks/useDocumentTitle';
import NotFound from '@client/app/components/NotFound';
import StartLakeChatButton from '@client/app/components/datalake/StartLakeChatButton';
import LakeFollowButton from '@client/app/components/datalake/LakeFollowButton';
import { isBuiltInLake, lakeVisibilityLabel } from '@client/app/components/datalake/lakeVisibility';
import DataLakeViewer from '../DataLakeViewer';
import { DataLakeProposalsPanel } from '../DataLakeProposalsPanel';
import LakeDigestMenu from './LakeDigestMenu';
import LakeDigestConfirm, { LakeDigestLinkClear } from './LakeDigestConfirm';
import { skipDiscoveryThisLoad } from '@client/lib/gears/discovery';
import { toEditableLake } from './toEditableLake';
import { STATUS_LABEL } from '../LakeConfigHistorySection';
import { LAKE_PAGE_TAB_LABELS, type LakePageTab, type LakeSettingsSheetTab } from './lakePageSearch';
import { useLakeProposalsPanelProps } from './useLakeProposalsPanelProps';
import { useLakeResearchData } from './useLakeResearchData';
import LakeFeed from './LakeFeed';
import LakeResearchRunningBanner from './LakeResearchRunningBanner';
import LakeSettingsSheet from './LakeSettingsSheet';

// An sx display beats the UA [hidden] rule, so the inactive panel must restate display: none.
const FILL_PANEL_SX = { p: 0, flex: 1, minHeight: 0, display: 'flex', '&[hidden]': { display: 'none' } } as const;

const isNotFound = (error: unknown) =>
  isAxiosError(error) && (error.response?.status === 404 || error.response?.status === 403);

/**
 * One lake's page: Needs a decision (managers), What is new and What the lake knows. The viewer mode is the
 * server's `canManage`, the same rule the settings modal uses, so a reader never mounts a
 * manage-only read.
 */
export default function LakePage({
  lakeId,
  tab,
  onTabChange,
  settings,
  onSettingsClose,
  digest,
  onDigestHandled,
}: {
  lakeId: string;
  tab?: LakePageTab;
  onTabChange: (tab: LakePageTab) => void;
  /** The settings sheet's deep link: open on this tab. */
  settings?: LakeSettingsSheetTab;
  /** Clears the deep link when the sheet closes. */
  onSettingsClose?: () => void;
  /** `on` is the deep link from the digest unsubscribe page: ask, then subscribe. */
  digest?: 'on';
  /** Clears the `digest` deep link once it has been acted on or ruled out. */
  onDigestHandled?: () => void;
}) {
  const {
    isLoading: settingsLoading,
    authedSettingsLoaded,
    error: settingsError,
    isFeatureEnabled,
  } = useAdminSettingsCache();
  const settingsReady = !settingsLoading && (authedSettingsLoaded || !!settingsError);
  const lakesEnabled = settingsReady && isFeatureEnabled('EnableDataLakes');
  const { EnableLakeFollow: followEnabled, EnableLakeDigest: digestEnabled } = useFeatureFlags([
    'EnableLakeFollow',
    'EnableLakeDigest',
  ]);

  useEffect(() => {
    // The digest prompt gets neither the gears promo nor What's New stacked after it this load.
    if (digest === 'on') skipDiscoveryThisLoad();
  }, [digest]);

  const lakeQuery = useGetDataLake(lakeId, lakesEnabled);
  const lake = lakeQuery.data;
  const canManage = !!lake?.viewer.canManage;
  useDocumentTitle(lake?.name ?? 'Data lake');

  // A built-in lake has no join history, so it gets no feed tab and no feed read.
  const builtIn = !!lake && isBuiltInLake(lake);

  // Settled once per lake: deciding the last proposal or a new feed item refetches, and must not
  // move the tab. Without pending proposals the default waits for the feed's first page.
  const [settledDefault, setSettledDefault] = useState<{ lakeId: string; tab: LakePageTab } | null>(null);
  const hasPendingDecisions = !!lake && lake.viewer.canManage && (lake.viewer.pendingProposalCount ?? 0) > 0;
  // Only the default-tab settle reads the feed here; the What is new panel fetches its own (same
  // query key) when it mounts, so a requested tab or a decisions default costs no feed read.
  const needsFeedForDefault = !!lake && !builtIn && !tab && settledDefault?.lakeId !== lake.id && !hasPendingDecisions;
  const feed = useLakeFeed(lake?.id ?? null, { enabled: needsFeedForDefault });

  if (lake && settledDefault?.lakeId !== lake.id) {
    let settled: LakePageTab | undefined;
    if (hasPendingDecisions) settled = 'decisions';
    else if (builtIn || feed.isError) settled = 'knows';
    else if (feed.isSuccess && feed.firstPageEmpty !== undefined) settled = feed.firstPageEmpty ? 'knows' : 'new';
    if (settled) setSettledDefault({ lakeId: lake.id, tab: settled });
  }
  const defaultSettled = !!lake && settledDefault?.lakeId === lake.id;
  const defaultTab: LakePageTab = defaultSettled && settledDefault ? settledDefault.tab : 'knows';
  const requestedTab = tab ?? defaultTab;

  const research = useLakeResearchData({
    lakeId: lake?.id ?? null,
    canManage,
    active: requestedTab === 'decisions',
    runsActive: true,
  });
  const { proposals, panelProps } = useLakeProposalsPanelProps({
    lakeId: lake?.id ?? null,
    canManage,
    active: requestedTab === 'decisions',
    research,
  });
  const showDecisions = canManage && !proposals.isForbidden;
  const showNew = !builtIn;
  const activeTab: LakePageTab =
    (requestedTab === 'decisions' && !showDecisions) || (requestedTab === 'new' && !showNew) ? 'knows' : requestedTab;

  // The settings sheet edits a list row, which defaults the spend meter that gates the Spend tab, so
  // Settings waits for the lake to be on the caller's list.
  const { data: listLakes } = useGetDataLakes(canManage);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const editableLake = useMemo(() => {
    const row = listLakes?.find(l => l.id === lake?.id);
    return row ? toEditableLake(row) : null;
  }, [listLakes, lake?.id]);

  if (!settingsReady || (lakesEnabled && lakeQuery.isLoading) || (!!lake && !tab && !defaultSettled)) {
    return (
      <Box sx={{ display: 'flex', justifyContent: 'center', py: 6 }} data-testid="lake-page-loading">
        <CircularProgress size="sm" />
      </Box>
    );
  }
  if (!lakesEnabled || isNotFound(lakeQuery.error)) return <NotFound />;
  if (!lake) {
    return (
      <Alert color="danger" sx={{ m: 2 }} data-testid="lake-page-error">
        This lake could not be loaded. Try again in a moment.
      </Alert>
    );
  }

  const { viewer } = lake;
  const showDigest = digestEnabled && (lake.status ?? 'active') === 'active' && !isBuiltInLake(lake);
  const showFollow = followEnabled && !canManage && !viewer.isOwn && !!lake.isPublic;

  return (
    <Box
      data-testid="lake-page"
      sx={{ display: 'flex', flexDirection: 'column', height: '100%', minHeight: 0, overflow: 'hidden' }}
    >
      <Box sx={{ px: { xs: 2, sm: 3 }, pt: 2.5, pb: 1.5, borderBottom: '1px solid', borderColor: 'divider' }}>
        <Typography level="h3" data-testid="lake-page-title" sx={{ overflowWrap: 'anywhere' }}>
          {lake.name}
        </Typography>
        {lake.description && (
          <Typography level="body-sm" color="neutral" data-testid="lake-page-description" sx={{ mt: 0.5 }}>
            {lake.description}
          </Typography>
        )}
        <Stack direction="row" gap={1} flexWrap="wrap" alignItems="center" sx={{ mt: 1 }}>
          <Chip size="sm" variant="soft" data-testid="lake-page-status">
            {STATUS_LABEL[lake.status ?? 'active']}
          </Chip>
          <Chip size="sm" variant="outlined" color="neutral" data-testid="lake-page-visibility">
            {lakeVisibilityLabel(lake)}
          </Chip>
          <Box sx={{ flex: 1 }} />
          <StartLakeChatButton
            lake={{ id: lake.id, status: lake.status, canManage }}
            startDecorator={<ChatBubbleOutlineIcon sx={{ fontSize: 16 }} />}
            ariaLabel={`Start chat with ${lake.name}`}
            testId="lake-page-startchat-btn"
            sx={{ flexShrink: 0 }}
          >
            Start chat
          </StartLakeChatButton>
          {showFollow && <LakeFollowButton lakeId={lake.id} lakeName={lake.name} isFollowed={!!viewer.isFollowed} />}
          {showDigest && <LakeDigestMenu lakeId={lake.id} lakeName={lake.name} />}
          {canManage && editableLake && (
            <Button
              size="sm"
              variant="outlined"
              color="neutral"
              startDecorator={<SettingsOutlinedIcon sx={{ fontSize: 16 }} />}
              aria-label={`Settings for ${lake.name}`}
              data-testid="lake-page-settings-btn"
              onClick={() => setSettingsOpen(true)}
            >
              Settings
            </Button>
          )}
        </Stack>
      </Box>

      {digest === 'on' &&
        onDigestHandled &&
        (showDigest ? (
          <LakeDigestConfirm lakeId={lake.id} lakeName={lake.name} onDone={onDigestHandled} />
        ) : (
          <LakeDigestLinkClear onDone={onDigestHandled} />
        ))}

      {canManage && <LakeResearchRunningBanner runs={research.researchRuns.data} />}

      <Tabs
        value={activeTab}
        onChange={(_e, value) => onTabChange(value as LakePageTab)}
        sx={{ flex: 1, minHeight: 0, background: 'transparent' }}
      >
        <TabList
          data-testid="lake-page-tablist"
          sx={{ px: { xs: 1, sm: 2 }, overflowX: 'auto', flexWrap: 'nowrap', flexShrink: 0 }}
        >
          {showDecisions && (
            <Tab value="decisions" data-testid="lake-page-tab-decisions">
              {proposals.data?.length
                ? `${LAKE_PAGE_TAB_LABELS.decisions} (${proposals.data.length})`
                : LAKE_PAGE_TAB_LABELS.decisions}
            </Tab>
          )}
          {showNew && (
            <Tab value="new" data-testid="lake-page-tab-new">
              {LAKE_PAGE_TAB_LABELS.new}
            </Tab>
          )}
          <Tab value="knows" data-testid="lake-page-tab-knows">
            {LAKE_PAGE_TAB_LABELS.knows}
          </Tab>
        </TabList>
        {/* Kept mounted, as in the settings modal: a skipped card holds its decline for a few
            seconds, and an unmount would send it early. */}
        {showDecisions && (
          <TabPanel
            value="decisions"
            keepMounted
            data-testid="lake-page-panel-decisions"
            sx={{ px: { xs: 2, sm: 3 }, flex: 1, minHeight: 0, overflow: 'auto' }}
          >
            <DataLakeProposalsPanel key={lake.id} {...panelProps} />
          </TabPanel>
        )}
        {showNew && (
          <TabPanel value="new" data-testid="lake-page-panel-new" sx={FILL_PANEL_SX}>
            <LakeFeed
              key={lake.id}
              lakeId={lake.id}
              lakeName={lake.name}
              tagPrefix={lake.fileTagPrefix}
              canManage={canManage}
              canRebuild={!!viewer.canRebuild}
              onOpenDecisions={showDecisions ? () => onTabChange('decisions') : undefined}
            />
          </TabPanel>
        )}
        <TabPanel value="knows" data-testid="lake-page-panel-knows" sx={FILL_PANEL_SX}>
          <DataLakeViewer
            dataLakeId={lake.id}
            dataLakeName={lake.name}
            tagPrefix={lake.fileTagPrefix}
            origin={lake.origin}
            canManage={canManage}
            showHeader={false}
          />
        </TabPanel>
      </Tabs>

      <LakeSettingsSheet
        lake={canManage && (settingsOpen || settings) ? editableLake : null}
        initialTab={settings ?? 'settings'}
        onClose={() => {
          setSettingsOpen(false);
          onSettingsClose?.();
        }}
        onReviewProposals={showDecisions ? () => onTabChange('decisions') : undefined}
      />
    </Box>
  );
}
