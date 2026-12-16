import { IBaseRepository } from './BaseTypes';
import { IMongoDocument } from './common';
import type { IDataLake } from './DataLakeTypes';
import type { ResearchRunLevers } from './DataLakeResearchTypes';
import { LAKE_ACCESS_PRINCIPAL_KINDS, type LakeAccessPrincipalKind } from './LakeAccessEventTypes';
import type { LakeEventPageBefore } from './LakeMembershipChangeEventTypes';

// -- Lake Config Change Event ---------------------------------------------------------------
//
// The write-side twin of LakeAccessEventModel: one row per accepted CONFIG write, answering
// "who changed how this lake answers, what did they change it from and to, and which manage
// rung let them" (#1769). The read side records one turn; a config change alters every future
// answer for every reader of the lake, so the two want opposite retention - which is why this is
// a separate collection with its own lever rather than more fields on the access event. Types
// live here (not inline in the model) for the same reason as LakeAccessEventTypes: the services
// that record events cannot import @bike4mind/database.
//
// SCOPE: the event and its vocabulary. The owner-facing history that reads it is a later ticket;
// nothing surfaces these rows to a user yet.

/** Mirrors the read model's vocabulary deliberately (aliased, not re-declared, so the two can
 * never drift) - an audit reader learns one principal shape for both halves of the trail. */
export const LAKE_CONFIG_CHANGE_PRINCIPAL_KINDS = LAKE_ACCESS_PRINCIPAL_KINDS;
export type LakeConfigChangePrincipalKind = LakeAccessPrincipalKind;

/**
 * Which manage rung authorized the write, in `canManageLake`'s own ascending order. This is the
 * field that makes "a platform admin reconfigured a tenant's lake" visible AS SUCH rather than
 * inferable: every other rung belongs to someone with a standing relationship to the lake.
 *
 * `creator` and `grant-owner` are split even though `isEffectiveOwner` treats them as one, because
 * they answer different questions after a transfer: `creator` means the original author acting on
 * a lake that has never had an owner grant, `grant-owner` means whoever ownership was moved to.
 * `system` is for a write no principal drove (see the auto-activate action).
 *
 * MUST stay in sync with `resolveLakeManageRung` in b4m-core/services, which produces every rung
 * EXCEPT `system`. `system` comes from `recordLakeConfigChange` - either an explicit override (the
 * auto-activate path) or its fallback when no rung resolves - so grepping only the resolver will
 * not find where it originates.
 */
export const LAKE_MANAGE_RUNGS = [
  'platform-admin',
  'grant-owner',
  'creator',
  'grant-curator',
  'org-admin',
  'org-grant',
  'system',
] as const;
export type LakeManageRung = (typeof LAKE_MANAGE_RUNGS)[number];

/**
 * The operator action that produced the event, one per config-write service. Recorded alongside
 * the field diff because the diff alone is ambiguous: a `status` move to `archived` looks the same
 * whether an operator archived the lake or some future path wrote the field directly, and a
 * transfer moves no document field at all.
 */
