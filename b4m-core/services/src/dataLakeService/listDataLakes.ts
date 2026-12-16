import type {
  AccessContext,
  IAdminSettingsRepository,
  IDataLakeAccessGrantRepository,
  IDataLakeDocument,
  IDataLakeRepository,
  IFallbackLakeSetting,
  IFallbackLakeSettingsRepository,
  IOrganizationRepository,
  DataLakeConfig,
  DataLakeViewer,
  ManageableDataLakeConfig,
  TransitionalDataLakeSummary,
} from '@bike4mind/common';
import {
  DATA_LAKES,
  PLATFORM_LAKES_SYSTEM_USER_ID,
  registryOverridingSlugs,
  DATA_LAKE_TRANSITIONAL_STATUSES,
  LAKE_ATTACHABLE_STATUSES,
  DEFAULT_DATA_LAKE_ORIGIN,
  strandedCutoffMsFor,
  resolveRetryAction,
  toDataLakeConfig,
  lakeMatchesAccess,
  normalizeEntitlementKey,
} from '@bike4mind/common';
import { canManageLake, canShredLakeMemory, resolveEffectiveOwnerIds, type LakeGrant } from './manageRule';
import { redactLakesForActor, type ReaderDataLake } from './redactLakeForActor';
import { describeLakeForViewer } from './describeLakeForViewer';
import {
  grantedLakeReachFor,
  supersededOwnLakeIdsFor,
  manageGrantedLakeIdsFor,
  resolveEnforceReadGrantsResult,
  type LakeAccessLogger,
} from './resolveLakeReadAccess';

/** Grant-repo slice the list labels need: batch-read a set of lakes' grants, and one principal's. */
type GrantLookup = Pick<IDataLakeAccessGrantRepository, 'listActiveByLakes' | 'listByPrincipal'>;

/** Settings slice for the read-time grant cutover flag - governs reader-grant inclusion in the list. */
type SettingsLookup = Pick<IAdminSettingsRepository, 'getSettingsValue'>;

/** Org-admin lookup for the `canPreauthorize` rung. Optional for the same reason as the grant repo. */
type OrgAdminLookup = Pick<IOrganizationRepository, 'findIdsWithAdminRights'>;

/**
 * The org-admin set to resolve `canPreauthorize` against.
 *
 * `toAccessContext` ZEROES `administeredOrgIds` for an admin caller (org resolution is pure
 * overhead for the ordinary read gates, which grant an admin outright), so reading it off `ctx`
 * would report `canPreauthorize: false` for a platform admin whose real rung on the lake is
 * org-admin - the same trap `pages/api/v1/sessions/index.ts` documents and avoids by re-resolving.
 * Re-resolve here too, and ONLY for an admin: a non-admin's `ctx` value is already correct.
 *
 * Degrades to `[]` when no org repo is wired, which under-reports that one rung rather than
 * over-reporting it: the affordance goes dark, the route stays authoritative.
 *
 * `forUserId` resolves the rung for someone OTHER than the caller (see
 * `ListAllDataLakesOptions.preauthorizeForUserId`). It never falls back to `ctx.administeredOrgIds`
 * the way the caller arm does - that set belongs to a different user, and reusing it would report
 * the admin's org rungs as the target's.
 */
const preauthorizeOrgIdsFor = async (
  ctx: AccessContext,
  organizations?: OrgAdminLookup,
  forUserId?: string
): Promise<string[]> => {
  if (forUserId) return organizations ? organizations.findIdsWithAdminRights(forUserId) : [];
  if (!ctx.isAdmin) return ctx.administeredOrgIds ?? [];
  return organizations ? organizations.findIdsWithAdminRights(ctx.userId) : [];
};

/**
 * The active grants for a set of lakes, grouped by lake id, so per-lake `canManage`/`isOwn` labels
 * are grant-aware in ONE query. Empty when no grant repo is wired - labels then fall back to the
 * org-admin rung (from `ctx.administeredOrgIds`) plus the createdByUserId owner fallback, which is
 * the pre-grant behavior.
 */
const grantsByLakeIdFor = async (
  lakes: Pick<IDataLakeDocument, 'id'>[],
  grants?: GrantLookup
): Promise<Map<string, LakeGrant[]>> => {
  const byLake = new Map<string, LakeGrant[]>();
  if (!grants || lakes.length === 0) return byLake;
  const rows = await grants.listActiveByLakes(
    lakes.map(l => l.id),
    { activeAsOf: new Date() }
  );
  for (const row of rows) {
    const list = byLake.get(row.dataLakeId) ?? [];
    list.push({ principalType: row.principalType, principalId: row.principalId, role: row.role });
    byLake.set(row.dataLakeId, list);
  }
  return byLake;
};

/**
 * Owner fields this service reads to label non-own lakes. Narrows what the code may touch, not
 * what the query fetches - the shared `findByIds` still projects `email` for other callers, but
 * this service never reads it (owner display is name-or-username only, never an address).
 */
type OwnerLookup = { id: string; name?: string; username?: string }[];

