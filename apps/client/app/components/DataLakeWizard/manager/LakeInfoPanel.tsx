import { useState } from 'react';
import {
  Box,
  Button,
  Chip,
  DialogActions,
  DialogContent,
  DialogTitle,
  Dropdown,
  ListDivider,
  ListItemDecorator,
  Menu,
  MenuButton,
  MenuItem,
  Modal,
  ModalDialog,
  Tooltip,
  Typography,
} from '@mui/joy';
import StorageIcon from '@mui/icons-material/Storage';
import AddIcon from '@mui/icons-material/Add';
import SettingsOutlinedIcon from '@mui/icons-material/SettingsOutlined';
import TravelExploreIcon from '@mui/icons-material/TravelExplore';
import PeopleOutlineIcon from '@mui/icons-material/PeopleOutline';
import ArchiveOutlinedIcon from '@mui/icons-material/ArchiveOutlined';
import PublishOutlinedIcon from '@mui/icons-material/PublishOutlined';
import UnpublishedOutlinedIcon from '@mui/icons-material/UnpublishedOutlined';
import DeleteOutlineIcon from '@mui/icons-material/DeleteOutline';
import AutoAwesomeIcon from '@mui/icons-material/AutoAwesome';
import ErrorOutlineIcon from '@mui/icons-material/ErrorOutline';
import PersonOutlineIcon from '@mui/icons-material/PersonOutline';
import ChatBubbleOutlineIcon from '@mui/icons-material/ChatBubbleOutline';
import AutoFixHighIcon from '@mui/icons-material/AutoFixHigh';
import MoreHorizIcon from '@mui/icons-material/MoreHoriz';
import { TREE_SCROLL_SX } from '@client/app/components/datalake/treeChrome';
import {
  useArchiveDataLake,
  usePermanentDeleteDataLake,
  usePromoteDataLake,
  useDemoteDataLake,
  useUnderChunkedCount,
  useRechunkDataLake,
  useLakeConvergencePlan,
  useConvergeDataLake,
  useGetLakeMemoryHealth,
  useBuildLakeMemory,
  usePurgeLakeMemory,
} from '@client/app/hooks/data/dataLakes';
import PsychologyOutlinedIcon from '@mui/icons-material/PsychologyOutlined';
import { useTranslation } from 'react-i18next';
import { toWizardTargetLake, useDataLakeWizardStore } from '@client/app/stores/useDataLakeWizardStore';
import StartLakeChatButton from '@client/app/components/datalake/StartLakeChatButton';
import LakeFollowButton from '@client/app/components/datalake/LakeFollowButton';
import DataLakeEmptyState from '@client/app/components/datalake/DataLakeEmptyState';
import LakeHealthBadge from '@client/app/components/datalake/LakeHealthBadge';
import DuplicateAdmissionsChip from '@client/app/components/datalake/DuplicateAdmissionDialog';
import LakeFindingsChip from '@client/app/components/datalake/LakeFindingsDialog';
import LakeDriveStatusChip from '@client/app/components/datalake/LakeDriveStatusChip';
import LakeSyncStatus from '@client/app/components/datalake/LakeSyncStatus';
import LakeGitHubStatusChip from '@client/app/components/datalake/LakeGitHubStatusChip';
import LakeSkippedFilesChip from '@client/app/components/datalake/LakeSkippedFilesChip';
import {
  canConnectLakeConnector,
  isDraftLake,
  lakeVisibilityLabel,
} from '@client/app/components/datalake/lakeVisibility';
import { REBUILD_PENDING_STALE_MS, isGeneratedLakeTagPrefix, type IDataLakeBatchSummary } from '@bike4mind/common';
import LakeSourceConnectActions from '../steps/LakeSourceConnectActions';
import AddExistingFilesModal from './AddExistingFilesModal';
import FinishSourceConnectBanner from './FinishSourceConnectBanner';
import OpenLakePageLink from '../lakePage/OpenLakePageLink';
import type { ManagerLake } from './shared';
import { sourceCount } from './shared';

// Right pane: selected lake's details + management actions

// The rebuild door re-offers a stranded file after this window (findConvergencePausedFilesByScope's
// stale-pending arm).
const REBUILD_PENDING_HOURS = REBUILD_PENDING_STALE_MS / (60 * 60_000);