export const LAKE_CONFIG_CHANGE_ACTIONS = [
  'update',
  'visibility',
  'transfer-ownership',
  /** A personal lake moved to platform ownership: owner grant, demotions, `ownerKind` and budget. */
  'transfer-to-platform',
  'archive',
  'unarchive',
  'delete',
  'restore',
  /**
   * draft -> active, requested on purpose by an owner or admin through `promoteDataLake` - the
   * only door onto `activateIfDraft`. Replaces the old implicit flip: `auto-activate`
   * below is kept for reading events recorded before this existed, but nothing emits it anymore.
   */
  'promote',
  /**
   * The reverse of `promote`: active -> draft, through `demoteDataLake`. Pulls the lake out of
   * grounding (checked live on `status === 'active'` at retrieval time, never cached), so this
   * takes effect on the lake's next lookup rather than needing its own settle window.
   */
  'demote',
  /**
   * The phase-2 hard delete, recorded when the purge is ACCEPTED rather than when the sweep
   * finishes (#1744). Deliberately NOT folded into `delete`: that verb is the recoverable phase-1
   * soft delete, and an audit trail that cannot distinguish the reversible request from the
   * irreversible one is telling the same lie the `status` field used to.
   *
   * This is also the ONLY audit record a purge leaves. `cleanupDeletedDataLake` records nothing,
   * and it deletes the lake, its files, chunks, batches and grants - but never this collection, so
   * an accept-time event is what survives to say the operation was requested at all.
   */
  'purge',
  /**
   * HISTORICAL ONLY: the old implicit draft -> active flip that used to run as a side
   * effect of a tag edit, a file toggle or a batch completion, always under the `system` rung
   * because nothing authorized it. No code path emits this anymore - `recomputeLakeStats` no
   * longer activates a draft lake on its own, and the deliberate replacement (`promote`) is
   * recorded under the rung that actually authorized it. Kept in the enum so a reader of an
   * existing event history can still resolve a historical row's action.
   */
  'auto-activate',
  /**
   * A grant WRITE on the lake's access-grant relation: `grant-access` creates or re-roles one
   * principal's grant, `revoke-access` removes it. Split from `transfer-ownership` because that
   * door moves ownership under its own narrower authority ladder and its own consent guard - these
   * two are the routine reader/curator sharing door, which refuses the `owner` role outright.
   */
  'grant-access',
  'revoke-access',
  /**
   * Ownership moved to the lake org's billing owner because the lake's CREATOR left the
   * organization, and no other owner grant remained to take over. Recorded by the departure path
   * (`lapseDepartedMemberLakeAccess`), always under the `system` rung: an org membership change
   * drove it, so no lake-side relationship authorized it.
   *
   * Deliberately NOT `transfer-ownership`: that is a door an owner walks through on purpose, under
   * its own narrower authority ladder and consent guard, and it DEMOTES the prior owner to curator
   * rather than dropping them. Nobody requested this one, and the prior owner keeps nothing - the
   * whole point is that their access has lapsed. Also not `grant-access`, which refuses the `owner`
   * role outright. An audit that could not tell a deliberate handover from an automatic succession
   * would be hiding the only fact that matters here: why the owner changed without anyone asking.
   */
  'membership-succession',
  /**
   * A producer-proposed source cleared the acquisition queue into the lake, recorded under
   * whichever rung reviewed it. Split from `decline-proposal`/`restore-proposal` below for the same
   * reason `grant-access`/`revoke-access` are split from each other: one uniform action per verb the
   * reviewer actually took, rather than a status field the reader would have to re-derive.
   */
  'approve-proposal',
  /**
   * A proposed source entered the lake because a research config's trusted-site rule admitted it,
   * with no reviewer. Its own literal so the history never reads as a person's approval; the config
   * and the matched site are named in the change entry.
   */
  'auto-approve-proposal',
  /** The reviewer's decline of a proposed source. See `approve-proposal`. */
  'decline-proposal',
  /**
   * Undoes a decline, putting the tombstone back in the pending queue (`restoreDataLakeProposal`).
   * Deliberately its own literal, not `restore` above - that one is the unrelated lake-undelete
   * action, and collapsing the two would render as the same label for two different things a
   * reviewer never confuses in the product.
   */
  'restore-proposal',
  /**
   * A saved research run configuration (#1682) was created, edited or removed. One action per verb
   * a curator actually took, matching the proposal-review split above - not a status field the
   * reader would have to re-derive.
   */
  'create-research-config',
  'update-research-config',
  'delete-research-config',
  /**
   * A research run was queued from a saved configuration. Recorded at REQUEST time (the human who
   * clicked Run), split from `complete-research-run` below because the two happen at unrelated
   * times - a run can sit `queued`/`running` for a while before either finishing or failing.
   */
  'start-research-run',
  /**
   * A queued run reached an outcome (completed OR failed - the value carries which, see
   * `researchRunChange`). Recorded from the background executor, which has no human actor behind
   * it - always under the `system` rung (the same rung `membership-succession` stamps, and the
   * retired `auto-activate` did), but unlike `membership-succession` there is no principal at all
   * here, not even a triggering user kept alongside the forced rung.
   */
  'complete-research-run',
  /**
   * The lake was created. Its `changes` are the initial configuration, recorded as unset -> value,
   * so the history starts where the lake did rather than at its first edit.
   */
  'create',
  /**
   * An upload batch settled (see `uploadBatchChange`). One row per BATCH, never per file: per-file
   * moves live in LakeMembershipChangeEvent, whose volume this history is not built to carry.
   * Recorded from the guarded batch finalize, the cancel route and the stuck-batch reconciler, at
   * most once per batch (`claimUploadHistory`), attributed to the batch's uploader. Not recorded:
   * a batch the client marks `failed` (nothing landed) and batches cancelled by a lake archive or
   * delete cascade (the archive/delete row covers those).
   */
  'upload-files',
  /** A platform admin changed who may read a platform lake (isPublic, required tag, required entitlement). */
  'platform-access',
  /** A platform admin released a platform lake, making its access settings take effect. */
  'release',
  /** A platform admin pulled a released platform lake back to Private. */
  'pull-back',
  /** A platform admin set or cleared a platform lake's monthly research budget. */
  'platform-budget',
] as const;
export type LakeConfigChangeAction = (typeof LAKE_CONFIG_CHANGE_ACTIONS)[number];

