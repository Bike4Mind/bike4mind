import type { LakeInconsistencyScanSummary } from '../../constants/corpusInconsistency';
import { IBaseRepository, type IMongoDocument } from '.';
import type { DataLakeGroundingMode } from '../../constants/dataLakes';
import type { ILakeUsageSummary } from './UsageEventTypes';
import type { LakeManageRung } from './LakeConfigChangeEventTypes';
import type { ApiKeyCompletionSource } from '../analytics';

// ── Data Lake Status ────────────────────────────────────────────────────────

/**
 * Lake lifecycle. Stable states (draft/active/archived/deleted) plus transitional
 * states (archiving/unarchiving/restoring/deleting/purging) that exist to drive UI and make a crashed
 * mid-operation observable.
 *
 * draft <-> active is a DELIBERATE, two-way move: `promoteDataLake` publishes a draft (the only
 * door onto `activateIfDraft` below) and `demoteDataLake` reverses it. Neither fires as a side
 * effect of adding content - a draft lake that fills up with files stays a draft, excluded from
 * grounding, until an owner or admin explicitly promotes it. Restoring an archived or
 * deleted lake still lands unconditionally on `active`, which is how an empty lake can end up
 * active without ever passing through an explicit promote.
 *

 * `purging` is the one transitional state that is NOT recoverable by retrying the same action:
 * it is claimed the moment a phase-2 hard delete is ACCEPTED (#1744), before the background
 * sweep runs, so that `listDeletedDataLakes` stops offering Restore on a lake whose
 * destruction is already irreversible. Everything else that reads `status` must treat it as
 * "going away", never as a lake to act on.
 */
export const DATA_LAKE_STATUSES = [
  'draft',
  'active',
  'archiving',
  'archived',
  // Two transitional statuses for the two reversal axes, deliberately NOT one shared 'restoring'.
  // They used to be the same value, and because each axis admits its own status for crash re-entry,
  // an unarchive and a restore-from-deleted could both hold it and both settle 'active' - a
  // terminal settle conditional on the claimed status passes for BOTH claimants and so cannot
  // separate them. Distinct values make the two axes mutually exclusive at the claim.
  'unarchiving',
  'restoring',
  'deleting',
  'deleted',
  'purging',
] as const;

/**
 * Derived from the constant above, NOT a parallel union: the mongoose enum imports that same
 * constant, so a status added here reaches the schema by construction. A hand-maintained second
 * list would type-check either way (an annotation proves each entry is valid, never that all are
 * present) and then reject the write at runtime.
 */
export type DataLakeStatus = (typeof DATA_LAKE_STATUSES)[number];

/**
 * Statuses a slug lookup (`findBySlug` / `findBySlugAmongIds`) never resolves. The lake keeps
 * reserving its slug (create still disambiguates past it, and restore needs it back), but reaching
 * it by slug would let writes land on a lake the user deleted. By-id lookups are unaffected.
 * Hiding a lake from slugs does not 404 a slug request; it falls through to the next same-slug
 * lake the caller can reach. So the manage and write routes under `pages/api/data-lakes/[id]/` take
 * ids only (`assertLakeAccessById` and its siblings), and `deleting` stays resolvable so that the
 * doors still addressed by slug (reads, the public v1 file routes) do not fall through any earlier.
 * Slug status does not keep writes off a `deleting` lake. The ingest doors gate on
 * `isLakeIngestable`; the tag-write doors (tag toggle, createFabFile, file PATCH, presigned upload)
 * and the PDF ingest script do not check status.
 */
export const DATA_LAKE_SLUG_UNRESOLVABLE_STATUSES = ['deleted', 'purging'] as const satisfies readonly DataLakeStatus[];

/**
 * Stable (non-transitional) lake statuses - a lake sitting in one of these is at rest, not
 * mid-operation. Load-bearing as the INPUT to `DATA_LAKE_TRANSITIONAL_STATUSES` below, which is
 * what drives the needs-attention list; it is not itself a filter any list path applies.
 */
export const DATA_LAKE_STABLE_STATUSES = [
  'draft',
  'active',
  'archived',
  'deleted',
] as const satisfies readonly DataLakeStatus[];

/**
 * Derived as the complement of the stable set, NOT a hand-listed second tuple: a status added to
 * `DATA_LAKE_STATUSES` without being declared stable becomes transitional by construction, so it
 * shows up in the needs-attention list rather than falling out of every list. Every list path asks
 * for a disjoint set of stable statuses, so a lake left here by a crashed lifecycle call renders
 * nowhere else.
 */
export const DATA_LAKE_TRANSITIONAL_STATUSES: readonly DataLakeStatus[] = DATA_LAKE_STATUSES.filter(
  s => !(DATA_LAKE_STABLE_STATUSES as readonly DataLakeStatus[]).includes(s)
);

export const DATA_LAKE_ORIGINS = ['curated', 'connector-fed'] as const;

/**
 * Derived from the constant above, NOT a parallel union - the mongoose enum imports that same
 * constant, so a value added here reaches the schema by construction.
 */
export type DataLakeOrigin = (typeof DATA_LAKE_ORIGINS)[number];

/** The connectors a lake can be created for (see IDataLake.pendingConnector). */
export const DATA_LAKE_PENDING_CONNECTORS = ['github', 'googleDrive'] as const;

export type DataLakePendingConnector = (typeof DATA_LAKE_PENDING_CONNECTORS)[number];

export type TransitionalRetryAction = 'archive' | 'unarchive' | 'restore' | 'delete';

/**
 * The lifecycle action that re-enters and settles a lake stranded in each transitional status. Each
 * of these services re-admits its own transitional status for exactly this crash re-entry, so the
 * retry is the SAME call that stranded it, not a repair path.
 *
 * Two statuses are deliberately absent, and both mean "do not offer a retry":
 * - `purging`, per the irreversibility note on `DATA_LAKE_STATUSES` above - its sweep is already
 *   accepted and the cleanup route refuses it, so there is nothing to retry.
 * - `restoring`, which is not axis-unique. Both reversal axes admit it as a claim SOURCE
 *   (claimRestoring and claimUnarchiving), so the status alone cannot say which one stranded the
 *   lake, and the two recoveries are not interchangeable - see `resolveRetryAction`.
 *
 * Read it through `resolveRetryAction` below rather than indexing this table directly.
 */
export const TRANSITIONAL_RETRY_ACTION = {
  archiving: 'archive',
  unarchiving: 'unarchive',
  deleting: 'delete',
} as const satisfies Partial<Record<DataLakeStatus, TransitionalRetryAction>>;

/**
 * The retry action a transitional status implies on its own, or `undefined` when the status alone
 * does not determine one. Not for callers deciding whether to offer Retry - use
 * `resolveRetryAction`, which also answers for `restoring`.
 */
const retryActionForStatus = (status: DataLakeStatus): TransitionalRetryAction | undefined =>
  (TRANSITIONAL_RETRY_ACTION as Partial<Record<DataLakeStatus, TransitionalRetryAction>>)[status];

/**
 * The action that settles a stranded lake, or `undefined` when no safe retry exists and the row
 * must be listed read-only. The single predicate both "may this row offer Retry" and "what does
 * Retry post" read, so a lake can never be offered a retry the service would then misapply.
 *
 * Resolved from the lake, not from the status, because of `restoring`: it is the pre-split shared
 * value, so a lake holding it may be stranded on EITHER axis, and running the wrong recovery is
 * unrecoverable rather than merely refused. The delete-axis restore gates its file update on
 * `deletedAt` while clearing the lake's `filesArchivedAt` regardless, so an archive-axis lake put
 * through it keeps every file's `archivedAt` and loses the stamp naming them - a lake reading
 * `active` whose files nothing can reach, with no route back (unarchive refuses an `active` lake).
 * The mirror holds on the other axis.
 *
 * The sweep marks are the axis evidence, and they are read in ORDER, not compared: `filesDeletedAt`
 * decides on its own. That mark is written only by `claimFilesDeletedAt`, reached only from
 * `deleteDataLake`, which settles the lake to `deleted`; it is cleared only by
 * `restoreDeletedDataLake`'s settle, which lands the lake on `active`. So an `archived` lake - the
 * only source an archive-axis `restoring` can have come from - cannot be carrying it. Both marks
 * together is therefore not ambiguous but the ORDINARY archive-then-delete lake, and `restore` is
 * the call built for it: it clears `deletedAt` bounded by `filesDeletedAt` and `archivedAt` bounded
 * by `filesArchivedAt` in the same pass.
 *
 * Only NEITHER mark is unprovable (a crash before the mark claim, or a pre-mark-field lake), and
 * such a lake gets NO retry - it is still surfaced, so a human can look, which is the whole point
 * of the needs-attention list.
 */
export const resolveRetryAction = (lake: {
  status: DataLakeStatus;
  filesArchivedAt?: Date | null;
  filesDeletedAt?: Date | null;
}): TransitionalRetryAction | undefined => {
  if (lake.status !== 'restoring') return retryActionForStatus(lake.status);
  if (lake.filesDeletedAt) return 'restore';
  return lake.filesArchivedAt ? 'unarchive' : undefined;
};

/**
 * How long a lake may sit in this transitional status before it counts as stranded rather than
 * busy. Measured against `updatedAt`, which is the only status-move signal on the document today -
 * any other write to the lake bumps it too, so a background writer touching a mid-transition lake
 * can reset this clock. A dedicated `statusChangedAt` stamped by each lifecycle claim is the
 * durable fix.
 *
 * Two values, because the transitional statuses do not share one execution ceiling. Four of them
 * run inline in the request Lambda, capped at 60 seconds (infra/web.ts), so five minutes is well
 * past any window in which one can still legitimately be in flight. `purging` is the exception: it
 * is claimed at accept time and swept on the data-lake cleanup consumer, whose queue allows a
 * 12-minute visibility timeout x 3 attempts (infra/queues.ts), so a healthy sweep of a large lake -
 * or one SQS is legitimately retrying - can still be running more than half an hour in. Flagging
 * that would cry wolf on a normal path in a list whose whole value is that a row in it means
 * something is wrong, and `purging` is offered no retry to act on anyway.
 */
export const strandedCutoffMsFor = (status: DataLakeStatus): number =>
  status === 'purging' ? 40 * 60_000 : 5 * 60_000;

/**
 * One lake stranded mid-lifecycle, as `listTransitionalDataLakes` and the needs-attention list
 * render it. Deliberately narrower than the archived/deleted views' redacted documents: the only
 * affordance offered on such a row is a retry, so the consumer needs the name to recognize the
 * lake, the status to know what to retry, and the id to retry with - nothing else, and so nothing
 * to redact.
 *
 * `updatedAt` is a `Date` in-process and an ISO string once it has crossed the wire; both shapes
 * are declared because both are real and `new Date(...)` takes either.
 *
 * `retryAction` is resolved SERVER-side (see `resolveRetryAction`) because for `restoring` it needs
 * the lake's sweep marks, which this narrow shape deliberately does not carry. Absent means the row
 * is read-only: either the operation cannot be retried at all, or its axis is not provable.
 */
export interface TransitionalDataLakeSummary {
  id: string;
  name: string;
  slug: string;
  fileTagPrefix: string;
  status: DataLakeStatus;
  updatedAt: Date | string;
  retryAction?: TransitionalRetryAction;
}

/**
 * The statuses that may take NEW files: a draft (its first batch) or an active lake. Every ingest
 * door shares this one list - the web batch-create and presign doors, the Slack door, the Drive
 * connect door, the Drive ingest queue guard, and proposal approval - so admitting a future status
 * is a decision made here, once, rather than at six call sites that each open-coded it.
 */
export const LAKE_INGESTABLE_STATUSES = ['draft', 'active'] as const satisfies readonly DataLakeStatus[];

/**
 * The statuses whose files the product actually puts in front of a user: browse (`listDataLakes`
 * and `listAllDataLakes`, and so `GET /api/files/byIds`, plus `buildAccessibleQuery`'s default)
 * admits both, which is what lets a draft lake's file be attached in the workbench.
 *
 * Every one of those reads this constant, as does the ATTACHMENT door's opt-in
 * (`findActiveByUserTagsAndEntitlements`'s `includeDraftLakes`), so the two cannot drift: an
 * attachment lookup narrower than the door that admitted the file silently drops it. Do not
 * restate the list as a literal at a browse site.
 * Retrieval/semantic search is deliberately NOT in this set - it stays `active`-only, because an
 * unpublished lake must not become ground truth for a question the user never pointed at it.
 */
export const LAKE_ATTACHABLE_STATUSES = ['draft', 'active'] as const satisfies readonly DataLakeStatus[];

/**
 * Statuses a lake leaves the per-user lake count in: it is on its way out or already gone. Every
 * other status counts, archived included, because an archived lake still holds its files.
 */
export const LAKE_UNCOUNTED_STATUSES = ['deleting', 'deleted', 'purging'] as const satisfies readonly DataLakeStatus[];

