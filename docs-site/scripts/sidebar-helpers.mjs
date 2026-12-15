// Pure helpers for sidebars.ts and docusaurus.config.ts, kept here so node --test can cover them.

// Top-level docs directories that are neither grouped in the sidebar nor excluded by the `_` prefix
// convention. `_`-prefixed directories are excluded from the site by Docusaurus.
export function findUngroupedDirs(groups, dirNames, notInSidebar) {
  const grouped = new Set(groups.flatMap(([, names]) => names.map((d) => d.split('/')[0])));
  return dirNames.filter((n) => !n.startsWith('_') && !grouped.has(n) && !notInSidebar.includes(n));
}

// Drops the developers/contributing sub-category, which the sidebar lists under Contribute instead.
export function filterContributing(items) {
  const isContributingDoc = (item) => item.type === 'doc' && item.id.startsWith('developers/contributing/');
  return items.filter((item) => !(item.type === 'category' && item.items.some(isContributingDoc)));
}