/**
 * Every `IDataLake` field, classified as audited or not. A TOTAL map keyed by `keyof IDataLake`,
 * exactly like `LAKE_FIELD_VISIBILITY` in redactLakeForActor.ts and for the same reason: a list of
 * strings cannot notice an ABSENCE, so a new config field would simply never be audited and nobody
 * would find out. Keyed this way, a field added to the entity and classified nowhere is a COMPILE
 * error here, which is the only forcing function that actually works.
 *
 * `excluded` is for fields no operator chooses and which steer no answer: the content stats, the
 * teardown bookkeeping stamps, the cost meter and the lake-memory lease. They change constantly and
 * a history full of them would bury the changes that matter.
 */
export const LAKE_CONFIG_FIELD_AUDIT = {
  name: 'audited',
  slug: 'audited',
  description: 'audited',
  systemPrompt: 'audited',
  injectPromptForReaders: 'audited',
  preferredSystemPromptId: 'audited',
  groundingMode: 'audited',
  requiredPassageTokenTarget: 'audited',
  fileTagPrefix: 'audited',
  datalakeTag: 'audited',
  requiredUserTag: 'audited',
  requiredEntitlement: 'audited',
  organizationId: 'audited',
  isPublic: 'audited',
  auditQueryTextEnabled: 'audited',
  lakeMemoryEnabled: 'audited',
  status: 'audited',
  origin: 'audited',
  // Immutable by design (it anchors the membership prefix arm), so this is a tripwire rather than
  // an expected row: if it ever moves, the audit says so instead of the change passing unseen.
  createdByUserId: 'audited',
  // The actor stamp is the WHO of the very write being recorded - the event already carries it as
  // `principalId`, so auditing it too would put a redundant row in every single change.
  lastUpdatedByUserId: 'excluded',
  fileCount: 'excluded',
  totalSizeBytes: 'excluded',
  totalChunkedChars: 'excluded',
  embeddingSpendMicroUsd: 'excluded',
  lastSyncAt: 'excluded',
  // Sweep bookkeeping, not an operator choice - see IDataLake.lastHealthCheckedAt.
  lastHealthCheckedAt: 'excluded',
  // Sweep bookkeeping, not an operator choice - see IDataLake.lastInconsistencyScanAt.
  lastInconsistencyScanAt: 'excluded',
  filesDeletedAt: 'excluded',
  filesArchivedAt: 'excluded',
  purgeClaimId: 'excluded',
  purgeStartedAt: 'excluded',
  lakeMemoryExtractionAt: 'excluded',
  lakeMemoryCoverageGeneration: 'excluded',
  lakeMemoryCoverageScopeKey: 'excluded',
  lakeMemoryPassStartedAt: 'excluded',
  lakeMemoryCursor: 'excluded',
  // The purge itself is audited as its own event (LAKE_MEMORY_PURGED); a config row for the fence
  // stamp would duplicate it.
  lakeMemoryPurgedAt: 'excluded',
  // Derived, not configuration: a detector's output and its timestamp. An owner changing them is not
  // a config change, and auditing them would put document excerpts in the config history.
  inconsistencyReport: 'excluded',
  inconsistencyComputedAt: 'excluded',
  // Run bookkeeping, not an operator choice - the same class as lakeMemoryExtractionAt above.
  modelInconsistencyRunAt: 'excluded',
  lakeMemoryRehomeAt: 'excluded',
  // Connect-flow bookkeeping the server sets and clears, never an operator edit.
  pendingConnector: 'excluded',
  // Platform-owner bookkeeping and admin levers; ownerKind, the release switch and the budget are operator choices.
  ownerKind: 'audited',
  releasedAt: 'audited',
  researchBudgetMonthlyUsd: 'audited',
} as const satisfies Record<keyof IDataLake, 'audited' | 'excluded'>;

