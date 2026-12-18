import { useQuery } from '@tanstack/react-query';
import type { HelpIndex, HelpIndexEntry, HelpCategory } from '@bike4mind/scripts/help/types';
import { useAccessToken } from './useAccessToken';

/**
 * Simple non-reversible hash for cache key derivation.
 * Produces a short hash suitable for React Query keys without exposing the raw token.
 *
 * Uses a basic bitwise DJB2-style hash. Collisions are acceptable here - a collision
 * only causes an unnecessary cache miss (re-fetch), never incorrect data, since the
 * server performs its own auth-based filtering regardless of the client cache key.
 */
function hashForCacheKey(str: string): string {
  let hash = 0;
  for (let i = 0; i < str.length; i++) {
    hash = ((hash << 5) - hash + str.charCodeAt(i)) | 0;
  }
  return Math.abs(hash).toString(36);
}

/**
 * Load help index from API with proper cache handling.
 * Sends auth headers so the server can return admin-only entries for admin users.
 */
const loadHelpIndex = async (accessToken: string | null): Promise<HelpIndex> => {
  try {
    const response = await fetch('/api/help', {
      credentials: 'include',
      headers: {
        'Content-Type': 'application/json',
        ...(accessToken && { Authorization: `Bearer ${accessToken}` }),
      },
    });

    if (!response.ok) {
      throw new Error(`Failed to load help index: ${response.status}`);
    }

    return response.json();
  } catch (error) {
    console.warn('[HelpIndex] Failed to load help index:', error);
    return {
      entries: [],
      categories: [],
      version: 'not-built',
    };
  }
};

/**
 * Hook to load and access the help documentation index
 *
 * Cache strategy:
 * - staleTime: 5 minutes - matches server Cache-Control max-age
 * - gcTime: 30 minutes - keep in memory for quick access
 * - Server uses ETag for efficient revalidation
 * - Query key includes a token hash so cache busts instantly on login/logout/user switch
 *   (the server does role-based filtering; the client key just needs to be session-unique)
 */
export const useHelpIndex = () => {
  const accessToken = useAccessToken(state => state.accessToken);
  const impersonating = useAccessToken(state => state.impersonating);
  // Hash the token for a session-unique cache key that busts immediately on login/logout
  // without exposing the JWT in React Query DevTools or telemetry
  const sessionKey = accessToken ? hashForCacheKey(accessToken) : 'anonymous';

  return useQuery({
    queryKey: ['help-index', sessionKey],
    enabled: !impersonating,
    queryFn: () => loadHelpIndex(accessToken),
    staleTime: 5 * 60 * 1000, // 5 minutes - matches server cache
    gcTime: 30 * 60 * 1000, // 30 minutes
    refetchOnMount: 'always',
  });
};

/**
 * Get an entry by its slug
 */
export const getEntryBySlug = (entries: HelpIndexEntry[], slug: string): HelpIndexEntry | undefined => {
  return entries.find(entry => entry.slug === slug);
};

/**
 * Get all entries in a category
 */
export const getEntriesByCategory = (entries: HelpIndexEntry[], category: string): HelpIndexEntry[] => {
  return entries.filter(entry => entry.category === category);
};

/**
 * Get the category path for breadcrumbs
 * Returns an array of category names from root to the entry's category
 */
export const getCategoryPath = (category: string): string[] => {
  return category.split('/').filter(Boolean);
};

/**
 * Find a category by name in the category tree
 */
export const findCategory = (categories: HelpCategory[], name: string): HelpCategory | undefined => {
  for (const cat of categories) {
    if (cat.name === name) {
      return cat;
    }
    const found = findCategory(cat.subcategories, name);
    if (found) {
      return found;
    }
  }
  return undefined;
};

/** Strip punctuation and collapse whitespace so "github?" matches "github" */
function sanitizeQuery(raw: string): string {
  return raw
    .replace(/[^\w\s-]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Words that carry no search signal, dropped before the all-words match ("how do I upload a file"). */
const SEARCH_STOP_WORDS = new Set(['how', 'do', 'i', 'a', 'an', 'the', 'to', 'is', 'of', 'in', 'on', 'for', 'my']);

/**
 * Get entries matching a search query.
 * Entries containing the whole query as a phrase come first (also trying a
 * punctuation-stripped version so "github?" still matches "github"), then
 * entries where every non-stop word of the query appears in the title,
 * description, headings or tags.
 */
export const searchEntries = (entries: HelpIndexEntry[], query: string): HelpIndexEntry[] => {
  const normalizedQuery = query.toLowerCase().trim();
  if (!normalizedQuery) {
    return [];
  }

  const cleanedQuery = sanitizeQuery(normalizedQuery);

  const searchableText = (entry: HelpIndexEntry): string[] =>
    [entry.title, entry.description, ...entry.headings.map(h => h.text), ...entry.tags].map(f => f.toLowerCase());

  // A punctuation-only query ("?") sanitizes to '', and every string includes '', so it must not be tried.
  const tryCleanedPhrase = cleanedQuery !== '' && cleanedQuery !== normalizedQuery;

  const matchesPhrase = (fields: string[]): boolean =>
    fields.some(lower => lower.includes(normalizedQuery) || (tryCleanedPhrase && lower.includes(cleanedQuery)));

  const words = cleanedQuery.split(' ').filter(word => word && !SEARCH_STOP_WORDS.has(word));

  const matchesAllWords = (fields: string[]): boolean =>
    words.length > 0 && words.every(word => fields.some(lower => lower.includes(word)));

  const phraseMatches: HelpIndexEntry[] = [];
  const wordMatches: HelpIndexEntry[] = [];
  for (const entry of entries) {
    const fields = searchableText(entry);
    if (matchesPhrase(fields)) {
      phraseMatches.push(entry);
    } else if (matchesAllWords(fields)) {
      wordMatches.push(entry);
    }
  }
  return [...phraseMatches, ...wordMatches];
};

/**
 * Hook to get a specific help entry by slug
 */
export const useHelpEntry = (slug: string) => {
  const { data: index } = useHelpIndex();
  return index ? getEntryBySlug(index.entries, slug) : undefined;
};

export default useHelpIndex;
