import { useEffect, useMemo, useState } from 'react';
import {
  Box,
  Button,
  DialogActions,
  DialogContent,
  DialogTitle,
  FormControl,
  FormHelperText,
  FormLabel,
  Input,
  Modal,
  ModalClose,
  ModalDialog,
  Option,
  Radio,
  RadioGroup,
  Select,
  Stack,
  Switch,
  Tab,
  TabList,
  TabPanel,
  Tabs,
  Textarea,
  Typography,
} from '@mui/joy';
import { toast } from 'sonner';
import {
  useCreateDataLakeResearchConfig,
  useDataLakeProposals,
  useDataLakeResearchConfigs,
  useDataLakeResearchRuns,
  useDataLakeSpend,
  useDeleteDataLakeResearchConfig,
  useLakeConfigHistory,
  useUndoLakeConfigChange,
  useLakeProposalHostCounts,
  useMoveResearchSite,
  useReviewDataLakeProposal,
  reviewProposalFailureMessage,
  serverRefusalMessage,
  type LakeVisibilityChoice,
  useSetLakeVisibility,
  useStartDataLakeResearchRun,
  useUpdateDataLake,
  useUpdateDataLakeResearchConfig,
} from '@client/app/hooks/data/dataLakes';
import { useActivatablePrompts } from '@client/app/hooks/data/useActivatablePrompts';
import { useModelInfo } from '@client/app/hooks/data/useModelInfo';
import { useConfirmation } from '@client/app/hooks/useConfirmation';
import { researchDefaultModelLabel, researchJudgeModelOptions } from '@client/app/utils/researchJudgeModels';
import { useFeatureFlags } from '@client/app/hooks/useAdminSettingsCache';
import { useAccounts } from '@client/app/components/Credits/AccountSelector';
import {
  DATA_LAKE_GROUNDING_MODES,
  DATA_LAKE_ORIGINS,
  DEFAULT_DATA_LAKE_GROUNDING_MODE,
  DEFAULT_DATA_LAKE_ORIGIN,
  DEFAULT_PASSAGE_TOKEN_TARGET,
  MIN_PASSAGE_TOKEN_TARGET,
  OVERSIZED_PASSAGE_TOKEN_THRESHOLD,
} from '@bike4mind/common';
import type { DataLakeGroundingMode, DataLakeOrigin, DataLakeStatus } from '@bike4mind/common';
import { useStartChatWithLakes } from '@client/app/hooks/useStartChatWithLake';
import { gateWriteWidensReadership } from '@bike4mind/services/lakeGateWideningRule';
import { DataLakeSpendPanel } from './DataLakeSpendPanel';
import { LakeConfigHistorySection } from './LakeConfigHistorySection';
import { DataLakeProposalsPanel, type ProposalsView } from './DataLakeProposalsPanel';
import { DataLakeResearchPanel } from './DataLakeResearchPanel';
import { TestLakeScopeDialog } from './TestLakeScopeDialog';

/** The modal's tabs. Settings is always present; the other four are each permission-gated - see
 *  showSpendTab / showHistoryTab / showProposalsTab / showResearchTab. */
export type DataLakeSettingsTab = 'settings' | 'spend' | 'history' | 'proposals' | 'research';

/** Human-facing labels + helper copy for the grounding-mode picker, keyed by the shared enum. */
const GROUNDING_MODE_LABELS: Record<DataLakeGroundingMode, string> = {
  retrieve: 'Retrieve (recommended)',
  inline: 'Inline into the prompt',
  'auto-by-size': 'Auto (decide by size)',
};

/**
 * Joy's Select portals its listbox but keeps it in the modal's React tree, so the Escape that closes an
 * open listbox bubbles on to the Modal as well. Focus stays on the Select button while it is open, and
 * its aria-expanded has not re-rendered yet when the Modal sees the key.
 */
const isEscapeFromOpenListbox = (event: unknown): boolean => {
  const target = (event as { target?: unknown } | null)?.target;
  return target instanceof Element && !!target.closest('[aria-expanded="true"], [role="listbox"]');
};

/** Human-facing labels for the origin picker, keyed by the shared enum. */
const ORIGIN_LABELS: Record<DataLakeOrigin, string> = {
  curated: 'Curated',
  'connector-fed': 'Connector-fed',
};

