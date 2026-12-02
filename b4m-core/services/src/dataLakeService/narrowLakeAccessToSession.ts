import { effectiveIncludeLibraryFiles, retrievalTagsNameALake } from '@bike4mind/common';
import type { getDynamicDataLakeAccess } from './getDynamicDataLakeTags';
import { datalakeTagsFrom } from './getDataLakePrompts';

/** The resolved access set `getDynamicDataLakeAccess` returns, narrowed by the function below. */
export type ResolvedLakeAccessSet = Awaited<ReturnType<typeof getDynamicDataLakeAccess>>;

/**
 * Whether a session's `retrievalTags` name a LAKE at all - by identity (`datalake:x`) or by an
 * accessible lake's file-tag prefix (`acme:`). Both shapes identify a lake, so both are an opinion.
 *
 * Only the `datalake:`-prefixed entries name a lake by identity. `retrievalTags` is not universally
 * lake identity: a curated surface may scope a session by a content tag instead (a course tag, a
 * file-tag prefix), and those are consumed elsewhere as a plain tag filter on file tags. Matching
 * them against `lake.datalakeTag` retains nothing, which would silently take a session that
 * deliberately enabled the knowledge tool and leave its lake arms permanently empty. So a tag list
 * carrying no lake identity means "no lake opinion" - the same no-op as an absent list - NOT
 * "no lakes". Falling back to "no opinion" for the PREFIX shape left those sessions on the full
 * owner-wide union, the very bug `narrowLakeAccessToSession` exists to close.
 *
 * EXPORTED because the narrowing's no-op and its narrow-to-nothing are two different states that a
 * caller pairing this with `restrictToDataLake` must tell apart, and it cannot: both can leave the
 * lake arms looking a certain way, but only the second means "the session asked to be lake-scoped".
 * Pairing `restrictToDataLake` with a no-op narrow drops the owner/shared/group base arms for a
 * session that expressed no lake opinion, silently confining its grounding to lake content. Keep
 * this and the narrowing on the SAME predicate - a second copy is how those two states re-merge.
 *
 * Returns a plain boolean, deliberately NOT a `sessionRetrievalTags is string[]` type predicate: it
 * answers false for a non-empty list that names no lake, so the predicate form would narrow the
 * argument to `undefined` in the false branch - or to `never` where it is declared `string[]`, as at
 * the forced-retrieval call site. A later `if (!sessionNamesALake(...)) { tags.filter(...) }` would
 * then type-check against `never` and hide a real error.
 */
export function sessionNamesALake(access: ResolvedLakeAccessSet, sessionRetrievalTags: string[] | undefined): boolean {
  return retrievalTagsNameALake(
    sessionRetrievalTags,
    access.lakes.map(lake => lake.fileTagPrefix)
  );
}

/**
 * Whether a resolved access set still has a lake arm to search. With the library excluded and no
 * arm, an ownership query under restrictToDataLake has zero conditions and throws, so every
 * library-off search site checks this first.
 */
export function hasLakeArms(access: {
  dataLakeTags: readonly unknown[];
  dataLakeTagPrefixes: readonly unknown[];
  lakeMemberships: readonly unknown[];
}): boolean {
  return access.dataLakeTags.length > 0 || access.dataLakeTagPrefixes.length > 0 || access.lakeMemberships.length > 0;
}

/**
 * Whether a session leaves the caller's own/shared/group library out of its grounding (the
 * "+ My files" chip off). The ONE derivation forced retrieval (KnowledgeRetrievalFeature) and every
 * knowledge tool (resolveSessionLakeAccess.ts sessionExcludesLibrary) share: unset excludes exactly
 * when the session names a lake, which is the same predicate the narrowing uses. `access` is the
 * caller's PRE-narrowing lake access (it only matters for prefix-named lakes). Callers pass the
 * flag through libraryFlagForScope, so tags derived from an attached file never exclude.
 */
export function sessionExcludesLibraryFiles(
  includeLibraryFiles: boolean | undefined,
  access: ResolvedLakeAccessSet,
  sessionRetrievalTags: string[] | undefined
): boolean {
  return !effectiveIncludeLibraryFiles(includeLibraryFiles, sessionNamesALake(access, sessionRetrievalTags));
}

