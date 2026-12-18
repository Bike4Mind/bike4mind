/**
 * Lake-scope resolution for the RETRIEVAL surfaces (vector/semantic search).
 *
 * Distinct from `resolveAccessibleLakes` in ./index.ts, which serves the BROWSE surfaces
 * (articles, tag-counts, the rlm-answer access gate) and returns whole lake configs. This
 * one returns the tag/prefix triple the search primitive consumes, and it delegates to
 * `getDynamicDataLakeAccess` - the SAME core function the chat `search_knowledge_base` tool
 * calls - so a caller's semantic-search scope and their chat-retrieval scope cannot drift.
 *
 * Browse stays the wider of the two - see the difference list in ./index.ts (admin reach;
 * draft lakes). Retrieval is a subset in every case, never the reverse. Do not paper those
 * over here. The one caller that legitimately needs browse's draft reach asks for it explicitly
 * (`includeDraftLakes` on the request-free resolver below), because it is an ATTACHMENT door and
 * not a retrieval one. An owner's own gated lake is no longer among them: the core resolver restores it, and
 * so is a lake held by an owner/curator grant - the grant arm below is what keeps browse and
 * retrieval agreeing on a transferred lake.
 */
import { DATA_LAKES, hasDeveloperUserTag, type DataLakeConfig } from '@bike4mind/common';
import { getDynamicDataLakeAccess } from '@bike4mind/services/dataLakeService/getDynamicDataLakeTags';
import { registryMembershipScope } from '@bike4mind/services/dataLakeService/lakeMembershipScope';
import { adminSettingsRepository } from '@bike4mind/database/models/infra/ops/AdminSettingsModel';
import { dataLakeAccessGrantRepository } from '@bike4mind/database/models/ai/DataLakeAccessGrantModel';
import { dataLakeRepository } from '@bike4mind/database/models/ai/DataLakeModel';
import { organizationRepository } from '@bike4mind/database/models/infra/admin/OrganizationModel';
import { getRequestEntitlements, getUserEntitlements, type EntitlementRequest } from '../entitlements/index';
import type { Logger } from '@bike4mind/observability';
import { lakeSpaceMembership } from './lakeSpaceMembership';
import { getRequestMembershipOrgIds, type MembershipRequest } from './requestMembership';

type RetrievalScopeRequest = EntitlementRequest & MembershipRequest;

/** The tag/prefix triple `semanticDataLakeSearch` scopes on. Mirrors the core resolver's return. */
export type RetrievalLakeScope = Awaited<ReturnType<typeof getDynamicDataLakeAccess>>;

const dedupe = (values: string[]): string[] => Array.from(new Set(values));

/**
 * Union the static registry into a scope's OPEN buckets, for admin/developer callers only.
 *
 * Three properties this function must keep, each pinned by a test:
 *  1. The added prefixes come from `registry`, NEVER from `scope`. The OPEN bucket is an
 *     ownership bypass in `buildOwnershipConditions`, whose contract is that its prefixes
 *     "MUST only ever be sourced from the hardcoded DATA_LAKES registry" - see
 *     packages/database/src/queries/fabFileSearchQuery.ts. Sourcing from `scope` would let a
 *     DB lake shadowing a registry id promote its user-controlled prefix into the bypass.
 *  2. `scopedTagPrefixes` passes through untouched - privilege never promotes a dynamic
 *     lake's prefix out of the owner/org-scoped arm.
 *  3. Dedupe is order-stable (scope first) so callers and tests see a deterministic list.
 *
 * `registry` is a parameter rather than a direct `DATA_LAKES` read because the registry is
 * env-dependent at module load (premium entries arrive via an env seam), which would
 * otherwise make this function's behavior - and its tests - environment-dependent.
 */