/**
 * `code` on the 403 a lake create gets when its creator is at the per-user lake cap. Clients key
 * on it to show the refusal as final (no retry), since retrying cannot succeed until a lake goes.
 */
export const DATA_LAKE_LIMIT_REACHED_CODE = 'DATA_LAKE_LIMIT_REACHED';

/**
 * `code` on the 403 a lake create or connector connect gets when the plan gate is on and the caller
 * holds no paid standing (apps/client/server/entitlements/lakePlanGate.ts).
 */
export const DATA_LAKE_PLAN_REQUIRED_CODE = 'DATA_LAKE_PLAN_REQUIRED';

/** Refusal codes that a retry cannot clear: the user has to change something first. */
export const DATA_LAKE_ENTITLEMENT_REFUSAL_CODES: readonly string[] = [
  DATA_LAKE_LIMIT_REACHED_CODE,
  DATA_LAKE_PLAN_REQUIRED_CODE,
];

type LakeIngestableStatus = (typeof LAKE_INGESTABLE_STATUSES)[number];

/**
 * Narrows, so a caller that has proven a lake ingestable keeps that in the type. The cast is on the
 * ARRAY, not the value: casting the value would erase the guard this exists to provide.
 */
export const isLakeIngestable = (status?: DataLakeStatus): status is LakeIngestableStatus =>
  (LAKE_INGESTABLE_STATUSES as readonly (DataLakeStatus | undefined)[]).includes(status);

/**
 * Fails closed: only an explicit 'connector-fed' passes, so an absent or unexpected origin is
 * refused rather than silently admitted. Shared by both origin gates - the Drive bind door
 * (drive-sync.ts) and the unattended-ingest guard (authorizeLakeWrite.ts) - so they read the
 * same fact with the same polarity.
 */
export const acceptsConnectorContent = (origin?: DataLakeOrigin): boolean => origin === 'connector-fed';

/**
 * True for the `gh-<hex>:` prefix a GitHub connector lake is created with (minted in
 * apps/client/pages/api/data-lakes/github-connect.ts): an internal key, so UI chips hide it.
 */
export const isGeneratedLakeTagPrefix = (lake: { fileTagPrefix?: string; origin?: DataLakeOrigin }): boolean =>
  lake.origin === 'connector-fed' && /^gh-[0-9a-f]+:$/.test(lake.fileTagPrefix ?? '');

/**
 * What a terminal lifecycle settle may write alongside the status it settles on: the spent
 * file-sweep marks it clears, and the actor stamp from `lakeConfigWriteStamp`. Deliberately narrow
 * - a settle records the OUTCOME of a transition, so widening this to arbitrary lake fields would
 * make it a general update that happens to be conditional.
 *
 * The mark fields are `null`-only, never a Date: a settle clears a spent stamp, and the only writer
 * that may SET one is the set-if-unset claim (`claimFilesArchivedAt`/`claimFilesDeletedAt`).
 */
export type LakeSettleFields = {
  status: DataLakeStatus;
  filesArchivedAt?: null;
  filesDeletedAt?: null;
  lastUpdatedByUserId?: string;
};

/** Per-batch policy for files whose content hash already exists in the lake. */
export type ConflictResolution = 'skip' | 'update' | 'duplicate';

/**
 * Inputs that decide which lakes a caller REACHES, shared by every query built on the retrieval reach
 * arms (retrieval, browse, the identity-scoped excluded-lake count) so a new arm input is declared
 * once and cannot be wired into only some of them.
 */
export interface ReachArmsOpts {
  grantedLakeIds?: string[];
  orgGrantedLakes?: Record<string, string[]>;
  /**
   * Lakes to withhold from the CREATOR arm: ones the caller created but no longer effectively
   * owns (`resolveEffectiveOwnerIds`). Pre-resolved by the caller via `supersededOwnLakeIdsForTurn`,
   * the same seam `grantedLakeIds` uses, because the answer lives in the grant collection. It
   * narrows ONLY that arm - a superseded creator who still holds a grant, the lake's tag, or its
   * entitlement keeps reaching it through the arm that actually authorizes them. Absent leaves the
   * arm at bare creator provenance, which over-matches once ownership has moved.
   */
  supersededOwnLakeIds?: string[];
}

/**
 * The acting principal, resolved from auth - never from the request body/query.
 * Used by the single lake access gate (assertLakeAccess).
 */
export interface AccessContext {
  userId: string;
  isAdmin: boolean;
  userTags: string[];
  /**
   * Authoritative org membership (normalized string ids), resolved at context construction
   * from the organization documents' owner + users[] ACL (findMembershipOrgIds) - never from
   * user.organizationId, which is the "currently selected org" display preference and must
   * not be an authorization input (#1674). Empty array = member of no organization.
   */
  organizationIds: string[];
  /**
   * Orgs the caller holds admin RIGHTS in (billing owner / manager with a users[] row), resolved
   * app-side via `organizationRepository.findIdsWithAdminRights` and injected here (same pre-resolved
   * seam as `entitlementKeys`; core never imports the Organization model). An org admin may MANAGE any
   * lake scoped to one of these orgs - the org-manageable rung in `canManageLake`. Distinct from
   * `organizationIds` above: that set is MEMBERSHIP (which orgs the caller may READ), this one is
   * admin RIGHTS (which orgs the caller may MANAGE) - a member is not an admin. Neither is
   * `user.organizationId`, the selected-org display preference, which is never an authorization
   * input (#1674). Optional - absent -> no org-admin rung (back-compat).
   */
  administeredOrgIds?: string[];
  /**
   * Live Spaces the caller belongs to, resolved app-side (empty while `EnableSpaces` is off). A
   * reader grant to one of these reaches the caller. Optional - absent -> no Space grants.
   */
  spaceIds?: string[];
  /**
   * Caller's resolved entitlement keys (subscription- + tag-derived), resolved app-side
   * and injected here - core never imports the resolver or the Subscription model (same
   * seam as the retrieval path's `DataLakeAccessContext.entitlementKeys`). The management
   * gates grant on EITHER a matching `requiredUserTag` OR a matching `requiredEntitlement`.
   * Optional - absent -> tag-only matching (back-compat for any caller not threading it).
   *
   * Intentionally distinct from `DataLakeAccessContext` (retrieval): this type also carries
   * `userId`/`isAdmin`/`organizationIds` for the owner/org bypass that retrieval doesn't need.
   */
  entitlementKeys?: string[];
}

// ── Data Lake ───────────────────────────────────────────────────────────────

