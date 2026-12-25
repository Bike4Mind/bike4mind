/** Address of an organization's official feed. Older pages are path segments, since a CDN may not key on the query. */
export const officialFeedPath = (slug: string, page = 1): string =>
  `/o/${encodeURIComponent(slug)}${page > 1 ? `/page/${page}` : ''}`;

export const officialFeedRssPath = (slug: string): string => `${officialFeedPath(slug)}/feed.xml`;
