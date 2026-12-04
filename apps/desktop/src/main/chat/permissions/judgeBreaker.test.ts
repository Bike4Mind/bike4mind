import { describe, expect, it } from 'vitest';
import { JUDGE_BREAKER_ALLOWS, JudgeBreaker } from './judgeBreaker';

describe('JudgeBreaker', () => {
  it('trips on the second denial in a turn', () => {
    const breaker = new JudgeBreaker();
    breaker.recordDenial('s1', 1);
    expect(breaker.tripped('s1', 1)).toBe(false);
    breaker.recordDenial('s1', 1);
    expect(breaker.tripped('s1', 1)).toBe(true);
  });

  it('trips once the judge has allowed more than the cap', () => {
    const breaker = new JudgeBreaker();
    for (let index = 0; index < JUDGE_BREAKER_ALLOWS; index += 1) breaker.recordAllow('s1', 1);
    expect(breaker.tripped('s1', 1)).toBe(false);
    breaker.recordAllow('s1', 1);
    expect(breaker.tripped('s1', 1)).toBe(true);
  });

  it('counts the calls one batch click denied as one denial', () => {
    const breaker = new JudgeBreaker();
    breaker.recordDenial('s1', 1, 'b1');
    breaker.recordDenial('s1', 1, 'b1');
    breaker.recordDenial('s1', 1, 'b1');
    expect(breaker.tripped('s1', 1)).toBe(false);
    breaker.recordDenial('s1', 1, 'b2');
    expect(breaker.tripped('s1', 1)).toBe(true);
  });

  it('gives back a slot reserved for a call that was not allowed', () => {
    const breaker = new JudgeBreaker();
    for (let index = 0; index < JUDGE_BREAKER_ALLOWS + 1; index += 1) breaker.recordAllow('s1', 1);
    expect(breaker.tripped('s1', 1)).toBe(true);
    breaker.releaseAllow('s1', 1);
    expect(breaker.tripped('s1', 1)).toBe(false);
  });

  it('resets on the next user message', () => {
    const breaker = new JudgeBreaker();
    breaker.recordDenial('s1', 1);
    breaker.recordDenial('s1', 1);
    expect(breaker.tripped('s1', 2)).toBe(false);
    breaker.recordDenial('s1', 2);
    expect(breaker.tripped('s1', 2)).toBe(false);
    // The earlier turn is gone, not kept beside the new one.
    expect(breaker.tripped('s1', 1)).toBe(false);
  });

  it('keeps chats apart and forgets a deleted one', () => {
    const breaker = new JudgeBreaker();
    breaker.recordDenial('s1', 1);
    breaker.recordDenial('s1', 1);
    expect(breaker.tripped('s2', 1)).toBe(false);
    breaker.forget('s1');
    expect(breaker.tripped('s1', 1)).toBe(false);
  });
});