export interface IDataLake {
  /** Human-readable name, e.g. "Sales Intelligence" */
  name: string;
  /** URL-safe unique identifier, e.g. "acme-sales" */
  slug: string;
  /** Optional description of the data lake's purpose and contents */
  description?: string;
  /**
   * Optional per-lake system prompt, so a lake can carry its own answering instructions.
   * Injected RETRIEVAL-SCOPED: it rides only on turns that actually retrieved content from
   * this lake, on both channels - forced retrieval (KnowledgeRetrievalFeature) and the
   * model-driven knowledge tools (prependRetrievedLakePrompts) - resolved by
   * getAccessibleDataLakePrompts and rendered with the renderDataLakePromptSection defenses.
   * Injected only for TRUSTED actors: the lake's creator, a member of the lake's organization (the
   * #1674 governance path - see isTrustedForInjection), the holder of an owner/curator GRANT on it
   * (#2495), or a manager admitted to a scoped session via `preauthorizedLakeIds`. A user who
   * reaches the lake only by a tag, an entitlement, or a `reader` grant reads it WITHOUT this
   * prompt, unless the lake opts in via `injectPromptForReaders` AND that user's session explicitly
   * scopes to the lake. Note the org arm is membership, not manage rights - so "trusted" is deliberately
   * curator-or-above for the GRANT arm specifically, not a property of the whole rule. The org
   * prompt stays authoritative on conflict. Editable
   * only via canManageLake and withheld from non-managers by the server; uncapped, matching
   * the other system prompts in the codebase. Absent/empty = no per-lake prompt.
   */
  systemPrompt?: string;
  /**
   * Manager-set opt-in: `systemPrompt` also steers a READER who reaches the lake by its
   * `requiredUserTag` / `requiredEntitlement`, but only on a session scoped to this lake
   * (`session.retrievalTags`). That scope is produced any of several ways: the `lakeScope` picker
   * or a `dataLakeId` create seed at session creation, a direct write of `retrievalTags` (session
   * update), or derivation from a lake file attached to an otherwise-unscoped session - attaching
   * one of the lake's files counts as consent too. It is always the session OWNER's scope, honored
   * only on the owner's own turns (never a share's or a teammate's) - so an opted-in lake can never
   * steer a turn that merely happened to retrieve from it, or a turn acting on someone else's
   * session - see the READER OPT-IN arm in getAccessibleDataLakePrompts. Reader-visible, so a
   * reader can see a prompt is active. Has no effect on a lake with no tag/entitlement gate.
   * Absent = false.
   */
  injectPromptForReaders?: boolean;
  /**
   * Optional preferred registry system prompt for this lake, by `promptId` (e.g. 'triage_router').
   * When a session is created FOR this lake (see resolveLakeSessionDefaults), this seeds the
   * session's `systemPromptId` unless the caller set one explicitly - so a corpus ships with the
   * prompt it was tuned against, and the router's "pair it with a lake" precondition holds by
   * construction.
   *
   * DELIBERATELY DISTINCT from `systemPrompt` above, because the two are opposite kinds of thing:
   * `systemPrompt` is free-text answering guidance injected ADDITIVELY at request time (plural -
   * every trusted, retrieved lake contributes a block); this is a SINGULAR session-mode prompt id
   * that suppresses the generic identity prompt, so it is resolved ONCE at create time (a request-
   * time, multi-lake resolution would have no sound tie-break and would flicker the session's system
   * message turn to turn). Validated against the session-activatable allowlist at the write boundary.
   * Editor-only (see LAKE_FIELD_VISIBILITY); absent/empty = no preferred prompt.
   */
  preferredSystemPromptId?: string;
  /**
   * How this lake's attached corpus is grounded into a chat turn - a DELIBERATE product choice
   * (`inline` | `retrieve` | `auto-by-size`), not a side effect of who is asking. This exists
   * because inline-vs-retrieve otherwise falls out of a per-file CASL read: a lake OWNER gets the
   * corpus inlined while an entitlement-only READER matches no read arm and gets retrieval-only -
   * the same lake, opposite behavior. Resolved ONCE when a session is created FOR this lake
   * (resolveLakeSessionDefaults -> session.corpusGroundingMode) and enforced by the completion
   * path's corpus defer plan, which generalizes the size-only #1438 rule to honor this mode.
   *
   * Absent = the default (DEFAULT_DATA_LAKE_GROUNDING_MODE = 'retrieve'), applied at the resolver
   * so lakes predating this field ground the same as new ones. Editor-only (see
   * LAKE_FIELD_VISIBILITY): a reader gets its EFFECT, never reads the setting.
   */
  groundingMode?: DataLakeGroundingMode;
  /**
   * The chunk passage target in TOKENS this lake REQUIRES of its member files (#1662). This is a
   * CONSTRAINT, not an override: chunk policy is resolved at file-OWNER altitude (see the scoped
   * `DefaultChunkSize` setting), because chunks are keyed per FabFile and shared by every consumer
   * of that file. A file whose effective chunk target does not equal this - including a file tagged
   * into two lakes whose requirements disagree - is REPORTED as a conflict (see IFabFile.
   * chunkPolicyConflict), never silently re-chunked to satisfy one lake at another's or a
   * non-member's expense. Absent/`null` = the lake imposes no chunk requirement (the common case);
   * `null` is the explicit clear sentinel written by updateDataLake, undefined is never-set.
   */
  requiredPassageTokenTarget?: number | null;
  /**
   * What the last cross-document detection run reported about ITSELF (#2242), and when it ran.
   *
   * A SUMMARY, never the findings. Each finding is a `DataLakeFinding` row, keyed so re-detecting a
   * known problem updates it instead of duplicating it; what stays here is only what describes the
   * pass (`sampled`, `memberCount`, the exact `countsByKind`) and so belongs to no single row. See
   * `LakeInconsistencyScanSummary` for why the findings must not also be stored here.
   *
   * STORED rather than computed on read, because detection needs chunk TEXT and lake health is
   * forbidden from scanning the chunk collection (#1665 measured that as ruinous at connector scale).
   * So a pass writes it here and health renders what it finds, the same separation `converge` uses
   * between planning and executing. Null means "never run", which the surface must distinguish from
   * "run and found nothing". Moves only when a run SUCCEEDS - `lastInconsistencyScanAt` is the stamp
   * that moves on every attempt.
   */
  inconsistencyReport?: LakeInconsistencyScanSummary | null;
  inconsistencyComputedAt?: Date | null;
  /**
   * Last time the scheduled detection sweep ATTEMPTED this lake (`lakeInconsistencySweep`), stamped
   * whether the pass succeeded or failed, and the sweep's fairness key - it scans `status: 'active'`
   * lakes oldest-attempted-first (null/never-scanned sorts first), so a fleet larger than one run's
   * cap drains across runs instead of the same `_id` prefix being rescanned forever.
   *
   * Deliberately NOT `inconsistencyComputedAt`, which would otherwise serve as the same key: that
   * one dates the stored summary, so stamping it on a failed pass would date a summary the failed
   * pass never wrote. Same split, and the same reasoning, as `lastHealthCheckedAt`.
   */
  lastInconsistencyScanAt?: Date | null;
  /** Tag prefix for all files in this data lake, must end with ":" (e.g. "acme:") */
  fileTagPrefix: string;
  /** Auto-computed meta-tag: "datalake:<slug>" */
  datalakeTag: string;
  /**
   * User must have this tag to access the data lake's files. Absent/empty means no tag gate -
   * NOT world-readable: access then falls back to visibility (owner-only, org, or public) per
   * Private-by-default. Set at create, and changeable or removable later (updateDataLake takes
   * '' as the clear sentinel).
   */
  requiredUserTag?: string;
  /**
   * Generic capability: user must hold this entitlement key (e.g. "<product>:pro") to
   * access the lake's files, evaluated against the caller's RESOLVED entitlement keys
   * (subscription-derived + tag-derived). Independent of `requiredUserTag` - access is
   * granted if the user satisfies ANY declared requirement; a lake declaring neither is
   * ungated, which is not the same as public (see `requiredUserTag`). Values are namespaced
   * (must contain ":") and stored normalized (lowercase). Product-neutral: any lake may set it.
   */
  requiredEntitlement?: string;
  /** User who created this data lake */
  createdByUserId: string;
  /**
   * The last principal to write this lake's CONFIGURATION - server-set from the authenticated
   * actor at the service boundary, never client input (it is absent from
   * UpdateDataLakeRequestInput, so secureParameters drops a supplied value). `createdByUserId`
   * never moves on an update, so without this nothing records WHO: `timestamps` advances
   * `updatedAt` and no field says by whom.
   *
   * Written by every CONFIG-write service - updateDataLake, setLakeVisibility,
   * transferLakeOwnership, promoteDataLake/demoteDataLake, and the archive/unarchive +
   * delete/restore lifecycle pairs - so the answer holds for the whole config surface, not just
   * the metadata PUT. Lifecycle stamps only on
   * the TERMINAL transition, one stamp per operator action rather than one per intermediate hop.
   *
   * Deliberately NOT stamped: createDataLake already records its actor as createdByUserId, and a
   * lake nobody has reconfigured should read as exactly that rather than as self-updated; file
   * membership (addFileToLake/removeFileFromDataLake) changes the lake's CONTENT rather than its
   * configuration and is attributed per file; recomputeLakeStats is UNATTRIBUTED BY DESIGN rather
   * than operator-free (a tag edit, a file toggle or a batch completion drives it, it moves only
   * the cached counts, and it deliberately never writes this stamp); the lake-memory
   * lease is genuine headless bookkeeping; and resetEmbeddingSpend moves a cost meter, not an
   * answering behavior. So this reads as "who last changed how this lake is configured", never
   * "who last touched this lake in any way".
   *
   * A stamp, not a history: it is overwritten by the next write and answers only "who last
   * touched this". Editor-only (see LAKE_FIELD_VISIBILITY). Absent on a lake nobody has
   * reconfigured - which includes both a newly created lake and one untouched since this field
   * existed; the two are indistinguishable here, and the config-change event is what separates them.
   */
  lastUpdatedByUserId?: string;
  /** Organization scope (optional - if set, only org members can manage) */
  organizationId?: string;
  /**
   * Third owner kind beside user and organization. A platform lake is owned by the platform system
   * principal, never by a person; `createdByUserId` stays as provenance only. Absent on every
   * personal and organization lake.
   */
  ownerKind?: 'platform';
  /** When a platform lake was released to its readers. Absent while it is still private. */
  releasedAt?: Date;
  /** Monthly research spend cap in USD for a platform lake. Absent falls back to the admin default. */
  researchBudgetMonthlyUsd?: number;
  /**
   * Public opt-in (default false): when true the lake is directory-listed and readable by
   * ANY authenticated user, across all orgs - it bypasses the org prerequisite and the
   * Private-by-default rule. The entitlement/tag gate is STILL respected (defense in depth),
   * but publishing a gated lake is refused at the write path (setLakeVisibility), so a public
   * lake is normally gate-less/open. Owner/admin management is unchanged. Mirrors the tri-state
   * `LakeVisibility`: private (no org, not public) | organization (org-scoped) | public.
   */
  isPublic?: boolean;
  /**
   * Per-lake opt-in (default false) to logging the natural-language QUERY TEXT behind a
   * retrieval, alongside the always-on access event (see LakeAccessEventModel). Off by default
   * because query text is simultaneously the most useful field for a customer and the most
   * sensitive - without this gate the audit log would become a second copy of the corpus plus a
   * record of everyone's questions. Read as the caller's INTENT: the actual write only happens
   * when EVERY lake a retrieval call resolved has opted in (unanimity), never partially. Exposed
   * to a reader (see LAKE_FIELD_VISIBILITY) so the people whose questions may be logged can see
   * that the lake records them. Flipping this off does not retro-delete already-written query
   * text - it expires on its own (shorter) retention clock.
   */
  auditQueryTextEnabled?: boolean;
  /** Whether this data lake is active or archived */
  status: DataLakeStatus;
  /** Cached file count (updated on upload/delete) */
  fileCount?: number;
  /** Cached total size in bytes (updated on upload/delete) */
  totalSizeBytes?: number;
  /**
   * Cached sum of member files' chunkedCharCount (Unicode code points of chunked text) -
   * the retrievable-content denominator for lake health (#1666). Recomputed with
   * fileCount/totalSizeBytes by recomputeLakeStats; never incremented in place.
   */
  totalChunkedChars?: number;
  /**
   * Lifetime embedding spend attributed to this lake, in integer micro-USD (1e-6 USD - a
   * single chunk can cost well under a cent). Reserved atomically BEFORE each provider
   * embedding call via tryAddEmbeddingSpend, so it can slightly overcount on a crash between
   * reserve and call, never undercount. Enforces the dataLakeEmbeddingBudgetPerLakeUsd lever.
   */
  embeddingSpendMicroUsd?: number;
  /** Last time files were synced/uploaded to this data lake */
  lastSyncAt?: Date;
  /**
   * Last time the scheduled lake health sweep graded this lake (`lakeHealthSweep`), stamped
   * whether the grading succeeded or failed. Doubles as the sweep's fairness key: it scans
   * `status: 'active'` lakes oldest-checked-first (null/never-checked sorts first), so a fleet
   * larger than one run's cap drains across runs instead of the same prefix by `_id` being
   * regraded forever while the tail is never reached. Not touched by anything else.
   */
  lastHealthCheckedAt?: Date | null;
  /**
   * The exact `deletedAt` stamp phase-1 delete wrote on this lake's members, so restore can
   * un-delete that batch and nothing else. Not a time window: it is matched by EQUALITY, which is
   * what keeps a file the creator deleted independently - before OR during the deleted window -
   * from riding back in. Claimed set-if-unset, so two overlapping teardowns agree on one stamp
   * instead of the loser recording a mark no row carries; restore clears it.
   *
   * Absent on a lake torn down before this field existed, which restores unbounded (the old
   * behavior) rather than restoring nothing.
   */
  filesDeletedAt?: Date | null;
  /**
   * The exact `archivedAt` stamp archive wrote on this lake's members, so restore (after a
   * delete of an already-archived lake) can clear that batch's archive marker and nothing
   * else's - mirrors `filesDeletedAt` but on the archive axis. Matched by EQUALITY: a
   * prefix-sharing sibling lake's own archive of that same file (a different stamp) is never
   * touched, provided the sibling archived first - `archiveByDataLakeTag` only ever stamps
   * `archivedAt: null` rows, so whichever lake archives a shared file first owns its marker.
   * Claimed set-if-unset; cleared by unarchive (so a later re-archive gets a fresh stamp, not a
   * stale reused one) and by a restore that clears it.
   *
   * The key is a wall-clock `Date`, not a unique token - equality is a best-effort ownership test,
   * not a guarantee, and two lakes claiming in the same millisecond would collide (same design as
   * `filesDeletedAt`, not new to this field). A stamp that ends up naming zero rows (an empty lake,
   * or a concurrent sibling/same-lake claim that swept the shared rows first) is kept, not cleared
   * back to null - clearing it would read downstream as "pre-field legacy" and unarchive that lake
   * unbounded, freeing whatever a sibling or a co-owning lake legitimately holds under its own
   * stamp. An orphaned stamp naming nothing is the safe value: bounding a later unarchive to it
   * also matches nothing, which is correct for a lake with nothing of its own to restore.
   *
   * Absent on a lake archived before this field existed (or one whose members already carry an
   * unstamped `archivedAt` for any other reason). `restoreDeletedDataLake` (the delete axis)
   * leaves that archive marker exactly as it is instead of guessing at a batch it cannot prove.
   * `unarchiveDataLake` cannot do the same - unarchiving IS the operation that clears `archivedAt`
   * - so an absent stamp there falls back to the pre-this-field behavior of unarchiving every
   * member in scope unbounded; a prefix- or meta-tag-sharing sibling's own archived member is only
   * safe from that fallback once both lakes carry a real stamp. `archiveDataLake` skips claiming a
   * fresh stamp in the legacy case too (see its own `hasUnstampedArchive` guard) rather than
   * recording a mark that would name none of the pre-existing archived rows.
   */
  filesArchivedAt?: Date | null;
  /**
   * Which accept request holds the `purging` claim - see `claimPurging`. Set with the claim and
   * retained on failed enqueue; restore rotates it to fence delayed messages.
   */
  purgeClaimId?: string;
  /** Durable fence: started cleanup cannot be released for restore. */
  purgeStartedAt?: Date;
  /**
   * Per-lake opt-in to lake memory: gates BOTH extraction-on-ingest and recall injection for
   * this lake specifically. `EnableLakeMemory` (the platform setting) gates whether the option is
   * available at all; this field is the per-lake choice underneath it. Default false, so a lake opts in
   * only when both a platform admin and a lake manager agree. Disabling retains the built profile
   * (recall simply stops); it does not purge - purge is a separate, explicit action.
   */
  lakeMemoryEnabled?: boolean;
  /**
   * Lake-memory producer (#1440) bookkeeping - server-managed, never client input.
   *
   * A concurrency LEASE, not a status: a run stamps it to claim the lake and clears it when done, so a
   * second near-simultaneous batch finalize that finds a fresh stamp skips its (LLM-billed, redundant)
   * extraction. A lease rather than a boolean so a crashed run frees itself once the stamp ages past the
   * lease window, without needing a reconciler. Absent/null = no run holds the lease.
   */
  lakeMemoryExtractionAt?: Date | null;
  lakeMemoryCoverageGeneration?: string | null;
  lakeMemoryCoverageScopeKey?: string | null;
  lakeMemoryPassStartedAt?: Date | null;
  /** Source-walk position, not evidence of successful extraction; source receipts determine paid work. */
  lakeMemoryCursor?: string | null;
  /**
   * Purge FENCE for the lake-memory producer - server-managed, never client input. Stamped by an
   * explicit memory purge, and monotonic (a later purge always moves it forward).
   *
   * An extraction run snapshots this at claim time and re-reads it before each document; a value that
   * has MOVED means a purge landed mid-run, so the run stops writing and does not persist a
   * continuation cursor. Without the fence a purge is not durable: the in-flight run keeps appending
   * facts under a fresh key after the shred (so "erased" facts reappear), and its end-of-slice
   * bookkeeping rewrites the very cursor the purge cleared, leaving the next build to resume mid-lake
   * and skip every document the purged scan had already passed.
   *
   * Absent/null = never purged. It is NOT a completion stamp and says nothing about what the lake
   * currently knows - the ledger is the only source for that.
   */
  lakeMemoryPurgedAt?: Date | null;
  /**
   * Who is allowed to fill this lake. A DECLARATION by the owner, not a record of what happened:
   * `curated` refuses unattended ingest, `connector-fed` admits it. Read by the unattended arm of
   * assertCanWriteDataLakeTags and by the Drive connect door, which refuses to bind a folder to a
   * curated lake. A new lake is curated unless the creating request declares otherwise, which the
   * wizard does when a Drive folder was already picked.
   */
  origin: DataLakeOrigin;
  /**
   * The connector this lake was created to be fed by, recorded at create time and cleared when a
   * connection of either kind binds. Lets recovery UI name the right source for an abandoned
   * connect. Server-set only, never request input. Absent on lakes that predate the field or were
   * never created for a connector - both read as "unknown", so no migration is needed.
   */
  pendingConnector?: DataLakePendingConnector;
  /**
   * Model-driven inconsistency detection (#3057) bookkeeping - server-managed, never client input.
   *
   * A concurrency LEASE with exactly the semantics of `lakeMemoryExtractionAt`, and held for the same
   * reason: the run behind it reads the lake's documents through an LLM, so a second concurrent run
   * is billed real money to rediscover what the first is already finding. A lease rather than a
   * boolean so a crashed run frees itself once the stamp ages past the lease window. Absent/null = no
   * run holds it.
   *
   * NOT a completion stamp. A finding's own `lastSeenAt` on its `DataLakeFinding` row is the only
   * record of when detection last produced anything, and `GET /findings?detector=model` is how it is
   * read - the same distinction `lakeMemoryExtractionAt` draws against the memory ledger.
   */
  modelInconsistencyRunAt?: Date | null;
  /**
   * Write FENCE for the lake's memory ledger - server-managed, never client input. A lease with the
   * semantics of `lakeMemoryExtractionAt`: held while the lake's memory rows move to a new owner, and
   * a lease rather than a boolean so a crashed holder frees itself once the stamp ages out. Every
   * lake-memory writer refuses (retryably) while a fresh stamp is present. Absent/null = not held.
   */
  lakeMemoryRehomeAt?: Date | null;
}

