import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { IUserDocument } from '@bike4mind/common';
import type { Logger } from '@bike4mind/observability';

const h = vi.hoisted(() => ({
  sumFinished: vi.fn(),
  findOpen: vi.fn(),
  isFreeTierCapUser: vi.fn(),
}));

vi.mock('@bike4mind/database/models/billing/VoiceCallModel', () => ({
  voiceCallRepository: { sumConnectedSecondsSince: h.sumFinished },
}));
vi.mock('@bike4mind/database/models/auth/SessionModel', () => ({
  sessionRepository: { findOpenAgentVoiceHoldsByUserId: h.findOpen },
}));
vi.mock('../billing/freeTierDailyCapGate', async importOriginal => ({
  ...(await importOriginal<typeof import('../billing/freeTierDailyCapGate')>()),
  isFreeTierCapUser: h.isFreeTierCapUser,
}));

import { refuseFreeVoiceOverDailyLimit } from './voiceDailyLimit';

const logger = { warn: vi.fn(), info: vi.fn(), error: vi.fn() } as unknown as Logger;
const user = { id: 'user-1' } as IUserDocument;
const NOW = new Date('2026-12-20T12:00:00Z');
const MIDNIGHT = new Date('2026-12-20T00:00:00Z');

const before = (now: Date, seconds: number) => new Date(now.getTime() - seconds * 1000);

/** An open call's hold, in seconds before `now`. */
const openHold = (ago: { opened: number; connected?: number; seen?: number; connectBy?: number }, now = NOW) => ({
  voiceSessionStartedAt: before(now, ago.opened),
  voiceConnectedAt: ago.connected === undefined ? null : before(now, ago.connected),
  voiceLastActivityAt: ago.seen === undefined ? null : before(now, ago.seen),
  voiceConnectBy: ago.connectBy === undefined ? null : before(now, ago.connectBy),
});

const check = (overrides: Partial<Parameters<typeof refuseFreeVoiceOverDailyLimit>[0]> = {}) =>
  refuseFreeVoiceOverDailyLimit({
    user,
    limitMinutes: 10,
    enforceCredits: true,
    logger,
    route: 'realtime',
    now: NOW,
    ...overrides,
  });

/** The used seconds the gate computed, read from its refusal log at a limit any usage exceeds. */
const usedSeconds = async (now = NOW) => {
  await check({ limitMinutes: 0.01, now }).catch(() => undefined);
  const [, details] = vi.mocked(logger.info).mock.lastCall ?? [];
  return (details as { usedSeconds: number } | undefined)?.usedSeconds;
};

beforeEach(() => {
  vi.clearAllMocks();
  h.sumFinished.mockResolvedValue(0);
  h.findOpen.mockResolvedValue([]);
  h.isFreeTierCapUser.mockResolvedValue(true);
});

describe('refuseFreeVoiceOverDailyLimit', () => {
  it.each([600, 900])(
    'refuses a free account with %i s used of 10 minutes, until the next UTC midnight',
    async used => {
      h.sumFinished.mockResolvedValue(used);
      await expect(check()).rejects.toMatchObject({
        statusCode: 429,
        message: "You've used today's 10 free voice minutes. They reset at 00:00 UTC.",
        additionalInfo: { errorCode: 'voice_free_daily_limit', retryAfter: 12 * 60 * 60 },
      });
      expect(h.sumFinished).toHaveBeenCalledWith('user-1', 'elevenlabs', MIDNIGHT);
    }
  );

  it('admits a free account under the limit without reading its plan', async () => {
    h.sumFinished.mockResolvedValue(599);
    await expect(check()).resolves.toBeUndefined();
    expect(h.isFreeTierCapUser).not.toHaveBeenCalled();
  });

  it('names the configured limit in the message', async () => {
    h.sumFinished.mockResolvedValue(1800);
    await expect(check({ limitMinutes: 30 })).rejects.toThrow("today's 30 free voice minutes");
  });

  it('admits an exempt account over the limit, on a strict plan read through the request', async () => {
    h.sumFinished.mockResolvedValue(6000);
    h.isFreeTierCapUser.mockResolvedValue(false);
    const req = { user: { id: 'user-1' } } as never;
    await expect(check({ req })).resolves.toBeUndefined();
    expect(h.isFreeTierCapUser).toHaveBeenCalledWith(user, req, { strict: true });
  });

  it.each([{ limitMinutes: 0 }, { enforceCredits: false }])('reads nothing with %o', async overrides => {
    h.sumFinished.mockResolvedValue(6000);
    await expect(check(overrides)).resolves.toBeUndefined();
    expect(h.sumFinished).not.toHaveBeenCalled();
    expect(h.findOpen).not.toHaveBeenCalled();
  });

  it.each(['sumFinished', 'findOpen', 'isFreeTierCapUser'] as const)('admits when %s fails', async read => {
    h.sumFinished.mockResolvedValue(6000);
    h[read].mockRejectedValue(new Error('read failed'));
    await expect(check()).resolves.toBeUndefined();
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining('admitting the call'),
      expect.objectContaining({ err: 'read failed' })
    );
  });

  it('adds the time an open call has run to the finished calls', async () => {
    h.sumFinished.mockResolvedValue(480);
    h.findOpen.mockResolvedValue([openHold({ opened: 125, connected: 120, seen: 30 })]);
    await expect(check()).rejects.toMatchObject({ statusCode: 429 });
    expect(await usedSeconds()).toBe(600);
  });

  it('reads the finished calls before the open ones, so a call settling in between is not counted twice', async () => {
    await check();
    expect(h.sumFinished.mock.invocationCallOrder[0]).toBeLessThan(h.findOpen.mock.invocationCallOrder[0]);
  });

  it('looks back far enough to find a call opened before midnight that can still be running', async () => {
    await check();
    expect(h.findOpen).toHaveBeenCalledWith('user-1', before(MIDNIGHT, 480));
  });
});

describe('open call time', () => {
  it('is counted from the connect deadline when the connect came later or was never reported', async () => {
    h.findOpen.mockResolvedValue([
      openHold({ opened: 200, connectBy: 80 }),
      openHold({ opened: 200, connected: 50, connectBy: 80 }),
    ]);
    expect(await usedSeconds()).toBe(160);
  });

  it('is nothing for a call that has not connected yet', async () => {
    h.findOpen.mockResolvedValue([openHold({ opened: 60, connectBy: -60 }), openHold({ opened: 60 })]);
    await expect(check({ limitMinutes: 0.01 })).resolves.toBeUndefined();
  });

  it('stops at the last sign of life for a call too old to be running, and at the longest call', async () => {
    h.findOpen.mockResolvedValue([openHold({ opened: 3600, connected: 3590, seen: 3500 })]);
    expect(await usedSeconds()).toBe(90);
    h.findOpen.mockResolvedValue([openHold({ opened: 470, connected: 460, seen: 100 })]);
    expect(await usedSeconds()).toBe(300);
  });

  it('counts only the part after midnight', async () => {
    const now = new Date('2026-12-20T00:01:00Z');
    h.findOpen.mockResolvedValue([openHold({ opened: 200, connected: 180, seen: 10 }, now)]);
    expect(await usedSeconds(now)).toBe(60);
    // Capped at five minutes, this call ended before midnight.
    const later = new Date('2026-12-20T00:02:00Z');
    h.findOpen.mockResolvedValue([openHold({ opened: 470, connected: 460, seen: 180 }, later)]);
    await expect(check({ limitMinutes: 0.01, now: later })).resolves.toBeUndefined();
  });
});
