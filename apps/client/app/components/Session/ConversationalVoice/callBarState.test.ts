import { describe, it, expect } from 'vitest';
import type { Phase } from './useConversationalVoice';
import { getCallBarKind, getCallStatusLine, getLiveState, formatElapsed } from './callBarState';

describe('callBarState', () => {
  it.each([
    ['requesting-session', false, 'connecting'],
    ['connecting', false, 'connecting'],
    ['connected', false, 'live'],
    ['reconnecting', false, 'reconnecting'],
    ['ended', true, 'dropped'],
    ['error', true, 'dropped'],
    ['ended', false, null],
    ['idle', false, null],
    ['error', false, null],
  ])('getCallBarKind(%s, dropped=%s) -> %s', (phase, dropped, kind) => {
    expect(getCallBarKind(phase as Phase, dropped)).toBe(kind);
  });

  it('muted wins, then speaking, then thinking while a turn generates, else listening', () => {
    expect(getLiveState({ mode: 'speaking', isMuted: true, isGenerating: true })).toBe('muted');
    expect(getLiveState({ mode: 'speaking', isMuted: false, isGenerating: true })).toBe('speaking');
    expect(getLiveState({ mode: 'listening', isMuted: false, isGenerating: true })).toBe('thinking');
    expect(getLiveState({ mode: null, isMuted: false, isGenerating: false })).toBe('listening');
  });

  it('formats elapsed as mm:ss, and h:mm:ss from an hour', () => {
    expect(formatElapsed(0)).toBe('00:00');
    expect(formatElapsed(134_900)).toBe('02:14');
    expect(formatElapsed(3_599_000)).toBe('59:59');
    expect(formatElapsed(3_723_000)).toBe('1:02:03');
    expect(formatElapsed(-5)).toBe('00:00');
  });
});

describe('getCallStatusLine', () => {
  it.each([
    [null, false, 'Listening...'],
    ['listening', false, 'Listening...'],
    ['speaking', false, null],
    ['listening', true, 'Muted'],
    ['speaking', true, 'Muted'],
  ] as const)('mode %s, muted %s -> %s', (mode, isMuted, expected) => {
    expect(getCallStatusLine({ mode, isMuted })).toBe(expected);
  });
});