export interface IDataLakeDocument extends IDataLake, IMongoDocument {
  /**
   * Required-but-undefinable on a stored lake, unlike the optional field on `IDataLake`, so that
   * owner resolution can demand the key and a projection that dropped it fails to compile.
   */
  ownerKind: 'platform' | undefined;
}

export interface IDataLakeRepository extends IBaseRepository<IDataLakeDocument> {
  findByIds(ids: string[]): Promise<IDataLakeDocument[]>;
  /**
   * Resolve a lake by slug. Slug is unique only per scope (organizationId), so pass the
   * caller's membership set to disambiguate: a lake in one of the caller's own orgs is
   * preferred, falling back to an org-less lake with that slug. Without a set, only
   * org-less lakes match. Never returns a lake in `DATA_LAKE_SLUG_UNRESOLVABLE_STATUSES`.
   */
  findBySlug(slug: string, organizationIds?: string[]): Promise<IDataLakeDocument | null>;
  /**
   * Resolve a lake by slug, restricted to a specific candidate id set (#2425). The caller's
   * last-resort arm: when `findBySlug`'s own-org/org-less lookup misses, a real owner/curator
   * grant on a lake in a non-member org is still legitimate access, so the caller (typically
   * `assertLakeAccess`, via `grantedLakeReachFor`) resolves the grant-held id set itself and tries
   * it here - keeping the decision of WHEN to pay for that extra grants lookup in the service
   * layer, not hidden inside this repository method. Sorted by `_id` so two candidates sharing a
   * slug (e.g. two independent `transferLakeOwnership` calls into different non-member orgs)
   * resolve to the same winner every time. Excludes `DATA_LAKE_SLUG_UNRESOLVABLE_STATUSES` like
   * `findBySlug`.
   */
  findBySlugAmongIds(slug: string, ids: string[]): Promise<IDataLakeDocument | null>;
  /** Resolve a lake by its globally-unique join meta-tag (`datalake:<slug>` / `datalake:<org>:<slug>`). */
  findByDatalakeTag(datalakeTag: string): Promise<IDataLakeDocument | null>;
  /**
   * Batched `findByDatalakeTag`, for callers holding a whole lake set (the tag-count surface):
   * one read instead of one per lake. Lakes with no document are simply absent from the result,
   * so the caller must key by `datalakeTag` rather than assume a positional match.
   */
  findByDatalakeTags(datalakeTags: string[]): Promise<IDataLakeDocument[]>;
  findActiveByUserTags(userTags: string[]): Promise<IDataLakeDocument[]>;
  /**
   * Entitlement-aware variant of `findActiveByUserTags`: active lakes the user can reach by
   * a matching `requiredUserTag`, a matching `requiredEntitlement` (against the caller's
   * resolved entitlement keys), or - for a gateless ORG lake - membership in its org. Plus
   * the caller's OWN lakes (owner bypass). Mirrors the HTTP path's `findAccessible`.
   *
   * `organizationIds` is the hard org prerequisite: org-less lakes stay reachable cross-org
   * (curated opti/help); an org-scoped lake only resolves for a caller who is a MEMBER of that
   * org (owner + `users[]` ACL - see `IOrganizationRepository.findMembershipOrgIds`, #1674).
   * Empty/absent never widens access - it collapses every org arm to its org-less-only form.
   *
   * `userId` is the owner bypass + the Private-by-default rule: a lake with NO org and NO
   * gate is owner-only (not world-readable). Supply it on every user-facing retrieval call;
   * omit only for owner-agnostic lookups (then gateless org-less lakes match no one).
   *
   * `opts.grantedLakeIds` / `opts.orgGrantedLakes` are the explicit-grant arms, resolved by the
   * caller exactly as `findAccessible`'s are (`grantedLakeReachFor`) and keeping retrieval in step
   * with browse: a transferred/delegated owner who can open a lake can also ground on it. A
   * USER-principal grant IS the authorization and bypasses the org and requirement constraints;
   * `orgGrantedLakes` is keyed by the GRANTING org and bypasses only the requirement, so an org
   * grant can never reach a lake outside the org that issued it. Empty/absent adds no arm and
   * cannot widen anything.
   *
   * Callers do NOT all resolve the same grant set. Retrieval and browse pass the full reach from
   * `grantedLakeReachFor`; getDataLakePrompts.ts (the injection path) supplies only
   * `grantedLakeIds` since #2495, resolved with `includeReaders = false` and NO membership org ids
   * - owner/curator USER grants alone, so `orgGrantedLakes` is always empty there. That narrowing
   * is a permanent security floor, not a cutover lag: a reader's read access must never become
   * authority to write instructions into another user's system prompt. So a lake present in these
   * arms on the retrieval side may legitimately be absent from them on the injection side, and the
   * two must not be assumed to move together.
   */
  findActiveByUserTagsAndEntitlements(
    userTags: string[],
    entitlementKeys: string[],
    organizationIds?: string[] | null,
    userId?: string | null,
    opts?: ReachArmsOpts & {
      /**
       * Widens the status filter from `active` alone to `LAKE_ATTACHABLE_STATUSES` (draft +
       * active) - the set browse already admits. Opt-in and OFF by default, because it is an
       * access widening that only ONE caller class is entitled to: the ATTACHMENT doors, where
       * the user has explicitly named a file the product already showed them and let them attach.
       * Retrieval and semantic search must leave it unset - an unpublished lake is not
       * ground truth for a question the user never pointed at it.
       *
       * Widens ONLY the status filter. Every other arm - org prerequisite, requirement gate,
       * grants, owner bypass - applies unchanged, so this can never surface a draft lake the
       * caller could not have reached had it been published.
       */
      includeDraftLakes?: boolean;
    }
  ): Promise<IDataLakeDocument[]>;
  /**
   * Count-only companion to `findActiveByUserTagsAndEntitlements` (#3055). Account-wide: active
   * lakes the caller can see exist - by org membership, administering the org, or public listing - but whose own
   * `requiredUserTag`/`requiredEntitlement` gate they hold neither of. Excludes lakes reached
   * through the owner or grant bypass (those are never "excluded"; the resolver restores them
   * regardless of the gate) and gateless lakes (never a candidate for THIS count - they resolve
   * for every org member). With `restrictToTags` the question changes to "which of these named
   * lakes can the caller not reach at all", so a private or other-org lake counts too.
   *
   * NEVER RETURNS A LAKE DOCUMENT, deliberately - a `countDocuments`, not a `find`. This method
   * exists solely to measure denial for a caller-facing count; it must never become a second way
   * to read a lake's fields, or the resolver's read-side stays a stricter gate than this one.
   */
  countGateExcludedLakes(
    userTags: string[],
    entitlementKeys: string[],
    organizationIds: string[] | undefined,
    userId: string | undefined,
    opts?: ReachArmsOpts & {
      /**
       * Restricts the count to lakes whose `datalakeTag` is in this list - the per-turn-scoped
       * question "of exactly these lakes, how many can the caller not reach" for a caller that named
       * specific lakes by identity, as opposed to the whole-account question this method otherwise
       * answers. Counts a named lake the caller cannot reach even when it carries no gate the caller
       * lacks (private, other-org), but only within what the caller could already see unless
       * `callerMaySeeAllLakes` is set. Absent or empty runs the unrestricted, account-wide count.
       */
      restrictToTags?: string[];
      /**
       * Only read with `restrictToTags`. True for a caller who may already see every lake exist
       * (an admin), so the count also covers named lakes outside their org that are neither public
       * nor theirs. Absent or false keeps a visibility prerequisite (public, in the caller's org,
       * or created by the caller) so the count cannot confirm a lake the caller could not see.
       */
      callerMaySeeAllLakes?: boolean;
      /**
       * Orgs the caller holds admin rights in (pre-resolved via `findIdsWithAdminRights`), read by
       * both the scoped and the account-wide count. Their lakes count as already visible, matching
       * browse's org-admin arm, so a non-member org admin is not told nothing was excluded. Widens
       * visibility only, never reach.
       */
      administeredOrgIds?: string[];
    }
  ): Promise<number>;
  findByOrganizationId(orgId: string): Promise<IDataLakeDocument[]>;
  /**
   * Datastore-side accessibility filter - owner OR org-admin OR public OR (org-match AND
   * requirement-match AND not-private). The org and requirement constraints are BOTH required for
   * a non-owner reaching a lake by membership: a tag/entitlement-holder in a different org is
   * excluded, and a lake with no org and no gate stays owner-only. Defaults to the active+draft
   * statuses.
   *
   * `ctx.administeredOrgIds` is the org-ADMIN arm and is not interchangeable with
   * `ctx.organizationIds`: it grants no more than the single gate already grants (`canManageLake`
   * rung 4 admits the same principal, and manage implies read), it exists so the succession role -
   * an org manager (`adminUserIds`) - can DISCOVER the org lakes they may already manage. Absent or
   * empty simply adds no arm.
   */
  findAccessible(
    ctx: AccessContext,
    opts?: {
      statuses?: DataLakeStatus[];
      includePublic?: boolean;
      grantedLakeIds?: string[];
      orgGrantedLakes?: Record<string, string[]>;
      /**
       * Lakes to withhold from the OWNER arm: ones the caller created but no longer effectively owns
       * (`resolveEffectiveOwnerIds`). Pre-resolved by the caller via `supersededOwnLakeIdsFor`, the
       * same seam `grantedLakeIds` uses, because the answer lives in the grant collection. Absent
       * leaves the arm at bare creator provenance, which over-matches once ownership has moved -
       * every list caller should pass it.
       */
      supersededOwnLakeIds?: string[];
    }
  ): Promise<IDataLakeDocument[]>;

