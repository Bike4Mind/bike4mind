import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { IUserDocument } from '@bike4mind/common';
import type { Logger } from '@bike4mind/observability';

const h = vi.hoisted(() => ({
  settings: {} as Record<string, number>,
  providerUnitsBreakdown: vi.fn(),
  isFreeVoiceCaller: vi.fn(),
  recordLimit: vi.fn(),
  findById: vi.fn(),
  emitMetric: vi.fn(),
  stage: 'production',
}));

vi.mock('@bike4mind/database/models/infra/ops/AdminSettingsModel', () => ({ adminSettingsRepository: {} }));
vi.mock('@bike4mind/database/models/billing/UsageEventModel', () => ({
  usageEventRepository: { providerUnitsBreakdown: h.providerUnitsBreakdown },
}));
vi.mock('@bike4mind/database/models/auth/UserModel', () => ({ userRepository: { findById: h.findById } }));
vi.mock('@bike4mind/utils/settings', () => ({
  getSettingsMap: vi.fn(async () => h.settings),
  getSettingsValue: (key: string, settings: Record<string, number>) => settings[key],
}));
vi.mock('../billing/userLimitEvents', () => ({ recordUserLimitEvent: h.recordLimit }));
vi.mock('./voiceCallCapacity', () => ({ isFreeVoiceCaller: h.isFreeVoiceCaller }));
vi.mock('../utils/cloudwatch', () => ({ emitMetric: h.emitMetric }));
vi.mock('../security/resolveStage', () => ({ resolveStage: () => h.stage }));

import {
  __resetVoicePlanStatusCache,
  emitVoiceConnectedSeconds,
  readVoicePlanMinuteStatus,
  refuseFreeVoiceWhenPlanLow,
} from './voicePlanUsage';

const logger = { warn: vi.fn(), info: vi.fn(), error: vi.fn() } as unknown as Logger;
const user = { id: 'user-1' } as IUserDocument;
const NOW = new Date('2026-12-20T12:00:00Z');

/** One settled agent call row, as UsageEventModel.providerUnitsBreakdown groups it. */
const agentRow = (minutes: number) => ({
  day: '2026-12-20',
  feature: 'voice',
  model: 'elevenlabs-conversational',
  userId: 'user-1',
  keySource: 'platform',
  status: 'ok',
  atDefaultUnits: false,
  requests: 1,
  units: minutes * 60,
});

const usePlan = (usedMinutes: number, settings: Record<string, number> = {}) => {
  h.settings = {
    elevenLabsPlanCycleStartDay: 1,
    elevenLabsPlanAgentMinutes: 200,
    elevenLabsMinutesWarnPercent: 70,
    elevenLabsFreeTierPausePercent: 90,
    ...settings,
  };
  h.providerUnitsBreakdown.mockResolvedValue([agentRow(usedMinutes)]);
};

const refuse = () => refuseFreeVoiceWhenPlanLow({ user, logger, route: 'realtime' });

beforeEach(() => {
  vi.clearAllMocks();
  vi.useRealTimers();
  __resetVoicePlanStatusCache();
  h.stage = 'production';
  h.isFreeVoiceCaller.mockResolvedValue(true);
});

describe('readVoicePlanMinuteStatus', () => {
  it("sums the cycle's agent minutes against the plan and thresholds", async () => {
    usePlan(150);
    await expect(readVoicePlanMinuteStatus(NOW)).resolves.toMatchObject({
      usedMinutes: 150,
      planMinutes: 200,
      usedPercent: 75,
      overWarn: true,
      freeVoicePaused: false,
    });
    expect(h.providerUnitsBreakdown).toHaveBeenCalledWith(
      expect.objectContaining({ provider: 'elevenlabs', from: new Date('2026-12-01T00:00:00Z') })
    );
  });

  it('skips the usage read while the plan minutes are unset', async () => {
    usePlan(500, { elevenLabsPlanAgentMinutes: 0 });
    await expect(readVoicePlanMinuteStatus(NOW)).resolves.toMatchObject({
      usedPercent: null,
      freeVoicePaused: false,
    });
    expect(h.providerUnitsBreakdown).not.toHaveBeenCalled();
  });
});