interface ListDataLakesAdapters {
  db: {
    dataLakes: Pick<IDataLakeRepository, 'findAccessible' | 'find' | 'findIdsCreatedBy'>;
    /**
     * Optional org-admin lookup, needed only to resolve the org-admin rung of `canPreauthorize`
     * for an ADMIN caller (see preauthorizeOrgIdsFor). Unwired callers lose that one rung.
     */
    organizations?: OrgAdminLookup;
    /**
     * Optional owner-name lookup. When present (the manager list route), the projection labels
     * lakes the caller does NOT own with the effective owner's display name, so a global admin (who sees
     * every tenant's lakes) or an org member can't mistake someone else's lake for their own.
     * Omitted by the content-scope resolver and Slack, which never render the owner and must not
     * pay for the extra query - `isOwn` is still computed for them (it is free), just unlabeled.
     */
    users?: { findByIds: (ids: string[]) => Promise<OwnerLookup> };
    /**
     * Optional access-grant repo. When present, `canManage`/`isOwn` labels honor curator and
     * transferred-owner grants, and a lake the caller holds a grant on (but is neither creator nor
     * org-admin of) still appears via findAccessible's grant arm. Absent -> labels use the org-admin
     * rung + createdByUserId fallback only.
     */
    dataLakeAccessGrants?: GrantLookup;
    /**
     * Optional settings repo for the read-time grant cutover flag (#1673). When present and
     * EnforceLakeReadGrants is on (the shipped default), reader- and org-granted lakes list too, in
     * lockstep with the single gate. Absent OR a failed read -> report-only, so those lakes are NOT
     * listed (legacy behavior).
     */
    settings?: SettingsLookup;
    /**
     * Optional overlay lookup for a static (registry) lake's admin-settable session defaults
     * (`groundingMode`, `preferredSystemPromptId`, `systemPrompt` - see IFallbackLakeSetting).
     * Absent -> a fallback lake lists with no overlay merge, matching resolveFallbackLake's own
     * graceful degrade.
     */
    fallbackLakeSettings?: Pick<IFallbackLakeSettingsRepository, 'findByLakeIds'>;
    /**
     * Optional proposal repo. When present, each MANAGEABLE lake carries `pendingProposalCount` - the
     * feature's only discovery surface, since nothing else tells a reviewer that work is waiting.
     * One extra aggregate for the whole page, never per lake. Omitted by the content-scope resolver
     * and Slack, which render no queue and must not pay for the read.
     */
    dataLakeProposals?: { countPendingByLakes: (ids: string[]) => Promise<Record<string, number>> };
    /**
     * Optional GitHub lake-connection lookup. When present, each manageable lake that carries
     * `pendingConnector` also carries `hasGitHubConnection`, read flag-free from the same rows
     * packages/server-utils/src/dataLakes/assertLakeConnectorFree.ts treats as a GitHub binding. One batched
     * read for the page, never per lake.
     */
    gitHubLakeConnections?: { findBoundDataLakeIds: (ids: string[]) => Promise<string[]> };
  };
  /**
   * Optional. The fallback-overlay batch (`listAllDataLakes` only) and the GitHub-binding batch
   * (both lists) degrade silently on a transient failure, and without a logger that degrade is
   * indistinguishable from "nothing set" - see resolveFallbackSettings and gitHubBindingsFor.
   */
  logger?: LakeAccessLogger;
}

/**
 * `listDataLakes`-only options (#2425 P3 review): kept OUT of `ListDataLakesAdapters` on purpose,
 * even though it is a sibling of `db`/`logger` there, because that type is shared with
 * `listAllDataLakes`/`listArchivedDataLakes`/`listDeletedDataLakes` and none of them honor this
 * field - two of them even run their own `grantedLakeReachFor` call, so a field that looked
 * type-valid there but was silently dropped would be worse than not having the option at all.
 * Scoping it to a type only `listDataLakes` accepts keeps the field's type-checked surface equal
 * to its actual support.
 */
interface ListDataLakesOptions extends ListDataLakesAdapters {
  /** Audit classification must distinguish a failed lookup from a real absence of member access. */
  requireCompleteAccess?: boolean;
  /**
   * Optional pre-resolved grant-id set: skips this function's own `grantedLakeReachFor` call when
   * the caller already ran the identical query. Only safe to pass when the caller never threads
   * `db.settings` above, so `resolveEnforceReadGrants` (and thus the `includeReaders` this
   * function would otherwise resolve to) is always `false` - enforced below with a thrown error
   * if both are supplied together, rather than left as a caller-observed precondition only.
   * `handleList` (apps/client/server/slack/handleDataLakeCommand.ts) is the one caller today, and
   * it satisfies that precondition by construction. Absent -> recomputes exactly as before.
   */
  grantedLakeIds?: string[];
}

/**
 * `listAllDataLakes`-only options, scoped to their own type for the same reason as
 * `ListDataLakesOptions` above: no other list function resolves `canPreauthorize` for anyone but
 * the caller, so a field that type-checked on the shared adapter type and was then silently
 * dropped would be worse than not offering it.
 */
interface ListAllDataLakesOptions extends ListDataLakesAdapters {
  /**
   * Resolve `canPreauthorize` against THIS user instead of the caller.
   *
   * The admin key-minting surface needs it: `POST /api/admin/users/[userId]/generate-api-key`
   * screens a requested binding against the TARGET user's manage rung
   * (`filterStillManagedLakes(lakes, targetUserId)`), so a picker labelled with the ADMIN's rung
   * offers lakes that route then rejects with a 400. Platform admin is not a rung on either side,
   * so an admin listing their own lakes sees no change.
   *
   * ONLY `canPreauthorize` moves. The row set stays the caller's, deliberately: the admin still has
   * to be able to see a lake to bind it, and narrowing a lake list is a file-access change -
   * `resolveAccessibleLakes` builds the single-file read gate's lake arm from the sibling
   * `listDataLakes`.
   */
  preauthorizeForUserId?: string;
}

const toConfig = (dl: IDataLakeDocument): DataLakeConfig => toDataLakeConfig(dl);

type ResolvedOwner = { name: string; username?: string };