export function LakeInfoPanel({
  lake,
  fileCount,
  armCounts,
  taxonomyBatch,
  onOpenSettings,
  onOpenResearch,
  onReviewProposals,
  onOpenAccess,
  onOpenFallbackSettings,
  onReviewTaxonomy,
  onArchived,
  onDeleted,
}: {
  lake: ManagerLake;
  fileCount: number | undefined;
  /** Membership split by arm - meta-tagged vs prefix-only. See lakeArmCounts. */
  armCounts: { metaCount: number; prefixOnlyCount: number } | undefined;
  /** This lake's attention-worthy taxonomy batch, if any (see manager/taxonomySlot.ts). */
  taxonomyBatch: IDataLakeBatchSummary | undefined;
  onOpenSettings: () => void;
  /** Opens settings on the Research tab. Manager-only, like Settings. */
  onOpenResearch: () => void;
  /** Opens settings on the Proposals tab. */
  onReviewProposals: () => void;
  /** Opens the owner-facing access & membership view (#1672) - manager-only, like settings. */
  onOpenAccess: () => void;
  /** Opens the narrower settings editor for a fallback (built-in) lake - see canManageSettings. */
  onOpenFallbackSettings: () => void;
  /** Opens the review/apply panel for a batch whose taxonomy suggestions are ready or failed. */
  onReviewTaxonomy: (batchId: string) => void;
  /** Called after the active lake is archived, so the panel exits to root instead of the
   *  derived activeLake re-binding to a lake that just left the list (and a later restore
   *  teleporting back in). */
  onArchived: () => void;
  /** Same exit-to-root need as onArchived: a direct delete also removes the lake from the
   *  active list, skipping the archive step entirely (the lifecycle 'delete' action has no
   *  archived-status precondition). */
  onDeleted: () => void;
}) {
  const openWizardForLake = useDataLakeWizardStore(s => s.openWizardForLake);
  const { t } = useTranslation();
  const archiveLake = useArchiveDataLake();
  const deleteLake = usePermanentDeleteDataLake();
  const promoteLake = usePromoteDataLake();
  const demoteLake = useDemoteDataLake();
  // Move to draft and Delete each pull the lake out of every reader's grounding, and both sit in a
  // row of everyday buttons, so neither fires from a single click.
  const [demoteConfirmOpen, setDemoteConfirmOpen] = useState(false);
  const [deleteConfirmOpen, setDeleteConfirmOpen] = useState(false);
  // Mounted only while open so the picker's file query does not fire (and page through the
  // caller's whole knowledge base) until it is actually needed.
  const [addExistingOpen, setAddExistingOpen] = useState(false);
  const visibility = lakeVisibilityLabel(lake);
  // "Rebuild passages": gated on canRebuild, NOT canManage - a fallback (built-in) lake has no
  // document to manage but can still be rebuilt by an admin (see assertLakeRebuildAccess). Only
  // surfaced when the lake actually has legacy oversized-chunk files to repair (the count
  // self-polls down as a rebuild wave drains).
  // !!: useUnderChunkedCount's `enabled` param defaults to true, which fires on `undefined`
  // specifically - an absent canRebuild (e.g. a rolling-deploy skew window against an older
  // server) would otherwise ENABLE the query rather than disable it. Coerce so absent reads as
  // false, matching every other truthiness check on this flag.
  const { data: rebuildStatus } = useUnderChunkedCount(lake.id, !!lake.canRebuild);
  const underChunkedCount = rebuildStatus?.underChunkedCount ?? 0;
  const failedCount = rebuildStatus?.failedCount ?? 0;
  const rebuildingCount = rebuildStatus?.rebuildingCount ?? 0;
  // Members embedded in a PREVIOUS embedding space, which retrieval withholds wholesale rather than
  // ranking badly - so this is the one lake defect with no symptom an owner can see in search
  // results, and the reason it gets its own affordance instead of folding into Rebuild passages.
  //
  // `?? 0` collapses the server's `null` ("no space to compare against") into "nothing to offer",
  // which is the right direction: null covers both an unconfigured embedding model and a
  // rolling-deploy skew against an older server, and an advisory chip would be wrong in the second
  // case - it would tell every owner their lake might be stale during any deploy window.
  //
  // The cost, taken knowingly: only the skew case is transient. On a self-host whose configured
  // provider credential is missing or a placeholder there is no keyless fallback, so the first case
  // persists until an operator changes configuration - and nothing else reports it, because the
  // route's 409 naming the remedy is only reachable from the button this hides.
  const staleEmbeddingSpaceCount = rebuildStatus?.staleEmbeddingSpaceCount ?? 0;
  const rechunk = useRechunkDataLake(lake.id);

  // Convergence toward the lake's OWN declared chunk policy (#1681). Distinct from "Rebuild
  // passages", which repairs a fixed legacy defect (oversized whole-document blobs) against a
  // universal threshold: this repairs drift from a policy THIS lake declares, so it only exists for
  // a lake with an explicit one. Same `canRebuild` gate as the sibling action - the server enforces
  // it again (assertLakeRebuildAccess) and the plan read is safe for any reader.
  const { data: convergencePlan } = useLakeConvergencePlan(lake.id, !!lake.canRebuild);
  const converge = useConvergeDataLake(lake.id);
  // Confirm dialog state: the bulk-change guard's whole point is that the share is SEEN before it
  // is accepted, so `confirm: true` is only ever sent from this dialog.
  const [convergeConfirmOpen, setConvergeConfirmOpen] = useState(false);
  // waveSize, NOT convergeableCount: the latter counts whole-lake drift before the cross-lake check,
  // so a lake whose entire remaining drift belongs to a lake requiring a different target would show
  // an action count that repairs nothing on every click, forever. Verified live on a preview.
  const convergeWaveSize = convergencePlan?.waveSize ?? 0;
  const convergeBlockedCount = convergencePlan?.crossLakeConflictCount ?? 0;
  const canConverge = !!lake.canRebuild && convergencePlan?.refusal === null && convergeWaveSize > 0;
  // Nothing to repair from here, but the lake is NOT converged - surfaced as its own advisory so the
  // absence of a button is explained rather than read as "healthy".
  const showConvergeBlocked =
    !!lake.canRebuild && convergencePlan?.refusal === null && convergeWaveSize === 0 && convergeBlockedCount > 0;

  // The other half of the `?? 0` above: collapsing "no answer" into "no button" is right for an
  // action and silent for a diagnosis, and every sibling surface guards on the same falsy value, so
  // an owner in this state currently hears nothing from anywhere. `=== false`, never `!` - a server
  // that did not answer at all is the deploy-skew window, and firing on it would tell every owner
  // their lake might be stale during any deploy.
  const showEmbeddingSpaceUnknown = !!lake.canRebuild && rebuildStatus?.embeddingSpaceResolved === false;

  // Lake memory: the manual build/rebuild door + purge, manage-gated like Settings/Access -
  // only an editor can spend the daily build cap or erase the profile.
  const { data: lakeMemory } = useGetLakeMemoryHealth(lake.id, lake.canManage);
  const buildLakeMemory = useBuildLakeMemory(lake.id);
  const purgeLakeMemory = usePurgeLakeMemory(lake.id);
  const [purgeMemoryConfirmOpen, setPurgeMemoryConfirmOpen] = useState(false);
  const lakeMemoryBuilding = lakeMemory?.state === 'building';
  // `building` covers two situations, and only one of them is waiting for a run: a held lease means a
  // run is working, while `building` with no lease is a chain that ENDED unfinished (slice ceiling,
  // a flag flipped mid-chain, a dead run) and its parked cursor. Offering the build control in the
  // second case is the only way out of it - gating on `building` alone made the state a dead end,
  // since nothing clears a parked cursor on its own.
  const lakeMemoryStalledMidBuild = lakeMemoryBuilding && lakeMemory?.running === false;
  const canBuildLakeMemory =
    lakeMemory?.state === 'never-built' || lakeMemory?.state === 'stale' || lakeMemoryStalledMidBuild;
  const hasLakeMemoryProfile = (lakeMemory?.factCount ?? 0) > 0;
  const LAKE_MEMORY_STATE_LABEL: Record<string, string> = {
    'platform-off': 'Lake memory is off platform-wide',
    'lake-off': 'Lake memory is off for this lake',
    building: "Building this lake's memory profile...",
    'building-stalled': 'Build stopped before finishing - build again to pick it up',
    'never-built': 'No memory profile yet',
    stale: 'Memory profile is out of date',
    current: 'Memory profile is up to date',
  };

  // Everything past the three primary actions lives under More: setup, lifecycle, then maintenance.
  // Visibility gates match the standalone buttons these items replaced.
  const setupItems = lake.canManage
    ? [
        <MenuItem
          key="addexisting"
          data-testid={`datalake-addexisting-btn-${lake.id}`}
          onClick={() => setAddExistingOpen(true)}
        >
          <ListItemDecorator>
            <AddIcon sx={{ fontSize: 16 }} />
          </ListItemDecorator>
          {t('file_browser.add_existing_title', 'Add existing files')}
        </MenuItem>,
        <Tooltip key="research" title="Set up searches that find new sources for this lake" size="sm" placement="left">
          <MenuItem
            aria-label={`Research for ${lake.name}`}
            data-testid={`datalake-research-btn-${lake.id}`}
            onClick={onOpenResearch}
          >
            <ListItemDecorator>
              <TravelExploreIcon sx={{ fontSize: 16 }} />
            </ListItemDecorator>
            Research
          </MenuItem>
        </Tooltip>,
        <Tooltip key="access" title="See who can access this lake, and who has read it" size="sm" placement="left">
          <MenuItem data-testid={`datalake-access-btn-${lake.id}`} onClick={onOpenAccess}>
            <ListItemDecorator>
              <PeopleOutlineIcon sx={{ fontSize: 16 }} />
            </ListItemDecorator>
            Access
          </MenuItem>
        </Tooltip>,
      ]
    : [];
  const lifecycleItems = lake.canManage
    ? [
        // Draft is excluded from grounding until an owner or admin explicitly takes it live - adding
        // files no longer does this as a side effect. Matches promoteDataLake and activateIfDraft's
        // `$in: ['draft', null]`.
        isDraftLake(lake) && (
          <Tooltip key="promote" title="Go live so this lake starts grounding answers" size="sm" placement="left">
            <MenuItem
              color="success"
              data-testid={`datalake-promote-btn-${lake.id}`}
              disabled={promoteLake.isPending}
              onClick={() => promoteLake.mutate(lake.id)}
            >
              <ListItemDecorator>
                <PublishOutlinedIcon sx={{ fontSize: 16 }} />
              </ListItemDecorator>
              Go live
            </MenuItem>
          </Tooltip>
        ),
        lake.status === 'active' && (
          <Tooltip
            key="demote"
            title="Move back to draft - stops this lake from grounding answers"
            size="sm"
            placement="left"
          >
            <MenuItem data-testid={`datalake-demote-btn-${lake.id}`} onClick={() => setDemoteConfirmOpen(true)}>
              <ListItemDecorator>
                <UnpublishedOutlinedIcon sx={{ fontSize: 16 }} />
              </ListItemDecorator>
              Move back to draft
            </MenuItem>
          </Tooltip>
        ),
        <Tooltip key="archive" title="Archive (restorable from the manager home)" size="sm" placement="left">
          <MenuItem
            color="warning"
            data-testid={`datalake-archive-btn-${lake.id}`}
            disabled={archiveLake.isPending}
            onClick={() => archiveLake.mutate(lake.id, { onSuccess: onArchived })}
          >
            <ListItemDecorator>
              <ArchiveOutlinedIcon sx={{ fontSize: 16 }} />
            </ListItemDecorator>
            Archive
          </MenuItem>
        </Tooltip>,
      ].filter(Boolean)
    : [];
  // Rebuild passages, Re-embed and Converge are gated on canRebuild, a NARROWER flag than canManage:
  // a fallback (built-in) lake has no document (canManage is always false for it) but can still be
  // rebuilt by an admin, while the canManage items above would 400 on it.
  const maintenanceItems = [
    // Shown only when the lake has legacy oversized-chunk files to repair.
    lake.canRebuild && underChunkedCount > 0 && (
      <Tooltip
        key="rebuild"
        title="Re-chunk files stored as oversized passages into retrieval-sized ones. Runs in bounded waves; safe to repeat until zero."
        size="sm"
        placement="left"
      >
        <MenuItem
          color="primary"
          data-testid={`datalake-rebuild-passages-btn-${lake.id}`}
          disabled={rechunk.isPending}
          onClick={() => rechunk.mutate(undefined)}
        >
          <ListItemDecorator>
            <AutoFixHighIcon sx={{ fontSize: 16 }} />
          </ListItemDecorator>
          Rebuild passages
        </MenuItem>
      </Tooltip>
    ),
    // Re-embed for search: same bounded-wave door as Rebuild passages, but repairs vector SPACE rather
    // than passage SIZE, and a lake can need one without the other. The only completely silent lake
    // defect: the files are healthy on every chip, and retrieval drops them with no error.
    lake.canRebuild && staleEmbeddingSpaceCount > 0 && (
      <Tooltip
        key="reembed"
        title={
          `${staleEmbeddingSpaceCount} file(s) in this lake were embedded with a previous model, so search ` +
          'cannot compare them against anything and leaves them out entirely. Re-embedding puts them back ' +
          'in reach; they are unsearchable while it runs. Bounded waves, safe to repeat until zero.'
        }
        size="sm"
        placement="left"
      >
        <MenuItem
          color="warning"
          data-testid={`datalake-reembed-space-btn-${lake.id}`}
          disabled={rechunk.isPending}
          onClick={() => rechunk.mutate({ select: 'stale-embedding-space' })}
        >
          <ListItemDecorator>
            <AutoFixHighIcon sx={{ fontSize: 16 }} />
          </ListItemDecorator>
          Re-embed for search ({staleEmbeddingSpaceCount})
        </MenuItem>
      </Tooltip>
    ),
    // Converge to policy: only for a lake with an EXPLICIT chunk policy and something measurably off
    // it. An `inherited` lake is measured and reported by health but never repaired.
    canConverge && (
      <Tooltip
        key="converge"
        title={
          `Re-chunk ${convergeWaveSize} file(s) to this lake's declared passage target of ` +
          `${convergencePlan?.policy.requiredTarget} tokens. They are unsearchable until re-indexing ` +
          'completes. Runs in bounded waves; safe to repeat.'
        }
        size="sm"
        placement="left"
      >
        <MenuItem
          color="primary"
          data-testid={`datalake-converge-policy-btn-${lake.id}`}
          disabled={converge.isPending}
          onClick={() => (convergencePlan?.requiresConfirmation ? setConvergeConfirmOpen(true) : converge.mutate({}))}
        >
          <ListItemDecorator>
            <AutoFixHighIcon sx={{ fontSize: 16 }} />
          </ListItemDecorator>
          Converge to policy ({convergeWaveSize})
        </MenuItem>
      </Tooltip>
    ),
  ].filter(Boolean);
  const moreMenuGroups = [setupItems, lifecycleItems, maintenanceItems].filter(group => group.length > 0);

  return (
    <Box
      data-testid="datalake-manager-lakeinfo"
      sx={{ flex: 1, display: 'flex', flexDirection: 'column', overflow: 'hidden', minWidth: 0 }}
    >
      {/* pr clears the modal's absolutely-positioned ModalClose (top-right). */}
      <Box sx={{ px: 3, pr: 6, pt: 2.5, pb: 1.5, borderBottom: '1px solid', borderColor: 'divider' }}>
        {/* The title gets its own row: sharing one with the action buttons (all flexShrink: 0)
            squeezed it to zero width, leaving only the wrapped last word visible. */}
        <Typography
          level="h4"
          data-testid={`datalake-manager-title-${lake.id}`}
          sx={{ mb: 1, overflowWrap: 'anywhere' }}
        >
          {lake.name}
        </Typography>
        <FinishSourceConnectBanner lake={lake} fileCount={fileCount} />
        {/* Same gate and test id as SelectedLakeHeader, so both surfaces expose the same source controls. */}
        {canConnectLakeConnector(lake) && (
          <Box data-testid="datalake-selected-lake-source" sx={{ mb: 1 }}>
            <LakeSourceConnectActions key={lake.id} lake={lake} />
          </Box>
        )}
        <Box
          data-testid={`datalake-lakeinfo-actions-${lake.id}`}
          sx={{ display: 'flex', flexWrap: 'wrap', alignItems: 'flex-start', gap: 1, mb: 1 }}
        >
          {/* Start chat is available to ANY user who can reach the lake (not manage-gated; draft
              lakes confirm first): it opens a session scoped to this lake, applying the lake's preferred prompt server-side.
              Minimal placement for now - see useStartChatWithLake's note; polish is a design follow-up. */}
          <StartLakeChatButton
            lake={lake}
            startDecorator={<ChatBubbleOutlineIcon sx={{ fontSize: 16 }} />}
            ariaLabel={`Start chat with ${lake.name}`}
            testId={`datalake-startchat-btn-${lake.id}`}
            sx={{ flexShrink: 0, fontSize: '13px' }}
          >
            Start chat
          </StartLakeChatButton>
          <OpenLakePageLink lakeId={lake.id} testId={`datalake-open-page-btn-${lake.id}`} sx={{ fontSize: '13px' }} />
          {/* The list route only labels a row 'followed' while EnableLakeFollow is on. */}
          {lake.accessReason === 'followed' && <LakeFollowButton lakeId={lake.id} lakeName={lake.name} isFollowed />}
          {/* Add files / Settings / Archive are owner-or-admin only (the backend enforces the
              same rule). The nav surfaces other users' read-only public lakes too. */}
          {lake.canManage && (
            <>
              <Button
                size="sm"
                variant="soft"
                color="primary"
                startDecorator={<AddIcon sx={{ fontSize: 16 }} />}
                aria-label={`Add files to ${lake.name}`}
                data-testid={`datalake-addfiles-btn-${lake.id}`}
                onClick={() => openWizardForLake(toWizardTargetLake(lake))}
                sx={{ flexShrink: 0, fontSize: '13px' }}
              >
                Add files
              </Button>
              <Button
                size="sm"
                variant="outlined"
                color="neutral"
                startDecorator={<SettingsOutlinedIcon sx={{ fontSize: 16 }} />}
                aria-label={`Settings for ${lake.name}`}
                data-testid={`datalake-settings-btn-${lake.id}`}
                onClick={onOpenSettings}
                sx={{ flexShrink: 0, fontSize: '13px' }}
              >
                Settings
              </Button>
              {!!lake.pendingProposalCount && (
                <Button
                  size="sm"
                  variant="plain"
                  color="primary"
                  data-testid={`datalake-review-proposals-btn-${lake.id}`}
                  onClick={onReviewProposals}
                  sx={{ flexShrink: 0, fontSize: '13px' }}
                >
                  {`${sourceCount(lake.pendingProposalCount)} to review`}
                </Button>
              )}
            </>
          )}
          {lake.canManage && addExistingOpen && (
            <AddExistingFilesModal lake={lake} open onClose={() => setAddExistingOpen(false)} />
          )}
          {/* A fallback lake's narrower settings editor (currently grounding mode only), same shape
              as the Rebuild gate below: canManageSettings is a NARROWER flag than canManage, so a
              fallback lake (canManage always false) can still get here. `!lake.canManage` excludes
              a DB lake, which already has this affordance inside the canManage fragment above via
              the full DataLakeSettingsModal. */}
          {lake.canManageSettings && !lake.canManage && (
            <Button
              size="sm"
              variant="outlined"
              color="neutral"
              startDecorator={<SettingsOutlinedIcon sx={{ fontSize: 16 }} />}
              aria-label={`Settings for ${lake.name}`}
              data-testid={`datalake-fallback-settings-btn-${lake.id}`}
              onClick={onOpenFallbackSettings}
              sx={{ flexShrink: 0, fontSize: '13px' }}
            >
              Settings
            </Button>
          )}
          {moreMenuGroups.length > 0 && (
            <Dropdown>
              <MenuButton
                size="sm"
                variant="outlined"
                color="neutral"
                endDecorator={<MoreHorizIcon sx={{ fontSize: 16 }} />}
                aria-label={`More actions for ${lake.name}`}
                data-testid={`datalake-more-btn-${lake.id}`}
                loading={promoteLake.isPending || archiveLake.isPending || rechunk.isPending || converge.isPending}
                sx={{ flexShrink: 0, fontSize: '13px' }}
              >
                More
              </MenuButton>
              {/* Portals to body, so above the manager Modal; at Joy's popup default it opens behind it. */}
              <Menu
                size="sm"
                placement="bottom-end"
                sx={theme => ({ zIndex: theme.zIndex.modal + 100 })}
                data-testid={`datalake-more-menu-${lake.id}`}
              >
                {moreMenuGroups.flatMap((group, i) =>
                  i === 0 ? group : [<ListDivider key={`divider-${i}`} />, ...group]
                )}
              </Menu>
            </Dropdown>
          )}
          {showConvergeBlocked && (
            <Tooltip
              title={
                `${convergeBlockedCount} file(s) in this lake do not satisfy its passage target and cannot be ` +
                'repaired here: another data lake requires a different target for them, so re-chunking would make ' +
                'the two lakes take turns rewriting them. Align the two lakes, or remove the files from one.'
              }
              size="sm"
            >
              <Chip
                size="sm"
                variant="soft"
                color="warning"
                data-testid={`datalake-converge-blocked-chip-${lake.id}`}
                sx={{ flexShrink: 0 }}
              >
                {convergeBlockedCount} blocked by another lake
              </Chip>
            </Tooltip>
          )}
          {showEmbeddingSpaceUnknown && (
            <Tooltip
              title={
                'This deployment has no resolvable embedding model, so there is no way to tell which files ' +
                'sit in the current vector space and re-embedding is unavailable. Set a supported default ' +
                'embedding model and check that its provider credential is present.'
              }
              size="sm"
            >
              <Chip
                size="sm"
                variant="soft"
                color="neutral"
                data-testid={`datalake-embedding-space-unknown-chip-${lake.id}`}
                sx={{ flexShrink: 0 }}
              >
                Embedding space unknown
              </Chip>
            </Tooltip>
          )}
          {/* Bulk-change guard (#1681 constraint 4). A mass rewrite is the signature of a
              MISCONFIGURED policy, and every individual change inside one looks locally reasonable -
              the share is the only place the mistake is visible, so it is stated before the button
              that accepts it, and `confirm: true` is sent from nowhere else. */}
          <Modal open={convergeConfirmOpen} onClose={() => setConvergeConfirmOpen(false)}>
            <ModalDialog data-testid="datalake-converge-confirm" role="alertdialog">
              {/* The share and the file count describe DIFFERENT populations and must both say which:
                  `changeShare` is whole-lake drift (every candidate, pre-wave-bound and pre-conflict)
                  and is what the guard fired on, while `convergeWaveSize` is what this click actually
                  rewrites. Stating one as a headline over the other reads as "40% == 25 files" and has
                  the owner accept a number they were never shown. */}
              <DialogTitle>
                {Math.round((convergencePlan?.changeShare ?? 0) * 100)}% of this lake is off-policy - re-chunk now?
              </DialogTitle>
              <DialogContent>
                <Typography level="body-sm">
                  {convergencePlan?.convergeableCount ?? 0} of {convergencePlan?.membersConsidered ?? 0} files do not
                  match this lake{"'"}s passage target of {convergencePlan?.policy.requiredTarget} tokens. Rewriting
                  this much of a lake at once usually means the policy itself is wrong - check the target before
                  continuing.
                </Typography>
                <Typography level="body-sm" sx={{ mt: 1 }}>
                  This run repairs the first {convergeWaveSize}; re-run it to continue through the rest.
                </Typography>
                <Typography level="body-sm" sx={{ mt: 1 }}>
                  Each file stops being findable by search from the moment it is rewritten until its re-indexing
                  finishes. Its old passages are deleted first, so there is nothing to serve in the meantime.
                </Typography>
                {(convergencePlan?.crossLakeConflictCount ?? 0) > 0 && (
                  <Typography level="body-sm" sx={{ mt: 1 }}>
                    {convergencePlan?.crossLakeConflictCount} file(s) are excluded because another data lake requires a
                    different passage target for them; repairing those would make the two lakes take turns rewriting
                    them.
                  </Typography>
                )}
              </DialogContent>
              <DialogActions>
                <Button
                  variant="solid"
                  color="warning"
                  data-testid="datalake-converge-confirm-btn"
                  loading={converge.isPending}
                  onClick={() => converge.mutate({ confirm: true }, { onSuccess: () => setConvergeConfirmOpen(false) })}
                >
                  Re-chunk anyway
                </Button>
                <Button variant="plain" color="neutral" onClick={() => setConvergeConfirmOpen(false)}>
                  Cancel
                </Button>
              </DialogActions>
            </ModalDialog>
          </Modal>
        </Box>
        {lake.accessReason === 'followed' && (
          <Typography
            level="body-sm"
            textColor="text.secondary"
            sx={{ mb: 1 }}
            data-testid={`datalake-lakeinfo-follow-note-${lake.id}`}
          >
            You can read and ask about this lake. The owner adds files and pays for its research.
          </Typography>
        )}
        <Box sx={{ display: 'flex', gap: 0.5, flexWrap: 'wrap' }}>
          {/* Not-your-lake marker: the sidebar lists lakes the caller can REACH, not only ones
              they own (org lakes, others' public lakes, and - for an admin - every tenant's, even
              private). Flagged here, next to Add files / Settings / Archive, so someone else's
              lake can't be mistaken for your own and managed by accident. */}
          {lake.isOwn === false && (
            <Chip
              size="sm"
              variant="soft"
              color="warning"
              startDecorator={<PersonOutlineIcon sx={{ fontSize: 12 }} />}
              sx={{ fontSize: '11px' }}
              data-testid={`datalake-manager-owner-chip-${lake.id}`}
            >
              {lake.ownerDisplayName ? `Owner: ${lake.ownerDisplayName}` : 'Owned by another user'}
            </Chip>
          )}
          {!isGeneratedLakeTagPrefix(lake) && (
            <Chip
              size="sm"
              variant="soft"
              color="neutral"
              sx={{ fontSize: '11px' }}
              data-testid={`datalake-manager-prefix-chip-${lake.id}`}
            >
              {lake.fileTagPrefix}
            </Chip>
          )}
          {lake.requiredUserTag && (
            <Chip size="sm" variant="soft" color="primary" sx={{ fontSize: '11px' }}>
              {lake.requiredUserTag}
            </Chip>
          )}
          <Chip size="sm" variant="outlined" color="neutral" sx={{ fontSize: '11px' }}>
            {visibility}
          </Chip>
          {typeof fileCount === 'number' && (
            <Tooltip
              title={
                armCounts
                  ? `${armCounts.metaCount} by lake tag, ${armCounts.prefixOnlyCount} by content prefix only - counted in this lake's own membership scope`
                  : "Counted in this lake's own membership scope"
              }
              size="sm"
            >
              <Chip
                size="sm"
                variant="outlined"
                color="neutral"
                sx={{ fontSize: '11px' }}
                data-testid={`datalake-manager-filecount-chip-${lake.id}`}
              >
                {fileCount} {fileCount === 1 ? 'file' : 'files'}
                {lake.isCreator === false && " (creator's view)"}
              </Chip>
            </Tooltip>
          )}
          {armCounts && armCounts.prefixOnlyCount > 0 && (
            <Chip
              size="sm"
              variant="soft"
              color="warning"
              sx={{ fontSize: '11px' }}
              data-testid={`datalake-armcounts-chip-${lake.id}`}
            >
              {armCounts.metaCount} by lake tag, {armCounts.prefixOnlyCount} by content prefix
            </Chip>
          )}
          {/* The DECLARATION (who may fill this lake), distinct from the Drive chip below it, which
              reports whether a folder is actually attached. A lake can be connector-fed with no
              connection yet. */}
          {lake.origin === 'connector-fed' && (
            <Chip
              size="sm"
              variant="soft"
              color="neutral"
              sx={{ fontSize: '11px' }}
              data-testid={`datalake-origin-chip-${lake.id}`}
            >
              Connector-fed
            </Chip>
          )}
          {/* Attached-source markers: this panel is where a user comes to inspect or delete a lake,
              and it previously gave no sign a Drive folder was feeding it (#1645). */}
          <LakeDriveStatusChip lakeId={lake.id} organizationId={lake.organizationId} isCreator={lake.isCreator} />
          <LakeGitHubStatusChip lakeId={lake.id} organizationId={lake.organizationId} isCreator={lake.isCreator} />
          {lake.origin === 'connector-fed' && (
            <LakeSyncStatus lakeId={lake.id} organizationId={lake.organizationId} isCreator={lake.isCreator} />
          )}
          <LakeSkippedFilesChip lakeId={lake.id} lakeName={lake.name} canManage={!!lake.canManage} />
          {/* Derived retrievability health (#1666): reachable-content share + affected-file drill-down.
              Advisory only. Fetched lazily for the lake in view; renders nothing for an empty lake. */}
          <LakeHealthBadge lakeId={lake.id} failedFileCount={failedCount} viewerIsCreator={lake.isCreator} />
          {/* Same-identity duplicates (#2238): two generations of one document in this lake, with
              the decision that resolves them. The health badge beside it only COUNTS duplicates and
              is blind to what the owner already decided; this reads the ruling-aware door and is the
              affordance that acts. Gated on canManage to match that door, which refuses a reader. */}
          <DuplicateAdmissionsChip lakeId={lake.id} lakeName={lake.name} canManage={!!lake.canManage} />
          {/* Cross-document contradictions (#3044): the lake retrieves perfectly and still answers
              wrongly, because two of its documents disagree. A different axis from the duplicate
              chip beside it - those are two copies of ONE document, these are two documents. */}
          <LakeFindingsChip lakeId={lake.id} lakeName={lake.name} canManage={!!lake.canManage} />
          {/* Lake memory: manage-gated state chip + build/rebuild trigger, next to the
              retrievability badge above - a different axis of "can this lake answer well" (extracted
              facts vs raw passages). Hidden entirely while off (no chip for a state nobody can act on). */}
          {lake.canManage && lakeMemory && lakeMemory.state !== 'lake-off' && (
            <Tooltip
              title={
                LAKE_MEMORY_STATE_LABEL[lakeMemoryStalledMidBuild ? 'building-stalled' : lakeMemory.state] ??
                lakeMemory.state
              }
              size="sm"
            >
              <Chip
                size="sm"
                variant="soft"
                color={
                  lakeMemory.state === 'current' ? 'success' : lakeMemory.state === 'stale' ? 'warning' : 'neutral'
                }
                startDecorator={<PsychologyOutlinedIcon sx={{ fontSize: 12 }} />}
                sx={{ fontSize: '11px' }}
                data-testid={`datalake-memory-state-chip-${lake.id}`}
              >
                {lakeMemory.factCount} fact(s)
              </Chip>
            </Tooltip>
          )}
          {lake.canManage && lakeMemory?.state === 'platform-off' && (
            <Chip
              size="sm"
              variant="soft"
              color="neutral"
              sx={{ fontSize: '11px' }}
              data-testid={`datalake-memory-platform-off-chip-${lake.id}`}
            >
              Lake memory off platform-wide
            </Chip>
          )}
          {lake.canManage && canBuildLakeMemory && (
            <Tooltip
              title={
                lakeMemoryStalledMidBuild
                  ? 'The last build stopped before it finished. Build again to re-scan the lake.'
                  : lakeMemory?.state === 'stale'
                    ? "Re-extract this lake's memory profile from its current documents."
                    : "Extract a reusable fact profile from this lake's documents."
              }
              size="sm"
            >
              <Button
                size="sm"
                variant="outlined"
                color="primary"
                startDecorator={<PsychologyOutlinedIcon sx={{ fontSize: 16 }} />}
                data-testid={`datalake-build-memory-btn-${lake.id}`}
                loading={buildLakeMemory.isPending}
                onClick={() => buildLakeMemory.mutate()}
                sx={{ flexShrink: 0, fontSize: '13px' }}
              >
                {lakeMemory?.state === 'stale' ? 'Rebuild memory' : 'Build memory'}
              </Button>
            </Tooltip>
          )}
          {lake.canManage && lakeMemory?.running === true && (
            <Chip
              size="sm"
              variant="soft"
              color="primary"
              startDecorator={<PsychologyOutlinedIcon sx={{ fontSize: 12 }} />}
              sx={{ fontSize: '11px' }}
              data-testid={`datalake-memory-building-chip-${lake.id}`}
            >
              Building memory...
            </Chip>
          )}
          {/* Retrievability health: files still stored as oversized (pre-passage-target) chunks.
              Gated on canRebuild (not canManage), matching the button above - the count self-polls
              down as the Rebuild passages wave drains. */}
          {lake.canRebuild && underChunkedCount > 0 && (
            <Tooltip
              title="These files are stored as oversized passages; use Rebuild passages to re-chunk them."
              size="sm"
            >
              <Chip
                size="sm"
                variant="soft"
                color="warning"
                startDecorator={<AutoFixHighIcon sx={{ fontSize: 12 }} />}
                sx={{ fontSize: '11px' }}
                data-testid={`datalake-manager-rebuild-chip-${lake.id}`}
              >
                {underChunkedCount} to rebuild
              </Chip>
            </Tooltip>
          )}
          {/* Reset files have no passages and no error until the rebuild commits or finally fails,
              so without this chip a lake mid-rebuild reads as having nothing to rebuild. The
              tooltip says the rebuild has not FINISHED rather than that it is running: a file whose
              queue send was rejected keeps the same fresh stamp and is indistinguishable from a
              working one in this count. */}
          {(lake.canRebuild || lake.canManage) && rebuildingCount > 0 && (
            <Tooltip
              title={`These files were reset for a rebuild that has not finished yet, so they are not searchable. If a rebuild never finishes, they are offered as 'to rebuild' again within ${REBUILD_PENDING_HOURS} hours.`}
              size="sm"
            >
              <Chip
                size="sm"
                variant="soft"
                color="neutral"
                startDecorator={<AutoFixHighIcon sx={{ fontSize: 12 }} />}
                sx={{ fontSize: '11px' }}
                data-testid={`datalake-manager-rebuilding-chip-${lake.id}`}
              >
                {rebuildingCount} rebuilding
              </Chip>
            </Tooltip>
          )}
          {/* A rebuild badge reaching zero doesn't mean success if some files failed to process -
              those won't retry on their own, so surface them distinctly. Gated on canRebuild OR
              canManage (not canManage alone): failedCount now comes from the canRebuild-gated
              rebuild-status query, so a fallback-lake admin who can rebuild but not manage must
              still see it, or "0 failed" is invisible to the only actor who can act on it. */}
          {(lake.canRebuild || lake.canManage) && failedCount > 0 && (
            <Tooltip
              title="These files failed to process (e.g. a corrupt or unparseable file) and won't retry automatically. Includes files that failed at upload, not only rebuild attempts - Rebuild passages cannot clear them. Open the file and Re-process, or re-upload it."
              size="sm"
            >
              <Chip
                size="sm"
                variant="soft"
                color="danger"
                startDecorator={<ErrorOutlineIcon sx={{ fontSize: 12 }} />}
                sx={{ fontSize: '11px' }}
                data-testid={`datalake-manager-rebuild-failed-chip-${lake.id}`}
              >
                {failedCount} failed
              </Chip>
            </Tooltip>
          )}
          {/* Background AI-tag suggestion chips (progress, review, failed) - an independent
              clock from ingest, so these can appear well after the lake's files are already
              fully uploaded/searchable. Adding or removing a taxonomyStatus gate anywhere in
              this block means revisiting SLOT_PRIORITY in manager/taxonomySlot.ts, whose
              order is argued from which statuses these gates render. */}
          {(taxonomyBatch?.taxonomyStatus === 'queued' || taxonomyBatch?.taxonomyStatus === 'analyzing') && (
            <Tooltip title="Usually ready in under a minute" size="sm">
              <Chip
                size="sm"
                variant="soft"
                color="primary"
                startDecorator={<AutoAwesomeIcon sx={{ fontSize: 12 }} />}
                sx={{ fontSize: '11px' }}
                data-testid={`datalake-manager-taxonomy-progress-chip-${lake.id}`}
              >
                AI tagging&hellip;
              </Chip>
            </Tooltip>
          )}
          {taxonomyBatch?.taxonomyStatus === 'ready' && (
            <Chip
              size="sm"
              variant="solid"
              color="success"
              startDecorator={<AutoAwesomeIcon sx={{ fontSize: 12 }} />}
              sx={{ fontSize: '11px', cursor: 'pointer' }}
              data-testid={`datalake-manager-taxonomy-review-chip-${lake.id}`}
              onClick={() => onReviewTaxonomy(taxonomyBatch.id)}
            >
              Review AI tags
            </Chip>
          )}
          {taxonomyBatch?.taxonomyStatus === 'failed' && (
            <Chip
              size="sm"
              variant="soft"
              color="warning"
              startDecorator={<ErrorOutlineIcon sx={{ fontSize: 12 }} />}
              sx={{ fontSize: '11px', cursor: 'pointer' }}
              data-testid={`datalake-manager-taxonomy-failed-chip-${lake.id}`}
              onClick={() => onReviewTaxonomy(taxonomyBatch.id)}
            >
              AI tagging failed
            </Chip>
          )}
        </Box>
        {lake.canManage && (
          <Box sx={{ mt: 2, pt: 2, borderTop: '1px solid', borderColor: 'divider', display: 'flex', gap: 1 }}>
            <Tooltip title="Delete (recoverable - restore from the Deleted section)" size="sm">
              <Button
                variant="outlined"
                color="danger"
                size="sm"
                startDecorator={<DeleteOutlineIcon sx={{ fontSize: 16 }} />}
                data-testid={`datalake-delete-active-btn-${lake.id}`}
                onClick={() => setDeleteConfirmOpen(true)}
                sx={{ flexShrink: 0, fontSize: '13px' }}
              >
                Delete
              </Button>
            </Tooltip>
            {hasLakeMemoryProfile && lake.canManageMemory && (
              <Tooltip
                title="Permanently erase this lake's extracted memory profile. The lake itself and its files are untouched."
                size="sm"
              >
                <Button
                  variant="outlined"
                  color="danger"
                  size="sm"
                  startDecorator={<PsychologyOutlinedIcon sx={{ fontSize: 16 }} />}
                  data-testid={`datalake-purge-memory-btn-${lake.id}`}
                  onClick={() => setPurgeMemoryConfirmOpen(true)}
                  sx={{ flexShrink: 0, fontSize: '13px' }}
                >
                  Erase memory
                </Button>
              </Tooltip>
            )}
          </Box>
        )}
        <Modal open={demoteConfirmOpen} onClose={() => setDemoteConfirmOpen(false)}>
          <ModalDialog role="alertdialog" data-testid="datalake-demote-confirm" sx={{ maxWidth: '28rem' }}>
            <DialogTitle>Move this lake back to draft?</DialogTitle>
            <DialogContent>
              {lake.name} stops grounding answers for everyone who can read it, including chats already scoped to it.
              Its files stay stored and indexed, and going live again restores grounding.
            </DialogContent>
            <DialogActions>
              <Button
                variant="solid"
                color="warning"
                loading={demoteLake.isPending}
                data-testid="datalake-demote-confirm-btn"
                onClick={() => demoteLake.mutate(lake.id, { onSuccess: () => setDemoteConfirmOpen(false) })}
              >
                Move back to draft
              </Button>
              <Button variant="plain" color="neutral" onClick={() => setDemoteConfirmOpen(false)}>
                Cancel
              </Button>
            </DialogActions>
          </ModalDialog>
        </Modal>
        <Modal open={deleteConfirmOpen} onClose={() => setDeleteConfirmOpen(false)}>
          <ModalDialog role="alertdialog" data-testid="datalake-delete-confirm" sx={{ maxWidth: '28rem' }}>
            <DialogTitle>Delete this lake?</DialogTitle>
            <DialogContent>
              {lake.name} leaves the active list and stops grounding answers for everyone who can read it. You can
              restore it from the Deleted section until it is permanently purged.
            </DialogContent>
            <DialogActions>
              <Button
                variant="solid"
                color="danger"
                loading={deleteLake.isPending}
                data-testid="datalake-delete-confirm-btn"
                // No close on success: onDeleted exits the panel, which unmounts this dialog with it.
                onClick={() => deleteLake.mutate(lake.id, { onSuccess: onDeleted })}
              >
                Delete
              </Button>
              <Button variant="plain" color="neutral" onClick={() => setDeleteConfirmOpen(false)}>
                Cancel
              </Button>
            </DialogActions>
          </ModalDialog>
        </Modal>
        <Modal open={purgeMemoryConfirmOpen} onClose={() => setPurgeMemoryConfirmOpen(false)}>
          <ModalDialog role="alertdialog" data-testid="datalake-purge-memory-confirm" sx={{ maxWidth: '28rem' }}>
            <DialogTitle>Erase this lake&apos;s memory profile?</DialogTitle>
            <DialogContent>
              Every extracted fact ({lakeMemory?.factCount ?? 0}) is permanently destroyed. The lake&apos;s files and
              search index are untouched, and a new profile can be built again from here at any time.
            </DialogContent>
            <DialogActions>
              <Button
                variant="solid"
                color="danger"
                loading={purgeLakeMemory.isPending}
                data-testid="datalake-purge-memory-confirm-btn"
                onClick={() => purgeLakeMemory.mutate(undefined, { onSuccess: () => setPurgeMemoryConfirmOpen(false) })}
              >
                Erase memory
              </Button>
              <Button variant="plain" color="neutral" onClick={() => setPurgeMemoryConfirmOpen(false)}>
                Cancel
              </Button>
            </DialogActions>
          </ModalDialog>
        </Modal>
      </Box>
      <Box sx={{ ...TREE_SCROLL_SX, px: 3, py: 2 }}>
        {lake.description ? (
          <Typography level="body-md" sx={{ whiteSpace: 'pre-wrap' }}>
            {lake.description}
          </Typography>
        ) : (
          <Typography level="body-sm" sx={{ color: 'text.tertiary' }}>
            No description.
          </Typography>
        )}
        <Typography level="body-sm" sx={{ color: 'text.tertiary', mt: 2 }}>
          Browse the categories and files in the left sidebar - click a file to read it here.
        </Typography>
      </Box>
    </Box>
  );
}

// Right pane at root: pick-a-lake hint (the lifecycle sections live in the sidebar accordions)

export function ManagerOverview() {
  return (
    <DataLakeEmptyState
      icon={<StorageIcon sx={{ fontSize: 18, color: 'text.tertiary' }} />}
      title="Select a data lake"
      data-testid="datalake-manager-overview"
    >
      Pick a lake on the left to see its details
      <br /> and browse its files, or create a new one.
    </DataLakeEmptyState>
  );
}
