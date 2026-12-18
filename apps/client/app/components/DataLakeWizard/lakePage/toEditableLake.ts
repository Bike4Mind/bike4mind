import { DEFAULT_DATA_LAKE_GROUNDING_MODE, DEFAULT_DATA_LAKE_ORIGIN } from '@bike4mind/common';
import type { ManageableDataLakeConfig } from '@bike4mind/common';
import type { EditableLake } from '../DataLakeSettingsModal';

/** The modal's form view of a list row; used by the manager panel and the lake page. */
export function toEditableLake(l: ManageableDataLakeConfig): EditableLake {
  return {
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
    ownerKind: l.ownerKind,
    isOwn: !!l.isOwn,
    status: l.status,
    embeddingSpendMicroUsd: l.embeddingSpendMicroUsd,
  };
}