export interface EditableLake {
  id: string;
  name: string;
  description: string;
  requiredUserTag: string;
  requiredEntitlement: string;
  /** Current org scope ('' = personal/private). Drives the Visibility control. */
  organizationId: string;
  /** Public opt-in. With organizationId, derives the tri-state Visibility control. */
  isPublic: boolean;
  /**
   * Per-lake system prompt. '' both when unset AND when the caller may not read it (the server
   * sends it only to a lake's editors), so the field renders off `canManage`, never off this.
   */
  systemPrompt: string;
  /**
   * Whether the system prompt also steers tag/entitlement readers on sessions scoped to this lake
   * (see IDataLake.injectPromptForReaders). Editor-only control, always a concrete boolean.
   */
  injectPromptForReaders: boolean;
  /**
   * Preferred registry system prompt bound to this lake, by promptId ('' = none). Editor-only,
   * same as systemPrompt: the field renders off `canManage`, not off this value.
   */
  preferredSystemPromptId: string;
  /**
   * How this lake grounds its corpus into a chat (inline vs retrieve vs auto-by-size). Editor-only,
   * always a concrete mode: the manager panel seeds the default for a lake that never set it, so
   * the picker never has to render an empty selection.
   */
  groundingMode: DataLakeGroundingMode;
  /**
   * The passage size (TOKENS) this lake REQUIRES of its member files, or `null` to inherit the
   * platform default. `null` is not a cosmetic difference: an EXPLICIT target is the sole trigger
   * for convergence (epic decision 5 - `isConvergeablePolicy`), so a lake left inheriting is
   * measured and reported by health but never repaired, and the Converge action never appears.
   */
  requiredPassageTokenTarget: number | null;
  /**
   * Per-lake opt-in to lake memory - whether extraction may build a fact profile for this
   * lake. Editor-only, same as groundingMode: always a concrete boolean (defaulted false), never a
   * clear sentinel. The platform kill-switch (`EnableLakeMemory`) can still make this inert even
   * when true - the toggle itself never reflects the platform flag, only the per-lake choice.
   */
  lakeMemoryEnabled: boolean;
  /**
   * Who may fill this lake - a DECLARATION, not a record of what happened (see IDataLake.origin).
   * `curated` refuses unattended connector ingest; `connector-fed` admits it, which is what the
   * Drive-folder connect door requires before it will bind a folder to the lake. Required, like
   * groundingMode - a caller that forgets to thread it through fails at compile time rather than
   * silently seeding every lake as curated (see DataLakeManagerPanel's editingLake).
   */
  origin: DataLakeOrigin;
  /**
   * Whether the caller may manage this lake - server-computed, see DataLakeConfig.canManage.
   * Gates the editor-only per-lake config fields (System prompt, Preferred prompt, Grounding mode,
   * Origin, Required passage size).
   */
  canManage: boolean;
  /** Owner per isEffectiveOwner, server-computed (see ManageableDataLakeConfig.isOwn). Gates who may widen sharing. */
  isOwn: boolean;
  /** Lifecycle status; absent reads as live. */
  status?: DataLakeStatus;
  /**
   * Lifetime embedding-spend meter, ALWAYS present (defaulted to 0) when canManage - its
   * presence, not its value, is the signal that gates the Spend tab (see
   * ManageableDataLakeConfig.embeddingSpendMicroUsd). undefined for a non-manager.
   */
  embeddingSpendMicroUsd?: number;
}

/** The form's starting values for a lake - what it is seeded with, and what "unsaved edits" is measured against. */
const formSeed = (lake: EditableLake) => ({
  name: lake.name,
  description: lake.description,
  requiredUserTag: lake.requiredUserTag,
  requiredEntitlement: lake.requiredEntitlement,
  // Defensive fallback: the type promises a string, but a caller that forgets to normalize a server
  // response missing this field would otherwise set state to undefined and crash the character-count
  // helper text below (`.trim()` on undefined).
  systemPrompt: lake.systemPrompt ?? '',
  injectPromptForReaders: lake.injectPromptForReaders,
  preferredSystemPromptId: lake.preferredSystemPromptId ?? '',
  groundingMode: lake.groundingMode ?? DEFAULT_DATA_LAKE_GROUNDING_MODE,
  origin: lake.origin ?? DEFAULT_DATA_LAKE_ORIGIN,
  lakeMemoryEnabled: lake.lakeMemoryEnabled,
  requiredPassageTokenTarget:
    typeof lake.requiredPassageTokenTarget === 'number' ? String(lake.requiredPassageTokenTarget) : '',
});

/**
 * Edit a lake's metadata (rename, description, access gate). Gate fields are always sent,
 * including when blank: the backend reads '' as "remove this gate", so a lake gated by
 * mistake can be returned to ungated. Ungated is NOT world-readable - the lake falls back
 * to its Visibility (private/organization/public), per Private-by-default on the server.
 */

const GATED_PUBLIC_REASON =
  "This lake has an access gate, so it can't be made public. Clear the gate to make it public.";
const ownerOnlyMsg = "Only the lake's owner can change who it is shared with.";

