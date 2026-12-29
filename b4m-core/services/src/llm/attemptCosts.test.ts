import { describe, expect, it } from 'vitest';
import { AttemptCosts } from './attemptCosts';

const attempt = (usage: string, costUsd: number) => ({ usage, costUsd, costRecorded: false });

describe('AttemptCosts', () => {
  it('sums every failed attempt and keeps the last one that cost anything', () => {
    const costs = new AttemptCosts<string>();
    for (const failed of [attempt('first', 0.5), attempt('second', 0.25), null]) {
      costs.start();
      costs.fail(failed);
    }

    expect(costs.totalUsd).toBe(0.75);
    expect(costs.last?.usage).toBe('second');
  });

  it('counts streamed characters per attempt', () => {
    const costs = new AttemptCosts<string>();
    costs.start();
    costs.recordStreamed(10);
    costs.recordStreamed(5);
    expect(costs.streamedChars).toBe(15);

    costs.fail(null);
    costs.start();
    expect(costs.streamedChars).toBe(0);
  });

  it('is running only between the start of an attempt and its failure', () => {
    const costs = new AttemptCosts<string>();
    expect(costs.running).toBe(false);
    costs.start();
    expect(costs.running).toBe(true);
    costs.fail(null);
    expect(costs.running).toBe(false);
  });
});