/** The audited keys as a precise literal union, derived from the map so the two cannot drift. */
export type LakeConfigDocumentField = {
  [K in keyof typeof LAKE_CONFIG_FIELD_AUDIT]: (typeof LAKE_CONFIG_FIELD_AUDIT)[K] extends 'audited' ? K : never;
}[keyof typeof LAKE_CONFIG_FIELD_AUDIT];

/**
 * The runtime list the differ iterates and the schema enumerates, DERIVED from the map above so
 * there is exactly one source of truth. Key order is insertion order, which only affects the order
 * changes appear within one event.
 */
export const LAKE_CONFIG_DOCUMENT_FIELDS = (
  Object.keys(LAKE_CONFIG_FIELD_AUDIT) as (keyof typeof LAKE_CONFIG_FIELD_AUDIT)[]
).filter(field => LAKE_CONFIG_FIELD_AUDIT[field] === 'audited') as readonly LakeConfigDocumentField[];

/**
 * Fields stored as a bounded FINGERPRINT (presence, length, hash) instead of a literal
 * before/after. The test is not "is this a string" but "is this uncapped free text an editor
 * writes": `systemPrompt` is uncapped by both its schema and its request validator, and it is
 * withheld from readers precisely because it steers every answer the lake gives, so a verbatim
 * before AND after on every edit would turn this collection into a second, longer-lived copy of
 * the most sensitive editor-only field on the lake.
 *
 * `description` is deliberately NOT here: it is capped at 2000 chars by the request schema and is
 * already reader-visible (see READER_LAKE_FIELDS), so storing it literally leaks nothing that is
 * not already served, and its literal value is what makes the history readable.
 */
export const LAKE_CONFIG_FINGERPRINTED_FIELDS = ['systemPrompt'] as const satisfies readonly (keyof IDataLake)[];

/**
 * A DERIVED field, not a document one: ownership lives in `DataLakeAccessGrant` rows, so a
 * transfer moves nothing on the lake itself. Recording it as an ordinary field change keeps the
 * history one uniform "field: before -> after" list instead of a special case per action.
 */
export const LAKE_CONFIG_DERIVED_FIELD_EFFECTIVE_OWNER = 'effectiveOwnerUserId';

/**
 * A DERIVED field, like the effective owner above and for the same reason: a grant write moves a
 * row in `DataLakeAccessGrant`, never a field on the lake, so `diffLakeConfig` can never see it.
 * Its value names the principal as well as the role (see `grantChange`), because "who" is the
 * whole content of an access change - a bare `reader -> undefined` would say nothing an owner
 * could act on.
 */
export const LAKE_CONFIG_DERIVED_FIELD_ACCESS_GRANT = 'accessGrant';

/**
 * A DERIVED field, like the two above: the reviewed row lives in `DataLakeProposal`, never on the
 * lake document, so `diffLakeConfig` can never see it. Its value carries the source url (see
 * `proposalReviewChange`), because the action alone (`approve-proposal`/`decline-proposal`/
 * `restore-proposal`) says WHAT a reviewer decided but not WHICH queued source it was decided on.
 */
export const LAKE_CONFIG_DERIVED_FIELD_PROPOSAL_REVIEW = 'proposalReview';

/**
 * A DERIVED field, like the three above: a saved research configuration lives in its own
 * `DataLakeResearchConfig` collection, never on the lake document, so `diffLakeConfig` can never
 * see it. Its value carries the config's name (see `researchConfigChange`).
 */
export const LAKE_CONFIG_DERIVED_FIELD_RESEARCH_CONFIG = 'researchConfig';

/**
 * A DERIVED field for a research run's lifecycle (started -> completed/failed), which lives in its
 * own `DataLakeResearchRun` collection. Its value carries the run's own QUERY - not the config's
 * name, since the background executor that records the outcome half only ever has the run's
 * levers snapshot, never the config document - and which lifecycle point it reached (see
 * `researchRunChange`).
 */
export const LAKE_CONFIG_DERIVED_FIELD_RESEARCH_RUN = 'researchRun';

/**
 * A DERIVED field for a finished upload batch, which lives in `DataLakeBatch`. Its value carries the
 * batch's file counts (see `uploadBatchChange`).
 */
export const LAKE_CONFIG_DERIVED_FIELD_UPLOAD = 'upload';