/**
 * Whether the session deliberately grounds on NO lake: an empty `retrievalTags` that a caller
 * actually chose, marked by the `lakeScopeExplicit` sidecar.
 *
 * This is the third state `sessionNamesALake` above cannot express. That predicate answers a
 * two-way question - "do these tags name a lake?" - and an empty list falls into its `false` arm
 * alongside "expressed no lake opinion", which the narrowing treats as a no-op and so leaves on
 * the caller's FULL owner-wide lake access. The two are opposites: one wants every reachable lake,
 * the other wants none. Only the sidecar separates them, because Mongoose hydrates an unset array
 * to `[]` and the two are indistinguishable on the stored document otherwise (see
 * SessionTypes.lakeScopeExplicit).
 *
 * Every lake-scope consumer must consult this BEFORE the narrowing, never instead of it - the
 * narrowing cannot see the sidecar and will happily return the whole access set. The consumers:
 * resolveSessionLakeAccess (all knowledge tools), KnowledgeRetrievalFeature (forced retrieval),
 * resolveLakeMemoryScope (the hot-card) and the promptMeta lake-scope seed. A surface that skips
 * it grounds a chat on every entitled lake while the API contract, the picker and the other
 * surfaces all say it grounds on none.
 *
 * "No LAKE", not "no corpus": the caller's own files are not lake content, so a surface honouring
 * this drops its lake arms and leaves the ownership/share/group arms alone.
 */
export function sessionGroundsOnNoLake(
  sessionRetrievalTags: string[] | undefined,
  lakeScopeExplicit: boolean | undefined
): boolean {
  return !!lakeScopeExplicit && !sessionRetrievalTags?.length;
}

/**
 * Narrow a caller's resolved lake access to the lakes their SESSION is scoped to
 * (`session.retrievalTags`, set by resolveLakeSessionDefaults or derived from a session's starting
 * files in sessionService.createSession).
 *
 * Purely subtractive: it can only remove lakes the caller already had access to, so it opens no new
 * access path. Without it, a session created FOR one lake still searches every lake its owner can
 * reach, because the knowledge tool resolves owner-wide access and never consults the session.
 *
 * FILTERS EACH BUCKET IN PLACE - never rebuilds them from `lakes`. `dataLakeTagPrefixes` is the OPEN
 * bucket, an ownership BYPASS in buildOwnershipConditions whose contract is that its prefixes are
 * sourced only from the hardcoded DATA_LAKES registry (see packages/database's fabFileSearchQuery).
 * Reconstructing the buckets from the lake list could promote a dynamic lake's user-controlled
 * prefix into that bypass; filtering can only ever remove, so bucket membership cannot move.
 *
 * Two DIFFERENT empty results, and collapsing them is a widening bug: a session that names a lake
 * the caller cannot reach must end up with NO lake access (they asked for something they may not
 * have), while a session whose tags name no lake at all has expressed no lake opinion and must be
 * left alone. `sessionNamesALake` above is the line between them, and it is the same predicate a
 * caller must consult before pairing this with `restrictToDataLake`.
 */
