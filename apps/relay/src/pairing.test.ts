import { describe, expect, it } from 'vitest';
import { PairingRegistry, RENDEZVOUS_ID_PATTERN } from './pairing.ts';

const limits = { waitMs: 1_000, sessionMs: 5_000, maxRendezvous: 3, maxRendezvousPerAccount: 2 };
const registry = () => new PairingRegistry<string>(limits);

describe('rendezvous id', () => {
  it('accepts 16 to 48 random bytes as base64url and nothing else', () => {
    expect(RENDEZVOUS_ID_PATTERN.test('A'.repeat(22))).toBe(true);
    expect(RENDEZVOUS_ID_PATTERN.test('a-_'.repeat(21))).toBe(true);
    expect(RENDEZVOUS_ID_PATTERN.test('A'.repeat(21))).toBe(false);
    expect(RENDEZVOUS_ID_PATTERN.test('A'.repeat(65))).toBe(false);
    expect(RENDEZVOUS_ID_PATTERN.test(`${'A'.repeat(21)}=`)).toBe(false);
    expect(RENDEZVOUS_ID_PATTERN.test(`${'A'.repeat(21)}/`)).toBe(false);
  });
});

describe('PairingRegistry', () => {
  it('waits for the first socket and matches the second with it', () => {
    const pairs = registry();
    expect(pairs.join('u', 'r', 'first', 0)).toEqual({ kind: 'waiting' });
    expect(pairs.join('u', 'r', 'second', 10)).toEqual({ kind: 'matched', peer: 'first' });
  });

  it('refuses a third socket on a completed rendezvous', () => {
    const pairs = registry();
    pairs.join('u', 'r', 'first', 0);
    pairs.join('u', 'r', 'second', 0);
    expect(pairs.join('u', 'r', 'third', 0)).toEqual({ kind: 'busy' });
  });

  it('keeps accounts apart even on the same id', () => {
    const pairs = registry();
    pairs.join('a', 'r', 'a1', 0);
    expect(pairs.join('b', 'r', 'b1', 0)).toEqual({ kind: 'waiting' });
  });

  it('forgets a rendezvous nobody joined so its owner can retry', () => {
    const pairs = registry();
    pairs.join('u', 'r', 'first', 0);
    expect(pairs.leave('u', 'r', 'first')).toEqual([]);
    expect(pairs.size).toBe(0);
    expect(pairs.join('u', 'r', 'again', 1)).toEqual({ kind: 'waiting' });
  });

  it('spends a completed rendezvous: it stays refused after both left, until the code expired', () => {
    const pairs = registry();
    pairs.join('u', 'r', 'first', 0);
    pairs.join('u', 'r', 'second', 100);
    expect(pairs.leave('u', 'r', 'first')).toEqual(['second']);
    expect(pairs.leave('u', 'r', 'second')).toEqual([]);
    expect(pairs.join('u', 'r', 'retry', 200)).toEqual({ kind: 'busy' });
    pairs.sweep(limits.waitMs - 1);
    expect(pairs.join('u', 'r', 'retry', limits.waitMs - 1)).toEqual({ kind: 'busy' });
    pairs.sweep(limits.waitMs);
    expect(pairs.size).toBe(0);
    expect(pairs.join('u', 'r', 'late', limits.waitMs)).toEqual({ kind: 'waiting' });
  });

  it('reports members whose wait ran out, then their completed session', () => {
    const waiting = registry();
    waiting.join('u', 'waiting', 'w', 0);
    expect(waiting.sweep(limits.waitMs - 1)).toEqual([]);
    expect(waiting.sweep(limits.waitMs)).toEqual(['w']);

    const completed = registry();
    completed.join('u', 'done', 'p1', 2_000);
    completed.join('u', 'done', 'p2', 2_500);
    // Completing it moves the deadline from the wait to the session.
    expect(completed.sweep(2_000 + limits.waitMs)).toEqual([]);
    expect(completed.sweep(2_500 + limits.sessionMs - 1)).toEqual([]);
    expect(completed.sweep(2_500 + limits.sessionMs)).toEqual(['p1', 'p2']);
  });

  it('caps rendezvous per account and in total, spent ones included', () => {
    const pairs = registry();
    expect(pairs.join('a', 'r1', 'x', 0).kind).toBe('waiting');
    expect(pairs.join('a', 'r2', 'x', 0).kind).toBe('waiting');
    expect(pairs.join('a', 'r3', 'x', 0)).toEqual({ kind: 'full' });
    expect(pairs.join('b', 'r4', 'x', 0).kind).toBe('waiting');
    expect(pairs.join('c', 'r5', 'x', 0)).toEqual({ kind: 'full' });
    // Joining an existing rendezvous is not a new one.
    expect(pairs.join('a', 'r1', 'y', 0).kind).toBe('matched');
  });

  it('frees capacity once a forgotten rendezvous leaves the account count', () => {
    const pairs = registry();
    pairs.join('a', 'r1', 'x', 0);
    pairs.join('a', 'r2', 'x', 0);
    pairs.leave('a', 'r1', 'x');
    expect(pairs.join('a', 'r3', 'x', 0).kind).toBe('waiting');
  });

  it('ignores a leave from a socket that never joined', () => {
    const pairs = registry();
    pairs.join('u', 'r', 'first', 0);
    expect(pairs.leave('u', 'r', 'stranger')).toEqual([]);
    expect(pairs.join('u', 'r', 'second', 0).kind).toBe('matched');
  });

  it('replaces a waiting member that is no longer live instead of matching it', () => {
    const pairs = registry();
    pairs.join('u', 'r', 'dying', 0);
    expect(pairs.join('u', 'r', 'second', 10, member => member !== 'dying')).toEqual({ kind: 'waiting' });
    expect(pairs.join('u', 'r', 'third', 20)).toEqual({ kind: 'matched', peer: 'second' });
  });
});
