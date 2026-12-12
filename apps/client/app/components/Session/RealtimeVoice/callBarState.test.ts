import { describe, it, expect } from 'vitest';
import { formatElapsed, getCallBarKind, getComposerCallKind, getDockState, getLiveState } from './callBarState';

describe('getCallBarKind', () => {
  it.each([
    ['connecting', false, 'connecting'],
    ['connected', false, 'live'],
    ['connected', true, 'live'],
    ['error', true, 'dropped'],
    ['error', false, null],
    ['idle', false, null],
    ['idle', true, null],
  ] as const)('maps phase %s (dropped %s) to %s', (phase, dropped, expected) => {
    expect(getCallBarKind(phase, dropped)).toBe(expected);
  });
});

describe('getComposerCallKind', () => {
  it('follows the call on wide screens', () => {
    expect(getComposerCallKind({ phase: 'connected', dropped: false }, false)).toBe('live');
    expect(getComposerCallKind({ phase: 'error', dropped: true }, false)).toBe('dropped');
  });

  it('shows nothing on phones, where the dock has the call', () => {
    expect(getComposerCallKind({ phase: 'connecting', dropped: false }, true)).toBeNull();
    expect(getComposerCallKind({ phase: 'connected', dropped: false }, true)).toBeNull();
    expect(getComposerCallKind({ phase: 'error', dropped: true }, true)).toBeNull();
  });
});

describe('getLiveState', () => {
  it('shows muted over any mode', () => {
    expect(getLiveState({ mode: 'speaking', muted: true })).toBe('muted');
    expect(getLiveState({ mode: null, muted: true })).toBe('muted');
  });

  it('shows speaking only while the agent speaks', () => {
    expect(getLiveState({ mode: 'speaking', muted: false })).toBe('speaking');
    expect(getLiveState({ mode: 'listening', muted: false })).toBe('listening');
    expect(getLiveState({ mode: null, muted: false })).toBe('listening');
  });
});

describe('getDockState', () => {
  it('has no dock while the call connects or when there is none', () => {
    expect(getDockState('connecting', { mode: null, muted: false })).toBeNull();
    expect(getDockState(null, { mode: 'speaking', muted: true })).toBeNull();
  });

  it('shows a drop whatever the call was doing', () => {
    expect(getDockState('dropped', { mode: 'speaking', muted: true })).toBe('dropped');
  });

  it('shows the agent speaking over the caller muted, unlike the composer bar', () => {
    expect(getDockState('live', { mode: 'speaking', muted: true })).toBe('speaking');
    expect(getLiveState({ mode: 'speaking', muted: true })).toBe('muted');
  });

  it('shows the caller muted or listening otherwise', () => {
    expect(getDockState('live', { mode: 'listening', muted: true })).toBe('muted');
    expect(getDockState('live', { mode: null, muted: false })).toBe('listening');
  });
});

describe('formatElapsed', () => {
  it.each([
    [0, '00:00'],
    [-500, '00:00'],
    [999, '00:00'],
    [5_000, '00:05'],
    [134_000, '02:14'],
    [3_599_000, '59:59'],
    [3_600_000, '1:00:00'],
    [3_725_000, '1:02:05'],
  ])('formats %i ms as %s', (ms, expected) => {
    expect(formatElapsed(ms)).toBe(expected);
  });
});