/**
 * The one owner a lake is labelled with: the lexically smallest effective owner id. Sorted because
 * `grantsByLakeIdFor` keeps the grant read's row order, which is not guaranteed - unsorted, a lake
 * with two owner grants could flip groups between refetches (lakeOwnershipOffer.ts sorts for the
 * same reason).
 */
const effectiveOwnerId = (dl: IDataLakeDocument, grants?: LakeGrant[]): string | undefined =>
  resolveEffectiveOwnerIds(dl, grants)
    .filter(id => id !== PLATFORM_LAKES_SYSTEM_USER_ID)
    .sort()[0];

/**
 * Batch-resolve effective-owner names (name || username, never email - the same PII rule as the
 * discover catalog) for the lakes the caller does not own, in one round-trip. Returns an empty
 * map when no user lookup was supplied, so a caller that never renders owners pays nothing. The
 * caller's own id is excluded: own lakes render as "you", never by name. Keyed by owner id, and an
 * owner is kept only when a non-empty name resolved.
 */
const resolveOwners = async (
  lakes: IDataLakeDocument[],
  grantsByLake: Map<string, LakeGrant[]>,
  callerUserId: string,
  users?: { findByIds: (ids: string[]) => Promise<OwnerLookup> }
): Promise<Map<string, ResolvedOwner>> => {
  if (!users) return new Map();
  const ownerIds = new Set<string>();
  for (const dl of lakes) {
    const id = effectiveOwnerId(dl, grantsByLake.get(dl.id));
    if (id && id !== callerUserId) ownerIds.add(id);
  }
  if (ownerIds.size === 0) return new Map();
  const owners = await users.findByIds([...ownerIds]);
  const ownerById = new Map<string, ResolvedOwner>();
  for (const u of owners) {
    const name = u.name || u.username;
    if (name) ownerById.set(String(u.id), { name, ...(u.username ? { username: u.username } : {}) });
  }
  return ownerById;
};

/** The resolved owner to label `dl` with, or undefined (own lake, no lookup, unresolved name). */
const ownerFor = (
  dl: IDataLakeDocument,
  grantsByLake: Map<string, LakeGrant[]>,
  ownerById: Map<string, ResolvedOwner>
): ({ id: string } & ResolvedOwner) | undefined => {
  const id = effectiveOwnerId(dl, grantsByLake.get(dl.id));
  const owner = id ? ownerById.get(id) : undefined;
  return id && owner ? { id, ...owner } : undefined;
};

type FallbackOverlay = Pick<IFallbackLakeSetting, 'groundingMode' | 'preferredSystemPromptId' | 'systemPrompt'>;

/**
 * Batch-resolve the overlay (`groundingMode`, `preferredSystemPromptId`, `systemPrompt`) for a set
 * of fallback lake ids, in one round-trip. Empty map when no overlay repo was supplied (the
 * content-scope resolver / Slack never render these fields) - mirrors `resolveOwners`'s "pay
 * nothing when nobody reads it" shape.
 */
const resolveFallbackSettings = async (
  lakeIds: string[],
  fallbackLakeSettings?: Pick<IFallbackLakeSettingsRepository, 'findByLakeIds'>,
  logger?: LakeAccessLogger
): Promise<Map<string, FallbackOverlay>> => {
  const byLakeId = new Map<string, FallbackOverlay>();
  if (!fallbackLakeSettings || lakeIds.length === 0) return byLakeId;
  // Guarded like the dynamic-lake read above: these are editor SEED values, so a transient overlay
  // failure must degrade the fallback lakes' settings display, never 500 the whole admin lake list
  // (DB lakes included) - which is what an unguarded await here did.
  //
  // But it degrades to values indistinguishable from "nothing set", and the editor SAVES what it was
  // seeded with (FallbackLakeSettingsModal sends groundingMode and systemPrompt unconditionally), so
  // a failure here that nobody logged can be clobbered into the store by the next admin save. Hence
  // the logger: this branch must never be silent.
  let rows: Awaited<ReturnType<typeof fallbackLakeSettings.findByLakeIds>>;
  try {
    rows = await fallbackLakeSettings.findByLakeIds(lakeIds);
  } catch (err) {
    logger?.warn?.('[dataLakes] fallback settings overlay read failed; listing without overrides', err);
    return byLakeId;
  }
  for (const row of rows) {
    byLakeId.set(row.lakeId, {
      groundingMode: row.groundingMode,
      preferredSystemPromptId: row.preferredSystemPromptId,
      systemPrompt: row.systemPrompt,
    });
  }
  return byLakeId;
};

/**
 * Pending review counts for the lakes on this page, or an empty map when no proposal repo is wired.
 * One aggregate for the whole list - see the adapter's doc for why this is not per-lake.
 */
const pendingCountsFor = async (
  lakes: Pick<IDataLakeDocument, 'id'>[],
  proposals?: { countPendingByLakes: (ids: string[]) => Promise<Record<string, number>> }
): Promise<Record<string, number>> => {
  if (!proposals || lakes.length === 0) return {};
  // Never let a queue-count read break the lake list: the count is a discovery hint, the list is the
  // page. Same tolerance the surrounding reads already apply to a missing collection.
  try {
    return await proposals.countPendingByLakes(lakes.map(l => l.id));
  } catch {
    return {};
  }
};

/**
 * `hasGitHubConnection` per lake for the lakes that carry `pendingConnector` to a manager. Absent
 * (field omitted) for every other lake, when no lookup is wired, or when the read fails - the client
 * reads absent as "cannot rule a binding out", which hides the flag-off Drive banner, so a failed
 * read is logged rather than vanishing the banner without a trace.
 */
