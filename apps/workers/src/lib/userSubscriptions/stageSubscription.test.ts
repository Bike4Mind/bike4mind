import { describe, expect, it } from 'vitest';
import { isStageSubscription } from './stageSubscription';

describe('isStageSubscription', () => {
  it('matches the stamped stage', () => {
    expect(isStageSubscription({ metadata: { stage: 'dev' } }, 'dev')).toBe(true);
    expect(isStageSubscription({ metadata: { stage: 'production' } }, 'dev')).toBe(false);
  });

  it('claims an unstamped subscription for production only', () => {
    expect(isStageSubscription({ metadata: {} }, 'production')).toBe(true);
    expect(isStageSubscription({ metadata: {} }, 'dev')).toBe(false);
  });
});
