import { describe, expect, it } from 'vitest';
import { getVectorRepairState, getVectorRepairText } from './vectorRepairState';

const NOW = Date.parse('2026-01-10T12:00:00Z');
const recent = new Date(NOW - 60_000);
const old = new Date(NOW - 24 * 60 * 60_000);
const state = (over: Record<string, unknown>) =>
  getVectorRepairState({ chunkCount: 4, vectorized: false, ...over }, NOW);

describe('getVectorRepairState', () => {
  it('stays quiet for searchable, unchunked, paused and first-run files', () => {
    expect(state({ vectorized: true, error: 'x' })).toBeNull();
    expect(state({ chunkCount: 0, error: 'x' })).toBeNull();
    expect(state({ chunkStallReason: 'vectorizePaused', error: 'x' })).toBeNull();
    expect(state({ vectorsPendingSince: recent })).toBeNull();
  });

  it('reports a failure or a stuck file as retrying', () => {
    expect(state({ error: 'boom', vectorizeFailureCause: 'provider', vectorizeRepairAttemptedAt: recent })).toBe(
      'retrying'
    );
    expect(state({ error: 'boom', vectorizeEnqueueFailedAt: new Date(NOW), vectorizeRepairAttemptedAt: recent })).toBe(
      'retrying'
    );
    expect(state({ vectorsPendingSince: old })).toBe('retrying');
  });

  it('reports a running repair until it goes stale', () => {
    expect(state({ error: 'boom', vectorizeRepairAttemptedAt: recent })).toBe('repairing');
    expect(state({ error: 'boom', vectorizeEnqueueFailedAt: old, vectorizeRepairAttemptedAt: recent })).toBe(
      'repairing'
    );
    expect(state({ vectorizeRepairAttemptedAt: old, vectorsPendingSince: old })).toBe('retrying');
  });

  it('gives up after the last try, and names owner-only causes', () => {
    expect(state({ error: 'boom', vectorizeRepairAttempts: 3 })).toBe('gaveUp');
    expect(state({ error: 'boom', vectorizeFailureCause: 'access' })).toBe('gaveUp');
    expect(state({ error: 'boom', vectorizeFailureCause: 'credits' })).toBe('credits');
  });
});

describe('getVectorRepairText', () => {
  it('tells a sharee the owner can retry', () => {
    expect(getVectorRepairText('credits', true)).toBe("This file isn't searchable. Its owner can retry it.");
  });
});
