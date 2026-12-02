import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Box } from '@mui/joy';
import { toast } from 'sonner';
import { TREE_SCROLL_SX } from '@client/app/components/datalake/treeChrome';
import {
  useActiveDataLakeBatches,
  useGetDataLakes,
  useGetDataLakeTagCounts,
  type DataLakeMemberFile,
} from '@client/app/hooks/data/dataLakes';
import { useDataLakeWizardStore } from '@client/app/stores/useDataLakeWizardStore';
import { useAdminSettingsCache } from '@client/app/hooks/useAdminSettingsCache';
import DataLakeArticlePanel from './DataLakeArticlePanel';
import { useUser } from '@client/app/contexts/UserContext';
import DataLakeDiscoverPanel from './DataLakeDiscoverPanel';
import { DataLakeSettingsModal } from './DataLakeSettingsModal';
import type { DataLakeSettingsTab, EditableLake } from './DataLakeSettingsModal';
import { DataLakeAccessModal } from './DataLakeAccessModal';
import LakeOwnershipOffersBanner from './LakeOwnershipOffersBanner';
import { FallbackLakeSettingsModal } from './FallbackLakeSettingsModal';
import type { EditableFallbackLake } from './FallbackLakeSettingsModal';
import TaxonomyReviewPanel from './TaxonomyReviewPanel';
import { DEFAULT_DATA_LAKE_GROUNDING_MODE, DEFAULT_DATA_LAKE_ORIGIN } from '@bike4mind/common';
import type { ManagerLake } from './manager/shared';
import { prefixSegments } from './manager/shared';
import { selectTaxonomyBatchByLakeId } from './manager/taxonomySlot';
import ManagerNav from './manager/ManagerNav';
import { LakeInfoPanel, ManagerOverview } from './manager/LakeInfoPanel';
import GitHubRepositoryPickerModal from './manager/GitHubRepositoryPickerModal';
import DriveLakeResyncResume from './manager/DriveLakeResyncResume';

/**
 * Data Lakes management surface: one persistent two-pane layout. The left sidebar navigates
 * lakes -> categories -> files with the exact styling of the in-chat tree (treeChrome); the
 * right pane shows the selected lake's details/actions, or the file's content, or (at root)
 * the archived/deleted lifecycle sections. Replaces the old stacked list + viewer modals.
 */