const gitHubBindingsFor = async (
  lakes: Pick<IDataLakeDocument, 'id'>[],
  connections?: { findBoundDataLakeIds: (ids: string[]) => Promise<string[]> },
  logger?: LakeAccessLogger
): Promise<Map<string, boolean>> => {
  if (!connections || lakes.length === 0) return new Map();
  try {
    const bound = new Set(await connections.findBoundDataLakeIds(lakes.map(l => l.id)));
    return new Map(lakes.map(l => [l.id, bound.has(l.id)]));
  } catch (err) {
    logger?.warn?.('[dataLakes] GitHub binding read failed; listing without hasGitHubConnection', err);
    return new Map();
  }
};

/**
 * The one place a list response may carry an editor-only field: the shared config, the caller's
 * manage flag, and `systemPrompt` ONLY when that flag holds. `toDataLakeConfig` has no actor and
 * so cannot carry it (see ManageableDataLakeConfig); the raw-document exits use the sibling
 * `redactLakeForActor` instead. A blank/whitespace prompt is treated as unset so the client
 * doesn't have to distinguish '' from absent, and the value is sent TRIMMED so seeding the editor
 * from this response and saving it back cannot rewrite stored padding the user never touched.
 */
const toManageableConfig = (
  dl: IDataLakeDocument,
  viewer: DataLakeViewer,
  canManageMemory: boolean,
  isCreator: boolean,
  canPreauthorize: boolean,
  owner?: { id: string } & ResolvedOwner,
  hasGitHubConnection?: boolean
): ManageableDataLakeConfig => {
  const { canManage: manageable, isOwn } = viewer;
  return {
    ...toConfig(dl),
    canManage: manageable,
    // Deliberately NOT `manageable`: resolved without the platform-admin rung, mirroring the
    // session-create route. See the field's doc comment for why the two must differ. The status test
    // mirrors that route too - it 404s a non-active lake, so a draft offered here would advertise an
    // admission the server is guaranteed to refuse.
    canPreauthorize: canPreauthorize && dl.status === 'active',
    // On a DB lake both equal canManage; only a fallback lake narrows them (see describeLakeForViewer).
    canRebuild: viewer.canRebuild,
    canManageSettings: viewer.canManageSettings,
    // NOT `manageable`: erasing a memory profile is effective-owner-or-platform-admin only, so this is
    // the one manage-flavoured flag on a DB lake that does not track canManage. See canShredLakeMemory.
    canManageMemory,
    isOwn,
    isCreator,
    // Owner fields are a not-own label only: an own lake reads as "you", and they are set only when the
    // projection actually resolved a name (name-or-username, never email - see resolveOwners).
    ...(!isOwn && owner
      ? {
          ownerDisplayName: owner.name,
          ownerUserId: owner.id,
          ...(owner.username ? { ownerUsername: owner.username } : {}),
        }
      : {}),
    ...(manageable && dl.systemPrompt?.trim() ? { systemPrompt: dl.systemPrompt.trim() } : {}),
    // Editor-only, same gate as systemPrompt. An empty stored value means "no preferred prompt",
    // so it is reported as absent (never '') - the picker then shows "None".
    ...(manageable && dl.preferredSystemPromptId ? { preferredSystemPromptId: dl.preferredSystemPromptId } : {}),
    // Editor-only, same gate as the fields above, and omitted at zero so the client can treat presence
    // as "there is work here" without a count comparison.
    ...(viewer.pendingProposalCount ? { pendingProposalCount: viewer.pendingProposalCount } : {}),
    // Editor-only, same gate as the prompt fields. Surfaced so the settings picker can seed the
    // current selection; absent for a non-editor OR a lake predating the field (the picker then
    // falls back to the default mode, matching how the resolver treats an absent value).
    ...(manageable && dl.groundingMode ? { groundingMode: dl.groundingMode } : {}),
    // Editor-only, same gate: it drives the finish-connect banner, which only a manager can act on.
    ...(manageable && dl.pendingConnector ? { pendingConnector: dl.pendingConnector } : {}),
    // Rides with pendingConnector: the banner it drives needs to know whether a GitHub row already owns
    // the lake even when EnableDataLakeGitHub is off and the client cannot read that row itself.
    ...(manageable && dl.pendingConnector && typeof hasGitHubConnection === 'boolean' ? { hasGitHubConnection } : {}),
    // Editor-only, same gate. Absent when the lake declares no target, which is exactly the state the
    // settings field renders as blank - and the state in which the lake never converges (#1681).
    ...(manageable && typeof dl.requiredPassageTokenTarget === 'number'
      ? { requiredPassageTokenTarget: dl.requiredPassageTokenTarget }
      : {}),
    // Editor-only, but ALWAYS present (defaulted to 0) when manageable, unlike the fields above -
    // its presence is the client's spend-tab visibility signal, so a zero-spend manageable lake
    // must not look identical to a non-manageable one.
    ...(manageable ? { embeddingSpendMicroUsd: dl.embeddingSpendMicroUsd ?? 0 } : {}),
  };
};

