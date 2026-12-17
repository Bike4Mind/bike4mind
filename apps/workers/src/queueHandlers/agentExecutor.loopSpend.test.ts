import { describe, expect, it } from 'vitest';
import { backgroundChildLoopFields, cappedRunSpend } from './agentExecutor.loopSpend';

describe('backgroundChildLoopFields', () => {
  it('ties a loop run background child to the loop and what is left of the run cap', () => {
    expect(backgroundChildLoopFields({ loopId: 'loop-1', creditCap: 20 }, 5)).toEqual({
      loopSpendId: 'loop-1',
      creditCap: 15,
    });
  });

  it('never gives a child a negative cap once the run is over its own', () => {
    expect(backgroundChildLoopFields({ loopId: 'loop-1', creditCap: 20 }, 25)).toEqual({
      loopSpendId: 'loop-1',
      creditCap: 0,
    });
  });

  it('keeps the loop for a background child of a background child', () => {
    expect(backgroundChildLoopFields({ loopSpendId: 'loop-1', creditCap: 10 }, 2)).toEqual({
      loopSpendId: 'loop-1',
      creditCap: 8,
    });
  });

  it('leaves a run that is not part of a loop alone', () => {
    expect(backgroundChildLoopFields({ creditCap: 20 }, 5)).toEqual({});
  });

  it('adds no cap when the loop run has none', () => {
    expect(backgroundChildLoopFields({ loopId: 'loop-1' }, 5)).toEqual({ loopSpendId: 'loop-1' });
  });
});

describe('cappedRunSpend', () => {
  it('counts background subagent credits toward the run cap', () => {
    expect(cappedRunSpend(10, 30)).toBe(40);
  });
});
