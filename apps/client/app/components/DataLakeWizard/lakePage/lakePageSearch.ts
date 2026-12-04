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

export type LakePageSearch = { tab?: LakePageTab };

export const isLakePageTab = (value: unknown): value is LakePageTab =>
  typeof value === 'string' && (LAKE_PAGE_TABS as readonly string[]).includes(value);

/**
 * The route's `validateSearch`: an unknown tab is dropped. The default tab depends on the lake (pending
 * proposals for a manager, then a non-empty feed), so it is resolved on the page.
 */
export const parseLakePageSearch = (search: Record<string, unknown>): LakePageSearch => ({
  tab: isLakePageTab(search.tab) ? search.tab : undefined,
});