export function withStaticRegistryBypass(
  scope: RetrievalLakeScope,
  registry: DataLakeConfig[] = DATA_LAKES
): RetrievalLakeScope {
  return {
    // Carried through: widening a privileged caller's reach says nothing about whether the dynamic
    // read succeeded. Rebuilding this object without it would report an incomplete view to the one
    // thing that reads it - sessionService's retrieval-tag derivation, NOT narrowLakeAccessToSession
    // despite the similar name - and so skip that derivation's reachability intersection, for
    // admin/developer callers only.
    lakeViewComplete: scope.lakeViewComplete,
    // Carried through unchanged, same reason as lakeViewComplete: widening a privileged caller's
    // reach via the static registry says nothing about how many DB lakes their own org/tags
    // surfaced but couldn't pass the gate for (#3055).
    excludedByAccessCount: scope.excludedByAccessCount,
    dataLakeTags: dedupe([...scope.dataLakeTags, ...registry.map(lake => lake.datalakeTag)]),
    dataLakeTagPrefixes: dedupe([...scope.dataLakeTagPrefixes, ...registry.map(lake => lake.fileTagPrefix)]),
    scopedTagPrefixes: scope.scopedTagPrefixes,
    // Per-lake entries follow the same widening, or a privileged caller could search a registry
    // lake but not count it. Registry-sourced by construction, like the prefixes above, and
    // keyed on the globally-unique meta-tag so a lake the scope already resolved keeps its own
    // entry (and with it that lake's creator-anchored scope, rather than a weaker registry copy).
    //
    // The scope comes from `registryMembershipScope`, i.e. off the same compile-time registry
    // config as the prefixes, which is property 1 above applied to this bucket: reading it off
    // `scope` would let a DB row shadowing a registry id launder its user-controlled prefix into
    // an unanchored arm. Multi-lake retrieval drops these anyway (`lakeMembershipsFrom`); what
    // they buy is the whole-lake count, which is per-lake and access-gated.
    lakes: [
      ...scope.lakes,
      ...registry
        .filter(lake => !scope.lakes.some(resolved => resolved.datalakeTag === lake.datalakeTag))
        .map(lake => ({
          id: lake.id,
          name: lake.name,
          slug: lake.slug,
          datalakeTag: lake.datalakeTag,
          fileTagPrefix: lake.fileTagPrefix,
          membership: registryMembershipScope(lake),
          source: 'registry' as const,
        })),
    ],
  };
}

/**
 * Resolve the caller's retrieval scope: their dynamic (DB) lakes plus the static registry
 * lakes they are entitled to, with prefixes already split by provenance (static -> OPEN,
 * dynamic -> SCOPED).
 *
 * Admin/developer callers additionally get the whole static registry in the OPEN bucket,
 * preserving the reach this endpoint has always given them. That widening lives HERE and not
 * in the core resolver on purpose: pushing it down would hand every admin's chat session
 * cross-tenant retrieval by default.
 *
 * It does NOT follow that chat can no longer see it. A session-creation path reaches this function
 * (sessionCrud -> deriveRetrievalTagsFromFiles), so a privileged caller's derivation runs against
 * the widened set and can persist a registry tag they hold no real lake for. That is bounded rather
 * than a leak: both consumers of `retrievalTags` use it to NARROW against an independently resolved
 * access scope, so the worst outcome is a privileged user's own session retrieving nothing. Keeping
 * the widening here still buys the thing that matters - it is not in the scope every chat turn
 * resolves for every caller.
 */
export async function resolveRetrievalLakeScope(
  req: RetrievalScopeRequest,
  opts: {
    /**
     * Forwarded to resolveRetrievalLakeScopeForUser; default `true`. Pass `false` when the result
     * must match what chat itself can reach, which never includes the privileged registry widening.
     * The list-label route (resolveLakeListRetrievalScope) does, so an admin's registry lake is not
     * labelled searchable when chat would not search it.
     */
    staticRegistryBypass?: boolean;
  } = {}
): Promise<RetrievalLakeScope> {
  const user = req.user!;
  // Thin memoizing wrapper over the request-free resolver below - the two MUST NOT drift, which is
  // why this holds no resolution logic of its own. All it adds is per-request memoization:
  // `getRequestEntitlements` and `getRequestMembershipOrgIds` each resolve once per request across
  // every consumer, rather than once per call.
  return resolveRetrievalLakeScopeForUser(user, {
    logger: req.logger,
    staticRegistryBypass: opts.staticRegistryBypass,
    entitlementKeys: await getRequestEntitlements(req),
    // The resolver derives membership itself from user.id; serve that lookup from the request memo
    // so one request resolves membership once across toAccessContext and this scope. Any other id
    // (defense-in-depth - the resolver only asks about user.id today) falls through to the repo.
    findMembershipOrgIds: (uid: string) =>
      uid === user.id ? getRequestMembershipOrgIds(req) : organizationRepository.findMembershipOrgIds(uid),
  });
}