  /**
   * Ids of every lake the given user CREATED, in any status. The candidate set `supersededOwnLakeIdsFor`
   * joins against the grant collection to decide which of them ownership has moved off; creator
   * provenance alone answers nothing about ownership, which is why this returns bare ids.
   */
  findIdsCreatedBy(userId: string): Promise<Array<{ id: string; ownerKind?: 'platform'; organizationId?: string }>>;
  /**
   * How many lakes the given user created that still count toward the per-user lake cap: every
   * status except {@link LAKE_UNCOUNTED_STATUSES}. 0 for a blank id.
   */
  countCountedCreatedBy(userId: string): Promise<number>;
  /**
   * The discover/browse catalog: active, PUBLIC lakes the given caller can actually reach.
   * Deliberately PER-CALLER, not one catalog for everyone: it applies the same gate as
   * `findAccessible`'s public arm, so a lake that acquired a `requiredUserTag`/
   * `requiredEntitlement` after being published is hidden from callers who lack the gate but
   * still discoverable by the ones who hold it (plus its owner, its grant holders and admins).
   * Without that, an entitled user could open such a lake from their own lake list while discover
   * insisted no such public lake existed. `grantedLakeIds`/`orgGrantedLakes` mirror
   * `findAccessible`'s grant arms and are resolved by the caller the same way
   * (`grantedLakeReachFor`). `total` is therefore
   * per-caller too. `search` matches name or description case-insensitively. Returns one page
   * plus the unpaged `total` for the UI.
   */
  findPublicLakes(
    viewer: AccessContext,
    opts?: {
      search?: string;
      limit?: number;
      offset?: number;
      /** Keyset position in the (name, id) order: start after this lake. Replaces `offset`; `total` ignores it. */
      after?: { name: string; id: string };
      grantedLakeIds?: string[];
      orgGrantedLakes?: Record<string, string[]>;
      /**
       * Lakes to withhold from the CREATOR arm: ones the caller created but no longer effectively
       * owns (`resolveEffectiveOwnerIds`). Pre-resolved by the caller via
       * `supersededOwnLakeIdsForTurn`, the same seam `grantedLakeIds` uses, because the answer
       * lives in the grant collection. It narrows ONLY that arm - a superseded creator who still
       * holds a grant, the lake's tag, or its entitlement keeps reaching it through the arm that
       * actually authorizes them. Absent leaves the arm at bare creator provenance, which
       * over-matches once ownership has moved.
       */
      supersededOwnLakeIds?: string[];
    }
  ): Promise<{ lakes: IDataLakeDocument[]; total: number }>;
  /** Persist recomputed stats (source via IFabFileRepository.computeDataLakeStats). */
  setStats(
    id: string,
    stats: { fileCount: number; totalSizeBytes: number; totalChunkedChars: number }
  ): Promise<IDataLakeDocument | null>;
  /**
   * Bumps `updatedAt` and nothing else, so a manage write that would otherwise never write the lake
   * document collides with a concurrent grant revoke (see the WRITE-TIME RESIDUAL note on
   * `canManageLake`). Only meaningful inside `withTransaction`, after the gate.
   *
   * Skips a lake in a transitional status: `updatedAt` is that lake's stranded clock
   * (`strandedCutoffMsFor`), and a data-plane write must not make a stuck lifecycle look busy.
   * Returns whether the lake was touched.
   */
  touchIfStable(id: string): Promise<boolean>;
  /**
   * Atomically reserve `amountMicroUsd` of embedding spend against this lake, but only if
   * the running total stays within `limitMicroUsd`. All-or-nothing; false means the caller
   * must NOT make the provider call. Call BEFORE spending, so a crash can only overcount.
   * `limitMicroUsd <= 0` always denies (0 is the operator's "stop" value).
   */
  tryAddEmbeddingSpend(id: string, amountMicroUsd: number, limitMicroUsd: number): Promise<boolean>;
  /**
   * Metered twin of tryAddEmbeddingSpend: identical atomic reserve-first contract, but returns
   * the post-increment lifetime total instead of a boolean, so a caller can compute %-of-budget
   * without a second, racy read. `spendMicroUsd` is `null` on denial and on the amount<=0
   * no-op-success branch (no document read happened) - never treat `null` as zero spend.
   */
  tryAddEmbeddingSpendMetered(
    id: string,
    amountMicroUsd: number,
    limitMicroUsd: number
  ): Promise<{ granted: boolean; spendMicroUsd: number | null }>;
  /**
   * Return a reservation that never became a provider call (the call failed). Exact-inverse of
   * ONE tryAddEmbeddingSpend grant, guarded so it cannot drive the meter negative; false means
   * the meter was already below the amount (e.g. an admin reset raced it) and nothing changed.
   */
  releaseEmbeddingSpend(id: string, amountMicroUsd: number): Promise<boolean>;
  /**
   * Admin remedy: zero this lake's lifetime spend meter. Exists because releases are best-effort
   * (a hard crash between reserve and release still leaks) and the levers are global - without a
   * per-lake reset the only way to unstick a poisoned lake is a hand-written Mongo update.
   */
  resetEmbeddingSpend(id: string): Promise<boolean>;
  /**
   * draft -> active, the transition that makes a lake reachable from `findPublicLakes` and the
   * `findActive*` retrieval arms. Guarded inside the query, so a caller holding a stale copy of
   * the document cannot resurrect an archived or deleted lake. Returns whether this call was the
   * one that flipped it.
   *
   * The ONLY caller is `promoteDataLake`, which gates it on `canManageLake` - this method itself
   * checks no authorization, matching every other `claim*`/lifecycle primitive on this interface.
   * Nothing else may call it: the automatic flip that used to run on every membership write
   * (`recomputeLakeStats`) is gone - a draft lake with files stays draft until an owner or
   * admin promotes it on purpose.
   *
   * `extra` carries the actor's write stamp (`lastUpdatedByUserId`) so the single conditional
   * update also attributes the write, without a second round trip - there is no side effect to
   * sequence between a claim and a settle here, unlike archive/unarchive.
   */
  activateIfDraft(id: string, extra?: Pick<LakeSettleFields, 'lastUpdatedByUserId'>): Promise<boolean>;
  /**
   * Drops `pendingConnector` once a connection binds - either kind, since any bound source answers
   * the lake's intent. Idempotent; a no-op on a lake without the field.
   */
  clearPendingConnector(id: string): Promise<void>;
  /**
   * Clears `pendingConnector` and, only while the lake's name is still exactly `placeholder`, renames
   * it to `name` (slug, datalakeTag and fileTagPrefix never change). Returns the pre-rename lake when
   * the rename happened, otherwise null.
   */
  renameIfPlaceholderAndClearPending(
    id: string,
    placeholder: string,
    name: string,
    extra?: Pick<LakeSettleFields, 'lastUpdatedByUserId'>
  ): Promise<IDataLakeDocument | null>;
  /**
   * The caller's still-unbound connector-first lake in that org, or among their personal lakes when
   * `organizationId` is undefined (draft, `pendingConnector` set, name
   * still exactly `placeholder`), so a retried connect reuses it instead of inserting another.
   */
  findPendingPlaceholderLake(
    userId: string,
    organizationId: string | undefined,
    connector: DataLakePendingConnector,
    placeholder: string
  ): Promise<IDataLakeDocument | null>;
  /**
   * Draft lakes still waiting on `connector` under the placeholder name, oldest `updatedAt` first.
   * `idleBefore` keeps only lakes not touched since then; `limit` caps the batch. Applies no
   * ownership, file or binding checks: the caller decides whether a candidate is abandoned.
   */
  findPendingPlaceholderLakes(params: {
    connector: DataLakePendingConnector;
    placeholder: string;
    idleBefore?: Date;
    limit?: number;
  }): Promise<IDataLakeDocument[]>;
  /**
   * The reverse of `activateIfDraft`: active -> draft, guarded the same way (conditional in the
   * query, so a stale caller cannot demote a lake some other transition already moved on). The
   * only caller is `demoteDataLake`. Draft is excluded from grounding at query time (`status ===
   * 'active'` is checked live on every retrieval, never cached), so this takes effect on the next
   * lookup - there is nothing "in flight" to reconcile.
   */
  demoteToDraft(id: string, extra?: Pick<LakeSettleFields, 'lastUpdatedByUserId'>): Promise<boolean>;
  /**
   * Release (`released: true`) or pull back (`false`) a platform lake. The conditions live in the
   * filter so a concurrent call is idempotent: releasing stamps `releasedAt` only while it is unset
   * and the lake is active, pulling back unsets it. Returns whether this call changed the lake.
   */
  setPlatformRelease(
    id: string,
    released: boolean,
    at: Date,
    extra?: Pick<LakeSettleFields, 'lastUpdatedByUserId'>
  ): Promise<boolean>;
  /** Sets a platform lake's monthly research budget, or unsets it (`null`) so the default setting applies. */
  setPlatformResearchBudget(
    id: string,
    usd: number | null,
    extra?: Pick<LakeSettleFields, 'lastUpdatedByUserId'>
  ): Promise<boolean>;
  /**
   * Claim `filesDeletedAt` for a phase-1 teardown: writes `at` only if the lake carries no stamp,
   * and returns the stamp now in force - the existing one when a concurrent teardown or a crashed
   * prior attempt already claimed it. Callers must sweep with the RETURNED value, not their own,
   * or they stamp rows under a mark the lake does not name. Null means no stamp is in force: the
   * lake vanished, or a restore cleared it between the claim and the fallback read - so a null
   * caller sweeps unmarked and must say so, since that lake then restores unbounded.
   */
  claimFilesDeletedAt(id: string, at: Date): Promise<Date | null>;
  /** Claim `filesArchivedAt` for an archive sweep - same set-if-unset contract as `claimFilesDeletedAt`. */
  claimFilesArchivedAt(id: string, at: Date): Promise<Date | null>;
  /**
   * Claim `deleted -> purging` at the moment a phase-2 hard delete is ACCEPTED (#1744). Returns
   * whether THIS caller won; a loser must refuse the purge and must NOT enqueue a sweep.
   *
   * The status test lives in the FILTER for the same reason as `activateIfDraft`, and here it is
   * load-bearing rather than defensive: every write in this area is read-then-write (the route
   * pre-checks a lake it fetched, `restoreDeletedDataLake` reads then writes), so a plain `$set`
   * would let a restore that read `deleted` before this claim write its terminal `active` after
   * it. The sweep would then fail its guard and be swallowed as permanently-invalid - the exact
   * abandonment #1744 exists to remove, just through a narrower window.
   *
   * `claimId` is stored with the claim (and rides on the cleanup queue message) so the accepting
   * request and the consumer can later release exactly that claim (`releasePurgingToDeleted(id,
   * claimId)`) and never one a concurrent request committed.
   */
  claimPurging(id: string, claimId: string): Promise<boolean>;
  /**
   * Enter `restoring` from a soft-deleted lake, claimed rather than set so it cannot overwrite a
   * `purging` accepted between the caller's status read and this write - the mirror of the race
   * `claimPurging` closes from the other side. Re-entrant from `restoring` itself, so a crashed
   * prior attempt can still be retried. Returns whether this caller may proceed.
   */
  claimRestoring(id: string): Promise<boolean>;
  /**
   * Enter the transitional `archiving` state, claimed rather than set for the same reason as
   * `claimPurging`: `archiveDataLake` guards a document it read several round trips earlier, so a
   * delete or restore that lands in that gap must make this LOSE rather than be overwritten by it.
   * Admits only the states that guard admits (`draft`/`active`, plus `archiving` itself so a
   * crashed prior attempt can re-enter) - must stay in sync with it. Returns whether this caller
   * may proceed.
   */
  claimArchiving(id: string): Promise<boolean>;
  /**
   * Enter the transitional `deleting` state - the phase-1 teardown's twin of `claimArchiving`, and
   * the other half of the delete-vs-unarchive race `claimUnarchiving` closes. What the
   * admitted set EXCLUDES is the point: `restoring` (an unarchive or a restore already in flight),
   * `deleted` and `purging`. Must stay in sync with `deleteDataLake`'s entry guard.
   */
  claimDeleting(id: string): Promise<boolean>;
  /**
   * Enter `unarchiving` from an ARCHIVED lake - the archive-axis twin of `claimRestoring`, and
   * claimed for the same reason: `unarchiveDataLake` pre-checks a document it read moments earlier,
   * and `deleteDataLake` also accepts `archived`, so a delete landing in that gap must make this
   * LOSE rather than be overwritten by it. A plain `$set` there leaves the lake `active` with every
   * member soft-deleted and `restoreDeletedDataLake` refusing it, which strands the files.
   * Re-entrant from `unarchiving` itself so a crashed prior attempt can retry.
   *
   * Also admits the legacy shared `restoring`, which is what an archive-axis reversal in flight
   * across the deploy that split the two statuses is sitting in. Claiming it CONVERTS that lake
   * onto this axis, so a delete-axis restore holding the same value loses its own terminal settle
   * rather than both settling `active`. Once no lake predates the split this entry can go.
   */
  claimUnarchiving(id: string): Promise<boolean>;
  /**
   * Settle a lake onto its TERMINAL status, conditional on it still holding the transitional status
   * this caller claimed - the closing half of the `claim*` pattern above.
   *
   * Claiming the transitional status stops two operations from STARTING on top of each other; it
   * does not stop one that already started from settling over the other's result. Both sweeps run
   * to completion either way, so what this decides is which operation gets to RECORD its outcome:
   * the one still holding its claim. The loser reports a conflict rather than silently writing a
   * status whose file state belongs to somebody else.
   *
   * Resolves the settled document, or `null` when the lake has moved on (lost) or vanished - the
   * caller re-reads to tell those apart, since only the loss path needs the distinction.
   */
  settleLifecycleStatus(id: string, from: DataLakeStatus, set: LakeSettleFields): Promise<IDataLakeDocument | null>;
  /**
   * Release `purging -> deleted` after a sweep was refused by its own guards, so the lake becomes
   * visible and retryable again instead of stranded in a state no list shows (#1744). Conditional
   * on `purging` so it can never resurrect a lake that some other transition has since moved.
   *
   * ONLY safe for a sweep that failed BEFORE destroying anything. `cleanupDeletedDataLake` throws
   * `BadRequestError` exclusively from its two entry guards, which is what makes the consumer's
   * use of this correct; a partially-swept lake must stay `purging` and be recovered by DLQ replay.
   *
   * With `claimId`, releases only the claim `claimPurging` stored under that id: the accepting route
   * and the consumer (via the id carried on the queue message) both pass it, so neither a failed
   * request nor a redelivered message can release a concurrent claim, which would requeue #1744.
   * Without it, only a claim that has no id (taken before ids were stored), for queue messages enqueued before the id rode along.
   */
  releasePurgingToDeleted(id: string, claimId?: string): Promise<boolean>;
  /** Admit only the queued lifecycle generation; same-generation replay remains valid. */
  beginPurgeExecution(id: string, claimId?: string): Promise<boolean>;
  /**
   * Per-lake concurrency claim for the memory producer (#1440): stamp `lakeMemoryExtractionAt = at` only
   * if no run currently holds the lease - the field is unset, OR its stamp is older than `staleBefore`
   * (a crashed run's expired lease). Returns whether THIS caller won the claim. Guarded in the query, so
   * a concurrent claimer that already stamped a FRESH value makes this a no-op; exactly one run wins.
   */
  claimLakeMemoryExtraction(id: string, at: Date, staleBefore: Date): Promise<boolean>;
  /**
   * Release the extraction lease, but only if THIS run still holds it (the stamp still equals
   * `claimedAt`). The guard matters when a stale takeover occurred mid-run: a late finish must not clear
   * the lease a newer run has since claimed.
   */
  releaseLakeMemoryExtraction(id: string, claimedAt: Date): Promise<void>;
  /**
   * Per-lake concurrency claim for the model inconsistency pass (#3057) - the same guarded-in-query
   * claim as `claimLakeMemoryExtraction`, on its own field so the two passes never block each other.
   * Returns whether THIS caller won the claim.
   */
  claimModelInconsistencyRun(id: string, at: Date, staleBefore: Date): Promise<boolean>;
  /**
   * Release the model inconsistency lease, but only if THIS run still holds it (the stamp still
   * equals `claimedAt`), so a late finish cannot clear a lease a stale takeover has since claimed.
   */
  releaseModelInconsistencyRun(id: string, claimedAt: Date): Promise<void>;
  /**
   * Claim the lake-memory write fence: stamp `lakeMemoryRehomeAt = at` only if it is unset or older
   * than `staleBefore`. Same guarded-in-query claim as `claimLakeMemoryExtraction`, on its own field.
   * Returns whether THIS caller won it.
   */
  claimLakeMemoryRehome(id: string, at: Date, staleBefore: Date): Promise<boolean>;
  /** Release the fence only if the stamp still equals `claimedAt` (a stale takeover keeps its own). */
  releaseLakeMemoryRehome(id: string, claimedAt: Date): Promise<void>;
  /** The fence stamp read fresh from the store, or null when not held. */
  getLakeMemoryRehomeAt(id: string): Promise<Date | null>;
  /** Same read keyed by the lake's memory principal id, for writers that hold only the tag. */
  getLakeMemoryRehomeAtByTag(datalakeTag: string): Promise<Date | null>;
  /**
   * Persist (with a doc id) or clear (with null) the bounded-continuation cursor - the id of the last
   * document the current scan attempted. Null marks the scan complete, so the next finalize re-scans the
   * whole lake.
   */
  setLakeMemoryCursor(id: string, cursor: string | null): Promise<void>;
  /** Advance the cursor only while the purge fence still matches `fenceAt`; false means it moved. */
  setLakeMemoryCursorIfFenceUnmoved(id: string, cursor: string | null, fenceAt: Date | null): Promise<boolean>;
  setLakeMemoryProgressIfOwned?(
    id: string,
    claimedAt: Date,
    fenceAt: Date | null,
    progress: { generation: string; scopeKey: string; passStartedAt: Date | null; cursor: string | null }
  ): Promise<boolean>;
  /**
   * Stamp `lastHealthCheckedAt` for the lake health sweep's staleness ordering - see the field's
   * own doc comment. Called for every lake the sweep ATTEMPTS, success or failure, so a lake that
   * keeps failing does not sort first forever and starve the rest of the fleet.
   */
  markHealthChecked(id: string, at: Date): Promise<void>;
  /**
   * One page of the health sweep's staleness-ordered scan of active lakes: oldest/never-checked
   * first, keyset-paged on (lastHealthCheckedAt, _id). `excludeCheckedAt` is the stamp the calling
   * run writes as it grades, and excluding it is load-bearing rather than an optimization - the
   * scan sorts on the same field the run mutates, so without it every lake already graded this run
   * re-enters the candidate set behind an older cursor and is graded twice.
   */
  findDueForHealthCheck(params: {
    cursor: { lastHealthCheckedAt: Date | null; id: string } | null;
    limit: number;
    excludeCheckedAt: Date;
    projection: Record<string, 0 | 1>;
  }): Promise<IDataLakeDocument[]>;
  /** Whether any candidate remains behind `cursor`, so a run can tell a deferred remainder from a
   * last page that merely landed on the cap. */
  hasMoreDueForHealthCheck(
    cursor: { lastHealthCheckedAt: Date | null; id: string } | null,
    excludeCheckedAt: Date
  ): Promise<boolean>;
  /**
   * Stamp `lastInconsistencyScanAt` for the detection sweep's staleness ordering - see the field's
   * own doc comment. Called for every lake the sweep ATTEMPTS, success or failure, so a lake whose
   * pass keeps failing does not sort first forever and starve the rest of the fleet.
   */
  markInconsistencyScanned(id: string, at: Date): Promise<void>;
  /**
   * One page of the detection sweep's staleness-ordered scan of active lakes: oldest/never-scanned
   * first, keyset-paged on (lastInconsistencyScanAt, _id). `excludeScannedAt` is the stamp the
   * calling run writes as it scans, and excluding it is load-bearing rather than an optimization,
   * for exactly the reason `findDueForHealthCheck` documents: the scan sorts on the same field the
   * run mutates, so without it every lake already scanned this run re-enters the candidate set
   * behind an older cursor and is scanned twice - which here means a second ~1000-chunk pass.
   */
  findDueForInconsistencyScan(params: {
    cursor: { lastInconsistencyScanAt: Date | null; id: string } | null;
    limit: number;
    excludeScannedAt: Date;
    projection: Record<string, 0 | 1>;
  }): Promise<IDataLakeDocument[]>;
  /** Whether any candidate remains behind `cursor`, so a run can tell a deferred remainder from a
   * last page that merely landed on the cap. */
  hasMoreDueForInconsistencyScan(
    cursor: { lastInconsistencyScanAt: Date | null; id: string } | null,
    excludeScannedAt: Date
  ): Promise<boolean>;
}

