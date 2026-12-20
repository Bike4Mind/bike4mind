import type { LakeAccessReason } from '@bike4mind/common';

export type LakeAccessGroupKey = 'mine' | 'shared' | 'following' | 'public';

export interface LakeAccessGroup<T> {
  key: LakeAccessGroupKey;
  label: string;
  lakes: T[];
}

const GROUP_ORDER: { key: LakeAccessGroupKey; label: string }[] = [
  { key: 'mine', label: 'My lakes' },
  { key: 'shared', label: 'Shared with me' },
  { key: 'following', label: 'Following' },
  // Callers group only with EnableLakeFollow on, when the list route drops unfollowed public lakes; kept as a fallback.
  { key: 'public', label: 'Public' },
];

const REASON_GROUP: Record<LakeAccessReason, LakeAccessGroupKey> = {
  owner: 'mine',
  manager: 'mine',
  organization: 'shared',
  shared: 'shared',
  tag: 'shared',
  followed: 'following',
  public: 'public',
};

const REASON_TOOLTIP: Partial<Record<LakeAccessReason, string>> = {
  organization: 'Shared through your organization',
  shared: 'Shared with you',
  tag: 'You hold its access tag',
};

/** Why a shared lake is on the list, for a row tooltip. Undefined for every other reason. */
export function lakeAccessReasonTooltip(
  reason: LakeAccessReason | undefined,
  sharedViaSpace?: { name: string }
): string | undefined {
  if (reason === 'shared' && sharedViaSpace) return `Shared via ${sharedViaSpace.name}`;
  return reason ? REASON_TOOLTIP[reason] : undefined;
}

/**
 * Groups the lake list by `accessReason`, keeping list order inside each group. Returns null when
 * grouping would add nothing: the admin list carries no reason on any row, and a list that falls
 * into one group reads better flat. A row without a reason in a reasoned list counts as the caller's own.
 */
export function groupLakesByAccess<T extends { accessReason?: LakeAccessReason }>(
  lakes: T[]
): LakeAccessGroup<T>[] | null {
  if (!lakes.some(lake => lake.accessReason)) return null;
  const buckets = new Map<LakeAccessGroupKey, T[]>();
  for (const lake of lakes) {
    const key = lake.accessReason ? REASON_GROUP[lake.accessReason] : 'mine';
    const bucket = buckets.get(key);
    if (bucket) bucket.push(lake);
    else buckets.set(key, [lake]);
  }
  if (buckets.size < 2) return null;
  return GROUP_ORDER.filter(({ key }) => buckets.has(key)).map(({ key, label }) => ({
    key,
    label,
    lakes: buckets.get(key) ?? [],
  }));
}