export default function DataLakeManagerPanel() {
  const isAdmin = useUser(state => state.isAdmin);
  const currentUserId = useUser(state => state.currentUser?.id);
  const { data: dataLakes, isLoading } = useGetDataLakes();
  const { data: activeBatches } = useActiveDataLakeBatches();
  // Id only, not the batch object - `reviewingBatch` below is derived from the live, polled
  // `activeBatches` list so a re-analyze's cache refresh flows into the open review panel
  // instead of leaving it stuck showing pre-refresh suggestions.
  const [reviewingBatchId, setReviewingBatchId] = useState<string | null>(null);
  const reviewingBatch = useMemo(
    () => activeBatches?.find(b => b.id === reviewingBatchId) ?? null,
    [activeBatches, reviewingBatchId]
  );
  const taxonomyBatchByLakeId = useMemo(() => selectTaxonomyBatchByLakeId(activeBatches), [activeBatches]);
  const openWizard = useDataLakeWizardStore(s => s.openWizard);
  // Store-driven so openManager('discover') deep-links land on the public catalog; the
  // sidebar footer's Discover button flips it the same way.
  const managerTab = useDataLakeWizardStore(s => s.managerTab);
  const openManager = useDataLakeWizardStore(s => s.openManager);
  const managerLakeId = useDataLakeWizardStore(s => s.managerLakeId);
  const gitHubConnectFailure = useDataLakeWizardStore(s => s.gitHubConnectFailure);
  const setGitHubConnectFailure = useDataLakeWizardStore(s => s.setGitHubConnectFailure);
  const { isFeatureEnabled } = useAdminSettingsCache();

  // The lakes list projection carries no per-lake file counts. Size a lake by MEMBERSHIP, not
  // by its `<prefix>:` tag matches: a lake whose files carry only the meta-tag (what the upload
  // wizard produces) reported 0 while its own file list showed them, and a multi-tagged file
  // was counted once per tag.
  const { data: tagCountsData } = useGetDataLakeTagCounts('datalakes');
  const lakeCount = useCallback(
    (lake: ManagerLake): number | undefined => tagCountsData?.lakeFileCounts?.[lake.datalakeTag],
    [tagCountsData]
  );
  // The two DISJOINT membership arms: a file is a member via the lake's `datalake:*`
  // meta-tag, or via a `fileTagPrefix` content tag on a file the lake's CREATOR owns - and the
  // two arms are invisible from a single combined count. See buildDataLakeMembershipFilter.
  const lakeArmCounts = useCallback(
    (lake: ManagerLake) => tagCountsData?.lakeArmCounts?.[lake.datalakeTag],
    [tagCountsData]
  );

  const [lakeId, setLakeId] = useState<string | null>(null);
  const [path, setPath] = useState<string[]>([]);
  const [selectedFile, setSelectedFile] = useState<DataLakeMemberFile | null>(null);
  const [editing, setEditing] = useState<{ lakeId: string; tab: DataLakeSettingsTab } | null>(null);
  const editingLakeId = editing?.lakeId ?? null;
  const [accessLakeId, setAccessLakeId] = useState<string | null>(null);
  const [editingFallbackLakeId, setEditingFallbackLakeId] = useState<string | null>(null);

  // Deep-link: a per-lake action elsewhere (the page rail's header) opens the manager already
  // pointed at that lake. Only a non-null id steers; null is the plain "open at root" case and
  // must not wipe a selection the user made inside the panel.
  const seedPendingLakeId = useRef<string | null>(null);
  useEffect(() => {
    if (!managerLakeId) return;
    setLakeId(managerLakeId);
    setPath([]);
    setSelectedFile(null);
    seedPendingLakeId.current = managerLakeId;
  }, [managerLakeId]);

  // Derived, not effect-synced: when the active lake vanishes from the list (archived or
  // deleted), this goes null and the panel falls back to the root view on its own. The stale
  // path/file are unreachable behind the null and reset on the next lake click.
  const activeLake = useMemo(() => dataLakes?.find(l => l.id === lakeId) ?? null, [dataLakes, lakeId]);

  // A deep-linked lake may not be in the list yet (a GitHub connect lands on a lake created moments
  // before), so seed past its prefix once it resolves, the same as selectLake does on a click.
  useEffect(() => {
    if (!activeLake || seedPendingLakeId.current !== activeLake.id) return;
    seedPendingLakeId.current = null;
    setPath(prefixSegments(activeLake.fileTagPrefix));
  }, [activeLake]);

  // FinishSourceConnectBanner shows a failed GitHub connect's reason, but only inside the lake's own
  // panel; a lake gone from the list (archived, deleted, access lost mid-connect) never mounts one.
  useEffect(() => {
    if (!gitHubConnectFailure || isLoading) return;
    if (dataLakes?.some(l => l.id === gitHubConnectFailure.lakeId)) return;
    toast.error(gitHubConnectFailure.message);
    setGitHubConnectFailure(null);
  }, [gitHubConnectFailure, dataLakes, isLoading, setGitHubConnectFailure]);

  // Derive the lake being edited from the LIVE list (by id) rather than a snapshot, so a
  // visibility mutation's cache refresh flows into the settings modal instead of leaving the
  // Visibility control showing stale pre-mutation state.
  const editingLake = useMemo<EditableLake | null>(() => {
    const l = dataLakes?.find(d => d.id === editingLakeId);
    return l
      ? {
          id: l.id,
          name: l.name,
          description: l.description ?? '',
          requiredUserTag: l.requiredUserTag ?? '',
          requiredEntitlement: l.requiredEntitlement ?? '',
          organizationId: l.organizationId ?? '',
          isPublic: l.isPublic ?? false,
          // '' both when unset and when the server withheld it (non-editors never receive
          // the text); the modal renders the field off canManage, never off this value.
          systemPrompt: l.systemPrompt ?? '',
          // Same as systemPrompt: '' when unset OR withheld from a non-editor; rendered off canManage.
          preferredSystemPromptId: l.preferredSystemPromptId ?? '',
          // Absent when withheld from a non-editor OR the lake predates the field; seed the default
          // so the picker always shows a concrete mode (matching how the resolver treats absence).
          groundingMode: l.groundingMode ?? DEFAULT_DATA_LAKE_GROUNDING_MODE,
          // Absent means a lake that predates this field - reads as curated, the same default
          // the schema gives every new lake (see IDataLake.origin).
          origin: l.origin ?? DEFAULT_DATA_LAKE_ORIGIN,
          // Absent (predates the field) reads the same as an explicit false: never built.
          lakeMemoryEnabled: l.lakeMemoryEnabled ?? false,
          injectPromptForReaders: l.injectPromptForReaders ?? false,
          // null/undefined both mean "no explicit policy" (the lake inherits), which is the state
          // the field renders as blank - and the state in which this lake never converges.
          requiredPassageTokenTarget: l.requiredPassageTokenTarget ?? null,
          canManage: !!l.canManage,
          isOwn: !!l.isOwn,
          status: l.status,
          embeddingSpendMicroUsd: l.embeddingSpendMicroUsd,
        }
      : null;
  }, [dataLakes, editingLakeId]);

  // Same live-list derivation as editingLake: the access modal only needs the lake's id + name,
  // and re-deriving from the list keeps it in step if the lake is renamed while the modal is open.
  const accessLake = useMemo(() => {
    const l = dataLakes?.find(d => d.id === accessLakeId);
    return l ? { id: l.id, name: l.name } : null;
  }, [dataLakes, accessLakeId]);
  // Same live-list derivation as editingLake, for a fallback (built-in) lake's narrower settings
  // editor. Separate state/derivation because a fallback lake can never populate EditableLake's
  // required fields (name is its only real one; description/tags/visibility don't apply to it).
  const editingFallbackLake = useMemo<EditableFallbackLake | null>(() => {
    const l = dataLakes?.find(d => d.id === editingFallbackLakeId);
    return l
      ? {
          id: l.id,
          name: l.name,
          groundingMode: l.groundingMode ?? DEFAULT_DATA_LAKE_GROUNDING_MODE,
          preferredSystemPromptId: l.preferredSystemPromptId ?? '',
          systemPrompt: l.systemPrompt ?? '',
          organizationId: l.organizationId ?? '',
        }
      : null;
  }, [dataLakes, editingFallbackLakeId]);

  const selectLake = (lake: ManagerLake) => {
    setLakeId(lake.id);
    // Seed past the shared prefix root so the first in-lake view shows its categories
    // instead of a single redundant folder named like the lake.
    setPath(prefixSegments(lake.fileTagPrefix));
    setSelectedFile(null);
    // Opening one of YOUR lakes leaves the public catalog, so backing out of the lake
    // lands on the overview, not back in Discover.
    if (managerTab !== 'mine') openManager('mine');
  };

  // Discover swaps the right pane, but the activeLake branch below outranks it - so a click
  // while a lake was open changed nothing on screen, then surfaced later as the catalog
  // appearing when the user pressed Back. Exit the lake on the way in. One-way by design: the
  // catalog is a place you go, not a mode you hold, so the nav's Back row is the way out (which
  // also means leaving never depends on owning a lake to click).
  const openDiscover = () => {
    setLakeId(null);
    setPath([]);
    setSelectedFile(null);
    openManager('discover');
  };

  // Shared choke point for every manager entry point: with the feature off the lakes
  // queries 403 and the empty panel is a dead end, so never render - even if some (future)
  // ungated caller opens the manager. Mirrors the render guard in SendToDataLakeModal.
  // Placed after all hooks so the hook order is stable.
  if (!isFeatureEnabled('EnableDataLakes')) return null;

  return (
    // No header bar: the nav floats as a full-height card (same chrome as the in-chat tree)
    // and the modal's ModalClose sits in the top-right corner across from it. The column wrapper
    // exists only to place the recipient's pending-offer banner above the two panes.
    <Box
      data-testid="datalake-manager-panel"
      sx={{ display: 'flex', flexDirection: 'column', height: '100%', minHeight: 0, overflow: 'hidden', p: '12px' }}
    >
      <LakeOwnershipOffersBanner />
      <Box
        sx={{
          display: 'flex',
          flexDirection: { xs: 'column', md: 'row' },
          flex: 1,
          minHeight: 0,
          gap: '12px',
          overflow: 'hidden',
        }}
      >
        <ManagerNav
          lakes={dataLakes}
          lakesLoading={isLoading}
          lakeCount={lakeCount}
          taxonomyBatchByLakeId={taxonomyBatchByLakeId}
          activeLake={activeLake}
          path={path}
          selectedFileId={selectedFile?.id ?? null}
          onSelectLake={selectLake}
          onNavigate={p => {
            setPath(p);
            setSelectedFile(null);
          }}
          onExitLake={() => {
            setLakeId(null);
            setPath([]);
            setSelectedFile(null);
          }}
          onSelectFile={setSelectedFile}
          onCreateLake={openWizard}
          onDiscover={openDiscover}
          onReviewTaxonomy={setReviewingBatchId}
          onReviewProposals={id => setEditing({ lakeId: id, tab: 'proposals' })}
        />
        {activeLake ? (
          selectedFile ? (
            <DataLakeArticlePanel
              file={selectedFile}
              dataLakeId={activeLake.id}
              lakeName={activeLake.name}
              canManage={activeLake.canManage}
              // WIDER than canManage on purpose - see DataLakeArticlePanel's canRebuild. The same
              // flag LakeInfoPanel lights the whole-lake "Rebuild passages" button with, so the
              // per-file and whole-lake repairs agree on who may run them.
              canRebuild={activeLake.canRebuild}
              // Narrower than canManage on purpose - see DataLakeArticlePanel's canPurge. `isOwn` is
              // the DTO's effective-owner flag (grant-aware), and it is false for an admin acting on
              // someone else's lake, whom the service does allow. The FILE-ownership conjunct is the
              // service's rule too: a lake owner may not destroy a contributor's document.
              canPurge={(activeLake.isOwn && selectedFile.userId === currentUserId) || isAdmin}
              onRemoved={() => setSelectedFile(null)}
            />
          ) : (
            <LakeInfoPanel
              lake={activeLake}
              fileCount={lakeCount(activeLake)}
              armCounts={lakeArmCounts(activeLake)}
              taxonomyBatch={taxonomyBatchByLakeId.get(activeLake.id)}
              onOpenSettings={() => setEditing({ lakeId: activeLake.id, tab: 'settings' })}
              onOpenResearch={() => setEditing({ lakeId: activeLake.id, tab: 'research' })}
              onReviewProposals={() => setEditing({ lakeId: activeLake.id, tab: 'proposals' })}
              onOpenAccess={() => setAccessLakeId(activeLake.id)}
              onOpenFallbackSettings={() => setEditingFallbackLakeId(activeLake.id)}
              onReviewTaxonomy={setReviewingBatchId}
              onArchived={() => {
                setLakeId(null);
                setPath([]);
                setSelectedFile(null);
              }}
              onDeleted={() => {
                setLakeId(null);
                setPath([]);
                setSelectedFile(null);
              }}
            />
          )
        ) : managerTab === 'discover' ? (
          // Public-lake catalog (store deep-link openManager('discover') or the footer button).
          <Box sx={{ ...TREE_SCROLL_SX, minWidth: 0, px: 1 }}>
            <DataLakeDiscoverPanel />
          </Box>
        ) : (
          <ManagerOverview />
        )}
      </Box>

      <DataLakeSettingsModal lake={editingLake} initialTab={editing?.tab} onClose={() => setEditing(null)} />
      <FallbackLakeSettingsModal lake={editingFallbackLake} onClose={() => setEditingFallbackLakeId(null)} />

      <DataLakeAccessModal lake={accessLake} onClose={() => setAccessLakeId(null)} />

      {/* Mounted once here, store-driven: GitHubConnectAction can render in several places at once. */}
      <GitHubRepositoryPickerModal />
      <DriveLakeResyncResume />

      {/* Review/apply the background AI tag suggestions for a batch */}
      {reviewingBatch && (
        <TaxonomyReviewPanel
          batch={reviewingBatch}
          prefix={dataLakes?.find(l => l.id === reviewingBatch.dataLakeId)?.fileTagPrefix ?? ''}
          onClose={() => setReviewingBatchId(null)}
        />
      )}
    </Box>
  );
}