// ── Data Lake Batch ─────────────────────────────────────────────────────────

export type BatchFileStatus = 'pending' | 'uploaded' | 'chunking' | 'vectorizing' | 'complete' | 'failed' | 'skipped';

/** Non-terminal batch statuses - the ones the read-time reconciler may force to terminal. */
export const BATCH_NON_TERMINAL_STATUSES: BatchStatus[] = ['preparing', 'uploading', 'processing'];

/** Terminal batch statuses - no further increments expected once reached. */
export const BATCH_TERMINAL_STATUSES: BatchStatus[] = ['completed', 'completed_with_errors', 'failed', 'cancelled'];

export type BatchStatus =
  'preparing' | 'uploading' | 'processing' | 'completed' | 'completed_with_errors' | 'failed' | 'cancelled';

/**
 * Why a batch reached a terminal status, when that isn't the normal counter-driven
 * completion. Absent on a normally-finalized batch; 'reconciler' marks one the stuck-batch
 * reconciler force-terminated (so a forced terminal is distinguishable in observability).
 */
export type BatchCompletionReason = 'reconciler';

export interface IDataLakeBatchFile {
  fabFileId: string;
  fileName: string;
  relativePath?: string;
  contentHash?: string;
  status: BatchFileStatus;
  error?: string;
  /**
   * Whether the failure counters (failedFiles/processingFailedFiles) were actually charged for
   * THIS entry. Absent on an entry that predates the flag. Read by revertFileFailure, which must
   * not hand back counters that belong to a different file's failure.
   */
  failureCounted?: boolean;
}

/**
 * Background AI-tagging phase for a batch, orthogonal to `BatchStatus`. `BatchStatus` already
 * means "ingest (upload/chunk/vectorize) is done" and terminal-vs-not there is load-bearing for
 * the reconciler/list/UI; layering post-ingest AI analysis onto it would make an already-
 * "completed" batch look reopened. `'none'` covers both "never opted in" and append-mode
 * batches (which never offer the opt-in at all).
 */
export type TaxonomyStatus =
  'none' | 'queued' | 'analyzing' | 'ready' | 'applying' | 'applied' | 'failed' | 'dismissed';

/** Non-terminal taxonomy phases - the ones the stuck-job reconciler may force to 'failed'. */
export const TAXONOMY_NON_TERMINAL_STATUSES: TaxonomyStatus[] = ['queued', 'analyzing', 'applying'];

/**
 * Every phase the Data Lakes list needs to show a badge for: still running, OR finished and
 * awaiting the user (ready to review / failed and dismissible). Excludes 'none' (never opted
 * in) and both resolved terminal outcomes, 'applied' and 'dismissed' (nothing left to surface
 * for either - a dismissed batch's suggestions are never shown again, same as an applied one).
 * Includes 'applying' so a batch stuck there (e.g. an apply request that errored or hit the
 * Lambda timeout mid-write) stays visible to the list and the fast read-time reconciler instead
 * of only being reachable by the daily cron sweep.
 */
export const TAXONOMY_ATTENTION_STATUSES: TaxonomyStatus[] = ['queued', 'analyzing', 'ready', 'applying', 'failed'];

export interface IDataLakeBatch {
  dataLakeId: string;
  userId: string;
  status: BatchStatus;
  /** Per-batch dedup policy for files whose content hash already exists. Defaults to 'skip'. */
  conflictResolution?: ConflictResolution;

  // File tracking
  totalFiles: number;
  uploadedFiles: number;
  chunkedFiles: number;
  vectorizedFiles: number;
  failedFiles: number;
  failedFileNames?: string[];
  /** Subset of failedFiles caused by chunk/vectorize (vs a browser upload failure) - see the
   * schema comment on this field for why it's tracked separately. */
  processingFailedFiles: number;
  skippedFiles: number;
  /**
   * Candidates a multi-run Drive chain PLANNED to ingest and then wrote off unfinished - the chain hit
   * its slice ceiling, was throttled, lost its claim, or had its connection/lake deleted mid-flight.
   * Deliberately NOT part of the `vectorized + failed + skipped >= totalFiles` finalize gate: a
   * deferred candidate mints no manifest entry and no counter, so folding it into that sum would strand
   * every stopped-short batch in `processing` until the reconciler force-failed it. It is the record
   * that a `completed` batch is nonetheless SHORT - without it, settling re-plans totalFiles down to
   * what the chain produced and a 3-of-500 run finalizes as a clean 3-of-3 (#2394).
   *
   * Optional because every batch written before this field existed genuinely lacks it; read it as
   * `?? 0`. Not a `BatchCounterField` either - it is set once when a chain ends, not $inc'd per file.
   */
  deferredFiles?: number;
  /**
   * Drive-ingest-only: driveFileIds skip() has already counted into `skippedFiles` for THIS batch.
   * A skip mints no FabFile, so it is invisible to the ordinary alreadyIngested subtraction
   * (findDriveFileIdsByBatchId) - without recording it here, a chain re-diffing the same
   * permanently-unsupported file on every slice would re-fetch and re-count it once per slice.
   */
  skippedDriveFileIds?: string[];

  // Size tracking
  totalSizeBytes: number;
  uploadedSizeBytes: number;

  /** Embedding spend metered against this run, integer micro-USD - same reserve-first
   * contract as IDataLake.embeddingSpendMicroUsd. Enforces the per-run budget lever. */
  embeddingSpendMicroUsd?: number;

  // File manifest
  files: IDataLakeBatchFile[];

  // Taxonomy snapshot (the tags applied to files in this batch)
  appliedTags: { name: string; strength: number }[];

  // Timing
  startedAt?: Date;
  completedAt?: Date;

  /** Set only when a terminal status was reached by something other than normal completion (e.g. 'reconciler'). */
  completionReason?: BatchCompletionReason;

  /**
   * The manage rung that let the uploader open this batch, resolved at the create gate where the
   * full access context (platform admin, administered orgs) is known. The upload History row is
   * written later from a queue handler that only has the uploader's id, so without this an org or
   * platform admin's upload would record as `system`. Absent on batches created before it existed
   * and on server-created batches (Drive, GitHub); those fall back to a grant-resolved rung.
   */
  uploaderManageRung?: LakeManageRung;
  /**
   * Set once, by the first caller to write this batch's `upload-files` History row. A
   * `completed_with_errors` batch can be reopened and finalized again (`reopenFinalizedWithErrors`),
   * and History rows are never rewritten, so this is what keeps it to one row per batch.
   */
  uploadHistoryRecordedAt?: Date;

  /** Opted into background AI tag suggestion at batch-create time. Never true in append mode. */
  wantsTaxonomy?: boolean;
  /** Payer captured at upload admission; absent on legacy/server-created batches. Null bills the user. */
  taxonomyBilling?: {
    organizationId: string | null;
    apiKeyId?: string;
    source?: ApiKeyCompletionSource;
  };
  /** Background AI-tagging phase; see `TaxonomyStatus`. */
  taxonomyStatus?: TaxonomyStatus;
  /** When the current 'queued'/'analyzing'/'applying' phase started - the stuck-job reconciler's cutoff clock. */
  taxonomyStartedAt?: Date;
  /**
   * The AI's suggested categories/assignments, once `taxonomyStatus` is 'ready' - already
   * sanitized (see sanitizeCategories/sanitizeFileAssignments in utils/dataLakeTaxonomy.ts)
   * against the batch's already-fixed tag prefix, so the review panel and the apply
   * endpoint both read one trusted shape. No `suggestedPrefix`/`suggestedName` here: by the
   * time analysis runs (post-upload), the lake's name and prefix are already set.
   */
  taxonomySuggestions?: TaxonomyTagSet;
  /** Human-readable failure reason, set alongside `taxonomyStatus: 'failed'`. */
  taxonomyError?: string;
}

