import { describe, expect, it } from 'vitest';
import type { AutoContainmentDecisionItem } from '@bike4mind/common';
import { ContainmentTally } from './tally';

describe('ContainmentTally', () => {
  it('counts skips by reason and decisions by outcome', () => {
    const tally = new ContainmentTally();
    tally.add({ status: 'skipped', reason: 'not_abuse' });
    tally.add({ status: 'skipped', reason: 'not_abuse' });
    tally.add({ status: 'skipped', reason: 'below_confidence' });
    tally.add({ status: 'decided', decision: { outcome: 'would_contain' } as AutoContainmentDecisionItem });

    expect(tally.counts).toEqual({
      'skipped:not_abuse': 2,
      'skipped:below_confidence': 1,
      'decided:would_contain': 1,
    });
  });
});
