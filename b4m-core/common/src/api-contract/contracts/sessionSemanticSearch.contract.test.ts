import { describe, expect, it } from 'vitest';
import { searchSessionsContract } from './sessionSemanticSearch.contract';

describe('searchSessionsContract', () => {
  // It accepts notebooks:read, a non-spending scope, but bills credits for expansion, embeddings and re-rank.
  it('marks the route as spending credits', () => {
    expect(searchSessionsContract.spendsCredits).toBe(true);
  });
});
