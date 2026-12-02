// @vitest-environment jsdom
import { renderHook, act } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { OTHERS_TURN_STALE_MS, othersRunningTurn, useOthersRunningTurn } from './othersRunningTurn';

const NOW = 1_800_000_000_000;
const turn = (status: 'running' | 'done' | 'stopped', senderId: string | undefined, ageMs = 0) => ({
  status,
  timestamp: new Date(NOW - 10 * 60_000),
  updatedAt: new Date(NOW - ageMs),
  promptMeta: senderId ? ({ session: { id: 's1', userId: senderId } } as never) : undefined,
});

describe('othersRunningTurn', () => {
  it('names the other person whose turn is running', () => {
    expect(othersRunningTurn([turn('done', 'me'), turn('running', 'anna')], 'me')?.senderId).toBe('anna');
  });

  it('ignores the viewer own running turn and finished turns', () => {
    expect(othersRunningTurn([turn('running', 'me'), turn('done', 'anna'), turn('stopped', 'anna')], 'me')).toBe(null);
  });

  it('ignores a turn with no recorded sender, and answers nothing before the viewer is known', () => {
    expect(othersRunningTurn([turn('running', undefined)], 'me')).toBe(null);
    expect(othersRunningTurn([turn('running', 'anna')], undefined)).toBe(null);
  });

  it('picks the most recently saved of several', () => {
    expect(othersRunningTurn([turn('running', 'anna', 30_000), turn('running', 'boris', 5_000)], 'me')?.senderId).toBe(
      'boris'
    );
  });

  it('falls back to the turn start when it carries no save time', () => {
    const started = {
      status: 'running' as const,
      timestamp: new Date(NOW - 5_000),
      promptMeta: turn('running', 'anna').promptMeta,
    };
    expect(othersRunningTurn([started], 'me')?.savedAt).toBe(NOW - 5_000);
  });
});

describe('useOthersRunningTurn', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
  });
  afterEach(() => vi.useRealTimers());

  it('lets go of a turn once the same save has been watched for the whole window', () => {
    const turns = [turn('running', 'anna')];
    const { result } = renderHook(() => useOthersRunningTurn(turns, 'me'));
    expect(result.current).toBe('anna');
    act(() => vi.advanceTimersByTime(OTHERS_TURN_STALE_MS - 1));
    expect(result.current).toBe('anna');
    act(() => vi.advanceTimersByTime(1));
    expect(result.current).toBe(null);
  });

  it.each([
    ['ten minutes behind', 10 * 60_000],
    ['ten minutes ahead', -10 * 60_000],
  ])('holds and lets go the same with the server clock %s', (_name, ageMs) => {
    const turns = [turn('running', 'anna', ageMs)];
    const { result } = renderHook(() => useOthersRunningTurn(turns, 'me'));
    expect(result.current).toBe('anna');
    act(() => vi.advanceTimersByTime(OTHERS_TURN_STALE_MS));
    expect(result.current).toBe(null);
  });

  it('holds again when the turn is saved anew, and stops when it finishes', () => {
    const { result, rerender } = renderHook(({ turns }) => useOthersRunningTurn(turns, 'me'), {
      initialProps: { turns: [turn('running', 'anna', 20_000)] },
    });
    act(() => vi.advanceTimersByTime(OTHERS_TURN_STALE_MS));
    expect(result.current).toBe(null);
    rerender({ turns: [turn('running', 'anna', 0)] });
    expect(result.current).toBe('anna');
    rerender({ turns: [turn('done', 'anna', 0)] });
    expect(result.current).toBe(null);
  });
});