/**
 * Fallback (built-in) registry entries as list results. Routed through `toDataLakeConfig` rather
 * than spread, so the "an actor-less projection cannot carry an editor-only field" invariant holds
 * on this arm too: `PREMIUM_DATA_LAKES` is `JSON.parse`d from env and keeps unknown keys, so a
 * REGISTRY entry (`dl`) carrying a `systemPrompt` field would otherwise be served to every caller.
 * This is why `systemPrompt` below is read ONLY from `overlay` (the admin-write-gated table), never
 * from `dl` - the leak guard is about the untrusted source, not the field name. Fallbacks have no
 * owner and are read-only for everyone, so `canManage` is always false.
 *
 * `canRebuild` and `canManageSettings` DO take an actor, unlike every other field here: both are
 * `ctx.isAdmin` directly, not `resolveCanManageLake` - see `assertLakeRebuildAccess`'s comment for
 * why an org-scoped overlay lake must not let a customer-side org admin pass. This is a
 * deliberate, narrow exception to "actor-less projection"; any field added here under this pattern
 * must repeat the same reasoning.
 *
 * NOT identical to the server-side gate, and deliberately so rather than by oversight: the write
 * path resolves through `resolveFallbackLake`, which applies the lake's ORG PREREQUISITE before its
 * `ctx.isAdmin` bypass, while this flag is `ctx.isAdmin` alone and `listAllDataLakes` applies no org
 * filter to fallbacks. So for an ORG-SCOPED registry lake, a platform admin outside that org sees
 * the affordance and gets a not-found on save. Fail-CLOSED (a lit button that 404s, never an
 * escalation), and unreachable today - no registry entry carries an organizationId and
 * NEXT_PUBLIC_PREMIUM_DATA_LAKES is unset in every stage - but narrow the flag here, not widen the
 * gate, if one is ever added.
 *
 * `groundingMode`, `preferredSystemPromptId` and `systemPrompt` are the exceptions to "no
 * editor-only field for a fallback lake": all three are merged in from the overlay
 * (`fallbackSettingsByLakeId`) and gated on `canManageSettings`, mirroring how `toManageableConfig`
 * gates the same fields on `manageable` - they need to round-trip into the settings modal the same
 * way a DB lake's do. None of the three is the effective value a session/turn actually resolves
 * (that is `resolveFallbackLake`'s job for the first two, and `getDataLakePrompts`'s
 * `isTrustedForInjection` for the third - which independently decides whether THIS stored value is
 * ever injected, org-scoped registry lakes only); this is purely what the editor UI seeds its
 * picker/textarea from. `systemPrompt` is trimmed and blank-as-absent, matching `toManageableConfig`.
 */
const fallbackViewerFlags = (dl: DataLakeConfig, ctx: Pick<AccessContext, 'isAdmin'>) => {
  const { canManage, canRebuild, canManageSettings, isOwn } = describeLakeForViewer(
    { id: dl.id, createdByUserId: '', ownerKind: undefined, organizationId: dl.organizationId },
    { userId: '', isAdmin: ctx.isAdmin },
    []
  );
  return { canManage, canRebuild, canManageSettings, isOwn };
};

const toFallbackConfig = (
  dl: DataLakeConfig,
  ctx: Pick<AccessContext, 'isAdmin'>,
  overlay?: FallbackOverlay
): ManageableDataLakeConfig => ({
  ...toDataLakeConfig(dl),
  // Registry entries carry no origin field, so the spread above leaves it undefined and the client
  // has to guess. Stamp the same value resolveFallbackLake hardcodes on the write path, so both
  // representations of a fallback lake agree.
  origin: DEFAULT_DATA_LAKE_ORIGIN,
  // canManage and isOwn are false, canRebuild and canManageSettings are ctx.isAdmin.
  ...fallbackViewerFlags(dl, ctx),
  // A registry lake has no document and no memory profile, so there is nothing to erase.
  canManageMemory: false,
  isCreator: false,
  // A registry lake has no document, and session-create resolves every pre-authorized id through
  // findById - so naming one could only ever 404. Never offer the affordance.
  canPreauthorize: false,
  ...(ctx.isAdmin && overlay?.groundingMode ? { groundingMode: overlay.groundingMode } : {}),
  ...(ctx.isAdmin && overlay?.preferredSystemPromptId
    ? { preferredSystemPromptId: overlay.preferredSystemPromptId }
    : {}),
  ...(ctx.isAdmin && overlay?.systemPrompt?.trim() ? { systemPrompt: overlay.systemPrompt.trim() } : {}),
});

/**
 * Lists data lakes accessible to the user (org-aware datastore filter + hardcoded
 * fallbacks). Uses the same owner/org/(tag-or-entitlement) rule as the single access
 * gate, so a non-owner never receives lakes outside their org or whose required tag AND
 * required entitlement they both lack. Each result carries `canManage` - true outright for a
 * platform admin, and otherwise `canManageLake`, which resolves EFFECTIVE ownership plus the
 * curator/org rungs rather than bare creator provenance - so the UI can gate management
 * affordances. The list surfaces other users' public lakes, which are read-only, and fallback
 * (built-in) lakes are read-only for everyone.
 *
 * Each result also carries `isOwn`, resolved through `isEffectiveOwner` (so a creator whose
 * ownership has since moved off gets `false`, and the grant holder it moved to gets `true`) and,
 * when a `users` lookup is supplied (the manager route), `ownerDisplayName` for lakes the caller
 * does NOT own - so the UI can flag someone else's lake and not let it be managed by mistake.
 *
 * Wider blast radius than its name suggests: `resolveAccessibleLakes`
 * (`packages/server-utils/src/dataLakes/index.ts`) builds the content-scope lake set from this same
 * function, and that set is the lake arm of the single-file read gate behind `/api/files/[id]`,
 * `/api/files/byIds` and `/api/files/presigned-url`, plus the scope for `/api/data-lakes/articles`,
 * `/api/data-lakes/tag-counts` and the `rlm-answer` has-any-lake precondition. A row this function
 * stops returning is a lake that stops granting file reads too - intended, and the reason the
 * narrowing below has to be ownership and not a display filter.
 */
