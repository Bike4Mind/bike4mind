import { useEffect, useRef, useState } from 'react';
import { toast } from 'sonner';
import {
  serverRefusalMessage,
  type LakeVisibilityChoice,
  useSetLakeVisibility,
  useUpdateDataLake,
} from '@client/app/hooks/data/dataLakes';
import { useActivatablePrompts } from '@client/app/hooks/data/useActivatablePrompts';
import { useFeatureFlags } from '@client/app/hooks/useAdminSettingsCache';
import { useAccounts } from '@client/app/components/Credits/AccountSelector';
import { useStartChatWithLakes } from '@client/app/hooks/useStartChatWithLake';
import {
  DEFAULT_DATA_LAKE_GROUNDING_MODE,
  DEFAULT_DATA_LAKE_ORIGIN,
  MIN_PASSAGE_TOKEN_TARGET,
  OVERSIZED_PASSAGE_TOKEN_THRESHOLD,
} from '@bike4mind/common';
import type { DataLakeGroundingMode, DataLakeOrigin, DataLakeStatus } from '@bike4mind/common';
import { gateWriteWidensReadership } from '@bike4mind/services/lakeGateWideningRule';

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
  /** Platform lakes take their visibility and read gate from the Platform section, never from this form. */
  ownerKind?: 'platform';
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

export const GATED_PUBLIC_REASON =
  "This lake has an access gate, so it can't be made public. Clear the gate to make it public.";

/**
 * Edit a lake's metadata (rename, description, access gate, visibility, editor-only config), shared by the
 * settings modal and the lake page's settings sheet. Gate fields are always sent, including when blank: the
 * backend reads '' as "remove this gate", so a lake gated by mistake can be returned to ungated. Ungated is
 * NOT world-readable - the lake falls back to its Visibility (private/organization/public), per
 * Private-by-default on the server.
 *
 * `researchDirty` joins the unsaved-changes check, so closing asks first when either form has edits.
 */