/**
 * The derived fields that record an EVENT rather than a setting's move: their `before` is always
 * unset and the whole content is the `after` value. A consumer renders the value alone; a
 * "not set -> ..." framing would describe a prior state that never existed.
 */
export const LAKE_CONFIG_EVENT_VALUE_FIELDS: readonly LakeConfigChangeField[] = [
  LAKE_CONFIG_DERIVED_FIELD_PROPOSAL_REVIEW,
  LAKE_CONFIG_DERIVED_FIELD_RESEARCH_CONFIG,
  LAKE_CONFIG_DERIVED_FIELD_RESEARCH_RUN,
  LAKE_CONFIG_DERIVED_FIELD_UPLOAD,
];

export const LAKE_CONFIG_CHANGE_FIELDS: readonly LakeConfigChangeField[] = [
  ...LAKE_CONFIG_DOCUMENT_FIELDS,
  LAKE_CONFIG_DERIVED_FIELD_EFFECTIVE_OWNER,
  LAKE_CONFIG_DERIVED_FIELD_ACCESS_GRANT,
  LAKE_CONFIG_DERIVED_FIELD_PROPOSAL_REVIEW,
  LAKE_CONFIG_DERIVED_FIELD_RESEARCH_CONFIG,
  LAKE_CONFIG_DERIVED_FIELD_RESEARCH_RUN,
  LAKE_CONFIG_DERIVED_FIELD_UPLOAD,
];
export type LakeConfigChangeField =
  | LakeConfigDocumentField
  | typeof LAKE_CONFIG_DERIVED_FIELD_EFFECTIVE_OWNER
  | typeof LAKE_CONFIG_DERIVED_FIELD_ACCESS_GRANT
  | typeof LAKE_CONFIG_DERIVED_FIELD_PROPOSAL_REVIEW
  | typeof LAKE_CONFIG_DERIVED_FIELD_RESEARCH_CONFIG
  | typeof LAKE_CONFIG_DERIVED_FIELD_RESEARCH_RUN
  | typeof LAKE_CONFIG_DERIVED_FIELD_UPLOAD;

/**
 * Compile-time pin: every field `UpdateDataLakeRequestInput` can write MUST be audited. Without it
 * a new settable field would land unaudited and its edits would be invisible in the history. The
 * assertion lives here rather than in the schema package because this is the list that has to grow.
 * (It no longer also gates the WRITE - see the raw-equality no-op test in updateDataLake.)
 */
export type LakeConfigAuditCoversEveryUpdatableField<TUpdatableField extends LakeConfigChangeField> = TUpdatableField;

/**
 * The scalar shapes a bounded field's before/after can take. An ABSENT key means the field was
 * unset on that side - which is also how the diff records a clear, because the config surface has
 * three spellings of "not set" (`undefined`, `null`, `''`) that mean the same thing to every read
 * path, and a history that distinguished them would report a change on a PUT that cleared an
 * already-clear gate. `null` stays in the union because the collection can hold one from a
 * hand-written row; `diffLakeConfig` never produces it.
 */
export type LakeConfigLiteralValue = string | number | boolean | null;

export const LAKE_CONFIG_CHANGE_VALUE_KINDS = ['literal', 'fingerprint'] as const;
export type LakeConfigChangeValueKind = (typeof LAKE_CONFIG_CHANGE_VALUE_KINDS)[number];

/**
 * A LONG free-text field described without reproducing it. `systemPrompt` is uncapped and is the
 * single most sensitive editor-only field on a lake; copying its before AND after into an audit
 * row on every edit would make this collection a second, longer-lived copy of it. The fingerprint
 * answers what an audit actually needs - did it exist, how big was it, is this the same text as
 * some other version - without ever being the text. Same identifiers-not-payload line the read
 * side draws for chunk text.
 */
export interface ILakeConfigTextFingerprint {
  /** False for unset/null/blank (whitespace-only counts as blank, matching redactLakeForActor). */
  present: boolean;
  /** Unicode CODE POINTS, not UTF-16 units, so the number means the same thing for every script. */
  length: number;
  /** Truncated SHA-256 hex of the trimmed text; empty string when `present` is false. Equality
   * across two events means the same prompt, which is what makes a revert legible. */
  hash: string;
}

/**
 * A bounded field's move. `before`/`after` stay optional because an ABSENT key means "unset on
 * that side" - that is how a set and a clear are both legible without a sentinel value.
 */