export interface IDataLakeBatchDocument extends IDataLakeBatch, IMongoDocument {}

/**
 * Shape returned by the list-surface/reconciler-input queries below, which all project out both
 * the per-file manifest and `taxonomySuggestions.fileAssignments` for response-size reasons -
 * neither is genuinely present at runtime, not just empty, so this type (rather than
 * `IDataLakeBatchDocument`) is what should flow to any consumer of those results, both server-
 * and client-side.
 */
export type IDataLakeBatchSummary = Omit<IDataLakeBatchDocument, 'files' | 'taxonomySuggestions'> & {
  taxonomySuggestions?: Omit<TaxonomyTagSet, 'fileAssignments'>;
};

export type BatchCounterField =
  'uploadedFiles' | 'chunkedFiles' | 'vectorizedFiles' | 'failedFiles' | 'processingFailedFiles' | 'skippedFiles';

export interface IDataLakeBatchRepository extends IBaseRepository<IDataLakeBatchDocument> {
  findActiveByUserId(userId: string): Promise<IDataLakeBatchSummary[]>;
  findActiveByDataLakeId(dataLakeId: string): Promise<IDataLakeBatchSummary[]>;
  /**
   * Global cross-user scan for the reconciler cron: non-terminal batches whose `updatedAt` is
   * older than `cutoff`, oldest-first. `limit` caps a huge backlog per run so the cron stays
   * inside its Lambda timeout; the sweep is idempotent so any residue is picked up next run.
   * Served by the `{ status: 1, updatedAt: 1 }` index.
   */
  findStuck(cutoff: Date, limit?: number): Promise<IDataLakeBatchSummary[]>;
  /**
   * Set one manifest entry's status (and error text, when given). A 'failed' status also stamps
   * failureCounted: false in the same write - see markFailureCounted for why the pessimistic
   * default is the safe one.
   */
  updateFileStatus(batchId: string, fabFileId: string, status: BatchFileStatus, error?: string): Promise<void>;
  /**
   * Replace the error text on an already-'failed' manifest entry and nothing else, so an entry
   * stays in step with a FabFile whose error a permanent verdict has superseded. Not
   * updateFileStatus: that would restamp `failureCounted: false` and strip the outgoing failure's
   * charge attribution, which revertFileFailure needs to hand those counters back.
   */
  supersedeFileError(batchId: string, fabFileId: string, error: string): Promise<void>;
  /**
   * Append manifest entries to a batch atomically ($push). Called as files are
   * created (presigned-URL issuance) so the manifest is populated incrementally.
   */
  appendFiles(batchId: string, files: IDataLakeBatchFile[]): Promise<void>;
  /**
   * Atomically claim a manifest file by transitioning it from one of `from` to
   * `to`. Returns true only if THIS call won the transition - the redelivery-safety
   * primitive: a re-delivered message loses the claim and returns false, so the
   * caller skips the counter increment.
   */
  claimFileStatus(batchId: string, fabFileId: string, from: BatchFileStatus[], to: BatchFileStatus): Promise<boolean>;
  /**
   * Exact inverse of a per-file failure accounting: move ONE manifest entry out of 'failed' into
   * `to`, drop its error text and give back the failedFiles/processingFailedFiles it took, in a
   * single write. `alsoIncrement` carries what the new status itself owes (landing straight on
   * 'complete' owes a vectorizedFiles). `errorPrefix` is the ownership guard - only the caller
   * whose own failure text is on the entry may revoke it - and the entry's own `failureCounted`
   * decides whether the counters are actually given back: `false` (written with the 'failed'
   * status) hands nothing back, `true` does, and an absent flag pre-dates the flag entirely and is
   * trusted as counted. Needed because claimFileStatus can never move an entry back OUT of
   * 'failed', so a file that recovers stays counted failed forever without this. Refuses a
   * 'cancelled'/'failed' batch. Returns the post-update batch, or null if nothing matched.
   */
  revertFileFailure(
    batchId: string,
    fabFileId: string,
    to: Extract<BatchFileStatus, 'complete' | 'chunking'>,
    opts: {
      errorPrefix: string;
      alsoIncrement?: Partial<Record<Exclude<BatchCounterField, 'failedFiles' | 'processingFailedFiles'>, number>>;
    }
  ): Promise<IDataLakeBatchDocument | null>;
  /**
   * Reopen a batch settled as 'completed_with_errors' back to 'processing', so a recovered file
   * can still be counted (every counter write is guarded on a non-terminal batch). Narrow by
   * design: 'cancelled'/'failed' are decisions rather than tallies and stay settled. `owner` is
   * revertFileFailure's eligibility predicate, so the reopen never fires for a resume that has no
   * failure of its own to revoke.
   */
  reopenFinalizedWithErrors(
    batchId: string,
    owner: { fabFileId: string; errorPrefix: string }
  ): Promise<IDataLakeBatchDocument | null>;
  /** Raise the manifest entry's failureCounted flag once the failure counters have actually been
   * charged for it - the per-entry fact revertFileFailure needs to attribute a decrement.
   * Advisory: updateFileStatus already stamped `false` with the status, so a lost write here only
   * leaves the entry uncounted. Call after a guarded incrementCounters that returned a batch. */
  markFailureCounted(batchId: string, fabFileId: string, counted: boolean): Promise<void>;
  /**
   * Claim the right to write this batch's `upload-files` History row: stamps
   * `uploadHistoryRecordedAt` only if it is still absent. True for the single winner; false once a
   * row has been claimed, which is what stops a reopened and re-finalized batch writing a second one.
   */
  claimUploadHistory(batchId: string): Promise<boolean>;
  incrementCounter(batchId: string, field: BatchCounterField, amount?: number): Promise<IDataLakeBatchDocument | null>;
  /**
   * Drive-ingest-only: atomically record a skipped driveFileId (into `skippedDriveFileIds`) and
   * increment `skippedFiles`, gated on that driveFileId not already being recorded - so a chain
   * re-diffing the same permanently-unsupported file across several slices counts and subtracts it
   * exactly once. Returns false (a no-op, not an error) when it was already recorded.
   */
  recordSkippedDriveFile(batchId: string, driveFileId: string): Promise<boolean>;
  /** Per-run twin of IDataLakeRepository.tryAddEmbeddingSpend - same reserve-first,
   * all-or-nothing contract, metered against this batch's embeddingSpendMicroUsd. */
  tryAddEmbeddingSpend(batchId: string, amountMicroUsd: number, limitMicroUsd: number): Promise<boolean>;
  /** Per-run twin of IDataLakeRepository.releaseEmbeddingSpend - same exact-inverse contract. */
  releaseEmbeddingSpend(batchId: string, amountMicroUsd: number): Promise<boolean>;
  /** Atomic multi-field variant of incrementCounter - use when two+ counters must land together
   * (e.g. failedFiles + processingFailedFiles), so a crash between them can't leave one applied
   * and the other not. */
  incrementCounters(
    batchId: string,
    fields: Partial<Record<BatchCounterField, number>>
  ): Promise<IDataLakeBatchDocument | null>;
  /**
   * Guarded terminal transition: set the batch terminal only if it is still
   * non-terminal. Returns the post-update doc to the single winner, null to losers,
   * so completion/finalization work runs exactly once.
   */
  markTerminalIfActive(
    batchId: string,
    status: Extract<BatchStatus, 'completed' | 'completed_with_errors' | 'failed' | 'cancelled'>,
    completionReason?: BatchCompletionReason
  ): Promise<IDataLakeBatchDocument | null>;
  /**
   * Guarded non-terminal transition: set the batch to a still-in-flight status only if it
   * has not already reached a terminal state, so a client-driven 'processing' flip can never
   * resurrect a batch the pipeline finalized first.
   */
  setStatusIfActive(
    batchId: string,
    status: Extract<BatchStatus, 'preparing' | 'uploading' | 'processing'>
  ): Promise<IDataLakeBatchDocument | null>;
  /**
   * Guarded status transition to ANY status, terminal or not, carrying the client-supplied failure
   * tallies in the same atomic write. The route variant of the two methods above: the PUT endpoint
   * accepts any `BatchStatus` plus `failedFiles`/`failedFileNames`, which neither of them can
   * express, and an unguarded `update` there could resurrect a batch the pipeline already settled.
   * Returns the post-update doc to the single winner and null to a caller whose batch was already
   * terminal, so the caller can tell a real transition from a no-op instead of inferring it from a
   * stale read.
   */
  updateIfActive(
    batchId: string,
    fields: Partial<Pick<IDataLakeBatch, 'status' | 'failedFiles' | 'failedFileNames' | 'completedAt'>>
  ): Promise<IDataLakeBatchDocument | null>;
  /**
   * Re-plan a still-active batch's expected file count, guarded like the transitions above. The
   * multi-run Drive folder ingest is the caller: its batch spans several queue-Lambda invocations, so
   * the expected total is only known progressively - it is raised whenever a later slice re-walks a
   * folder that grew, and set exactly when the chain ends, which is what lets the finalize gate
   * (`vectorized + failed + skipped === totalFiles`) still be reached exactly.
   *
   * That end-of-chain set is a NARROWING, and `deferredFiles` is how it stays honest: pass the
   * shortfall being written off so the same update records it, rather than leaving a short chain
   * indistinguishable from one that ingested everything it planned (see the field's doc). Omit it on
   * the mid-chain RAISE, which writes nothing off and must not claim otherwise.
   */
  setTotalFilesIfActive(
    batchId: string,
    totalFiles: number,
    deferredFiles?: number
  ): Promise<IDataLakeBatchDocument | null>;
  /**
   * Bump `updatedAt` on a still-non-terminal batch, without touching status or counters. Used
   * by the chunk/vectorize handlers on a non-final SQS delivery attempt, so a batch that is
   * legitimately mid-retry doesn't go idle long enough for the stuck-batch reconciler (which
   * keys off `updatedAt`) to force it terminal before the next attempt lands. Guarded the same
   * way as `setStatusIfActive`/`markTerminalIfActive`, so it can never resurrect a batch the
   * pipeline already finalized.
   */
  touchIfActive(batchId: string): Promise<void>;
  /**
   * Guarded taxonomy-phase transition: set `taxonomyStatus` only if it is still one of `from`,
   * so a redelivered queue message or a race between the reconciler and a live worker can only
   * let one caller win. `extra` carries fields that travel with the transition (e.g.
   * `taxonomyStartedAt` on `-> queued`, `taxonomySuggestions`/`taxonomyError` on the terminal ones).
   */
  setTaxonomyStatusIfActive(
    batchId: string,
    from: TaxonomyStatus[],
    to: TaxonomyStatus,
    extra?: Partial<Pick<IDataLakeBatch, 'taxonomyStartedAt' | 'taxonomySuggestions' | 'taxonomyError'>>
  ): Promise<IDataLakeBatchDocument | null>;
  /**
   * Global cross-user scan for the taxonomy stuck-job reconciler: batches whose `taxonomyStatus`
   * is still non-terminal and whose `taxonomyStartedAt` is older than `cutoff`, oldest-first.
   * Mirrors `findStuck`'s shape, served by the `{ taxonomyStatus: 1, taxonomyStartedAt: 1 }`
   * index. Filters on `taxonomyStartedAt`, not `updatedAt` - taxonomy runs decoupled from
   * ingest, so an unrelated write to the same batch (an ingest counter increment, say) keeps
   * bumping `updatedAt` while `taxonomyStartedAt` - when THIS taxonomy attempt actually began -
   * stays fixed; filtering on the wrong field could let a genuinely stuck batch dodge every scan.
   */
  findStuckTaxonomy(cutoff: Date, limit?: number): Promise<IDataLakeBatchSummary[]>;
  /**
   * Force a stuck taxonomy job to `'failed'`, guarded on BOTH `taxonomyStatus` (must still be
   * one of `from`) AND staleness (`taxonomyStartedAt` must still be before `startedBefore`) -
   * the second guard closes a race `setTaxonomyStatusIfActive` alone can't: the reconciler
   * decides "stuck" from a snapshot read at fetch time, and without re-checking staleness at
   * write time, a batch that legitimately re-claimed (the ordinary worker's own
   * `queued -> analyzing` claim, which refreshes `taxonomyStartedAt`) between the reconciler's
   * read and its write would still match a status-only guard, discarding real in-flight work.
   * Used only by `reconcileStuckTaxonomy` - every other taxonomy-status writer wants a plain
   * status guard and should keep using `setTaxonomyStatusIfActive`.
   */
  forceFailStuckTaxonomy(
    batchId: string,
    from: TaxonomyStatus[],
    startedBefore: Date,
    taxonomyError: string
  ): Promise<IDataLakeBatchDocument | null>;
  /**
   * Batches whose `taxonomyStatus` is in `TAXONOMY_ATTENTION_STATUSES` - running or awaiting
   * review/dismissal. Deliberately independent of `status` (ingest phase): the common case is
   * an already-'completed' batch whose taxonomy phase is still 'analyzing', which
   * findActiveByUserId's status-based filter would miss entirely. `files` is excluded, and the
   * result is capped (default 500, overridable - see the class implementation for why) to the
   * most-recently-updated - sized for the list-response use case, NOT suitable as reconciler
   * input (see `findActiveTaxonomyByUserId`).
   */
  findTaxonomyAttentionByUserId(userId: string, limit?: number): Promise<IDataLakeBatchSummary[]>;
  /**
   * Per-user counterpart to `findStuckTaxonomy`: the full non-terminal (`queued`/`analyzing`/
   * `applying`) taxonomy working set for one user, unbounded and unsorted. Use this - not
   * `findTaxonomyAttentionByUserId` - as reconciler input, since that method's capped/sorted
   * result would silently exclude exactly the stale, stuck batches a reconciler exists to find.
   */
  findActiveTaxonomyByUserId(userId: string): Promise<IDataLakeBatchSummary[]>;
}

