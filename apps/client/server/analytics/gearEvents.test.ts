// @vitest-environment node
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { OVERWATCH_UNKNOWN_SESSION_ID } from '@bike4mind/common';
import { Logger } from '@bike4mind/observability';

const { mockEmitProductEvent } = vi.hoisted(() => ({ mockEmitProductEvent: vi.fn() }));
vi.mock('@bike4mind/server-utils/analytics/emitActiveEvent', async importOriginal => ({
  ...(await importOriginal<typeof import('@bike4mind/server-utils/analytics/emitActiveEvent')>()),
  emitProductEvent: mockEmitProductEvent,
}));

import { GEAR_KEYS } from '@client/lib/gears/keys';
import { emitGearCompleted, emitGearStarted, emitGearUnlocked } from './gearEvents';
import { VISIT_COOKIE, mintVisitId } from './visitSession';

type GearRequest = Parameters<typeof emitGearStarted>[0];

const request = (user: object | undefined, cookie?: string) =>
  ({ user, headers: cookie === undefined ? {} : { cookie } }) as unknown as GearRequest;
const customer = { id: 'user-1', isAdmin: false, tags: [] };
const visitCookie = () => `${VISIT_COOKIE}=${mintVisitId()}`;

/** The options of the nth event sent. */
const sent = (n = 0) => mockEmitProductEvent.mock.calls[n][0];
/** The metadata the emitter would keep: a field it has no valid declaration for is dropped. */
const kept = (n = 0) => {
  const { metadata, metadataFields } = sent(n);
  return Object.fromEntries(
    Object.entries(metadata as Record<string, unknown>).filter(
      ([key, value]) => metadataFields[key]?.safeParse(value).success
    )
  );
};

beforeEach(() => {
  vi.clearAllMocks();
  mockEmitProductEvent.mockResolvedValue(undefined);
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('gear events', () => {
  it('names the gear in metadata.feature, for the user and their visit', async () => {
    const cookie = visitCookie();
    await emitGearStarted(request(customer, cookie), 'voice', 'skill');
    expect(sent()).toMatchObject({
      event: 'gear_started',
      userId: 'user-1',
      sessionId: cookie.split('=')[1],
      metadata: { feature: 'voice', kind: 'skill' },
    });
    expect(kept()).toEqual({ feature: 'voice', kind: 'skill' });
  });

  it('sends the unknown session when the request names no visit', async () => {
    await emitGearUnlocked(request(customer), 'projects', 'destination');
    expect(sent()).toMatchObject({ event: 'gear_unlocked', sessionId: OVERWATCH_UNKNOWN_SESSION_ID });
    expect(kept()).toEqual({ feature: 'projects', kind: 'destination' });
  });

  it('carries what a claim paid, what is queued and the bonus it paid', async () => {
    await emitGearCompleted(request(customer), {
      key: 'voice',
      kind: 'skill',
      credits: 250,
      queued: true,
      promotion: 'voice-dec18',
    });
    expect(sent().event).toBe('gear_completed');
    expect(kept()).toEqual({ feature: 'voice', kind: 'skill', credits: 250, queued: true, promotion: 'voice-dec18' });
  });

  it('leaves out what does not apply to a claim', async () => {
    await emitGearCompleted(request(customer), { key: 'projects', kind: 'destination', credits: 1000, queued: false });
    expect(sent().metadata).toEqual({ feature: 'projects', kind: 'destination', credits: 1000 });
  });

  it('marks internal and synthetic accounts, so they stay out of the real counts', async () => {
    await emitGearStarted(request({ ...customer, isInternal: true }), 'voice', 'skill');
    await emitGearStarted(request({ ...customer, id: 'user-2', isSynthetic: true }), 'voice', 'skill');
    expect(sent(0).metadata).toMatchObject({ internal: true });
    expect(sent(1).metadata).toMatchObject({ lane: 'synthetic' });
  });

  it('keeps every gear key one a quest card can check', () => {
    for (const key of GEAR_KEYS) expect(key).toMatch(/^[a-z0-9_]{1,64}$/);
  });

  it('sends nothing without a user', async () => {
    await emitGearStarted(request(undefined), 'voice', 'skill');
    expect(mockEmitProductEvent).not.toHaveBeenCalled();
  });

  it('never throws', async () => {
    const warn = vi.spyOn(Logger, 'warn').mockImplementation(() => undefined);
    mockEmitProductEvent.mockRejectedValue(new Error('receiver down'));
    await expect(emitGearStarted(request(customer), 'voice', 'skill')).resolves.toBeUndefined();
    expect(warn).toHaveBeenCalledTimes(1);
  });
});

describe('gear event ids', () => {
  const ids = () => mockEmitProductEvent.mock.calls.map(([opts]) => opts.eventId as string);

  it('counts a start once per user, gear and visit', async () => {
    const [first, second] = [visitCookie(), visitCookie()];
    await emitGearStarted(request(customer, first), 'voice', 'skill');
    await emitGearStarted(request(customer, first), 'voice', 'skill');
    await emitGearStarted(request(customer, second), 'voice', 'skill');
    await emitGearStarted(request(customer, first), 'files', 'destination');
    await emitGearStarted(request({ ...customer, id: 'user-2' }, first), 'voice', 'skill');
    const [a, repeat, ...others] = ids();
    expect(repeat).toBe(a);
    expect(new Set([a, ...others]).size).toBe(4);
  });

  it('counts a start once per UTC day when no visit is named', async () => {
    vi.useFakeTimers();
    for (const at of ['2026-12-28T00:10:00Z', '2026-12-28T23:50:00Z', '2026-12-29T00:10:00Z']) {
      vi.setSystemTime(new Date(at));
      await emitGearStarted(request(customer), 'voice', 'skill');
    }
    const [morning, evening, nextDay] = ids();
    expect(evening).toBe(morning);
    expect(nextDay).not.toBe(morning);
  });

  it('counts an unlock once whatever the visit', async () => {
    await emitGearUnlocked(request(customer, visitCookie()), 'voice', 'skill');
    await emitGearUnlocked(request(customer, visitCookie()), 'voice', 'skill');
    expect(new Set(ids()).size).toBe(1);
  });

  it("keeps the gear's own claim and each bonus apart", async () => {
    const claim = { key: 'voice', kind: 'skill', credits: 250 } as const;
    await emitGearCompleted(request(customer), claim);
    await emitGearCompleted(request(customer), { ...claim, promotion: 'voice-dec18' });
    await emitGearCompleted(request(customer), { ...claim, promotion: 'voice-jan' });
    await emitGearCompleted(request(customer), { ...claim, promotion: 'voice-jan' });
    expect(new Set(ids()).size).toBe(3);
  });
});
