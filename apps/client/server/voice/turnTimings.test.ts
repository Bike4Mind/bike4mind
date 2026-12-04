import { describe, expect, it } from 'vitest';
import { createTurnTimer } from './turnTimings';

describe('createTurnTimer', () => {
  it('reports each stage as milliseconds from the start of the turn', () => {
    let clock = 1000;
    const timer = createTurnTimer(() => clock);
    clock = 1012.4;
    timer.mark('tokenVerified');
    clock = 1480;
    timer.mark('firstToken');
    expect(timer.timings()).toEqual({ tokenVerified: 12, firstToken: 480 });
  });

  it('keeps the first time a stage was reached', () => {
    let clock = 0;
    const timer = createTurnTimer(() => clock);
    clock = 300;
    timer.mark('firstToken');
    clock = 900;
    timer.mark('firstToken');
    expect(timer.timings()).toEqual({ firstToken: 300 });
  });
});
