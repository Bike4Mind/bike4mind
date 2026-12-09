import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { RetentionEnforcementResult } from '@bike4mind/server-utils/dataSubject/retentionEnforcement';

const h = vi.hoisted(() => ({
  enforceRetention: vi.fn(),
  emitMetrics: vi.fn(),
  getSettingsMap: vi.fn(),
  getSettingsValue: vi.fn(),
}));

vi.mock('@bike4mind/database', () => ({ connectDB: vi.fn(), adminSettingsRepository: {} }));
vi.mock('@bike4mind/server-utils/dataSubject/retentionEnforcement', () => ({ enforceRetention: h.enforceRetention }));
vi.mock('@bike4mind/server-utils/utils/cloudwatch', () => ({ emitMetrics: h.emitMetrics }));
vi.mock('@bike4mind/server-utils/utils/config', () => ({ Config: { MONGODB_URI: 'mongodb://host/%STAGE%' } }));
vi.mock('@bike4mind/utils', () => ({ getSettingsMap: h.getSettingsMap, getSettingsValue: h.getSettingsValue }));
vi.mock('sst', () => ({ Resource: { App: { stage: 'test' } } }));

import { DATA_RETENTION_METRIC_NAMESPACE, runDataRetentionEnforcement } from './dataRetentionEnforcement';

const result = (overrides: Partial<RetentionEnforcementResult> = {}): RetentionEnforcementResult => ({
  mode: 'shadow',
  targets: [{ model: 'AdminAuditLog', path: 'actor.userId', expired: 3, heldByLivingAccount: 2, anonymized: 0 }],
  gaps: [{ model: 'AdminApproval', path: 'requestedBy.email', reason: 'matchedByEmail' }],
  failures: [],
  incomplete: false,
  ...overrides,
});

const metric = (name: string) =>
  (h.emitMetrics.mock.calls[0][1] as Array<{ name: string; value: number }>).find(entry => entry.name === name)?.value;

beforeEach(() => {
  vi.clearAllMocks();
  h.getSettingsMap.mockResolvedValue({});
});

describe('runDataRetentionEnforcement', () => {
  it('does nothing when the mode is off', async () => {
    h.getSettingsValue.mockReturnValue('off');

    await expect(runDataRetentionEnforcement()).resolves.toEqual({ mode: 'off' });
    expect(h.enforceRetention).not.toHaveBeenCalled();
    expect(h.emitMetrics).not.toHaveBeenCalled();
  });

  it('passes the mode through and emits the run totals', async () => {
    h.getSettingsValue.mockReturnValue('shadow');
    h.enforceRetention.mockResolvedValue(result());

    await runDataRetentionEnforcement({ deadline: 1 });

    expect(h.enforceRetention).toHaveBeenCalledWith(expect.objectContaining({ mode: 'shadow', deadline: 1 }));
    expect(h.emitMetrics.mock.calls[0][0]).toBe(DATA_RETENTION_METRIC_NAMESPACE);
    expect(metric('ExpiredReferences')).toBe(3);
    expect(metric('HeldByLivingAccount')).toBe(2);
    expect(metric('UnenforcedReferences')).toBe(1);
    expect(metric('Failures')).toBe(0);
  });

  it('throws after emitting when a reference failed, so the run reaches the dead letter queue', async () => {
    h.getSettingsValue.mockReturnValue('enforce');
    h.enforceRetention.mockResolvedValue(
      result({ mode: 'enforce', failures: [{ model: 'CreditLot', path: 'ownerId', error: new Error('boom') }] })
    );

    await expect(runDataRetentionEnforcement()).rejects.toThrow('failed for 1 reference(s)');
    expect(metric('Failures')).toBe(1);
  });

  it('refuses an unknown mode rather than guessing', async () => {
    h.getSettingsValue.mockReturnValue('delete-everything');

    await expect(runDataRetentionEnforcement()).rejects.toThrow('unknown mode');
    expect(h.enforceRetention).not.toHaveBeenCalled();
  });
});
