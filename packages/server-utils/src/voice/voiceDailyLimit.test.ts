import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { IUserDocument } from '@bike4mind/common';
import type { Logger } from '@bike4mind/observability';

const h = vi.hoisted(() => ({
  findCalls: vi.fn(),
  recordSpan: vi.fn(),
  findOpen: vi.fn(),
  countOpen: vi.fn(),
  isFreeTierCapUser: vi.fn(),
  recordLimit: vi.fn(),
}));

vi.mock('@bike4mind/database/models/billing/VoiceCallModel', () => ({
  voiceCallId: (sessionId: string, startedAt: Date) => `${sessionId}:${startedAt.toISOString()}`,
  voiceCallRepository: { findUsageSince: h.findCalls, recordUsageSpan: h.recordSpan },
}));
vi.mock('@bike4mind/database/models/auth/SessionModel', () => ({
  sessionRepository: { findOpenAgentVoiceHoldsByUserId: h.findOpen, countActiveVoiceSessionsByUserId: h.countOpen },
}));
vi.mock('../billing/freeTierDailyCapGate', async importOriginal => ({
  ...(await importOriginal<typeof import('../billing/freeTierDailyCapGate')>()),
  isFreeTierCapUser: h.isFreeTierCapUser,
}));
vi.mock('../billing/userLimitEvents', () => ({ recordUserLimitEvent: h.recordLimit }));

import type { ProviderConversationStatus } from './providerConversation';
import { admitFreeVoiceCall } from './voiceDailyLimit';

const logger = { warn: vi.fn(), info: vi.fn(), error: vi.fn() } as unknown as Logger;
const store = { tryAcquireLease: vi.fn(), releaseLease: vi.fn() };
const readConversation = vi.fn();
const user = { id: 'user-1' } as IUserDocument;
const NOW = new Date('2026-12-20T12:00:00Z');
const MIDNIGHT = new Date('2026-12-20T00:00:00Z');

const before = (now: Date, seconds: number) => new Date(now.getTime() - seconds * 1000);

/** An open call's hold, in seconds before `now`. */
const openHold = (ago: { opened: number; connected?: number; seen?: number; conversation?: string }, now = NOW) => ({
  sessionId: 'open-1',
  voiceSessionStartedAt: before(now, ago.opened),
  voiceConnectedAt: ago.connected === undefined ? null : before(now, ago.connected),
  voiceLastActivityAt: ago.seen === undefined ? null : before(now, ago.seen),
  voiceProviderConversationId: ago.conversation ?? null,
});

/** A settled call, in seconds before `now`. */
const settled = (ago: { from: number; to: number; settledUntil?: number; conversation?: string }, now = NOW) => ({
  callId: 'call-1',
  startedAt: before(now, ago.from),
  endedAt: before(now, ago.to),
  settledUntil: before(now, ago.settledUntil ?? ago.to),
  openConversationId: ago.conversation ?? null,
});

const provider = (status: ProviderConversationStatus, startedAgo: number, durationSeconds = 0) =>
  readConversation.mockResolvedValue({
    kind: 'found',
    conversation: { status, startedAt: before(NOW, startedAgo), durationSeconds },
  });

const check = (overrides: Partial<Parameters<typeof admitFreeVoiceCall>[0]> = {}) =>
  admitFreeVoiceCall({
    user,
    limitMinutes: 10,
    enforceCredits: true,
    store,
    logger,
    route: 'realtime',
    now: NOW,
    readConversation,
    ...overrides,
  });

/** The used seconds the gate computed, read from its refusal log at a limit any usage exceeds; 0 when it admits. */
const usedSeconds = async (now = NOW) => {
  vi.mocked(logger.info).mockClear();
  await check({ limitMinutes: 0.001, now }).catch(() => undefined);
  const [, details] = vi.mocked(logger.info).mock.lastCall ?? [];
  return (details as { usedSeconds: number } | undefined)?.usedSeconds ?? 0;
};