export function useLakeSettingsForm({
  lake,
  onClose,
  researchDirty = false,
}: {
  lake: EditableLake | null;
  onClose: () => void;
  researchDirty?: boolean;
}) {
  // Save toasts per call so it can say when a visibility change made in this form was refused.
  const updateLake = useUpdateDataLake({ notifySuccess: false });
  const setVisibility = useSetLakeVisibility();
  const { accounts, selectedAccount } = useAccounts();
  // Promotion targets the active account-switcher org, so the toggle is enabled only in a
  // Team context (a non-personal account selected) - matching what the create/visibility
  // calls actually send. `belongsToOrg` (is the user in any org at all) only shapes the hint.
  const activeOrg = selectedAccount && !selectedAccount.personal ? selectedAccount : undefined;
  const belongsToOrg = accounts.some(account => !account.personal);
  const canShareToOrg = !!activeOrg;
  // Tri-state visibility derived from the lake: public wins, else org scope, else private.
  const visibility: LakeVisibilityChoice = lake?.isPublic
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
  // What runs after the form closes from the discard confirm, e.g. a jump to another page tab.
  const afterCloseRef = useRef<(() => void) | null>(null);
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
  // Platform kill-switch: read only to explain a disabled toggle, never to hide it -
  // an owner who already opted in should still see and be able to see their own choice.
  const { EnableLakeMemory: lakeMemoryPlatformEnabled, EnableLakeFollow: lakeFollowEnabled } = useFeatureFlags([
    'EnableLakeMemory',
    'EnableLakeFollow',
  ]);

  // Seed the form once per opened lake, keyed on id (NOT the object): `lake` is derived from the
  // live list, so it changes identity on every refetch - keying on id keeps a background refresh
  // (e.g. after a visibility change) from clobbering in-progress edits.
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
    // Intentional id-keying: seed once per lake, not on every live-object refetch.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [lake?.id]);

  // Close the confirms whenever the edited lake changes or clears, so one can never linger over a
  // stale/nulled lake if the parent resets selection while it is open.
  useEffect(() => {
    // Reset-on-lake-change is the intent, so the setState here is deliberate.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setConfirmPublicOpen(false);
    setConfirmDiscardOpen(false);
    setVisibilityError(null);
    afterCloseRef.current = null;
  }, [lake?.id]);

  const isPlatform = lake?.ownerKind === 'platform';
  const fieldsDirty =
    !!lake &&
    !!seed &&
    (name !== seed.name ||
      description !== seed.description ||
      (!isPlatform && requiredUserTag !== seed.requiredUserTag) ||
      (!isPlatform && requiredEntitlement !== seed.requiredEntitlement) ||
      systemPrompt !== seed.systemPrompt ||
      injectPromptForReaders !== seed.injectPromptForReaders ||
      preferredSystemPromptId !== seed.preferredSystemPromptId ||
      groundingMode !== seed.groundingMode ||
      origin !== seed.origin ||
      lakeMemoryEnabled !== seed.lakeMemoryEnabled ||
      requiredPassageTokenTarget !== seed.requiredPassageTokenTarget);
  const settingsDirty = fieldsDirty || (!!lake && !isPlatform && draftVisibility !== visibility);
  // Escape, the backdrop and the close button all come through here; Cancel and a successful save
  // close directly, since both are the user deciding what happens to the edits. `then` runs once the
  // form has closed, after the confirm when there is one.
  const requestClose = (then?: () => void) => {
    if (settingsDirty || researchDirty) {
      afterCloseRef.current = then ?? null;
      setConfirmDiscardOpen(true);
      return;
    }
    onClose();
    then?.();
  };
  const discardAndClose = () => {
    const then = afterCloseRef.current;
    afterCloseRef.current = null;
    setDraftVisibility(visibility);
    setConfirmDiscardOpen(false);
    onClose();
    then?.();
  };
  const keepEditing = () => {
    afterCloseRef.current = null;
    setConfirmDiscardOpen(false);
  };
  const cancel = () => {
    setDraftVisibility(visibility);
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
    !isPlatform &&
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
    if (!isPlatform && draftVisibility === 'public' && visibility !== 'public') {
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
    const visibilityChanged = !isPlatform && draftVisibility !== visibility;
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
          // Sent even when blank - '' is the backend's "remove this gate" sentinel. Never for a
          // platform lake: the Platform section owns the gate and this form's draft may be stale.
          ...(isPlatform
            ? {}
            : { requiredUserTag: requiredUserTag.trim(), requiredEntitlement: requiredEntitlement.trim() }),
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
          // in LakeSettingsForm, which keeps the Select from silently resetting the value to '' before
          // we get here.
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

  const confirmPublic = () => {
    if (!lake) return;
    setConfirmPublicOpen(false);
    runSave();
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

  return {
    lake,
    fields: {
      name,
      setName,
      description,
      setDescription,
      requiredUserTag,
      setRequiredUserTag,
      requiredEntitlement,
      setRequiredEntitlement,
      systemPrompt,
      setSystemPrompt,
      injectPromptForReaders,
      setInjectPromptForReaders,
      preferredSystemPromptId,
      setPreferredSystemPromptId,
      groundingMode,
      setGroundingMode,
      origin,
      setOrigin,
      lakeMemoryEnabled,
      setLakeMemoryEnabled,
      requiredPassageTokenTarget,
      setRequiredPassageTokenTarget,
      draftVisibility,
      setDraftVisibility: (next: LakeVisibilityChoice) => {
        setVisibilityError(null);
        setDraftVisibility(next);
      },
    },
    visibility,
    visibilityError,
    visibilityPending: setVisibility.isPending,
    savePending: updateLake.isPending || setVisibility.isPending,
    hasGate,
    draftHasGate,
    canShareToOrg,
    belongsToOrg,
    activeOrgName: activeOrg?.name,
    lakeOrgName,
    activatablePrompts: activatablePrompts ?? [],
    promptsLoading,
    promptsFailed,
    lakeMemoryPlatformEnabled,
    lakeFollowEnabled,
    clearingUserTag,
    clearingEntitlement,
    targetInvalid,
    widensAsNonOwner,
    settingsDirty,
    saveDisabled: !name.trim() || targetInvalid || widensAsNonOwner,
    handleSave,
    cancel,
    requestClose,
    confirmDiscardOpen,
    discardAndClose,
    keepEditing,
    confirmPublicOpen,
    confirmPublic,
    cancelPublic: () => setConfirmPublicOpen(false),
    testScopeOpen,
    openTestScope: () => setTestScopeOpen(true),
    closeTestScope: () => setTestScopeOpen(false),
    startingTestChat,
    handleConfirmTestScope,
  };
}

export type LakeSettingsFormState = ReturnType<typeof useLakeSettingsForm>;