export const listDataLakes = async (
  ctx: AccessContext,
  { db, logger, grantedLakeIds: precomputedGrantedLakeIds, requireCompleteAccess = false }: ListDataLakesOptions
): Promise<ManageableDataLakeConfig[]> => {
  if (requireCompleteAccess && (!db.settings || !db.dataLakeAccessGrants)) {
    throw new Error('Complete lake access requires settings and grant adapters');
  }
  // The precomputed set is only valid under includeReaders=false (see the field's doc comment) -
  // a caller that also threads `settings` could get includeReaders=true below, silently
  // mismatching what the precomputed set was actually resolved with. Guarded rather than
  // assumed, so that combination fails loudly instead of quietly dropping reader/org grants.
  // Checked BEFORE the settings read below, so an invalid combination costs nothing.
  if (precomputedGrantedLakeIds && db.settings) {
    throw new Error(
      'listDataLakes: grantedLakeIds and db.settings cannot both be supplied - the precomputed set ' +
        'is only valid when includeReaders is forced false (no settings adapter)'
    );
  }
  const enforcement = await resolveEnforceReadGrantsResult(db.settings, logger);
  if (requireCompleteAccess && !enforcement.readSucceeded) {
    throw new Error('Complete lake access requires a successful read-grant settings lookup');
  }
  const includeReaders = enforcement.enforced;
  // The precomputed set carries the USER half only. That loses nothing: the guard above forces
  // includeReaders=false whenever it is supplied, and the org arm is resolved only under
  // includeReaders - so the recomputing branch would return an empty org half here too.
  const { grantedLakeIds, orgGrantedLakes } = precomputedGrantedLakeIds
    ? { grantedLakeIds: precomputedGrantedLakeIds, orgGrantedLakes: {} }
    : await grantedLakeReachFor(
        ctx.userId,
        ctx.organizationIds ?? [],
        db.dataLakeAccessGrants,
        includeReaders,
        ctx.spaceIds
      );
  let dynamicLakes: IDataLakeDocument[] = [];
  try {
    // Withheld from the owner arm: lakes this caller created but has since been transferred or
    // departed off. NOT skipped under `precomputedGrantedLakeIds` - that option only says the caller
    // already ran the identical GRANT-REACH query, and this is a different one.
    //
    // Inside the try with the read it narrows, on purpose. It reads the same collections, so a
    // deployment without them fails here first, and outside the try that would turn a fresh install's
    // silent fall-through to the static registry into a 500. It also fails in the right direction: a
    // failed narrowing costs the caller their dynamic lakes rather than handing them back unnarrowed.
    const supersededOwnLakeIds = await supersededOwnLakeIdsFor(ctx, db.dataLakes, db.dataLakeAccessGrants);
    dynamicLakes = await db.dataLakes.findAccessible(ctx, {
      statuses: [...LAKE_ATTACHABLE_STATUSES],
      grantedLakeIds,
      orgGrantedLakes,
      supersededOwnLakeIds,
    });
  } catch (error) {
    if (requireCompleteAccess) throw error;
    // A fresh install may not have the collection yet; ordinary browsing retains its static fallback.
    logger?.warn?.('Dynamic lake access lookup failed; using the static registry', error);
  }

  const grantsByLake = await grantsByLakeIdFor(dynamicLakes, db.dataLakeAccessGrants);
  // Label lakes the caller does not own with the effective owner's name (manager route only; the
  // content-scope resolver passes no `users` adapter and this resolves to an empty map).
  const ownerById = await resolveOwners(dynamicLakes, grantsByLake, ctx.userId, db.users);
  // Manage flags resolved BEFORE the queue-count aggregate so it spans only the lakes this caller may
  // manage. `toManageableConfig` drops the count for the rest anyway, so narrowing the aggregate both
  // saves the discarded work and keeps a count the caller must not see out of this function entirely.
  const manageableById = new Map(
    dynamicLakes.map(dl => [dl.id, describeLakeForViewer(dl, ctx, grantsByLake.get(dl.id) ?? []).canManage])
  );
  // The admission rung, resolved WITHOUT platform-admin - see canPreauthorize's doc comment. On this
  // (non-admin) branch it can only ever equal canManage; it is computed separately anyway so the two
  // branches share one rule and a future rung change cannot drift them apart.
  const preauthorizeActor = {
    userId: ctx.userId,
    isAdmin: false,
    administeredOrgIds: await preauthorizeOrgIdsFor(ctx, db.organizations),
  };
  const canPreauthorizeById = new Map(
    dynamicLakes.map(dl => [dl.id, canManageLake(dl, preauthorizeActor, grantsByLake.get(dl.id))])
  );
  const pendingCounts = await pendingCountsFor(
    dynamicLakes.filter(dl => manageableById.get(dl.id)),
    db.dataLakeProposals
  );
  const gitHubBindings = await gitHubBindingsFor(
    dynamicLakes.filter(dl => manageableById.get(dl.id) && dl.pendingConnector),
    db.gitHubLakeConnections,
    logger
  );
  const dynamicConfigs = dynamicLakes.map(dl =>
    toManageableConfig(
      dl,
      describeLakeForViewer(dl, ctx, grantsByLake.get(dl.id) ?? [], { pendingProposalCount: pendingCounts[dl.id] }),
      canShredLakeMemory(dl, ctx, grantsByLake.get(dl.id) ?? []),
      String(dl.createdByUserId) === String(ctx.userId),
      canPreauthorizeById.get(dl.id) ?? false,
      ownerFor(dl, grantsByLake, ownerById),
      gitHubBindings.get(dl.id)
    )
  );

  // Merge with hardcoded fallbacks (an org-scoped DB entry takes precedence by slug/id).
  const dynamicIds = registryOverridingSlugs(dynamicLakes);
  const fallbacks = DATA_LAKES.filter(dl => !dynamicIds.has(dl.id));

  const normalizedUserTags = ctx.userTags.map(t => t.toLowerCase());
  const normalizedKeys = (ctx.entitlementKeys ?? []).map(normalizeEntitlementKey);
  const accessibleFallbacks = fallbacks
    .filter(dl => lakeMatchesAccess(dl, normalizedUserTags, normalizedKeys))
    .map(dl => toFallbackConfig(dl, ctx));

  return [...dynamicConfigs, ...accessibleFallbacks];
};

