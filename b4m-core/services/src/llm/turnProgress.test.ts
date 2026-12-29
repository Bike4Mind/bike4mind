import { describe, expect, it } from 'vitest';
import { TurnProgress } from './turnProgress';

const START = 1_000;

function startedTurn() {
  const progress = new TurnProgress(START);
  progress.startAttempt(START + 2_000);
  return progress;
}

describe('TurnProgress', () => {
  it('shows a turn that never reached the model as preparing', () => {
    expect(new TurnProgress(START).snapshot(START + 5_000)).toMatchObject({
      observedMs: 5_000,
      phase: 'preparing',
      phaseMs: { preparing: 5_000 },
      attempts: 0,
      quietMs: 0,
      firstEventMs: undefined,
      lastSignalMs: undefined,
    });
  });

  it('tells silent thinking from a dead stream by the keepalive bytes', () => {
    const alive = startedTurn();
    alive.recordEvent('thinking', START + 3_000);
    for (let at = 20_000; at <= 300_000; at += 20_000) alive.recordEvent('bytes', START + at);
    const dead = startedTurn();
    dead.recordEvent('bytes', START + 3_000);
    dead.recordEvent('thinking', START + 3_000);

    expect(alive.snapshot(START + 301_000)).toMatchObject({
      phase: 'thinking',
      reportsKeepalive: true,
      firstThinkingMs: 3_000,
      lastEventMs: 3_000,
      lastSignalMs: 300_000,
      quietMs: 1_000,
      longestSignalGapMs: 20_000,
      longestSilenceMs: 301_000,
      charsShown: 0,
    });
    expect(dead.snapshot(START + 301_000)).toMatchObject({
      phase: 'thinking',
      lastSignalMs: 3_000,
      quietMs: 298_000,
      longestSignalGapMs: 298_000,
    });
  });

  it('measures the wait of an attempt that never gave a sign of life', () => {
    expect(startedTurn().snapshot(START + 92_000)).toMatchObject({
      phase: 'waiting_for_model',
      quietMs: 90_000,
      lastSignalMs: undefined,
    });
  });

  it('counts only reply text as shown, across chunks of marked reasoning', () => {
    const progress = startedTurn();
    progress.recordChunk('<think>', undefined, START + 3_000);
    progress.recordChunk('hidden', undefined, START + 4_000);
    expect(progress.snapshot(START + 4_000)).toMatchObject({ phase: 'thinking', charsShown: 0 });
    progress.recordChunk('more</think>Hi', undefined, START + 10_000);
    progress.recordChunk(' there', undefined, START + 11_000);

    expect(progress.snapshot(START + 12_000)).toMatchObject({
      phase: 'writing',
      charsShown: 'Hi there'.length,
      longestSilenceMs: 10_000,
    });
  });

  it('trusts the reasoning channel label over markers', () => {
    const progress = startedTurn();
    progress.recordChunk('unmarked reasoning', 'reasoning', START + 3_000);
    expect(progress.snapshot(START + 3_000)).toMatchObject({ phase: 'thinking', charsShown: 0 });
  });

  it('sums phases and keeps counts over a retry, and forgets an unclosed think block', () => {
    const progress = startedTurn();
    progress.recordChunk('<think>cut', undefined, START + 3_000);
    progress.startAttempt(START + 5_000);
    progress.recordChunk('answer', undefined, START + 6_000);

    expect(progress.snapshot(START + 7_000)).toMatchObject({
      attempts: 2,
      charsShown: 6,
      phaseMs: { preparing: 2_000, waiting_for_model: 2_000, thinking: 2_000, writing: 1_000 },
    });
  });

  it('does not count our own post-processing as model silence', () => {
    const progress = startedTurn();
    progress.recordChunk('answer', undefined, START + 3_000);
    progress.markModelDone({}, START + 4_000);
    expect(progress.snapshot(START + 60_000)).toMatchObject({
      phase: 'finishing',
      quietMs: 1_000,
      longestSilenceMs: 3_000,
    });
  });

  it('keeps the phase a stopped stream was cut off in', () => {
    const progress = startedTurn();
    progress.recordEvent('thinking', START + 3_000);
    progress.markModelDone({ cutOff: true }, START + 4_000);
    expect(progress.snapshot(START + 5_000).phase).toBe('thinking');
  });
});