describe('refuseFreeVoiceWhenPlanLow', () => {
  it('refuses a free account at the pause threshold with 403 voice_free_paused', async () => {
    usePlan(180);
    await expect(refuse()).rejects.toMatchObject({
      statusCode: 403,
      additionalInfo: { errorCode: 'voice_free_paused' },
      expected: true,
    });
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining('free voice call refused'),
      expect.objectContaining({ route: 'realtime', userId: 'user-1', usedMinutes: 180, planMinutes: 200 })
    );
    expect(h.recordLimit).toHaveBeenCalledWith({ userId: 'user-1', kind: 'voice_free_paused' });
  });

  it('lets a paid account through while paused', async () => {
    usePlan(199);
    h.isFreeVoiceCaller.mockResolvedValue(false);
    await expect(refuse()).resolves.toBeUndefined();
  });

  it('treats a failed entitlement read as paid while paused', async () => {
    usePlan(199);
    await refuse().catch(() => undefined);
    expect(h.isFreeVoiceCaller).toHaveBeenCalledWith(user, logger, { onReadFailure: 'paid' });
  });

  it('reads no entitlements below the pause threshold', async () => {
    usePlan(179);
    await expect(refuse()).resolves.toBeUndefined();
    expect(h.isFreeVoiceCaller).not.toHaveBeenCalled();
  });

  it('lifts when the pause threshold is set to 0', async () => {
    usePlan(199, { elevenLabsFreeTierPausePercent: 0 });
    await expect(refuse()).resolves.toBeUndefined();
  });

  it('caches the figure for a minute, then picks up a raised plan', async () => {
    vi.useFakeTimers({ now: NOW, toFake: ['Date'] });
    usePlan(180);
    await expect(refuse()).rejects.toMatchObject({ statusCode: 403 });
    usePlan(180, { elevenLabsPlanAgentMinutes: 1000 });
    await expect(refuse()).rejects.toMatchObject({ statusCode: 403 });
    expect(h.providerUnitsBreakdown).toHaveBeenCalledTimes(1);

    vi.setSystemTime(NOW.getTime() + 60_001);
    await expect(refuse()).resolves.toBeUndefined();
  });

  it('lifts on its own when the plan cycle rolls over', async () => {
    vi.useFakeTimers({ now: NOW, toFake: ['Date'] });
    usePlan(180);
    await expect(refuse()).rejects.toMatchObject({ statusCode: 403 });

    // The new cycle has no rows yet.
    vi.setSystemTime(new Date('2027-01-01T00:05:00Z'));
    h.providerUnitsBreakdown.mockResolvedValue([]);
    await expect(refuse()).resolves.toBeUndefined();
    expect(h.providerUnitsBreakdown).toHaveBeenLastCalledWith(
      expect.objectContaining({ from: new Date('2027-01-01T00:00:00Z') })
    );
  });

  it('fails open when the usage cannot be read', async () => {
    usePlan(199);
    h.providerUnitsBreakdown.mockRejectedValue(new Error('aggregate failed'));
    await expect(refuse()).resolves.toBeUndefined();
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('unavailable'), expect.anything());
  });
});

describe('emitVoiceConnectedSeconds', () => {
  it('emits the seconds with the stage and the caller tier', async () => {
    h.findById.mockResolvedValue(user);
    h.isFreeVoiceCaller.mockResolvedValue(false);
    await emitVoiceConnectedSeconds('user-1', 95, logger);
    expect(h.emitMetric).toHaveBeenCalledWith(
      'Lumina5/Voice',
      'ConnectedSeconds',
      95,
      { Stage: 'production', Tier: 'paid' },
      'Seconds'
    );
  });

  it('emits nothing on a preview stage or for a call that never connected', async () => {
    h.stage = 'pr1234';
    await emitVoiceConnectedSeconds('user-1', 95, logger);
    h.stage = 'production';
    await emitVoiceConnectedSeconds('user-1', 0, logger);
    expect(h.emitMetric).not.toHaveBeenCalled();
    expect(h.findById).not.toHaveBeenCalled();
  });

  it('never throws when the caller cannot be read', async () => {
    h.findById.mockRejectedValue(new Error('db blip'));
    await expect(emitVoiceConnectedSeconds('user-1', 95, logger)).resolves.toBeUndefined();
    expect(h.emitMetric).not.toHaveBeenCalled();
  });
});