/**
 * Lists ALL data lakes (for admin views). No user-tag filtering. Admins may manage every
 * DB lake, so `canManage` is true for those; fallback (built-in) lakes stay read-only for
 * everyone (assertLakeWritable refuses document writes even for admins), so `canManage` is
 * false. `canRebuild` is a separate, narrower flag - see ManageableDataLakeConfig.
 *
 * Takes `ctx` (not just `db`) so it can mark which of those cross-tenant lakes the admin
 * actually owns (`isOwn`) and, when a `users` lookup is supplied, label the rest with the
 * effective owner's name - an admin sees every org's private lakes here, so the owner label is what
 * keeps them from mistaking someone else's for their own.
 */
export const listAllDataLakes = async (
  ctx: AccessContext,
  { db, logger, preauthorizeForUserId }: ListAllDataLakesOptions
): Promise<ManageableDataLakeConfig[]> => {
  let dynamicLakes: IDataLakeDocument[] = [];
  try {
    dynamicLakes = await db.dataLakes.find({ status: { $in: [...LAKE_ATTACHABLE_STATUSES] } });
  } catch {
    // Fall through to hardcoded
  }

  const grantsByLake = await grantsByLakeIdFor(dynamicLakes, db.dataLakeAccessGrants);
  const ownerById = await resolveOwners(dynamicLakes, grantsByLake, ctx.userId, db.users);
  const pendingCounts = await pendingCountsFor(dynamicLakes, db.dataLakeProposals);
  const gitHubBindings = await gitHubBindingsFor(
    dynamicLakes.filter(dl => dl.pendingConnector),
    db.gitHubLakeConnections,
    logger
  );
  // This is the branch where canManage and canPreauthorize genuinely diverge: the admin manages every
  // DB lake, but may only ADMIT the ones they hold a real rung on (owner/curator/org-admin/org-grant).
  // Blank-as-absent, and `||` rather than `??` deliberately: preauthorizeOrgIdsFor falls through on a
  // falsy override, so a '' id would pair NOBODY's identity with the CALLER's org rungs and report an
  // admission no user holds. The route rejects '' as well; this keeps the service honest on its own.
  const preauthorizeUserId = preauthorizeForUserId || undefined;
  const preauthorizeActor = {
    userId: preauthorizeUserId ?? ctx.userId,
    isAdmin: false,
    administeredOrgIds: await preauthorizeOrgIdsFor(ctx, db.organizations, preauthorizeUserId),
  };
  // Admin manages every DB lake (canManage: true), but isOwn stays the true effective-owner test so
  // the "you" label still means ownership, not the admin's blanket manage power.
  const dynamicConfigs = dynamicLakes.map(dl =>
    toManageableConfig(
      dl,
      // This is the admin list, so the viewer is resolved as an admin even when a caller hands in a
      // narrower ctx: every DB lake is manageable here.
      describeLakeForViewer(dl, { ...ctx, isAdmin: true }, grantsByLake.get(dl.id) ?? [], {
        pendingProposalCount: pendingCounts[dl.id],
      }),
      // Admin, so the shred gate passes on every DB lake - but it is resolved through the same
      // predicate rather than hardcoded, so a change to the rule reaches this surface too.
      canShredLakeMemory(dl, ctx, grantsByLake.get(dl.id) ?? []),
      String(dl.createdByUserId) === String(ctx.userId),
      canManageLake(dl, preauthorizeActor, grantsByLake.get(dl.id)),
      ownerFor(dl, grantsByLake, ownerById),
      gitHubBindings.get(dl.id)
    )
  );
  const dynamicIds = registryOverridingSlugs(dynamicLakes);
  const hardcodedFallbacks = DATA_LAKES.filter(dl => !dynamicIds.has(dl.id));
  // This is the only list an admin (the only actor toFallbackConfig ever surfaces groundingMode
  // to) ever sees, so the overlay batch is fetched only here - listDataLakes' non-admin callers
  // would never use it.
  const fallbackSettingsByLakeId = await resolveFallbackSettings(
    hardcodedFallbacks.map(dl => dl.id),
    db.fallbackLakeSettings,
    logger
  );
  const fallbacks = hardcodedFallbacks.map(dl => toFallbackConfig(dl, ctx, fallbackSettingsByLakeId.get(dl.id)));

  return [...dynamicConfigs, ...fallbacks];
};

/**
 * Archived lakes accessible to the user (management view: unarchive). includePublic:false -
 * this is a management view (restore is owner/admin-only), so it must NOT surface strangers'
 * public lakes; the owner still sees their own archived public lake via the owner arm.
 *
 * The grant reach is MANAGE-scoped (`manageGrantedLakeIdsFor`), not the read reach the browse list
 * uses: a `reader` grant is read access and confers no restore, so admitting one here would have
 * surfaced a stranger's lake in a cleanup list - the same outcome includePublic:false is set to
 * prevent, arriving through the grant arm instead of the public one. No cutover flag is read: the
 * roles this reach admits are live and unflagged (see manageGrantedLakeIdsFor).
 *
 * Returns raw documents, and the org-MEMBERSHIP arm still yields lakes the caller cannot manage
 * (pre-existing and intended - org members see their org's archived lakes), so the editor-only
 * fields are still redacted per lake before they leave the service.
 */
