import { describe, expect, it } from 'vitest';
import { KeyedRateLimiter, TokenBucket } from './rateLimiter.ts';

describe('TokenBucket', () => {
  it('allows a burst, then refills over time', () => {
    const bucket = new TokenBucket({ burst: 2, refillPerSecond: 1 }, 0);
    expect(bucket.take(0)).toBe(true);
    expect(bucket.take(0)).toBe(true);
    expect(bucket.take(0)).toBe(false);
    expect(bucket.take(999)).toBe(false);
    expect(bucket.take(1_000)).toBe(true);
  });

  it('never refills past the burst size', () => {
    const bucket = new TokenBucket({ burst: 2, refillPerSecond: 1 }, 0);
    expect(bucket.take(1_000_000)).toBe(true);
    expect(bucket.take(1_000_000)).toBe(true);
    expect(bucket.take(1_000_000)).toBe(false);
  });

  it('ignores a clock that steps backwards', () => {
    const bucket = new TokenBucket({ burst: 1, refillPerSecond: 1 }, 10_000);
    expect(bucket.take(10_000)).toBe(true);
    expect(bucket.take(0)).toBe(false);
  });
});

describe('KeyedRateLimiter', () => {
  it('limits each key independently', () => {
    const limiter = new KeyedRateLimiter({ burst: 1, refillPerSecond: 0.1 });
    expect(limiter.take('a', 0)).toBe(true);
    expect(limiter.take('a', 0)).toBe(false);
    expect(limiter.take('b', 0)).toBe(true);
  });

  it('drops refilled buckets on sweep and keeps draining ones', () => {
    const limiter = new KeyedRateLimiter({ burst: 1, refillPerSecond: 1 });
    limiter.take('a', 0);
    limiter.sweep(500);
    expect(limiter.size).toBe(1);
    limiter.sweep(1_000);
    expect(limiter.size).toBe(0);
  });
});
