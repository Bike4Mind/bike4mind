/**
 * The single registry for every fab-file react-query key. Mirrors dataLakeKeys.ts:
 * the fab-file cache had ~30 inline `['fabFiles', ...]` literals inside fabFiles.ts and
 * ~28 more across 15 other files; invalidations only cohere when every producer and
 * consumer names keys through here. Never write a fab-file query key as a literal
 * outside this file (the parity test is the one exception).
 *
 * Key relationships (react-query prefix matching):
 * - `all` is the bare prefix: it covers every list, search, and per-doc entry below.
 * - `own` prefixes `ownList`/`ownBySession`, so invalidating it refreshes both the
 *   paged file browser and per-session attachment lists.
 * - `doc(id)` is the per-document cache entry - list and search hooks seed it via
 *   seedFabFileDocCache (fabFileQueries.ts) - and a prefix of `content(id)`.
 */
// Type-only, and pointed at the defining module rather than the fabFiles barrel: this module
// stays runtime-free, with no cycle back through the barrel whose modules value-import us.
import type { FabFileTypeFilter } from '@bike4mind/common';
import type { ISearchFabFilesParams } from '@client/app/hooks/data/fabFileSearch';

/** Filters accepted by the paged own-files list (GET /api/files). */
export interface FabFileListFilters {
  tags?: string;
  type?: FabFileTypeFilter;
  shared?: boolean;
  projectId?: string;
}

export const fabFileKeys = {
  all: ['fabFiles'] as const,
  /** Per-document cache entry. `null`/`undefined` ids stay in the key for parity with
   *  the pre-registry literals (those hooks are `enabled`-gated, never fetched). */
  doc: (id: string | null | undefined) => ['fabFiles', id] as const,
  content: (id: string | undefined) => ['fabFiles', id, 'content'] as const,
  /** Content fetch keyed by `strict`, since strict and lenient reads cache different results;
   *  `content(id)` stays its invalidation prefix. */
  contentRead: (id: string | undefined, strict: boolean) => ['fabFiles', id, 'content', strict] as const,
  name: (id: string) => ['fabFiles', 'name', id] as const,
  /** A generated file's trail (GET /api/studio/files/:id/lineage); `doc(id)` is its invalidation prefix. */
  lineage: (id: string) => ['fabFiles', id, 'lineage'] as const,
  /** A generated voice clip's script and word timings (GET /api/studio/files/:id/speech-script). */
  speechScript: (id: string) => ['fabFiles', id, 'speechScript'] as const,
  /** Invalidation prefix covering ownList and ownBySession. */
  own: ['fabFiles', 'own'] as const,
  ownList: (params: { search: string; filters: FabFileListFilters; sort: string; sortField: string }) =>
    ['fabFiles', 'own', params] as const,
  ownBySession: (sessionId: string) => ['fabFiles', 'own', { sessionId }] as const,
  /** A notebook list with its omitted count; `ownBySession` is its invalidation prefix. */
  sessionListing: (sessionId: string, pinnedIds: string[]) =>
    ['fabFiles', 'own', { sessionId }, 'listing', pinnedIds.join(',')] as const,
  /** Prefix covering every `quest` entry. */
  questAll: ['fabFiles', 'quest'] as const,
  quest: (questId: string) => ['fabFiles', 'quest', questId] as const,
  /** The ids of the caller's starred files (GET /api/files/favorites). */
  starredIds: ['fabFiles', 'starred'] as const,
  /** The generation models behind the caller's files (GET /api/files/generation-models). */
  generationModels: ['fabFiles', 'generationModels'] as const,
  combined: (params: {
    searchTerm: string;
    filters: { type?: 'text' | 'pdf' | 'url' | 'image'; shared?: boolean };
    sort: string;
    sortField: string;
    page: number;
  }) => ['fabFiles', 'combined', params] as const,
  /** Invalidation prefix covering search, searchInfinite and searchPaginated. */
  searchAll: ['fabFiles', 'search'] as const,
  search: (params?: ISearchFabFilesParams) => ['fabFiles', 'search', params] as const,
  searchInfinite: (params?: ISearchFabFilesParams) => ['fabFiles', 'search', 'infinite', params] as const,
  searchPaginated: (params: ISearchFabFilesParams & { page: number }) =>
    ['fabFiles', 'search', 'paginated', params] as const,
};