export interface ILakeConfigLiteralChange {
  field: LakeConfigChangeField;
  kind: 'literal';
  before?: LakeConfigLiteralValue;
  after?: LakeConfigLiteralValue;
  /** True when a string value was capped at LAKE_CONFIG_VALUE_MAX_CHARS, so a reader can tell a
   * stored-and-complete value from a stored-and-clipped one rather than guessing. */
  truncated?: boolean;
}

/**
 * A long free-text field's move, described without reproducing it. Both fingerprints are REQUIRED:
 * a fingerprint is computable for an absent value too (`present: false`), so there is no state
 * where one side is unknown - which is what lets a consumer render the row without a null check.
 */
export interface ILakeConfigFingerprintChange {
  field: LakeConfigChangeField;
  kind: 'fingerprint';
  beforeFingerprint: ILakeConfigTextFingerprint;
  afterFingerprint: ILakeConfigTextFingerprint;
}

/**
 * A REAL discriminated union, not one object with four optional keys: narrowing on `kind` has to
 * actually give a consumer the fields that arm carries, or the discriminant buys nothing and the
 * history UI ends up writing non-null assertions for states the producer can never emit.
 * The kind is a property of the FIELD (see LAKE_CONFIG_FINGERPRINTED_FIELDS), not of the values.
 */
export type ILakeConfigFieldChange = ILakeConfigLiteralChange | ILakeConfigFingerprintChange;

/** What a config event is about, for the rows whose subject is an entity rather than a lake field. */
export const LAKE_CONFIG_EVENT_TARGET_KINDS = ['researchConfig', 'proposal', 'file'] as const;
export type LakeConfigEventTargetKind = (typeof LAKE_CONFIG_EVENT_TARGET_KINDS)[number];

export interface ILakeConfigEventTarget {
  kind: LakeConfigEventTargetKind;
  id: string;
}

/** A research-config lever or one of the schedule settings that sit beside the levers. */
export type LakeConfigLeverName =
  keyof ResearchRunLevers | 'name' | 'cadence' | 'reviewBacklogLimit' | 'schedulePaused';

/**
 * One lever's move as a value, the machine-readable twin of the prose line in `changes`. A feed
 * address is stored in its redacted form here: the full value lives only in the short-lived config
 * snapshot, because this row is kept for years and a private feed's query string can carry a token.
 */
export interface ILakeConfigLeverChange {
  lever: LakeConfigLeverName;
  before: unknown;
  after: unknown;
}

export interface ILakeConfigChangeEvent {
  principalKind: LakeConfigChangePrincipalKind;
  principalId: string;
  /**
   * Set when a key/agent principal acted for a human, so the human stays findable without
   * conflating the two identities in `principalId`.
   *
   * POPULATED on both halves of the trail. The read side has resolved it since #1663 - see
   * `resolveAuditPrincipal`, spread into `recordLakeAccessEvent` by every lake-read route, which
   * records an API-key read under the KEY's id with the key's owner here. The config side resolves
   * it the same way, from the same helper, at the four config-write routes: `ManageActor` carries an
   * optional `auditPrincipal` the routes attach, so a key-driven reconfiguration is no longer
   * recorded as though the owning human performed it by hand.
   *
   * Absent for an ordinary session write (the human IS `principalId`) and for a `system` write that
   * no principal drove, so a consumer must still treat it as optional.
   */
  onBehalfOfUserId?: string;
  /**
   * The LAKE's org scope at the time of the write, not the actor's - it is what an org-wide
   * "show me every config change on our lakes" query filters on, and the actor's own org is
   * recoverable from their user record. Absent for a personal (org-less) lake. When the write
   * MOVED the scope, the before/after is in `changes` under `organizationId`; this field holds
   * the value the lake carried going in.
   */
  organizationId?: string;
  /** Single lake, unlike the read event's `resolvedLakeIds`: a config write always names one. */
  dataLakeId: string;
  manageRung: LakeManageRung;
  action: LakeConfigChangeAction;
  /**
   * Only the fields that actually MOVED. Never empty on a persisted event: a write that changed
   * nothing records nothing at all (see recordLakeConfigChange).
   *
   * A caveat worth knowing before reading a history as complete: a config write only produces an
   * event where the audit repository is WIRED. The seven config-write services require it (their
   * adapters make it non-optional, so a route cannot forget it), but `recomputeLakeStats` - which
   * emits `auto-activate` - takes it optionally because it has many callers, and the ones outside
   * the lake/file/batch doors record nothing. So an empty history means "no recorded change",
   * which for the config surface is the same thing and for auto-activate is not quite.
   */
  changes: ILakeConfigFieldChange[];
  /** The entity this row is about. Absent on rows written before it existed and on lake-level rows. */
  target?: ILakeConfigEventTarget;
  /** Structured lever moves for a research-config write. Absent on old rows and on other actions. */
  leverChanges?: ILakeConfigLeverChange[];
  /** The file an approve or auto-approve admitted, so the admission can be traced to its proposal. */
  admittedFabFileId?: string;
  /** This row reverses that event. Set by Undo, and by nothing else. */
  undoesEventId?: string;
  /** Computed at write time from the floor-clamped retention; TTL-indexed. */
  expiresAt: Date;
}