beforeEach(() => {
  vi.resetAllMocks();
  h.findCalls.mockResolvedValue([]);
  h.findOpen.mockResolvedValue([]);
  h.countOpen.mockResolvedValue(0);
  h.isFreeTierCapUser.mockResolvedValue(true);
  store.tryAcquireLease.mockResolvedValue(true);
  readConversation.mockResolvedValue({ kind: 'unavailable', reason: 'status 500' });
});

describe('admitFreeVoiceCall', () => {
  it.each([600, 900])(
    'refuses a free account with %i s used of 10 minutes, until the next UTC midnight',
    async used => {
      h.findCalls.mockResolvedValue([settled({ from: used + 60, to: 60 })]);
      await expect(check()).rejects.toMatchObject({
        statusCode: 429,
        message: "You've used today's 10 free voice minutes. They reset at 00:00 UTC.",
        additionalInfo: { errorCode: 'voice_free_daily_limit', retryAfter: 12 * 60 * 60 },
      });
      expect(h.recordLimit).toHaveBeenCalledWith({
        userId: 'user-1',
        kind: 'voice_free_daily_limit',
        details: { capMinutes: 10, usedMinutes: used / 60 },
      });
      expect(store.releaseLease).toHaveBeenCalledTimes(1);
    }
  );

  it('admits a free account under the limit and records nothing', async () => {
    h.findCalls.mockResolvedValue([settled({ from: 659, to: 60 })]);
    await expect(check()).resolves.toBeDefined();
    expect(h.recordLimit).not.toHaveBeenCalled();
  });

  it('uses the new UTC day when the usage read crosses midnight', async () => {
    const beforeMidnight = new Date('2026-12-20T23:59:59Z');
    vi.useFakeTimers({ toFake: ['Date'], now: beforeMidnight });
    try {
      h.findCalls.mockImplementationOnce(async () => {
        vi.setSystemTime(new Date('2026-12-21T00:00:01Z'));
        return [settled({ from: 660, to: 60 }, beforeMidnight)];
      });
      await expect(check({ now: undefined })).resolves.toBeDefined();
      expect(h.findCalls).toHaveBeenCalledTimes(2);
      expect(h.findCalls).toHaveBeenLastCalledWith('user-1', 'elevenlabs', new Date('2026-12-20T23:30:00Z'));
      expect(h.recordLimit).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('admits an exempt account on a strict plan read through the request, without a lease or a usage read', async () => {
    h.isFreeTierCapUser.mockResolvedValue(false);
    const req = { user: { id: 'user-1' } } as never;
    await expect(check({ req })).resolves.toBeDefined();
    expect(h.isFreeTierCapUser).toHaveBeenCalledWith(user, req, { strict: true });
    expect(store.tryAcquireLease).not.toHaveBeenCalled();
    expect(h.findCalls).not.toHaveBeenCalled();
  });

  it.each([{ limitMinutes: 0 }, { enforceCredits: false }])('reads nothing with %o', async overrides => {
    await expect(check(overrides)).resolves.toBeDefined();
    expect(h.isFreeTierCapUser).not.toHaveBeenCalled();
    expect(h.findCalls).not.toHaveBeenCalled();
    expect(h.findOpen).not.toHaveBeenCalled();
  });

  it.each([
    ['the calls', h.findCalls],
    ['the holds', h.findOpen],
    ['the plan', h.isFreeTierCapUser],
    ['the start lease', store.tryAcquireLease],
  ])('admits when reading %s fails', async (_name, read) => {
    h.findCalls.mockResolvedValue([settled({ from: 6000, to: 0 })]);
    read.mockRejectedValue(new Error('read failed'));
    await expect(check()).resolves.toBeDefined();
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining('admitting the call'),
      expect.objectContaining({ err: 'read failed' })
    );
  });

  it('takes one start at a time per account, and holds it until the caller releases it', async () => {
    const { release } = await check();
    const [key, leaseId, limit] = store.tryAcquireLease.mock.calls[0];
    expect([key, limit]).toEqual(['voice-start:user-1', 1]);
    expect(store.tryAcquireLease.mock.invocationCallOrder[0]).toBeLessThan(h.findOpen.mock.invocationCallOrder[0]);
    expect(store.releaseLease).not.toHaveBeenCalled();
    await release();
    expect(store.releaseLease).toHaveBeenCalledWith(key, leaseId);
  });

  it('answers 409 while another start of the account is in progress, without releasing that one', async () => {
    store.tryAcquireLease.mockResolvedValue(false);
    await expect(check()).rejects.toMatchObject({ statusCode: 409 });
    expect(store.releaseLease).not.toHaveBeenCalled();
    expect(h.findCalls).not.toHaveBeenCalled();
  });

  it('refuses a third call while the provider still runs a settled one, and lets the next start in', async () => {
    h.countOpen.mockResolvedValue(1);
    h.findCalls.mockResolvedValue([settled({ from: 20, to: 20, conversation: 'conv_1' })]);
    provider('in-progress', 15);
    await expect(check()).rejects.toMatchObject({
      statusCode: 403,
      additionalInfo: { errorCode: 'voice_user_limit' },
    });
    expect(store.releaseLease).toHaveBeenCalledTimes(1);

    provider('done', 15, 5);
    await expect(check()).resolves.toBeDefined();
  });

  it('counts a call that settles between the two reads once, from its row', async () => {
    const hold = openHold({ opened: 125, connected: 120, seen: 10 });
    h.findOpen.mockResolvedValue([hold]);
    h.findCalls.mockResolvedValue([
      { ...settled({ from: 120, to: 0 }), callId: `open-1:${hold.voiceSessionStartedAt.toISOString()}` },
    ]);
    expect(await usedSeconds()).toBe(120);
    expect(h.findOpen.mock.invocationCallOrder[0]).toBeLessThan(h.findCalls.mock.invocationCallOrder[0]);
  });

  it('looks back far enough to find a call from before midnight that can still be running', async () => {
    await check();
    expect(h.findOpen).toHaveBeenCalledWith('user-1', before(MIDNIGHT, 1800));
    expect(h.findCalls).toHaveBeenCalledWith('user-1', 'elevenlabs', before(MIDNIGHT, 1800));
  });
});

describe('open call time', () => {
  it('is what the provider recorded, whatever the beats say', async () => {
    h.findOpen.mockResolvedValue([openHold({ opened: 200, connected: 190, seen: 5, conversation: 'conv_1' })]);
    provider('in-progress', 150);
    expect(await usedSeconds()).toBe(150);
    provider('done', 150, 40);
    expect(await usedSeconds()).toBe(40);
    provider('initiated', 150);
    expect(await usedSeconds()).toBe(0);
    expect(h.recordSpan).not.toHaveBeenCalled();
  });

  it('runs to now while its beats arrive, and to the last one once they stop', async () => {
    h.findOpen.mockResolvedValue([openHold({ opened: 200, connected: 190, seen: 75 })]);
    expect(await usedSeconds()).toBe(190);
    h.findOpen.mockResolvedValue([openHold({ opened: 200, connected: 190, seen: 76 })]);
    expect(await usedSeconds()).toBe(114);
  });

  it('falls back to the beats when the provider record cannot be read', async () => {
    h.findOpen.mockResolvedValue([openHold({ opened: 200, connected: 190, seen: 10, conversation: 'conv_1' })]);
    readConversation.mockRejectedValue(new Error('no settings'));
    expect(await usedSeconds()).toBe(190);
  });

  it('is nothing for a call that never connected, however long its hold has been open', async () => {
    h.findOpen.mockResolvedValue([openHold({ opened: 400 })]);
    expect(await usedSeconds()).toBe(0);
  });

  it('stops at the longest call', async () => {
    h.findOpen.mockResolvedValue([openHold({ opened: 470, connected: 460, seen: 10 })]);
    expect(await usedSeconds()).toBe(300);
    h.findOpen.mockResolvedValue([openHold({ opened: 470, conversation: 'conv_1' })]);
    provider('in-progress', 460);
    expect(await usedSeconds()).toBe(300);
  });

  it('counts only the part after midnight', async () => {
    const now = new Date('2026-12-20T00:01:00Z');
    h.findOpen.mockResolvedValue([openHold({ opened: 200, connected: 180, seen: 10 }, now)]);
    expect(await usedSeconds(now)).toBe(60);
  });
});

describe('settled call time', () => {
  it('keeps counting a conversation the provider still runs, and stores nothing yet', async () => {
    h.findCalls.mockResolvedValue([settled({ from: 100, to: 100, conversation: 'conv_1' })]);
    provider('in-progress', 95);
    expect(await usedSeconds()).toBe(95);
    expect(readConversation).toHaveBeenCalledWith('conv_1', { timeoutMs: 2000 });
    expect(h.recordSpan).not.toHaveBeenCalled();
  });

  it('reads at most five records at once, newest call first', async () => {
    const calls = Array.from({ length: 12 }, (_, i) => settled({ from: 100, to: 60, conversation: `conv_${i}` }));
    h.findCalls.mockResolvedValue(calls);
    let active = 0;
    let most = 0;
    readConversation.mockImplementation(async () => {
      most = Math.max(most, ++active);
      await new Promise(resolve => setImmediate(resolve));
      active -= 1;
      return { kind: 'unavailable', reason: 'status 500' };
    });
    expect(await usedSeconds()).toBe(12 * 40);
    expect(most).toBe(5);
    expect(readConversation.mock.calls.map(([id]) => id)).toEqual(calls.map(c => c.openConversationId).reverse());
  });

  it('stops reading records when its time is up and counts the rest from the settled times', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: NOW });
    try {
      h.findCalls.mockResolvedValue(
        Array.from({ length: 12 }, (_, i) => settled({ from: 100, to: 60, conversation: `conv_${i}` }))
      );
      readConversation.mockImplementation(async (_id: string, { timeoutMs }: { timeoutMs: number }) => {
        vi.setSystemTime(Date.now() + timeoutMs);
        return { kind: 'unavailable', reason: 'TimeoutError' };
      });
      expect(await usedSeconds()).toBe(12 * 40);
      expect(readConversation.mock.calls.length).toBeLessThan(12);
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('out of time'), {
        unread: 12 - readConversation.mock.calls.length,
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it('takes the finished record over the settled times and stores it', async () => {
    h.findCalls.mockResolvedValue([settled({ from: 400, to: 390, conversation: 'conv_1' })]);
    provider('done', 395, 200);
    expect(await usedSeconds()).toBe(200);
    expect(h.recordSpan).toHaveBeenCalledWith('call-1', { startedAt: before(NOW, 395), endedAt: before(NOW, 195) });
  });

  it('still counts the record when storing it fails', async () => {
    h.findCalls.mockResolvedValue([settled({ from: 400, to: 390, conversation: 'conv_1' })]);
    provider('done', 395, 200);
    h.recordSpan.mockRejectedValue(new Error('write failed'));
    expect(await usedSeconds()).toBe(200);
  });

  it('uses the settled times when the record cannot be read, and reads it again next time', async () => {
    h.findCalls.mockResolvedValue([settled({ from: 100, to: 60, conversation: 'conv_1' })]);
    expect(await usedSeconds()).toBe(40);
    expect(h.recordSpan).not.toHaveBeenCalled();
  });

  it.each([
    ['nobody joined', 'initiated', 0, 0],
    ['has a duration but never finished', 'in-progress', 90, 90],
    ['has no duration and never finished', 'in-progress', 0, 40],
  ] as const)('closes a conversation half an hour old that %s', async (_name, status, duration, counted) => {
    h.findCalls.mockResolvedValue([settled({ from: 1840, to: 1800, conversation: 'conv_1' })]);
    provider(status, 1840, duration);
    expect(await usedSeconds()).toBe(counted);
    const [, span] = h.recordSpan.mock.calls[0];
    expect((span.endedAt.getTime() - span.startedAt.getTime()) / 1000).toBe(counted);
  });

  it('counts the part after midnight of a call settled before it', async () => {
    const now = new Date('2026-12-20T00:02:00Z');
    h.findCalls.mockResolvedValue([settled({ from: 200, to: 180, conversation: 'conv_1' }, now)]);
    readConversation.mockResolvedValue({
      kind: 'found',
      conversation: { status: 'in-progress', startedAt: before(now, 200), durationSeconds: 0 },
    });
    expect(await usedSeconds(now)).toBe(120);
  });
});