export const listArchivedDataLakes = async (
  ctx: AccessContext,
  { db }: ListDataLakesAdapters
): Promise<(IDataLakeDocument | ReaderDataLake)[]> => {
  const [grantedLakeIds, supersededOwnLakeIds] = await Promise.all([
    manageGrantedLakeIdsFor(ctx.userId, db.dataLakeAccessGrants),
    supersededOwnLakeIdsFor(ctx, db.dataLakes, db.dataLakeAccessGrants),
  ]);
  const lakes = await db.dataLakes.findAccessible(ctx, {
    statuses: ['archived'],
    includePublic: false,
    grantedLakeIds,
    supersededOwnLakeIds,
  });
  const grantsByLake = await grantsByLakeIdFor(lakes, db.dataLakeAccessGrants);
  return redactLakesForActor(lakes, ctx, grantsByLake);
};

/**
 * Soft-deleted lakes accessible to the user (management view: cleanup / restore). includePublic:
 * false for the same reason as the archived view - a stranger has no management role on someone
 * else's public lake. The grant reach is MANAGE-scoped and the editor-only fields are redacted per
 * lake, both for the archived view's reasons.
 */
export const listDeletedDataLakes = async (
  ctx: AccessContext,
  { db }: ListDataLakesAdapters
): Promise<(IDataLakeDocument | ReaderDataLake)[]> => {
  const [grantedLakeIds, supersededOwnLakeIds] = await Promise.all([
    manageGrantedLakeIdsFor(ctx.userId, db.dataLakeAccessGrants),
    supersededOwnLakeIdsFor(ctx, db.dataLakes, db.dataLakeAccessGrants),
  ]);
  const lakes = await db.dataLakes.findAccessible(ctx, {
    statuses: ['deleted'],
    includePublic: false,
    grantedLakeIds,
    supersededOwnLakeIds,
  });
  const grantsByLake = await grantsByLakeIdFor(lakes, db.dataLakeAccessGrants);
  return redactLakesForActor(lakes, ctx, grantsByLake);
};

/**
 * Lakes stranded in a transitional status (see DATA_LAKE_TRANSITIONAL_STATUSES) - the one list
 * that surfaces a lake a crashed or timed-out lifecycle call left mid-operation. Every other list
 * path asks for a disjoint set of STABLE statuses, so without this view such a lake renders
 * nowhere and can only be found by reading its id out of the datastore.
 *
 * Narrowed three ways against the archived/deleted views it otherwise mirrors:
 * - MANAGE-scoped, not read-scoped, at BOTH ends: the grant reach is `manageGrantedLakeIdsFor` and
 *   the rows are then filtered on `canManageLake`. The only action offered is a retry, which each
 *   lifecycle service restricts to owner/admin/org-manager, so a caller who cannot manage the lake
 *   could do nothing with the row. The post-filter also means nothing needs redacting, and it makes
 *   the reach narrowing a no-op here: the rows it drops are rows the filter was already dropping.
 * - includePublic:false, for the same reason the archived view passes it: a stranger holds no
 *   management role on someone else's public lake.
 * - Cutoff-filtered, per status (see strandedCutoffMsFor). A lake that entered 'archiving'
 *   seconds ago is working, not stranded, so a list that showed it would mean "is busy" rather
 *   than "needs attention".
 */
export const listTransitionalDataLakes = async (
  ctx: AccessContext,
  { db }: ListDataLakesAdapters
): Promise<TransitionalDataLakeSummary[]> => {
  // `supersededOwnLakeIds` changes no row HERE - the `canManageLake` post-filter below already drops
  // a superseded creator, since it resolves ownership through `isEffectiveOwner`. Passed anyway so
  // the four list paths ask the repo one question, and so this view does not quietly become the one
  // that relies on its post-filter for a security property the other three get from the query.
  const [grantedLakeIds, supersededOwnLakeIds] = await Promise.all([
    manageGrantedLakeIdsFor(ctx.userId, db.dataLakeAccessGrants),
    supersededOwnLakeIdsFor(ctx, db.dataLakes, db.dataLakeAccessGrants),
  ]);
  const lakes = await db.dataLakes.findAccessible(ctx, {
    statuses: [...DATA_LAKE_TRANSITIONAL_STATUSES],
    includePublic: false,
    grantedLakeIds,
    supersededOwnLakeIds,
  });
  const grantsByLake = await grantsByLakeIdFor(lakes, db.dataLakeAccessGrants);
  const now = Date.now();
  return lakes
    .filter(lake => canManageLake(lake, ctx, grantsByLake.get(lake.id)))
    .filter(lake => {
      // `new Date(...)`, not `.getTime()` on the field: it is a Date in-process but an ISO
      // string once it has crossed a wire, and both shapes reach this function.
      const movedAt = new Date(lake.updatedAt).getTime();
      // NaN - a lake with no or an unparseable timestamp - is SHOWN, not hidden: the cutoff is
      // there to withhold a lake we can prove is still busy, and an absent timestamp proves
      // nothing. Failing closed would hide exactly the lake this list exists to surface.
      return Number.isNaN(movedAt) || movedAt <= now - strandedCutoffMsFor(lake.status);
    })
    .map(lake => ({
      id: lake.id,
      name: lake.name,
      slug: lake.slug,
      fileTagPrefix: lake.fileTagPrefix,
      status: lake.status,
      updatedAt: lake.updatedAt,
      // Resolved here rather than by the consumer: for 'restoring' the answer depends on the
      // lake's sweep marks, which this narrow DTO deliberately does not carry, and a client that
      // guessed could run the wrong axis's recovery - see resolveRetryAction.
      retryAction: resolveRetryAction(lake),
    }));
};
