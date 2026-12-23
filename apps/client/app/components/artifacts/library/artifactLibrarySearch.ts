import { z } from 'zod';
import { ArtifactAccessLevelSchema, type ArtifactListSortBy } from '@bike4mind/common';

/**
 * The library's filters as `/artifacts` search params, so a reload, a shared link and the legacy
 * `/profile?tab=published` redirect all land on the same view. Unknown values are dropped rather
 * than rejected: a stale link should still open the page.
 */

export const ARTIFACT_LIBRARY_STATUSES = ['all', 'live', 'notPublished', 'organization'] as const;
/** `organization` lists the organizations' own copies; the others filter the user's artifacts. */
export type ArtifactLibraryStatus = (typeof ARTIFACT_LIBRARY_STATUSES)[number];

export const ARTIFACT_LIBRARY_SORTS = {
  updated: { label: 'Last updated', sortBy: 'updatedAt', sortOrder: 'desc' },
  newest: { label: 'Newest', sortBy: 'createdAt', sortOrder: 'desc' },
  title: { label: 'Title A-Z', sortBy: 'title', sortOrder: 'asc' },
  type: { label: 'Type', sortBy: 'type', sortOrder: 'asc' },
} as const satisfies Record<string, { label: string; sortBy: ArtifactListSortBy; sortOrder: 'asc' | 'desc' }>;
export type ArtifactLibrarySortKey = keyof typeof ARTIFACT_LIBRARY_SORTS;
export const DEFAULT_ARTIFACT_LIBRARY_SORT: ArtifactLibrarySortKey = 'updated';

/**
 * Type chips. "Diagram" is mermaid, "Chart" is recharts and "Code" is code plus python; "Reply" and
 * "File" are published chat replies and files, which are live pages rather than artifacts.
 */
export const ARTIFACT_TYPE_CHIPS = [
  { value: 'html', label: 'HTML', types: ['html'] },
  { value: 'react', label: 'React', types: ['react'] },
  { value: 'diagram', label: 'Diagram', types: ['mermaid'] },
  { value: 'chart', label: 'Chart', types: ['recharts'] },
  { value: 'code', label: 'Code', types: ['code', 'python'] },
  { value: 'reply', label: 'Reply', types: ['reply'] },
  { value: 'file', label: 'File', types: ['file'] },
] as const;
export type ArtifactTypeChipValue = (typeof ARTIFACT_TYPE_CHIPS)[number]['value'];
const TYPE_CHIP_VALUES = ARTIFACT_TYPE_CHIPS.map(chip => chip.value) as [
  ArtifactTypeChipValue,
  ...ArtifactTypeChipValue[],
];

const SORT_KEYS = Object.keys(ARTIFACT_LIBRARY_SORTS) as [ArtifactLibrarySortKey, ...ArtifactLibrarySortKey[]];

/**
 * Router search types merge across routes, and the admin users list already types `status`, `sort`
 * and `order` with its own values, so this page names its status `show` and its sort `sortKey`.
 * `?status=` is still read, as an alias of `show`, so `/artifacts?status=live` links keep working.
 */
export type ArtifactLibrarySearch = {
  /** Absent: Live when the user has any live page, otherwise All. */
  show?: ArtifactLibraryStatus;
  access?: z.infer<typeof ArtifactAccessLevelSchema>[];
  type?: ArtifactTypeChipValue[];
  q?: string;
  sortKey?: ArtifactLibrarySortKey;
};

/** A single value or an array of them, keeping only the valid ones; undefined when none is. */
function validList<T extends string>(raw: unknown, schema: z.ZodType<T>): T[] | undefined {
  const values = (Array.isArray(raw) ? raw : [raw]).filter(value => schema.safeParse(value).success) as T[];
  return values.length > 0 ? [...new Set(values)] : undefined;
}

function validOne<T extends string>(raw: unknown, schema: z.ZodType<T>): T | undefined {
  const parsed = schema.safeParse(raw);
  return parsed.success ? parsed.data : undefined;
}

export function validateArtifactLibrarySearch(search: Record<string, unknown>): ArtifactLibrarySearch {
  const q = typeof search.q === 'string' && search.q.trim() ? search.q : undefined;
  return {
    show:
      validOne(search.show, z.enum(ARTIFACT_LIBRARY_STATUSES)) ??
      validOne(search.status, z.enum(ARTIFACT_LIBRARY_STATUSES)),
    access: validList(search.access, ArtifactAccessLevelSchema),
    type: validList(search.type, z.enum(TYPE_CHIP_VALUES)),
    q,
    sortKey: validOne(search.sortKey, z.enum(SORT_KEYS)),
  };
}

/** The API `type` values the selected chips stand for. */
export function apiTypesFor(chips: readonly ArtifactTypeChipValue[] | undefined): string[] {
  if (!chips?.length) return [];
  return ARTIFACT_TYPE_CHIPS.filter(chip => chips.includes(chip.value)).flatMap(chip => [...chip.types]);
}

/** Drops empty and default values so the URL only carries what the user chose. */
export function compactArtifactLibrarySearch(search: ArtifactLibrarySearch): ArtifactLibrarySearch {
  const compact: ArtifactLibrarySearch = {};
  if (search.show) compact.show = search.show;
  if (search.access?.length) compact.access = search.access;
  if (search.type?.length) compact.type = search.type;
  if (search.q?.trim()) compact.q = search.q;
  if (search.sortKey && search.sortKey !== DEFAULT_ARTIFACT_LIBRARY_SORT) compact.sortKey = search.sortKey;
  return compact;
}