export function DataLakeSettingsModal({
  lake,
  onClose,
  initialTab,
}: {
  lake: EditableLake | null;
  onClose: () => void;
  /** Tab to open on when the lake changes. A tab the user cannot see falls back to Settings. */
  initialTab?: DataLakeSettingsTab;
}) {
  // Save toasts per call so it can say when a visibility change made in this modal was refused.
  const updateLake = useUpdateDataLake({ notifySuccess: false });
  const setVisibility = useSetLakeVisibility();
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
  // Fetched whenever a manager opens the modal, unlike spend (whose tab is decided by a field the
  // lake list already carries): there is no precomputed "has proposals" signal, and a queue tab
  // that only appears after you click it would never be found. One small read per modal open.
  const proposals = useDataLakeProposals(lake?.id ?? null, 'pending', { enabled: !!lake?.canManage });
  // Also fetched on open: a lake whose every proposal was declined still needs the tab, or its
  // tombstones could never be seen or restored.
  const declinedProposals = useDataLakeProposals(lake?.id ?? null, 'declined', { enabled: !!lake?.canManage });
  // Keyed by lake, so switching lakes lands on the pending queue again rather than carrying over
  // whichever view was open on the previous lake.
  const [proposalsViewFor, setProposalsViewFor] = useState<{ lakeId: string; view: ProposalsView } | null>(null);
  const proposalsView: ProposalsView =
    proposalsViewFor && proposalsViewFor.lakeId === lake?.id ? proposalsViewFor.view : 'pending';
  const shownProposals = proposalsView === 'declined' ? declinedProposals : proposals;
  const reviewProposal = useReviewDataLakeProposal(lake?.id ?? '');
  // Always derived from the pending fetch above (not gated on the declined tab being open), so a
  // declined row superseded by a still-pending proposal for the same source reads as superseded the
  // moment the declined tab is opened, rather than only after the pending tab has been visited once.
  const pendingCanonicalSourceKeys = useMemo(
    () => new Set((proposals.data ?? []).map(p => p.canonicalSourceKey)),
    [proposals.data]
  );
  // Shown even while the queue is empty: the Research tab tells a curator its results land "in the
  // Proposals queue", so the queue has to be findable before the first proposal arrives. The empty
  // state explains how proposals get there.
  const showProposalsTab = !!lake?.canManage && !proposals.isForbidden;
  // Research (#1682) is fetched only while its tab is open, like spend and history: unlike the
  // Proposals queue there is nothing about it the tab label needs to count.
  // The Proposals tab reads the same configs and runs, to show which site list a card's host is on.
  const needsResearchData = tab === 'research' || tab === 'proposals';
  const researchConfigs = useDataLakeResearchConfigs(lake?.id ?? null, {
    enabled: !!lake?.canManage && needsResearchData,
  });
  const researchRuns = useDataLakeResearchRuns(lake?.id ?? null, { enabled: !!lake?.canManage && needsResearchData });
  const proposalHostCounts = useLakeProposalHostCounts(lake?.id ?? null, {
    enabled: !!lake?.canManage && tab === 'proposals',
  });
  const moveResearchSite = useMoveResearchSite(lake?.id ?? '');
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
  const { accounts, selectedAccount } = useAccounts();
  // Promotion targets the active account-switcher org, so the toggle is enabled only in a
  // Team context (a non-personal account selected) - matching what the create/visibility
  // calls actually send. `belongsToOrg` (is the user in any org at all) only shapes the hint.
  const activeOrg = selectedAccount && !selectedAccount.personal ? selectedAccount : undefined;
  const belongsToOrg = accounts.some(account => !account.personal);
  const canShareToOrg = !!activeOrg;
  // Tri-state visibility derived from the lake: public wins, else org scope, else private.
  const visibility: 'private' | 'organization' | 'public' = lake?.isPublic
    ? 'public'
    : lake?.organizationId
      ? 'organization'
      : 'private';
  // A gated lake can't be published (the server refuses it) - a PHI/entitlement boundary must
  // not be exposed app-wide. Keyed off the PERSISTED gate, matching the server guardrail.
  const hasGate = !!(lake?.requiredUserTag || lake?.requiredEntitlement);
  // Publishing exposes every file in the lake to all users, so it takes an explicit confirm.
  const [confirmPublicOpen, setConfirmPublicOpen] = useState(false);
  const [confirmDiscardOpen, setConfirmDiscardOpen] = useState(false);
  // The radio snaps back on a refusal, so keep the reason on screen next to it, not just in a toast.
  const [visibilityError, setVisibilityError] = useState<string | null>(null);
  const changeVisibility = (id: string, next: LakeVisibilityChoice, onSuccess: () => void, onFailure?: () => void) => {
    setVisibilityError(null);
    setVisibility.mutate(
      { id, visibility: next },
      {
        onSuccess,
        onError: e => {
          setVisibilityError(serverRefusalMessage(e) || 'Visibility was not changed.');
          onFailure?.();
        },
      }
    );
  };
  // The radio edits this; Save applies it. Re-seeded with the form, so Cancel discards it.
  const [draftVisibility, setDraftVisibility] = useState<LakeVisibilityChoice>('private');
  const [researchDirty, setResearchDirty] = useState(false);
  // Snapshotted with the form, not rebuilt from the live `lake`: a background refetch that brings in
  // someone else's rename would otherwise count as an edit here.
  const [seed, setSeed] = useState<ReturnType<typeof formSeed> | null>(null);
  const [testScopeOpen, setTestScopeOpen] = useState(false);
  const startChatWithLakes = useStartChatWithLakes();
  const [startingTestChat, setStartingTestChat] = useState(false);
  // The org the lake is CURRENTLY scoped to - which for a multi-org owner may not be the
  // active switcher org. Name it from the account list so the "Shared" copy is unambiguous.
  const lakeOrgName = lake?.organizationId
    ? accounts.find(account => account.id === lake.organizationId)?.name
    : undefined;
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [requiredUserTag, setRequiredUserTag] = useState('');
  const [requiredEntitlement, setRequiredEntitlement] = useState('');
  const draftHasGate = !!(requiredUserTag.trim() || requiredEntitlement.trim());
  const [systemPrompt, setSystemPrompt] = useState('');
  const [injectPromptForReaders, setInjectPromptForReaders] = useState(false);
  const [preferredSystemPromptId, setPreferredSystemPromptId] = useState('');
  const [groundingMode, setGroundingMode] = useState<DataLakeGroundingMode>(DEFAULT_DATA_LAKE_GROUNDING_MODE);
  const [origin, setOrigin] = useState<DataLakeOrigin>(DEFAULT_DATA_LAKE_ORIGIN);
  const [lakeMemoryEnabled, setLakeMemoryEnabled] = useState(false);
  // Held as a STRING, not a number: '' is the "inherit the platform default" state and is what the
  // save maps to the server's `null` clear sentinel. A numeric state would have to overload 0 or
  // NaN for that, and both are values the range check below has to reject anyway.
  const [requiredPassageTokenTarget, setRequiredPassageTokenTarget] = useState('');
  // Only fetch the picker options when an editor is actually viewing the settings (a lake is open
  // and manageable) - a reader never sees the field, so never pays for the list.
  const {
    data: activatablePrompts,
    isLoading: promptsLoading,
    isError: promptsFailed,
  } = useActivatablePrompts(!!lake?.canManage);
  const activatable = activatablePrompts ?? [];
  // The bound prompt's <Option> may be absent: the allowlist loads async (not there on first open),
  // or an admin delisted a prompt this lake was bound to. A controlled Joy Select whose value has
  // no matching <Option> resolves the value to '' and fires onChange - which would silently clear
  // the binding on the next save. Track whether the current value is represented so we can always
  // render an Option for it (see the fallback Option below).
  const boundPromptListed = activatable.some(prompt => prompt.promptId === preferredSystemPromptId);
  // Platform kill-switch: read only to explain a disabled toggle, never to hide it -
  // an owner who already opted in should still see and be able to see their own choice.
  const { EnableLakeMemory: lakeMemoryPlatformEnabled, EnableLakeFollow: lakeFollowEnabled } = useFeatureFlags([
    'EnableLakeMemory',
    'EnableLakeFollow',
  ]);

  // Seed the form once per opened lake, keyed on id (NOT the object): `lake` is now derived
  // from the live list, so it changes identity on every refetch - keying on id keeps a
  // background refresh (e.g. after a visibility change) from clobbering in-progress edits.
  useEffect(() => {
    if (lake) {
      const initial = formSeed(lake);
      setSeed(initial);
      setDraftVisibility(visibility);
      setName(initial.name);
      setDescription(initial.description);
      setRequiredUserTag(initial.requiredUserTag);
      setRequiredEntitlement(initial.requiredEntitlement);
      setSystemPrompt(initial.systemPrompt);
      setInjectPromptForReaders(initial.injectPromptForReaders);
      setPreferredSystemPromptId(initial.preferredSystemPromptId);
      setGroundingMode(initial.groundingMode);
      setOrigin(initial.origin);
      setLakeMemoryEnabled(initial.lakeMemoryEnabled);
      setRequiredPassageTokenTarget(initial.requiredPassageTokenTarget);
    }
    setTab(initialTab ?? 'settings');
    // Intentional id-keying: seed once per lake, not on every live-object refetch.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [lake?.id]);

  // Close the publish-confirm whenever the edited lake changes or clears, so it can never
  // linger over a stale/nulled lake if the parent resets selection while it is open.
  useEffect(() => {
    // Reset-on-lake-change is the intent, so the setState here is deliberate.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setConfirmPublicOpen(false);
    setConfirmDiscardOpen(false);
    setVisibilityError(null);
  }, [lake?.id]);

  const fieldsDirty =
    !!lake &&
    !!seed &&
    (name !== seed.name ||
      description !== seed.description ||
      requiredUserTag !== seed.requiredUserTag ||
      requiredEntitlement !== seed.requiredEntitlement ||
      systemPrompt !== seed.systemPrompt ||
      injectPromptForReaders !== seed.injectPromptForReaders ||
      preferredSystemPromptId !== seed.preferredSystemPromptId ||
      groundingMode !== seed.groundingMode ||
      origin !== seed.origin ||
      lakeMemoryEnabled !== seed.lakeMemoryEnabled ||
      requiredPassageTokenTarget !== seed.requiredPassageTokenTarget);
  const settingsDirty = fieldsDirty || (!!lake && draftVisibility !== visibility);
  // Escape, the backdrop and the close button all come through here; Cancel and a successful save
  // close directly, since both are the user deciding what happens to the edits.
  const requestClose = () => {
    if (settingsDirty || researchDirty) setConfirmDiscardOpen(true);
    else onClose();
  };
  const discardAndClose = () => {
    setDraftVisibility(visibility);
    setConfirmDiscardOpen(false);
    onClose();
  };

  // Blanking a previously-set gate un-gates the lake. Call it out on the way out: what the
  // lake becomes reachable by afterwards is its Visibility, which is not what "removed the
  // gate" reads like on its own.
  const clearingUserTag = !!lake?.requiredUserTag && !requiredUserTag.trim();
  const clearingEntitlement = !!lake?.requiredEntitlement && !requiredEntitlement.trim();

  // Validated client-side against the SAME bounds UpdateDataLakeRequestInput enforces, so an
  // out-of-range value is a helper-text correction rather than a 400 that loses the whole form
  // (name, description and the gates are sent in the same request).
  const trimmedTarget = requiredPassageTokenTarget.trim();
  const parsedTarget = trimmedTarget === '' ? null : Number(trimmedTarget);
  const targetInvalid =
    parsedTarget !== null &&
    (!Number.isInteger(parsedTarget) ||
      parsedTarget < MIN_PASSAGE_TOKEN_TARGET ||
      parsedTarget > OVERSIZED_PASSAGE_TOKEN_THRESHOLD);

  // Mirrors the server rule in updateDataLake: a non-owner may narrow a gate but not widen readership.
  const widensAsNonOwner =
    !!lake &&
    !lake.isOwn &&
    gateWriteWidensReadership(lake, {
      requiredUserTag: requiredUserTag.trim(),
      requiredEntitlement: requiredEntitlement.trim(),
    });

  const handleSave = () => {
    if (!lake) return;
    // Nothing to write. A PUT here would still toast success and touch lastUpdatedByUserId for no change.
    if (!settingsDirty) {
      onClose();
      return;
    }
    if (widensAsNonOwner) return;
    if (!name.trim()) return;
    if (targetInvalid) return;
    if (draftVisibility === 'public' && visibility !== 'public') {
      if (draftHasGate) {
        setVisibilityError(GATED_PUBLIC_REASON);
        return;
      }
      setConfirmPublicOpen(true);
      return;
    }
    runSave();
  };

  // Leaving Public goes before the settings PATCH and going Public after it: the server refuses gating a
  // public lake and publishing a gated one, so the other order would fail.
  const runSave = () => {
    if (!lake) return;
    const trimmedName = name.trim();
    const visibilityChanged = draftVisibility !== visibility;
    const reseedFromForm = () =>
      setSeed(prev =>
        prev
          ? {
              ...prev,
              name: trimmedName,
              description: description.trim(),
              requiredUserTag: requiredUserTag.trim(),
              requiredEntitlement: requiredEntitlement.trim(),
              systemPrompt: systemPrompt.trim(),
              injectPromptForReaders,
              preferredSystemPromptId,
              groundingMode,
              origin,
              lakeMemoryEnabled,
              requiredPassageTokenTarget: trimmedTarget,
            }
          : prev
      );
    const patchThen = (onPatched: () => void) => {
      if (!fieldsDirty) {
        onPatched();
        return;
      }
      updateLake.mutate(
        {
          id: lake.id,
          name: trimmedName,
          description: description.trim(),
          // Sent even when blank - '' is the backend's "remove this gate" sentinel.
          requiredUserTag: requiredUserTag.trim(),
          requiredEntitlement: requiredEntitlement.trim(),
          // Only when the field was actually shown. Defense in depth for a state that should be
          // unreachable: the gear button is gated on canManage too, and updateDataLake rejects a
          // non-manager's whole request with a 400 rather than applying part of it - so this branch
          // guards a path no user can currently take. Blank from an EDITOR is a deliberate clear,
          // and '' is what unsets it.
          ...(lake.canManage ? { systemPrompt: systemPrompt.trim() } : {}),
          // Editor-only, sent only when changed - same shape and reason as lakeMemoryEnabled below.
          ...(lake.canManage && injectPromptForReaders !== lake.injectPromptForReaders
            ? { injectPromptForReaders }
            : {}),
          // Send only when the editor actually changed the binding. Omitting an unchanged value is
          // "leave as-is" server-side, which (a) never re-sends a now-delisted id that the write
          // boundary would 400 on - that would block saving name/description/gate too - and (b) still
          // lets an explicit None ('') through as a deliberate clear. Pairs with the fallback <Option>
          // above, which keeps the Select from silently resetting the value to '' before we get here.
          ...(lake.canManage && preferredSystemPromptId !== (lake.preferredSystemPromptId ?? '')
            ? { preferredSystemPromptId }
            : {}),
          // Editor-only, same manage gate. Always a concrete mode (no clear sentinel - a lake always
          // has a grounding mode), so it is sent as the chosen enum value.
          ...(lake.canManage ? { groundingMode } : {}),
          // Editor-only, same manage gate. Sent only when changed, same shape as lakeMemoryEnabled
          // below: an unrelated field's save must not resubmit a stale seed and demote a live
          // connector-fed lake back to curated out from under whoever promoted it.
          ...(lake.canManage && origin !== lake.origin ? { origin } : {}),
          // Editor-only. Sent only when changed, for the same reason as preferredSystemPromptId: never
          // resubmit a value the editor didn't touch, since a PUT that changes nothing still moves
          // `lastUpdatedByUserId`. The server STORES a `true` even while the platform flag is off
          // (retain-but-inert); it is the consumers that make it inert, not the write.
          ...(lake.canManage && lakeMemoryEnabled !== lake.lakeMemoryEnabled ? { lakeMemoryEnabled } : {}),
          // Editor-only, same manage gate. Sent even when null - null is the server's explicit CLEAR
          // sentinel (drop the requirement and go back to inheriting), which is a state an owner has
          // to be able to return to: it is what turns convergence back off for this lake.
          ...(lake.canManage ? { requiredPassageTokenTarget: parsedTarget } : {}),
        },
        { onSuccess: onPatched }
      );
    };
    const finish = () => {
      if (fieldsDirty) toast.success('Data lake updated');
      onClose();
    };
    if (!visibilityChanged) {
      patchThen(finish);
    } else if (visibility === 'public') {
      changeVisibility(lake.id, draftVisibility, () => patchThen(finish));
    } else {
      patchThen(() =>
        changeVisibility(lake.id, draftVisibility, finish, () => {
          if (fieldsDirty) toast.success('Data lake updated. Visibility was not changed.');
          reseedFromForm();
        })
      );
    }
  };

  const handleConfirmTestScope = async (scope: { retrievalTags: string[]; preauthorizedLakeIds: string[] }) => {
    if (!lake) return;
    setStartingTestChat(true);
    try {
      await startChatWithLakes({
        retrievalTags: scope.retrievalTags,
        groundingMode: lake.groundingMode ?? DEFAULT_DATA_LAKE_GROUNDING_MODE,
        preauthorizedLakeIds: scope.preauthorizedLakeIds,
      });
      setTestScopeOpen(false);
    } catch (err) {
      // The route's refusals (unmanaged lake, non-active lake, over the per-session cap) and any
      // unexpected server exception both ride on response.data.error; axios's own `message` is just
      // "Request failed with status code N", which renders those very different failures identical
      // to whoever is testing the lake.
      const detail = (err as { response?: { data?: { error?: string } } })?.response?.data?.error;
      toast.error(detail || 'Could not start a test chat for this lake');
    } finally {
      setStartingTestChat(false);
    }
  };

  // A plain JSX value (not a nested component function): a component DEFINED inside another
  // component's body gets a new identity every render and would remount its whole subtree
  // (losing focus/in-progress typing) on every keystroke - this is reused as a value instead
  // of invoked as <SettingsFields />, so its identity is just the outer render's.
  const settingsFields = (
    <Stack gap={2} sx={{ mt: 1 }}>
      <FormControl required>
        <FormLabel>Name</FormLabel>
        <Input value={name} onChange={e => setName(e.target.value)} data-testid="datalake-settings-name" />
      </FormControl>
      <FormControl>
        <FormLabel>Description</FormLabel>
        <Textarea
          minRows={2}
          maxRows={5}
          value={description}
          onChange={e => setDescription(e.target.value)}
          data-testid="datalake-settings-description"
        />
      </FormControl>
      <FormControl>
        <FormLabel>Visibility</FormLabel>
        <RadioGroup
          orientation="horizontal"
          value={draftVisibility}
          onChange={e => {
            setVisibilityError(null);
            setDraftVisibility(e.target.value as LakeVisibilityChoice);
          }}
          data-testid="datalake-settings-visibility"
        >
          {/* Non-owner rules must stay in sync with setLakeVisibility's owner-only checks (b4m-core/services). */}
          <Radio
            value="private"
            label="Private"
            disabled={
              setVisibility.isPending || (!lake?.isOwn && visibility !== 'private' && !!lake?.organizationId && hasGate)
            }
          />
          <Radio
            value="organization"
            label="Organization"
            disabled={
              setVisibility.isPending ||
              (!canShareToOrg && visibility !== 'organization') ||
              (!lake?.isOwn && visibility !== 'organization')
            }
            data-testid="datalake-settings-visibility-org"
          />
          <Radio
            value="public"
            label="Public"
            disabled={
              setVisibility.isPending ||
              ((hasGate || draftHasGate) && visibility !== 'public') ||
              (!lake?.isOwn && visibility !== 'public')
            }
            data-testid="datalake-settings-visibility-public"
          />
        </RadioGroup>
        <FormHelperText>
          {draftVisibility === 'public'
            ? 'Public \u2014 readable by everyone across the app. Only you can manage or add files.'
            : hasGate || draftHasGate
              ? "This lake has an access gate, so it can't be made public. Clear the gate below and save, then reopen settings to make it public."
              : draftVisibility === 'organization'
                ? `Shared with everyone in ${lakeOrgName ?? 'your organization'}.`
                : canShareToOrg
                  ? `Private. \u201COrganization\u201D scopes it to \u201C${activeOrg?.name}\u201D; \u201CPublic\u201D exposes it to everyone.`
                  : belongsToOrg
                    ? 'Private. Switch to your team account (the profile card at the bottom left) to share with your organization, or make it public.'
                    : 'Private. Make it public to share with everyone, or join an organization to share with a team.'}
        </FormHelperText>
        {visibilityError && (
          <FormHelperText data-testid="datalake-settings-visibility-error" sx={{ color: 'danger.plainColor' }}>
            {visibilityError}
          </FormHelperText>
        )}
        {lake && !lake.isOwn && (
          <FormHelperText data-testid="datalake-settings-visibility-owner-only">{ownerOnlyMsg}</FormHelperText>
        )}
      </FormControl>
      {/* Editor-only: the wording steers every answer drawn from this lake, but a user
          who can merely read the lake must never see it - so this renders off the
          server-computed manage flag, and the server withholds the text from everyone
          else regardless of what the client does with it. */}
      {lake?.canManage && (
        <FormControl>
          <FormLabel>System prompt</FormLabel>
          <Textarea
            minRows={3}
            maxRows={10}
            value={systemPrompt}
            onChange={e => setSystemPrompt(e.target.value)}
            placeholder="e.g. Answer only from this lake's documents, and always cite the source file."
            data-testid="datalake-systemprompt-input"
          />
          <FormHelperText data-testid="datalake-systemprompt-help">
            {`Extra instructions added to answers on turns that pull content from this lake, and never on turns that don't use it. They reach you, anyone holding an owner or curator grant on this lake, members of its organization, and a manager testing it in a scoped session. Users given read-only access by tag or entitlement don't get them unless you turn on "Apply to readers". Users with only a reader grant never get them. Your organization's prompt stays authoritative on conflict. Only people who can manage this lake can read this text.${
              // Count what SAVE will persist (trimmed), not the raw field contents.
              systemPrompt.trim() ? ` (${systemPrompt.trim().length} characters)` : ''
            }`}
          </FormHelperText>
        </FormControl>
      )}
      {lake?.canManage && (
        <FormControl orientation="horizontal" sx={{ justifyContent: 'space-between', alignItems: 'flex-start' }}>
          <Box>
            <FormLabel>Apply to readers</FormLabel>
            <FormHelperText data-testid="datalake-reader-prompt-toggle-help" sx={{ mt: 0 }}>
              {requiredUserTag.trim() || requiredEntitlement.trim()
                ? 'Also apply the system prompt for users who reach this lake by its access tag or entitlement, ' +
                  "but only in chats they've scoped to this lake. They can't read the text."
                : 'Has no effect until this lake has an access tag or required entitlement.'}
            </FormHelperText>
          </Box>
          <Switch
            checked={injectPromptForReaders}
            onChange={e => setInjectPromptForReaders(e.target.checked)}
            slotProps={{ input: { 'data-testid': 'datalake-reader-prompt-toggle' } }}
          />
        </FormControl>
      )}
      {/* Per-lake config, editor-only (canManage). This section is the home for lake-scoped
          session defaults - the preferred prompt and the grounding mode - so new fields
          join here rather than spawning a second config surface. */}
      {lake?.canManage && (
        <FormControl>
          <FormLabel>Preferred prompt</FormLabel>
          <Select
            value={preferredSystemPromptId}
            onChange={(_e, value) => setPreferredSystemPromptId(value ?? '')}
            data-testid="datalake-preferred-prompt-select"
            slotProps={{ button: { 'data-testid': 'datalake-preferred-prompt-button' } }}
          >
            <Option value="" data-testid="datalake-preferred-prompt-none">
              None
            </Option>
            {activatable.map(prompt => (
              <Option
                key={prompt.promptId}
                value={prompt.promptId}
                data-testid={`datalake-preferred-prompt-${prompt.promptId}`}
              >
                {prompt.name}
              </Option>
            ))}
            {/* Keep an Option for the currently-bound value so the controlled Select can
                always hold it - otherwise a first-open (list still loading) or a delisted
                prompt collapses the value to '' and a save clears the binding. While the
                list loads we don't have the display name yet, so show a neutral label; a
                genuinely delisted id is shown verbatim so the editor can see it. */}
            {preferredSystemPromptId && !boundPromptListed && (
              <Option value={preferredSystemPromptId} data-testid="datalake-preferred-prompt-bound-fallback">
                {promptsLoading ? 'Loading...' : preferredSystemPromptId}
              </Option>
            )}
          </Select>
          <FormHelperText data-testid="datalake-preferred-prompt-help">
            {promptsFailed
              ? "Couldn't load the available prompts. Any existing binding is unchanged; reopen settings to try again."
              : 'Applied when someone starts a chat with this lake, unless they picked their own prompt. Leave as None for the default behavior.'}
          </FormHelperText>
        </FormControl>
      )}
      {lake?.canManage && (
        <FormControl>
          <FormLabel>Grounding mode</FormLabel>
          <Select
            value={groundingMode}
            onChange={(_e, value) => setGroundingMode(value ?? DEFAULT_DATA_LAKE_GROUNDING_MODE)}
            data-testid="datalake-grounding-mode-select"
            slotProps={{ button: { 'data-testid': 'datalake-grounding-mode-button' } }}
          >
            {DATA_LAKE_GROUNDING_MODES.map(mode => (
              <Option key={mode} value={mode} data-testid={`datalake-grounding-mode-${mode}`}>
                {GROUNDING_MODE_LABELS[mode]}
              </Option>
            ))}
          </Select>
          <FormHelperText data-testid="datalake-grounding-mode-help">
            How a chat started with this lake uses its documents. Retrieve searches the lake on demand (same for owners
            and readers); Inline pastes the documents into the prompt; Auto decides by corpus size.
          </FormHelperText>
        </FormControl>
      )}
      {lake?.canManage && (
        <FormControl>
          <FormLabel>Origin</FormLabel>
          <Select
            value={origin}
            onChange={(_e, value) => setOrigin(value ?? DEFAULT_DATA_LAKE_ORIGIN)}
            data-testid="datalake-settings-origin-select"
            slotProps={{ button: { 'data-testid': 'datalake-settings-origin-button' } }}
          >
            {DATA_LAKE_ORIGINS.map(value => (
              <Option key={value} value={value} data-testid={`datalake-settings-origin-${value}`}>
                {ORIGIN_LABELS[value]}
              </Option>
            ))}
          </Select>
          <FormHelperText data-testid="datalake-settings-origin-help">
            Connector-fed lakes accept content a connected source (a Drive folder or GitHub repository) adds on its own;
            curated lakes accept only files someone adds by hand. Either way, a connected source can still remove files
            it previously added.
          </FormHelperText>
        </FormControl>
      )}
      {lake?.canManage && (
        <FormControl orientation="horizontal" sx={{ justifyContent: 'space-between', alignItems: 'flex-start' }}>
          <Box>
            <FormLabel>Lake memory</FormLabel>
            <FormHelperText data-testid="datalake-memory-toggle-help" sx={{ mt: 0 }}>
              {lakeMemoryPlatformEnabled
                ? "Extract a reusable fact profile from this lake's documents, so chats grounded " +
                  'in it can draw on more than the passages retrieved for a single question.'
                : 'Lake memory is currently disabled platform-wide. Your choice is saved but stays ' +
                  'inert until it is turned back on.'}
            </FormHelperText>
          </Box>
          <Switch
            checked={lakeMemoryEnabled}
            onChange={e => setLakeMemoryEnabled(e.target.checked)}
            slotProps={{ input: { 'data-testid': 'datalake-memory-toggle' } }}
          />
        </FormControl>
      )}
      {lake?.canManage && (
        <FormControl error={targetInvalid}>
          <FormLabel>Required passage size</FormLabel>
          <Input
            type="number"
            value={requiredPassageTokenTarget}
            onChange={e => setRequiredPassageTokenTarget(e.target.value)}
            placeholder={`Inherit the default (${DEFAULT_PASSAGE_TOKEN_TARGET})`}
            slotProps={{
              input: {
                min: MIN_PASSAGE_TOKEN_TARGET,
                max: OVERSIZED_PASSAGE_TOKEN_THRESHOLD,
                step: 1,
                'data-testid': 'datalake-passage-target-input',
              },
            }}
          />
          <FormHelperText data-testid="datalake-passage-target-help">
            {targetInvalid
              ? `Enter a whole number between ${MIN_PASSAGE_TOKEN_TARGET} and ${OVERSIZED_PASSAGE_TOKEN_THRESHOLD}, or leave blank to inherit the default.`
              : 'How large this lake needs its documents chunked, in tokens. Leave blank to inherit the platform ' +
                'default - a lake that inherits is measured by health but never repaired, so setting a value here is ' +
                'what enables "Converge to policy". Changing it does not re-chunk anything on its own.'}
          </FormHelperText>
        </FormControl>
      )}
      <FormControl>
        <FormLabel>Access tag</FormLabel>
        <Input
          value={requiredUserTag}
          onChange={e => setRequiredUserTag(e.target.value)}
          placeholder="e.g. LegalTeam"
          data-testid="datalake-settings-usertag"
        />
        <FormHelperText data-testid="datalake-settings-usertag-help">
          {clearingUserTag
            ? `Saving removes the \u201C${lake?.requiredUserTag}\u201D gate. Access then follows Visibility above.`
            : 'Users must hold this tag to access the lake. Leave blank for no tag gate.'}
        </FormHelperText>
      </FormControl>
      <FormControl>
        <FormLabel>Required entitlement</FormLabel>
        <Input
          value={requiredEntitlement}
          onChange={e => setRequiredEntitlement(e.target.value)}
          placeholder="e.g. product:pro"
          data-testid="datalake-settings-entitlement"
        />
        <FormHelperText data-testid="datalake-settings-entitlement-help">
          {clearingEntitlement
            ? `Saving removes the \u201C${lake?.requiredEntitlement}\u201D gate. Access then follows Visibility above.`
            : 'Namespaced key (e.g. \u201Cproduct:pro\u201D). Leave blank for no entitlement gate.'}
        </FormHelperText>
      </FormControl>
      {widensAsNonOwner && (
        <FormHelperText sx={{ color: 'danger.plainColor' }} data-testid="datalake-settings-gate-owner-only">
          {ownerOnlyMsg}
        </FormHelperText>
      )}
    </Stack>
  );

  return (
    <>
      <Modal
        open={!!lake}
        onClose={(event, reason) => {
          if (reason === 'escapeKeyDown' && isEscapeFromOpenListbox(event)) return;
          requestClose();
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
          <DialogTitle>Data lake settings</DialogTitle>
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
                  {settingsFields}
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
                    <DataLakeProposalsPanel
                      key={lake?.id}
                      view={proposalsView}
                      onViewChange={view => {
                        if (lake?.id) setProposalsViewFor({ lakeId: lake.id, view });
                      }}
                      proposals={shownProposals.data}
                      isLoading={shownProposals.isLoading}
                      error={shownProposals.isForbidden ? null : shownProposals.error}
                      pendingProposalId={reviewProposal.isPending ? reviewProposal.variables?.proposalId : undefined}
                      // Survives the toast: which source failed, and why, stays on its own card until
                      // the next attempt on it.
                      failure={
                        reviewProposal.isError && reviewProposal.variables?.proposalId
                          ? {
                              proposalId: reviewProposal.variables.proposalId,
                              message: reviewProposalFailureMessage(reviewProposal.error),
                            }
                          : undefined
                      }
                      onApprove={proposalId => reviewProposal.mutate({ proposalId, decision: 'approve' })}
                      onDecline={(proposalId, reason) =>
                        reviewProposal.mutate({ proposalId, decision: 'decline', reason })
                      }
                      onRestore={proposalId => reviewProposal.mutate({ proposalId, decision: 'restore' })}
                      pendingCanonicalSourceKeys={pendingCanonicalSourceKeys}
                      configs={researchConfigs.data}
                      runs={researchRuns.data}
                      hostCounts={proposalHostCounts.data}
                      onMoveSite={(move, options) => moveResearchSite.mutate(move, options)}
                    />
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
              settingsFields
            )}
          </DialogContent>
          {/* Save/Cancel apply to the Settings form only. Spend, History and Proposals have nothing
              to save; Research saves through the form inside its own panel, one configuration at a
              time. So these belong to the Settings tab, not to the modal. */}
          {!isReadOnlyTab && (
            <DialogActions>
              <Button
                variant="solid"
                color="primary"
                loading={updateLake.isPending || setVisibility.isPending}
                disabled={!name.trim() || targetInvalid || widensAsNonOwner}
                onClick={handleSave}
                data-testid="datalake-settings-save-btn"
              >
                Save
              </Button>
              <Button
                variant="plain"
                color="neutral"
                onClick={() => {
                  setDraftVisibility(visibility);
                  onClose();
                }}
              >
                Cancel
              </Button>
              {lake?.canManage && (
                <Button
                  variant="outlined"
                  color="neutral"
                  onClick={() => setTestScopeOpen(true)}
                  data-testid={`datalake-settings-test-btn-${lake.id}`}
                  sx={{ mr: 'auto' }}
                >
                  Test this lake
                </Button>
              )}
            </DialogActions>
          )}
        </ModalDialog>
      </Modal>
      {testScopeOpen && lake && (
        <TestLakeScopeDialog
          anchorLakeId={lake.id}
          onClose={() => setTestScopeOpen(false)}
          onConfirm={handleConfirmTestScope}
          confirming={startingTestChat}
        />
      )}
      <Modal open={confirmDiscardOpen} onClose={() => setConfirmDiscardOpen(false)}>
        <ModalDialog role="alertdialog" data-testid="datalake-discard-confirm" sx={{ maxWidth: '28rem' }}>
          <DialogTitle>Discard unsaved changes?</DialogTitle>
          <DialogContent>Your edits to this data lake have not been saved.</DialogContent>
          <DialogActions>
            <Button variant="solid" color="danger" onClick={discardAndClose} data-testid="datalake-discard-confirm-btn">
              Discard
            </Button>
            <Button
              variant="plain"
              color="neutral"
              onClick={() => setConfirmDiscardOpen(false)}
              data-testid="datalake-discard-keep-btn"
            >
              Keep editing
            </Button>
          </DialogActions>
        </ModalDialog>
      </Modal>
      <Modal open={confirmPublicOpen} onClose={() => setConfirmPublicOpen(false)}>
        <ModalDialog role="alertdialog" data-testid="datalake-publish-confirm" sx={{ maxWidth: '28rem' }}>
          <DialogTitle>Make this data lake public?</DialogTitle>
          <DialogContent>
            Every file in <b>{lake?.name}</b> becomes readable by all users across the app, in every organization. You
            stay the only person who can manage or add files, and you can switch it back to private at any time.
            {lakeFollowEnabled && (
              <Typography level="body-sm" sx={{ mt: 1 }} data-testid="datalake-publish-confirm-discover-note">
                People can find it in Discover and follow it. Its Discover card also shows up to three of its trusted
                research sites.
              </Typography>
            )}
          </DialogContent>
          <DialogActions>
            <Button
              variant="solid"
              color="danger"
              loading={setVisibility.isPending}
              data-testid="datalake-publish-confirm-btn"
              onClick={() => {
                if (!lake) return;
                setConfirmPublicOpen(false);
                runSave();
              }}
            >
              Make public
            </Button>
            <Button variant="plain" color="neutral" onClick={() => setConfirmPublicOpen(false)}>
              Cancel
            </Button>
          </DialogActions>
        </ModalDialog>
      </Modal>
    </>
  );
}
