import { describe, expect, it } from 'vitest';
import { createTurnTimer, spokenUserTurns } from './turnTimings';

describe('createTurnTimer', () => {
  it('reports each stage as milliseconds from the start of the turn', () => {
    let clock = 1000;
    const timer = createTurnTimer(() => clock);
    clock = 1012.4;
    timer.mark('tokenVerified');
    clock = 1480;
    timer.mark('firstText');
    expect(timer.timings()).toEqual({ tokenVerified: 12, firstText: 480 });
  });

  it('keeps the first time a stage was reached', () => {
    let clock = 0;
    const timer = createTurnTimer(() => clock);
    clock = 300;
    timer.mark('firstText');
    clock = 900;
    timer.mark('firstText');
    expect(timer.timings()).toEqual({ firstText: 300 });
  });
});

describe('spokenUserTurns', () => {
  it('counts the user turns in the history, leaving out silence markers and other roles', () => {
    expect(
      spokenUserTurns([
        { role: 'system', content: 'You are a voice agent.' },
        { role: 'assistant', content: 'Hi, how can I help?' },
        { role: 'user', content: 'What time is it?' },
        { role: 'assistant', content: 'It is noon.' },
        { role: 'user', content: '...' },
        { role: 'user', content: 'And in Tokyo?' },
      ])
    ).toBe(2);
  });
});