export interface ILakeConfigChangeEventDocument extends ILakeConfigChangeEvent, IMongoDocument {}

export interface RecordLakeConfigChangeInput {
  principalKind: LakeConfigChangePrincipalKind;
  principalId: string;
  /** The human a key/agent acted for; see the note on `ILakeConfigChangeEvent`. */
  onBehalfOfUserId?: string;
  organizationId?: string;
  dataLakeId: string;
  manageRung: LakeManageRung;
  action: LakeConfigChangeAction;
  changes: ILakeConfigFieldChange[];
  target?: ILakeConfigEventTarget;
  leverChanges?: ILakeConfigLeverChange[];
  admittedFabFileId?: string;
  undoesEventId?: string;
  /** A pre-minted id for the row, for a writer that must name it before the row is written. */
  eventId?: string;
  /** The platform-configured retention (days), if the caller resolved it; unconditionally clamped
   * to the floor inside `record()` regardless of what is passed here. */
  retentionDays?: number;
}

/**
 * A principal resolved by a ROUTE, for an audited write it is about to drive. Derived from the event
 * input rather than re-declared, so the two cannot drift.
 *
 * Exists because `baseApi()` admits either a session or a `b4m_live_` API key: the acting `userId`
 * alone cannot distinguish a human editing in the app from a key acting on their behalf, and only the
 * route can tell them apart. Lives in common (not services) because the route that resolves it and
 * the service that records it sit on opposite sides of that boundary.
 */
export type LakeAuditPrincipal = Pick<
  RecordLakeConfigChangeInput,
  'principalKind' | 'principalId' | 'onBehalfOfUserId'
>;

/**
 * Read/append only by construction: no update or delete is exposed, matching the access event's
 * repository. An audit row is a claim about something that already happened - editing one is never
 * a legitimate operation, so the capability simply does not exist here.
 */
export interface ILakeConfigChangeEventRepository extends Pick<
  IBaseRepository<ILakeConfigChangeEventDocument>,
  'find' | 'findOne' | 'findById' | 'count'
> {
  record(input: RecordLakeConfigChangeInput): Promise<ILakeConfigChangeEventDocument>;
  listByLake(lakeId: string, opts?: { limit?: number }): Promise<ILakeConfigChangeEventDocument[]>;
  /**
   * The lake's `approve-proposal` and `auto-approve-proposal` rows strictly older than `before`,
   * newest first. Not `restore-proposal`, which carries `admittedFabFileId` but undoes an approval.
   */
  listAdmissionsBefore(lakeId: string, page: LakeEventPageBefore): Promise<ILakeConfigChangeEventDocument[]>;
}

type AssertTrue<T extends true> = T;

/**
 * COMPILE-TIME GUARD on the append-only shape above: widening this interface (to `IBaseRepository`,
 * say) would hand every caller `update`/`delete` on an audit collection, and the concrete class DOES
 * inherit both from BaseRepository at runtime - the narrow type is the only thing withholding them.
 *
 * Asserted HERE rather than in a test: the packages exclude test files from tsconfig and vitest
 * transpiles without typechecking, so a `@ts-expect-error` inside a spec is never evaluated by
 * anything. A type-level assertion in a real source file is; adding a method to the interface
 * without adding it to this list fails the build.
 */
export type LakeConfigChangeEventRepositoryIsAppendOnly = AssertTrue<
  Exclude<
    keyof ILakeConfigChangeEventRepository,
    'record' | 'listByLake' | 'listAdmissionsBefore' | 'find' | 'findOne' | 'findById' | 'count'
  > extends never
    ? true
    : false
>;
