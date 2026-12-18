import { describe, expect, it, vi } from 'vitest';

vi.mock('@bike4mind/database', () => ({ platformAttemptRepository: {}, usageEventRepository: {} }));
vi.mock('@bike4mind/services', async () => ({
  ...(await import('../../../../b4m-core/services/src/billing/platformCompletionMeter')),
}));

const { PlatformCompletionAccountingError } =
  await import('../../../../b4m-core/services/src/billing/platformCompletionMeter');
const { isFatalImagePromptAccountingError, isRecordedImagePromptAccountingError } =
  await import('./imagePromptAccounting');

describe('image prompt accounting error classification', () => {
  it.each(['deadline_exhausted', 'admission_refused', 'provider_usage_unresolved'])(
    'lets the resolver fall back on %s, which leaves no unaccounted spend',
    reason => {
      const error = new PlatformCompletionAccountingError(reason, 'call');
      expect(isRecordedImagePromptAccountingError(error)).toBe(true);
      expect(isFatalImagePromptAccountingError(error)).toBe(false);
    }
  );

  it.each([
    'unresolved_persistence_failed',
    'settlement_failed',
    'admission_failed',
    'invalid_provider_usage',
    'recovery_pending',
    'recovery_failed',
  ])('treats %s as fatal so the job never proceeds unaccounted', reason => {
    const error = new PlatformCompletionAccountingError(reason, 'call');
    expect(isFatalImagePromptAccountingError(error)).toBe(true);
    expect(isRecordedImagePromptAccountingError(error)).toBe(false);
  });

  it('classifies ordinary errors as neither', () => {
    const error = new Error('provider_usage_unresolved');
    expect(isFatalImagePromptAccountingError(error)).toBe(false);
    expect(isRecordedImagePromptAccountingError(error)).toBe(false);
  });
});
