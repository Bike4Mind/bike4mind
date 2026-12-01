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
    expect(othersRunningTurn([turn('done', 'me'), turn('running', 'anna')], 'me', NOW)).toBe('anna');
  });

  it('ignores the viewer own running turn and finished turns', () => {
    expect(othersRunningTurn([turn('running', 'me'), turn('done', 'anna'), turn('stopped', 'anna')], 'me', NOW)).toBe(
      null
    );
  });

  it('ignores a turn with no recorded sender, and answers nothing before the viewer is known', () => {
    expect(othersRunningTurn([turn('running', undefined)], 'me', NOW)).toBe(null);
    expect(othersRunningTurn([turn('running', 'anna')], undefined, NOW)).toBe(null);
  });

  it('drops a running turn that has not been saved for too long', () => {
    expect(othersRunningTurn([turn('running', 'anna', OTHERS_TURN_STALE_MS)], 'me', NOW)).toBe('anna');
    expect(othersRunningTurn([turn('running', 'anna', OTHERS_TURN_STALE_MS + 1)], 'me', NOW)).toBe(null);
  });

  it('falls back to the turn start when it carries no save time', () => {
    const started = {
      status: 'running' as const,
      timestamp: new Date(NOW - 5_000),
      promptMeta: turn('running', 'anna').promptMeta,
    };
    expect(othersRunningTurn([started], 'me', NOW)).toBe('anna');
  });
});

describe('useOthersRunningTurn', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
  });
  afterEach(() => vi.useRealTimers());

  it('releases a turn shortly after its own last save, not a full window after render', () => {
    const turns = [turn('running', 'anna', 50_000)];
    const { result } = renderHook(() => useOthersRunningTurn(turns, 'me'));
    expect(result.current).toBe('anna');
    act(() => vi.advanceTimersByTime(OTHERS_TURN_STALE_MS - 50_000 + 500));
    expect(result.current).toBe('anna');
    act(() => vi.advanceTimersByTime(1_000));
    expect(result.current).toBe(null);
  });
});
