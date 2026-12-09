// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { premiumToolSideEffects } from '../../premium-generated/premiumToolSideEffects.generated';
import { mergeContributedToolSideEffects } from './mergeContributedToolSideEffects';

describe('contributed tool side effects', () => {
  it('no contributed entry is rejected (invalid value, conflict with core, or disagreement between packages)', () => {
    expect(mergeContributedToolSideEffects(premiumToolSideEffects).rejected).toEqual([]);
  });
});
