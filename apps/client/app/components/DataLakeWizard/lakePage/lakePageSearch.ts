/**
 * The search params of `/lakes/$lakeId` (the lake page). Pure and React-free, because router.tsx
 * imports it eagerly.
 */

export const LAKE_PAGE_TABS = ['decisions', 'new', 'knows'] as const;

export type LakePageTab = (typeof LAKE_PAGE_TABS)[number];

export const LAKE_PAGE_TAB_LABELS: Readonly<Record<LakePageTab, string>> = {
  decisions: 'Needs a decision',
  new: 'What is new',
  knows: 'What the lake knows',
};

export const LAKE_SETTINGS_TABS = ['settings', 'research', 'spend', 'history', 'access'] as const;

export type LakeSettingsSheetTab = (typeof LAKE_SETTINGS_TABS)[number];

export type LakePageSearch = { tab?: LakePageTab; settings?: LakeSettingsSheetTab; digest?: 'on' };

export const isLakePageTab = (value: unknown): value is LakePageTab =>
  typeof value === 'string' && (LAKE_PAGE_TABS as readonly string[]).includes(value);

export const isLakeSettingsTab = (value: unknown): value is LakeSettingsSheetTab =>
  typeof value === 'string' && (LAKE_SETTINGS_TABS as readonly string[]).includes(value);

/**
 * The route's `validateSearch`: an unknown tab or settings value is dropped. The default tab depends on the lake (pending
 * proposals for a manager, then a non-empty feed), so it is resolved on the page.
 */
export const parseLakePageSearch = (search: Record<string, unknown>): LakePageSearch => ({
  tab: isLakePageTab(search.tab) ? search.tab : undefined,
  settings: isLakeSettingsTab(search.settings) ? search.settings : undefined,
  digest: search.digest === 'on' ? 'on' : undefined,
});

/** Tab changes keep the rest of the search, so a deep-linked settings sheet survives them. */
export const withTab = (prev: LakePageSearch, tab: LakePageTab): LakePageSearch => ({ ...prev, tab });

export const withoutDigest = (prev: LakePageSearch): LakePageSearch => ({ ...prev, digest: undefined });

export const withoutSettings = (prev: LakePageSearch): LakePageSearch => ({ ...prev, settings: undefined });