export function narrowLakeAccessToSession(
  access: ResolvedLakeAccessSet,
  sessionRetrievalTags: string[] | undefined
): ResolvedLakeAccessSet {
  if (!sessionNamesALake(access, sessionRetrievalTags)) return access;

  // Non-empty past the guard above, which returns false for an absent or empty list.
  const tags = sessionRetrievalTags ?? [];
  const lakeTags = datalakeTagsFrom(tags);
  const prefixMatched = access.lakes.filter(lake => lake.fileTagPrefix && tags.includes(lake.fileTagPrefix));

  // UNION, not either/or: a session may name one lake by identity and another by prefix, and
  // dropping the prefix-named one would narrow it further than it asked for.
  const wantedTags = new Set(lakeTags);
  const byIdentity = access.lakes.filter(lake => wantedTags.has(lake.datalakeTag));
  const retainedLakes = [...byIdentity, ...prefixMatched.filter(lake => !byIdentity.includes(lake))];

  const wanted = new Set(retainedLakes.map(lake => lake.datalakeTag));
  // Prefixes are matched by VALUE against the retained lakes, so a lake dropped from scope also
  // loses its prefix arm. Two lakes sharing a prefix is a pre-existing collision concern
  // (tagPrefixCollision.ts), not one this narrowing introduces.
  const retainedPrefixes = new Set(retainedLakes.map(lake => lake.fileTagPrefix));

  return {
    // Carried through: narrowing changes WHICH lakes are in scope, never whether the underlying read
    // saw them all. No consumer downstream of THIS function reads it today (the only reader is the
    // session-creation tag derivation, which never receives a narrowed set) - it is carried so the
    // value keeps meaning the same thing wherever the set travels, not to satisfy a live caller.
    lakeViewComplete: access.lakeViewComplete,
    // NOT carried through, deliberately (#3055): this function is a pure, synchronous filter
    // with no DB access, so it cannot itself answer the narrowed question - the account-wide
    // count can describe a lake outside the caller's requested selection entirely (caller can
    // access lake A, lacks the gate for unrelated lake B, session narrows to A only - carrying
    // the count forward would misreport B's exclusion as if it were in THIS turn's scope). A
    // caller that needs the narrowed answer measures it separately and precisely, restricted to
    // the session's own identity-named lakes - see measureIdentityNamedExclusion
    // (getDynamicDataLakeTags.ts) and its call site in ChatCompletionProcess. A session naming no
    // lake at all takes the early-return no-op path above and keeps the account-wide count,
    // since nothing was narrowed away from it.
    excludedByAccessCount: undefined,
    dataLakeTags: access.dataLakeTags.filter(tag => wanted.has(tag)),
    dataLakeTagPrefixes: access.dataLakeTagPrefixes.filter(prefix => retainedPrefixes.has(prefix)),
    scopedTagPrefixes: access.scopedTagPrefixes.filter(prefix => retainedPrefixes.has(prefix)),
    lakes: retainedLakes,
  };
}

/**
 * Drop the public lakes the caller reaches only through the public arm (`publicOnlyReach`) and
 * does not follow. Filters each bucket in place by value, like `narrowLakeAccessToSession`, so a
 * retained lake keeps its prefixes and no bucket is rebuilt. `followedLakeIds` undefined means
 * the follow gate is off (EnableLakeFollow) or unresolved, and returns `access` untouched.
 *
 * Contract: call it only AFTER the narrowing decision and only when the session names no lake
 * (`scopeLakeAccessToSession` below). Run first, it would hide the prefix that lets a session name
 * an unfollowed public lake, and a chat scoped to one must still answer from it.
 */
export function dropUnfollowedPublic<T extends ResolvedLakeAccessSet>(
  access: T,
  followedLakeIds: readonly string[] | undefined
): T {
  if (!followedLakeIds) return access;
  const followed = new Set(followedLakeIds);
  const dropped = access.lakes.filter(lake => lake.publicOnlyReach && !followed.has(lake.id));
  if (dropped.length === 0) return access;
  const retained = access.lakes.filter(lake => !dropped.includes(lake));
  const retainedTags = new Set(retained.map(lake => lake.datalakeTag));
  const retainedPrefixes = new Set(retained.map(lake => lake.fileTagPrefix));
  const droppedTags = new Set(dropped.map(lake => lake.datalakeTag).filter(tag => !retainedTags.has(tag)));
  const droppedPrefixes = new Set(
    dropped.map(lake => lake.fileTagPrefix).filter(prefix => !retainedPrefixes.has(prefix))
  );
  return {
    ...access,
    dataLakeTags: access.dataLakeTags.filter(tag => !droppedTags.has(tag)),
    dataLakeTagPrefixes: access.dataLakeTagPrefixes.filter(prefix => !droppedPrefixes.has(prefix)),
    scopedTagPrefixes: access.scopedTagPrefixes.filter(prefix => !droppedPrefixes.has(prefix)),
    lakes: retained,
  };
}

/**
 * The lakes an ambient surface searches for a session: narrowed to the lakes the session names,
 * or, when it names none, the caller's access minus unfollowed public lakes. The one ordering every
 * unscoped surface shares (knowledge tools, forced retrieval, the promptMeta seed).
 */
export function scopeLakeAccessToSession(
  access: ResolvedLakeAccessSet,
  sessionRetrievalTags: string[] | undefined,
  followedLakeIds: readonly string[] | undefined
): ResolvedLakeAccessSet {
  return sessionNamesALake(access, sessionRetrievalTags)
    ? narrowLakeAccessToSession(access, sessionRetrievalTags)
    : dropUnfollowedPublic(access, followedLakeIds);
}