// ── AI Taxonomy Inference ───────────────────────────────────────────────────

export interface TaxonomyCategory {
  /** Full tag name, e.g. "legal:type:contract" */
  tagName: string;
  /** Human-readable description */
  description: string;
  /** AI confidence score (0.0-1.0) */
  confidence: number;
  /** Which folder paths map to this tag */
  matchingFolders: string[];
}

export interface TaxonomyFileAssignment {
  relativePath: string;
  suggestedTags: { name: string; strength: number }[];
}

export interface InferTaxonomyResponse {
  suggestedPrefix: string;
  suggestedName: string;
  categories: TaxonomyCategory[];
  fileAssignments: TaxonomyFileAssignment[];
}

// ── Taxonomy Tag Application ─────────────────────────────────────────────────
// Shared between the client wizard (formerly the taxonomy review step; now unused there) and
// the server-side post-upload apply path, so both compute applied tags with one
// implementation (see utils/dataLakeTaxonomy.ts in this package).

export interface TaxonomyTag {
  /** The editable part of the tag AFTER the shared prefix, e.g. "type:contract". */
  suffix: string;
  /** The full name inference assigned (incl. its original prefix) - the stable join key across edits. */
  originalName: string;
  /** Confidence/relevance score 0.0-1.0 */
  strength: number;
  /** How this tag was inferred */
  source: 'folder' | 'ai';
  /** Folder paths this tag covers; drives which files get it */
  matchingFolders: string[];
  /** Whether this tag has been soft-deleted/rejected by the reviewer */
  deleted: boolean;
}

/**
 * The portable subset of reviewed-taxonomy state `tagsForFile`/`appliedTagsForBatch` need to
 * compute applied tags. A caller with extra UI-only state (e.g. the old wizard's
 * `attempted`/`analyzing` flags) can pass a superset - only `tags`/`fileAssignments` are read.
 */
export interface TaxonomyTagSet {
  tags: TaxonomyTag[];
  fileAssignments: TaxonomyFileAssignment[];
}

// ── Sync Delta ──────────────────────────────────────────────────────────────

export interface SyncDeltaNewFile {
  relativePath: string;
  fileName: string;
  contentHash: string;
}

export interface SyncDeltaChangedFile {
  relativePath: string;
  fileName: string;
  contentHash: string;
  existingFileId: string;
  existingHash: string;
}

export interface SyncDeltaRemovedFile {
  fileId: string;
  fileName: string;
  contentHash: string;
}

export interface SyncDelta {
  newFiles: SyncDeltaNewFile[];
  changedFiles: SyncDeltaChangedFile[];
  removedFiles: SyncDeltaRemovedFile[];
  unchangedFiles: { fileId: string; fileName: string }[];
}

/**
 * The evidence a permanent deletion leaves behind: a deletion which silently did nothing and one
 * that destroyed everything must not look the same to the caller. `chunksRemaining` and
 * `documentDeleted` are READ BACK after the writes; with `storageObjectDeleted` they are what
 * `verified` is made of. `retrievalIndexOutcome` is not read back, and `verified` makes no claim
 * about it.
 */
export interface DataLakeDocumentPurgeReceipt {
  dataLakeId: string;
  datalakeTag: string;
  fabFileId: string;
  fileName: string;
  /** Chunks the document had before the sweep. Vectors live on the chunks, so this counts both. */
  chunksBefore: number;
  /** Chunks still present after it. Anything but 0 means the sweep did not finish. */
  chunksRemaining: number;
  /**
   * Every embedding model the document's vectors were generated under, captured before the chunk
   * delete - names exactly which vector index the removal had to reach. Empty when unvectorized.
   */
  embeddingModels: string[];
  /** The FabFile row is gone, confirmed by re-reading it. */
  documentDeleted: boolean;
  /**
   * EVERY stored object went - the current one and each prior version's, since an AI-edited file
   * keeps earlier revisions under their own keys. False means bytes are retained, and the sweep
   * then leaves the row intact so a retry can still name them; the quota refund is withheld.
   */
  storageObjectDeleted: boolean;
  /** How many stored objects the document had (current revision plus every prior version). */
  storageObjectsTotal: number;
  /**
   * How many of them are still stored. 0 whenever `storageObjectDeleted` is true. Unreached rather
   * than strictly refused: once any prior version's key fails, the sweep stops before the current
   * `filePath` so the row it keeps stays addressable, and counts that un-attempted key here too.
   */
  storageObjectsRemaining: number;
  /**
   * The file is a moderation evidence hold (see isModerationEvidenceHold), so the sweep kept its row
   * and every stored object on purpose. `verified` is false, but a retry cannot change that until the
   * hold is cleared - a caller must not present it as a failure to retry. Absent on legacy receipts.
   */
  heldForModeration?: boolean;
  /**
   * What happened to the separate retrieval index. NOT read back - the port has no read operation.
   * `purged`: a wired index accepted the removal without throwing. `collocated`: this deployment
   * keeps vectors on the chunk documents, so the chunk delete already removed them. `unwired`:
   * neither, which means this door was left unwired and vectors may survive.
   */
  retrievalIndexOutcome: 'purged' | 'collocated' | 'unwired';
  /**
   * documentDeleted AND no chunks left AND every stored object gone. The single claim a caller may
   * repeat back to a user. It does not cover the global EmbeddingCache, which is keyed by content
   * hash with no file id and so is unreachable from here (shared with the whole-lake purge).
   */
  verified: boolean;
  purgedAt: string;
  /** The lake's stats after the purge, so a caller can refresh without a second round trip. */
  fileCount: number;
  totalSizeBytes: number;
}

/**
 * Wire shape of GET /api/data-lakes/:id/spend. `embeddingSpendMicroUsd` is the lake's
 * lifetime RESERVATION-TIME meter (reserve-first, admin-reset/release-compensated) - INGESTION
 * ONLY, it never counts research-run spend; `ledger` is the ATTRIBUTED cost rolled up from
 * UsageEvent rows, which carries BOTH ingestion embeds (`feature: 'embedding'`) and research-run
 * judge calls (`feature: 'operations'`) - see `ledger.byFeature` to split the two.
 * `embeddingSpendMicroUsd` is not a provider-reported figure - it derives from the same pre-call,
 * Math.ceil'd estimate over locally-counted tokens (fabFileVectorize writes the ledger's
 * `costUsd` from `estimatedMicroUsd`, the exact value the meter reserved). The two diverge (even
 * on ingestion alone) via an admin reset or a release-after-failure, not because one is "actual"
 * and the other isn't - the client must label them distinctly (lifetime INGESTION meter vs.
 * attributed/ledgered cost across every lake-attributed feature) without implying either is a
 * true provider-billed number. Budgets mirror `resolveSpendLevers()`'s live values so the view
 * never has to re-derive them - resolved at the lake's OWN cost tier, so they are the same
 * ceilings the ingestion gate enforces on it. The research cost ceiling is a SEPARATE lever, set
 * per saved research configuration, not surfaced on this response at all.
 */
export interface IDataLakeSpendResponse {
  dataLakeId: string;
  /** Trailing window the ledger rollup covers. */
  days: number;
  /** Lifetime reservation-time meter (see doc comment above); null when unset (pre-existing lake). */
  embeddingSpendMicroUsd: number | null;
  /**
   * Lifetime research spend attributed to this lake, in USD, summed from UsageEvent rows
   * carrying { dataLakeId, feature: 'operations' } across all time. Separate from the
   * ingestion-only lifetime meter above (which is reserve-first and stored on the lake).
   * Included in the UI's displayed lifetime total, and shown on its own line beside the
   * per-lake budget bar because that budget caps INGESTION only. Not enforced by the
   * ingestion spend gate, which reads only the embedding meter.
   */
  researchLifetimeUsd: number;
  spendEnabled: boolean;
  perRunBudgetMicroUsd: number;
  perLakeBudgetMicroUsd: number;
  perPeriodBudgetMicroUsd: number;
  periodHours: number;
  /**
   * Cost-tier factor the two per-resource budgets above were scaled by, from the lake's ownership
   * (individual vs organization). Returned so the view can explain a ceiling rather than just state it.
   */
  tierMultiplier: number;
  /** Actual COGS from the UsageEvent ledger attributed to this lake (ingestion embeds + research judge calls). */
  ledger: ILakeUsageSummary;
}

/**
 * Overlay store for a STATIC (registry) data lake's admin-settable session defaults. A fallback
 * lake has no backing document (see `isFallbackLake`), so it has nowhere to persist an override -
 * this collection is that home, keyed by the registry lake's `id` rather than a Mongo `_id`
 * relationship. Deliberately NOT a `ScopedSetting` row: these are lake CONTENT (the same fields a
 * DB lake stores directly on its document), not a resolved operational lever, and every consumer
 * reads them off a lake object rather than through the scoped-settings resolver.
 *
 * `groundingMode` (Phase 0), `preferredSystemPromptId` (Phase 1) and `systemPrompt` (Phase 2) all
 * live here. `systemPrompt` is injected free text, so it is gated on a NARROWER trust rule than
 * the other two: `isTrustedForInjection` (getDataLakePrompts.ts) treats a registry lake as trusted
 * ONLY when it is org-scoped and the caller is a member of that org - the same rule an ordinary
 * DB lake's org arm already applies, never wider. A gateless/global registry lake's systemPrompt
 * is stored here but never injected (deliberately - see that rule's doc comment for why unbounded
 * cross-tenant injection was rejected as an option). `preferredSystemPromptId` carries no such
 * risk: it is an id reference re-validated against the session-activatable allowlist at every
 * write AND read boundary (see `isSessionActivatablePromptId`), never injected text itself.
 */
export interface IFallbackLakeSetting extends IMongoDocument {
  /** The registry lake's `id` (a human slug, never an ObjectId hex string - see `isFallbackLake`). */
  lakeId: string;
  /** Absent means "use the coded default" - mirrors how a DB lake treats an unset groundingMode. */
  groundingMode?: DataLakeGroundingMode;
  /**
   * Preferred registry system-prompt id (see IDataLake.preferredSystemPromptId). Absent (never an
   * empty-string stand-in) means "no preferred prompt". NOTE the `''` clear sentinel is stored
   * VERBATIM rather than translated to absent - `setFields` filters only `undefined` - so a cleared
   * binding persists as `''`. Every reader treats it as unset (truthiness, or `.trim()`), which is
   * why the two spellings are interchangeable downstream; do not assume the row holds only absent.
   */
  preferredSystemPromptId?: string;
  /**
   * Per-lake system prompt (see IDataLake.systemPrompt). Stored for EVERY registry lake regardless
   * of scope - `isTrustedForInjection` is what decides whether it is ever actually injected, not
   * this storage layer, so an admin can set it ahead of a lake being re-scoped to an org without
   * losing the value. Absent (never an empty-string stand-in) means unset, matching the DB-lake
   * convention that a blank/whitespace-only prompt reads as absent.
   */
  systemPrompt?: string;
}

export interface IFallbackLakeSettingsRepository extends IBaseRepository<IFallbackLakeSetting> {
  findByLakeId: (lakeId: string) => Promise<IFallbackLakeSetting | null>;
  /** Batch read for the manager list, which renders every accessible fallback lake in one response. */
  findByLakeIds: (lakeIds: string[]) => Promise<IFallbackLakeSetting[]>;
  /**
   * Upsert-by-lakeId: a fallback lake has no document to attach this row to via the base `create`.
   * Only the keys actually present in `fields` are written - an omitted field leaves its stored
   * value alone (mirrors `updateDataLake`'s "omitted -> unchanged" semantics), so a caller that
   * sets only `groundingMode` cannot accidentally clear a previously-set `preferredSystemPromptId`.
   */
  setFields: (
    lakeId: string,
    fields: Partial<Pick<IFallbackLakeSetting, 'groundingMode' | 'preferredSystemPromptId' | 'systemPrompt'>>
  ) => Promise<IFallbackLakeSetting>;
}
