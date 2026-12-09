/**
 * The single registry for every data-lake react-query key. The data-lake cache used to have
 * three modules (dataLakes.ts, dataLakeWizard.ts, fabFiles.ts) inventing keys for the same
 * endpoints as string literals; invalidations only cohere when every producer and consumer
 * names keys through here. Never write a data-lake query key as a literal outside this file
 * (tests asserting parity are the one exception).
 *
 * Key relationships (react-query prefix matching):
 * - `list` is a prefix of `public`/`archived`/`deleted`/`transitional`, so invalidating it
 *   refreshes those catalogs too.
 * - `filesRoot`/`tagCountsRoot`/`articlesRoot` are bare prefixes: files are keyed by lake id
 *   + params, tag-counts/articles by a browse-source discriminator ('opti' | 'datalakes').
 *   Invalidate the root so every variant refreshes; a fully-specified key would refresh only
 *   one surface.
 */
// Type-only: keeps this module runtime-free (no cycle with dataLakes.ts, which value-imports us).
import type { DataLakeArticlesParams, DataLakeBrowseSource, DataLakeListScope } from '@client/app/hooks/data/dataLakes';

export const dataLakeKeys = {
  /** The lake list (GET /api/data-lakes). */
  list: ['data-lakes'] as const,
  /**
   * One lake with the caller's rights on it (GET /api/data-lakes/:id), read by the lake page. Under
   * the `data-lakes` prefix so a follow, update or proposal review refreshes the page header too.
   */
  one: (dataLakeId: string) => ['data-lakes', 'one', dataLakeId] as const,
  /**
   * One lake's What is new feed (GET /api/data-lakes/:id/feed). Under the `data-lakes` prefix so
   * whatever refreshes the lake list (a review, a file added) refreshes the feed too.
   */
  feed: (dataLakeId: string) => ['data-lakes', 'feed', dataLakeId] as const,
  /**
   * The lake list with the opt-in `retrievable` label, optionally for one session (GET
   * /api/data-lakes?includeRetrievability=true&sessionId=). Distinct from `list` so an unlabeled
   * response never answers a labeled read; under the `data-lakes` prefix so list invalidations reach it.
   */
  listWithRetrievability: (sessionId: string | null, scope?: DataLakeListScope) =>
    scope
      ? (['data-lakes', 'retrievability', sessionId, scope] as const)
      : (['data-lakes', 'retrievability', sessionId] as const),
  /**
   * The lake list as it applies to ANOTHER user - same rows, but `canPreauthorize` resolved
   * against `userId` rather than the caller (GET /api/data-lakes?preauthorizableFor=, #2945).
   *
   * A distinct key, not `list`, because the two responses differ in exactly the field the admin
   * key-mint picker gates on: sharing `list` would let a target-scoped response answer the
   * ordinary lake list and offer the caller admissions that are not theirs. Kept UNDER the
   * `data-lakes` prefix on purpose, so a rename or visibility change still refreshes it.
   */
  preauthorizableFor: (userId: string) => ['data-lakes', 'preauthorizable-for', userId] as const,
  /**
   * The slug a create with `name` would get in `orgId`'s scope (GET /api/data-lakes/slug-preview).
   * Under the `data-lakes` prefix so a create or delete invalidating `list` refreshes it.
   */
  slugPreview: (name: string, orgId: string | undefined, tagPrefix?: string) =>
    ['data-lakes', 'slug-preview', name, orgId, tagPrefix ?? null] as const,
  /** One lake's owner-facing access & membership view (GET /api/data-lakes/:id/access). */
  access: (dataLakeId: string) => ['data-lakes', 'access', dataLakeId] as const,
  /**
   * Who one lake's ownership may be transferred to (GET /api/data-lakes/:id/transfer-ownership).
   * Deliberately NOT nested under `access`: a completed transfer invalidates both, but the picker's
   * option set is fetched only while the transfer dialog is open and must not ride along on every
   * access-view refresh.
   */
  ownershipCandidates: (dataLakeId: string) => ['data-lakes', 'ownership-candidates', dataLakeId] as const,
  /**
   * The caller's OWN pending ownership offers (GET /api/data-lakes/ownership-offers). Kept under
   * the `data-lakes` prefix on purpose: accepting one changes the lake list, so the two refresh
   * together, and an accept/decline invalidates this key explicitly.
   */
  ownershipOffers: ['data-lakes', 'ownership-offers'] as const,
  /** The caller's own pending access offers and grant notices (GET /api/data-lakes/grant-offers). */
  grantOffers: ['data-lakes', 'grant-offers'] as const,
  /** One lake's access offers awaiting recipients (GET /api/data-lakes/:id/grant-offers). */
  lakeGrantOffers: (dataLakeId: string) => ['data-lakes', 'lake-grant-offers', dataLakeId] as const,
  /** One page-set of the public-lake discovery catalog, per search term. */
  public: (search: string) => ['data-lakes', 'public', { search }] as const,
  /** Every search's Discover catalog: what a follow or unfollow invalidates. */
  publicRoot: ['data-lakes', 'public'] as const,
  archived: ['data-lakes', 'archived'] as const,
  deleted: ['data-lakes', 'deleted'] as const,
  /** Lakes stranded mid-lifecycle (GET /api/data-lakes/transitional) - the needs-attention list. */
  transitional: ['data-lakes', 'transitional'] as const,
  /** Batches still ingesting or in the background AI-tagging phase. */
  activeBatches: ['data-lake-batches', 'active'] as const,
  /** Query key for one lake's file list. `params` stays in the key for parity with the
   *  pre-registry shape (a trailing `undefined` hashes as null and must keep doing so), and it
   *  is what separates the full list from the Uncategorized-only and one-folder slices of the same
   *  route - all stay under `filesOf`, so one tag write still invalidates every one. */
  files: (dataLakeId: string | null, params?: { limit?: number; uncategorized?: boolean; tag?: string }) =>
    ['dataLakeFiles', dataLakeId, params] as const,
  /** Invalidation prefix covering every `files(id, ...)` variant of one lake. */
  filesOf: (dataLakeId: string) => ['dataLakeFiles', dataLakeId] as const,
  /** Invalidation prefix covering all lakes' file lists. */
  filesRoot: ['dataLakeFiles'] as const,
  /** The Drive folder feeding one lake (GET /api/data-lakes/:id/drive-connection). */
  driveConnection: (dataLakeId?: string) => ['lake-drive-connection', dataLakeId] as const,
  /** Prefix of every lake's Drive connection read. */
  driveConnectionRoot: ['lake-drive-connection'] as const,
  /** The repository feeding one lake (GET /api/data-lakes/:id/github-connection). */
  gitHubConnection: (dataLakeId?: string) => ['lake-github-connection', dataLakeId] as const,
  /** Prefix of every lake's GitHub connection read. */
  gitHubConnectionRoot: ['lake-github-connection'] as const,
  /** The repository picker's list for one lake's connect flow (GET .../github-connection/repositories). */
  gitHubRepositoryChoices: (dataLakeId?: string) => ['lake-github-repository-choices', dataLakeId] as const,
  /** One lake's derived health report (GET /api/data-lakes/:id/health), #1666. */
  health: (dataLakeId: string) => ['dataLakeHealth', dataLakeId] as const,
  /** Invalidation prefix covering every lake's health - used when a batch finishes ingesting, which
   *  is the moment a pending "indexing" badge should become measured (the message carries no lake id). */
  healthRoot: ['dataLakeHealth'] as const,
  /**
   * One lake's unanswered duplicate groups (GET /api/data-lakes/:id/membership-duplicates), #2238.
   * Kept out of the `health` key even though both report duplicates: this one is manage-gated and
   * ruling-aware, so a reader who may see `health` may get a 4xx here, and sharing a key would let
   * one surface's permission rejection blank the other.
   */
  membershipDuplicates: (dataLakeId: string) => ['dataLakeMembershipDuplicates', dataLakeId] as const,
  /** One lake's count of under-chunked files (GET /api/data-lakes/:id/rechunk) - the "Rebuild
   *  passages" badge, polled while a rebuild drains. */
  rebuildStatus: (dataLakeId: string) => ['dataLakeRebuildStatus', dataLakeId] as const,
  /** One lake's convergence plan (GET /api/data-lakes/:id/converge), #1681 - the preview an owner
   *  reads before confirming a wave. */
  convergencePlan: (dataLakeId: string) => ['dataLakeConvergencePlan', dataLakeId] as const,
  /** One lake's memory-profile state (GET /api/data-lakes/:id/lake-memory) - polled while
   *  a build is running. */
  lakeMemory: (dataLakeId: string) => ['dataLakeMemory', dataLakeId] as const,
  /** With a `scope` the key is a sibling of the unscoped one, so the manager's and the panel's trees never share a cache entry. */
  tagCounts: (source: DataLakeBrowseSource, scope?: DataLakeListScope) =>
    scope ? (['dataLakeTagCounts', source, scope] as const) : (['dataLakeTagCounts', source] as const),
  /** The tree for the selected lakes only (`?lakeId=`). Under `tagCountsRoot`, so every tag-count
   *  invalidation reaches it; ids sorted so selection order does not split the cache. */
  tagCountsScoped: (source: DataLakeBrowseSource, lakeIds: readonly string[]) =>
    ['dataLakeTagCounts', source, 'scoped', ...[...lakeIds].sort()] as const,
  /** Prefix of every `tagCountsScoped` key for `source`. */
  tagCountsScopedRoot: (source: DataLakeBrowseSource) => ['dataLakeTagCounts', source, 'scoped'] as const,
  tagCountsRoot: ['dataLakeTagCounts'] as const,
  articles: (source: DataLakeBrowseSource, params?: DataLakeArticlesParams) =>
    ['dataLakeArticles', source, params] as const,
  articlesRoot: ['dataLakeArticles'] as const,
  /**
   * One lake's spend view (GET /api/data-lakes/:id/spend). Deliberately NOT nested under
   * `list` - `list` is a shared invalidation prefix for renames/visibility changes, and keying
   * spend under it would refetch spend on every unrelated lake mutation.
   */
  spend: (dataLakeId: string | null, days: number) => ['dataLakeSpend', dataLakeId, { days }] as const,
  /**
   * One lake's config-change history (GET /api/data-lakes/:id/config-history), #1769. Outside the
   * `list` prefix for the same reason as `spend`: `list` is the invalidation prefix for renames and
   * visibility changes, and those are exactly the writes that ADD a history row - so keying history
   * under it would refetch the history of every lake on any lake edit. The one lake whose history a
   * config write does invalidate is invalidated explicitly, by this key.
   */
  configHistory: (dataLakeId: string | null, limit?: number) =>
    ['dataLakeConfigHistory', dataLakeId, { limit }] as const,
  /** Invalidation prefix covering every `limit` variant of ONE lake's history - what a config write
   *  invalidates, since a write adds a row to exactly one lake's history. */
  configHistoryOf: (dataLakeId: string) => ['dataLakeConfigHistory', dataLakeId] as const,
  /** Invalidation prefix covering every lake's config history. */
  configHistoryRoot: ['dataLakeConfigHistory'] as const,
  /**
   * One lake's acquisition review queue (GET /api/data-lakes/:id/proposals), #1671. Outside `list`
   * for the same reason as `spend`: `list` is the shared invalidation prefix for renames and
   * visibility changes, and the queue has nothing to do with those.
   */
  proposals: (dataLakeId: string | null, status?: string) => ['dataLakeProposals', dataLakeId, { status }] as const,
  /** Invalidation prefix covering every status variant of one lake's queue. */
  proposalsOf: (dataLakeId: string) => ['dataLakeProposals', dataLakeId] as const,
  /** Per-host approve/decline counts. Under the `proposalsOf` prefix, so every queue invalidation refreshes it. */
  proposalHostCounts: (dataLakeId: string | null) => ['dataLakeProposals', dataLakeId, 'hostCounts'] as const,
  /**
   * One lake's detected corpus problems (GET /api/data-lakes/:id/findings), #3039. Outside `list`
   * for the same reason as `spend` and `proposals`, and keyed by the filter pair because the route
   * narrows server-side - a client-side filter over one cached page would hide rows the bound cut.
   */
  findings: (dataLakeId: string | null, filters?: { status?: string; kind?: string; limit?: number }) =>
    ['dataLakeFindings', dataLakeId, filters ?? {}] as const,
  /** Invalidation prefix covering every filter variant of one lake's findings. */
  findingsOf: (dataLakeId: string) => ['dataLakeFindings', dataLakeId] as const,
  /** One lake's files the connected source holds but the sync refused (GET /api/data-lakes/:id/skipped-files). */
  skippedFiles: (dataLakeId: string | null) => ['dataLakeSkippedFiles', dataLakeId] as const,
  /** Invalidation prefix covering one lake's skipped-file pages; same key, since the list has no filters. */
  skippedFilesOf: (dataLakeId: string) => ['dataLakeSkippedFiles', dataLakeId] as const,
  /**
   * One file's current tag names under one lake's prefix
   * (GET /api/data-lakes/:id/files/:fabFileId/tags). Seeds the retag editor: a tag write is
   * replace-semantics, so the editor must start from the real current set or a submit silently
   * strips every name it never knew about.
   */
  lakeFileTags: (dataLakeId: string, fabFileId: string) => ['dataLakeFileTags', dataLakeId, fabFileId] as const,
  /** Invalidation prefix covering every file's tag seed in one lake - what a corpus action stales. */
  lakeFileTagsOf: (dataLakeId: string) => ['dataLakeFileTags', dataLakeId] as const,
  /**
   * One lake's saved research configurations (GET /api/data-lakes/:id/research/configs), #1682.
   * Outside `list` for the same reason as `spend` and `proposals`.
   */
  researchConfigs: (dataLakeId: string | null) => ['dataLakeResearchConfigs', dataLakeId] as const,
  /**
   * One lake's research run history (GET /api/data-lakes/:id/research/runs). A SEPARATE root from
   * the configs, not a child: starting a run writes a run and touches a config's `lastRunAt`, but
   * the run list is polled while a run is in flight and the config list must not ride along on
   * every poll.
   */
  researchRuns: (dataLakeId: string | null, limit?: number) => ['dataLakeResearchRuns', dataLakeId, { limit }] as const,
  /** Invalidation prefix covering every `limit` variant of one lake's run history. */
  researchRunsOf: (dataLakeId: string) => ['dataLakeResearchRuns', dataLakeId] as const,
};
