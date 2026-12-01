import { requireEnv } from '@bike4mind/common';

// Kept apart from publishStoredArtifact so the read routes need not load its bcrypt, storage and renderer graph.

/** Joins the app origin to a publish URL path. */
export function absolutePublishUrl(path: string): string {
  return `${requireEnv('APP_URL', process.env.APP_URL).trim().replace(/\/+$/, '')}${path}`;
}

/** Sort for picking one page when an artifact has several. Shared so a list and a republish agree on which. */
export const LATEST_PAGE_FIRST = { publishedAt: -1, _id: -1 } as const;
