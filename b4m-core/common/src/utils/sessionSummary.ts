/**
 * True for an uncurated session summary: a file with a `sessionId` and no `curated-notebook` tag.
 * Every lake door hides these. In-memory mirror of `buildSessionSummaryExclusionFilter`
 * (packages/database/src/queries/fabFileSearchQuery.ts); keep the two in sync.
 */
export function isExcludedSessionSummary(file: {
  sessionId?: unknown;
  tags?: ReadonlyArray<{ name: string }> | null;
}): boolean {
  return file.sessionId != null && !(file.tags ?? []).some(tag => tag.name === 'curated-notebook');
}
