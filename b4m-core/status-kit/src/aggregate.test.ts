import { describe, expect, it } from 'vitest';
import { aggregate } from './aggregate';

describe('aggregate', () => {
  it('is operational with no checks or all ok', () => {
    expect(aggregate([])).toBe('operational');
    expect(aggregate([{ status: 'ok', critical: true }])).toBe('operational');
  });

  it('is degraded when any check is degraded', () => {
    expect(
      aggregate([
        { status: 'ok', critical: true },
        { status: 'degraded', critical: true },
      ])
    ).toBe('degraded');
  });

  it('is a partial outage when a non-critical check is down', () => {
    expect(
      aggregate([
        { status: 'degraded', critical: true },
        { status: 'down', critical: false },
        { status: 'degraded', critical: false },
      ])
    ).toBe('partial_outage');
  });

  it('is a major outage when a critical check is down', () => {
    expect(
      aggregate([
        { status: 'down', critical: false },
        { status: 'down', critical: true },
      ])
    ).toBe('major_outage');
  });
});