/**
 * The same retrieval scope, resolved WITHOUT a request.
 *
 * Exists because many session-creation call sites are not request-scoped - a manager taking
 * `{ user, ability, logger }`, a queue handler, an overlay service - and the request-shaped resolver
 * above cannot serve them.
 *
 * COVERAGE, stated precisely because an earlier version of this comment overstated it: of the three
 * call sites wired to this function, only `sessionCrud.getOrCreateSession` currently reaches the
 * derivation. The two route sites (voice-sessions, voice/v2/sessions) create
 * sessions with no `knowledgeIds`, and `sessionService.createSession` skips the derivation entirely
 * for an empty list - so their thunks cannot fire today. They are wired deliberately, so a route that
 * later attaches files is correct by default rather than silently unscoped; do not read them as three
 * live derivation paths. The mainline public-API path is covered separately by the request-shaped
 * wrapper above, via `POST /api/sessions/create`.
 *
 * Everything the request version added was MEMOIZATION, not authority: `getRequestEntitlements` is
 * `req.entitlements ??= getUserEntitlements(req.user)`, and nothing else in the tree writes that
 * memo, so it cannot hold a narrower set than `getUserEntitlements(user)` would return. Membership is
 * the same story by a different route: `getRequestMembershipOrgIds` takes no id and always resolves
 * `req.user.id`, and it is the WRAPPER's ternary above - not the memo - that sends any other id to the
 * repository. So this resolves the same values from the same sources; a caller with a request should
 * still prefer the wrapper above so one request pays once.
 */
export async function resolveRetrievalLakeScopeForUser(
  user: NonNullable<RetrievalScopeRequest['user']>,
  opts: {
    logger?: Logger;
    /** Pre-resolved keys (the request path passes its memo); resolved from the user when absent. */
    entitlementKeys?: string[];
    /** Pre-memoized membership lookup; falls back to the repository when absent. */
    findMembershipOrgIds?: (uid: string) => Promise<string[]>;
    /**
     * Default `true` - today's behaviour for every existing caller, none of which passes this
     * flag. Pass `false` to opt a caller OUT of the privileged static-registry widening below.
     * Two callers do. The list-label route (resolveLakeListRetrievalScope, via the request wrapper
     * above) labels what chat searches, and chat never gets this widening. The attachment door
     * (attachmentLakeAccess) does too: that widening escalates registry reach from passages
     * (semantic-search) to whole inlined documents, and the chat attachment door structurally
     * cannot follow it (`b4m-core/services` cannot import `@server/*`), so inheriting it here
     * would ship the two attachment doors disagreeing for exactly the caller class most likely
     * to notice.
     */
    staticRegistryBypass?: boolean;
    /**
     * Default `false`. Pass `true` to resolve the ATTACHMENT scope instead of the retrieval one:
     * draft lakes join active ones, matching the browse door that admitted the file to the
     * workbench. Only `createAttachmentLakeAccess` passes it - the derivation call sites
     * below (sessionCrud, the voice and quest-plan routes) are retrieval and must not, or an
     * unpublished lake would become ground truth for a question the user never pointed at it.
     */
    includeDraftLakes?: boolean;
  } = {}
): Promise<RetrievalLakeScope> {
  // Resolved for every caller, including admins. The static-registry bypass below covers only STATIC
  // lakes, so an admin given no keys would lose an entitlement-gated DYNAMIC lake that a plain
  // subscriber holding the same key keeps.
  const entitlementKeys = opts.entitlementKeys ?? (await getUserEntitlements(user));

  // Projected field-for-field to what ToolContext hands the same function in the chat tool, so
  // "same lake set" is a property of the call, not a coincidence. Membership is resolved INSIDE the
  // shared resolver from user.id, not from user.organizationId (the selected-org display pointer).
  const scope = await getDynamicDataLakeAccess(
    {
      db: {
        dataLakes: dataLakeRepository,
        organizations: {
          findMembershipOrgIds: opts.findMembershipOrgIds ?? (uid => organizationRepository.findMembershipOrgIds(uid)),
        },
        // The grant rung, on the same terms browse resolves it. Both are wired here for the same
        // reason the chat/tool contexts carry them: an unthreaded site is not a type error, it just
        // silently drops a grant-reached lake out of retrieval.
        dataLakeAccessGrants: dataLakeAccessGrantRepository,
        adminSettings: adminSettingsRepository,
        spaceMembership: lakeSpaceMembership,
      },
      user: { id: user.id, tags: user.tags ?? [] },
      entitlementKeys,
      // The subscription/registry arm propagates a failure instead of degrading to `[]`, so this path
      // has no short key list to vouch for there. NOT true of the partner arm: partnerRules' rule load
      // fails closed to an empty map, so a rules-DB outage silently drops partner-granted keys and
      // this `true` overstates them. Deriving it needs that arm to surface its own degradation first.
      // A future swallow-and-degrade here must set this from the value it degrades on, not leave the
      // `true` standing.
      entitlementKeysResolved: true,
      logger: opts.logger,
    },
    { includeDraftLakes: opts.includeDraftLakes }
  );

  const isPrivileged = !!user.isAdmin || hasDeveloperUserTag(user.tags);
  return isPrivileged && (opts.staticRegistryBypass ?? true) ? withStaticRegistryBypass(scope) : scope;
}
