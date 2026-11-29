import { createHash } from 'node:crypto';
import { PlatformAttemptRepository } from '../../../../packages/database/src/models/billing/PlatformAttemptModel';
import { describe, expect, it, vi } from 'vitest';
import { PlatformCompletionAccountingError, type PlatformCompletionAccountingContext } from '@bike4mind/services';
import {
  createTelemetryAccounting,
  recoverTelemetryAccounting,
  isFatalTelemetryAccountingError,
  assertTelemetryAnalysisAdmission,
} from './telemetryAccounting';

const h = vi.hoisted(() => ({ get: vi.fn().mockResolvedValue(null) }));
vi.mock('@bike4mind/database', () => ({ platformAttemptRepository: { get: h.get }, usageEventRepository: {} }));

vi.mock('./config', () => ({ Config: { STAGE: 'test' } }));
const context = () => ({
  attribution: { executionId: 'execution' },
  deadlineAt: Date.now() + 60000,
  accounting: {
    recover: vi.fn().mockResolvedValue({ recorded: 0, unresolved: 0, failed: [] }),
    diagnostics: vi
      .fn()
      .mockResolvedValue({ total: 0, byState: { registered: 0, dispatched: 0, usage_known: 0, unresolved: 0 } }),
  },
});
const recover = (x: ReturnType<typeof context>) =>
  recoverTelemetryAccounting(x as unknown as PlatformCompletionAccountingContext);

describe('telemetry accounting identity and recovery', () => {
  it('keeps repeated event identities stable and separates operation and environment', () => {
    const a = createTelemetryAccounting('alert', 'event', 'production');
    expect(createTelemetryAccounting('alert', 'event', 'production').attribution).toEqual(a.attribution);
    expect(a.attribution).toMatchObject({ operation: 'telemetry_analysis', environment: 'production' });
    expect(createTelemetryAccounting('alert', 'event', 'staging').attribution.executionId).not.toBe(
      a.attribution.executionId
    );
    expect(createTelemetryAccounting('manual-analyze', 'event', 'production').attribution.executionId).not.toBe(
      a.attribution.executionId
    );
  });
  it.each(['recorded', 'unresolved', 'registered'])(
    'refuses a %s replay even when its new deadline differs',
    async state => {
      const x = createTelemetryAccounting('alert', 'event', 'test');
      h.get.mockResolvedValueOnce({ state, leaseExpiresAt: new Date(1) });
      x.deadlineAt += 10000;
      await expect(assertTelemetryAnalysisAdmission(x)).rejects.toMatchObject({ reason: 'admission_refused' });
    }
  );
  it.each(['registered', 'recorded'])(
    'uses the real repository contract to refuse %s lease/model replays',
    async state => {
      const x = createTelemetryAccounting('alert', 'stable-event', 'test');
      const providerCallId = createHash('sha256')
        .update(x.attribution.executionId + ':telemetry_analysis:analysis')
        .digest('hex');
      const oldRegistration = {
        providerCallId,
        attribution: x.attribution,
        provider: 'anthropic',
        model: 'old-model',
        leaseExpiresAt: new Date(Date.now() + 1000),
      };
      const stored = { ...oldRegistration, state, createdAt: new Date(), updatedAt: new Date() };
      const repository = new PlatformAttemptRepository({ findOne: () => ({ lean: async () => stored }) } as never);
      await expect(
        repository.register({ ...oldRegistration, model: 'new-model', leaseExpiresAt: new Date(x.deadlineAt + 10000) })
      ).rejects.toThrow('Conflicting platform');
      h.get.mockImplementationOnce((id: string) => repository.get(id));
      await expect(assertTelemetryAnalysisAdmission(x)).rejects.toMatchObject({
        reason: 'admission_refused',
        providerCallId,
      });
    }
  );
  it('fails closed if the replay lookup fails', async () => {
    h.get.mockRejectedValueOnce(new Error('store failed'));
    await expect(
      assertTelemetryAnalysisAdmission(createTelemetryAccounting('alert', 'event', 'test'))
    ).rejects.toMatchObject({
      reason: 'admission_failed',
    });
  });
  it('refuses absent event identity', () => expect(() => createTelemetryAccounting('alert', '', 'test')).toThrow());
  it.each(['production', 'prod', 'staging', 'test', 'preview123'])('maps deployment stage %s', stage => {
    const expected =
      stage === 'prod' || stage === 'production'
        ? 'production'
        : stage === 'staging'
          ? 'staging'
          : stage === 'test'
            ? 'test'
            : 'development';
    expect(createTelemetryAccounting('alert', 'event', stage).attribution.environment).toBe(expected);
  });
  it('allows a durably unresolved attempt after recovery', async () => {
    const x = context();
    x.accounting.recover.mockResolvedValue({ recorded: 0, unresolved: 1, failed: [] });
    x.accounting.diagnostics.mockResolvedValue({
      total: 1,
      byState: { registered: 0, dispatched: 0, usage_known: 0, unresolved: 1 },
    });
    await expect(recover(x)).resolves.toBeUndefined();
  });
  it.each(['dispatched', 'usage_known'])('blocks pending %s before business short circuits', async state => {
    const x = context();
    x.accounting.diagnostics.mockResolvedValue({
      total: 1,
      byState: { registered: 0, dispatched: 0, usage_known: 0, unresolved: 0, [state]: 1 },
    });
    await expect(recover(x)).rejects.toMatchObject({ reason: 'recovery_pending' });
  });
  it('does not hide failed known-usage settlement recovery', async () => {
    const x = context();
    x.accounting.recover.mockResolvedValue({
      recorded: 0,
      unresolved: 0,
      failed: [{ providerCallId: 'call', code: 'persistence_pending' }],
    } as never);
    await expect(recover(x)).rejects.toMatchObject({ reason: 'recovery_pending' });
  });
  it('brands datastore failures instead of permitting provider fallback', async () => {
    const x = context();
    x.accounting.recover.mockRejectedValue(new Error('database failed'));
    await expect(recover(x)).rejects.toMatchObject({ reason: 'recovery_failed' });
  });
  it('detects repeated recovery cursors', async () => {
    const x = context();
    x.accounting.recover.mockResolvedValue({ recorded: 0, unresolved: 0, failed: [], nextCursor: 'same' } as never);
    await expect(recover(x)).rejects.toMatchObject({ reason: 'recovery_cursor' });
  });
  it.each(['provider_usage_unresolved', 'admission_refused', 'deadline_exhausted'])(
    'allows fallback after %s',
    reason => {
      expect(isFatalTelemetryAccountingError(new PlatformCompletionAccountingError(reason))).toBe(false);
    }
  );
  it.each([
    'invalid_provider_usage',
    'settlement_failed',
    'unresolved_persistence_failed',
    'admission_failed',
    'recovery_pending',
    'missing_context',
  ])('does not swallow %s', reason => {
    expect(isFatalTelemetryAccountingError(new PlatformCompletionAccountingError(reason))).toBe(true);
  });
});
