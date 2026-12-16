import type { ChatArtifactAccessLevel, ChatArtifactOrigin } from '@shared/chat';
import type { ArtifactOriginFilter } from '../artifactLibrary';
import type { StatusFilter } from './StatusSegments';

/** The place's filters. An empty list in a group is "any". */
export interface ArtifactsFilter {
  /** "all" is every artifact; otherwise live or not published. */
  status: StatusFilter;
  /** An access level only exists on a live page, so picking one also picks Live. */
  access: readonly ChatArtifactAccessLevel[];
  types: readonly string[];
  /** Desktop only: where the artifact was made. Both picked is the same as neither. */
  origins: readonly ChatArtifactOrigin[];
}

export const DEFAULT_ARTIFACTS_FILTER: ArtifactsFilter = { status: 'all', access: [], types: [], origins: [] };

/** The one origin the list and the counts are narrowed to, or "all". */
export function originOf(filter: Pick<ArtifactsFilter, 'origins'>): ArtifactOriginFilter {
  return filter.origins.length === 1 ? filter.origins[0] : 'all';
}

/** What the Filter button counts: every picked access, type and origin. Status is not behind it. */
export function activeFilterCount(filter: ArtifactsFilter): number {
  return filter.access.length + filter.types.length + filter.origins.length;
}

export function isFiltered(filter: ArtifactsFilter): boolean {
  return filter.status !== 'all' || activeFilterCount(filter) > 0;
}

export function toggle<T>(list: readonly T[], value: T): T[] {
  return list.includes(value) ? list.filter(entry => entry !== value) : [...list, value];
}
