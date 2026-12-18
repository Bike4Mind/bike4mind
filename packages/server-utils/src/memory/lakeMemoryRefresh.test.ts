import { beforeEach, describe, expect, it, vi } from 'vitest';
import { foldEvents, sealEvent, type MemoryEvent, type MemoryEventInput } from '@bike4mind/memory';

const h = vi.hoisted(() => ({
  read: vi.fn(),
  append: vi.fn(),
  shred: vi.fn(),
  lease: true,
  live: true,
  matches: true,
}));
vi.mock('@bike4mind/database/models/ai/MemoryLedgerEventModel', () => ({
  memoryLedgerRepository: { markSourceShredded: (...args: unknown[]) => h.shred(...args) },
}));
vi.mock('@bike4mind/database/models/ai/MemoryPrincipalKeyModel', () => ({ memoryPrincipalKeyRepository: {} }));
vi.mock('./factCipher', () => ({ createKeyProvider: () => ({}) }));
vi.mock('./ledgerMemoryStore', () => ({
  createLedgerMemoryStore: () => ({ readProfile: () => h.read() }),
  appendMemoryEvent: (...args: unknown[]) => h.append(...args),
}));
import { createLakeMemoryRefresher } from './lakeMemoryRefresh';

const principal = { kind: 'lake' as const, id: 'lake:test' };
const source = '012345678901234567890123';
const initialAt = '2026-01-01T00:00:00Z';
const pass = new Date('2026-01-02T00:00:00Z');
let events: MemoryEvent[];
const refresh = () =>
  createLakeMemoryRefresher({
    datalakeTag: principal.id,
    ownerUserId: 'owner',
    claimedAt: pass,
    passStartedAt: pass,
    remainingMs: () => 100_000,
    ownsLease: async () => h.lease,
  });
const checks = { matchesInput: async () => h.matches, isLive: async () => h.live };
beforeEach(() => {
  vi.clearAllMocks();
  h.lease = true;
  h.live = true;
  h.matches = true;
  events = [
    sealEvent(null, {
      principal,
      kind: 'assert',
      subject: 'stored-subject-hash',
      fact: 'Original fact',
      evidenceTier: 'human-reviewed',
      sources: [source],
      at: initialAt,
    }),
  ];
  h.read.mockImplementation(async () => ({ principal, beliefs: foldEvents(events, { now: pass.toISOString() }) }));
  h.append.mockImplementation(async (_repo: unknown, _keys: unknown, _owner: unknown, input: MemoryEventInput) => {
    const event = sealEvent(events.at(-1)?.hash ?? null, input);
    events.push(event);
    return event;
  });
  h.shred.mockResolvedValue(1);
});

describe('provider-free unchanged source affirmations', () => {
  it('refreshes ACT-R salience without replacing identity, text, tier or provenance', async () => {
    const before = foldEvents(events, { now: pass.toISOString() })[0];
    expect(await refresh()(source, checks)).toEqual({ complete: true, refreshed: 1 });
    const after = foldEvents(events, { now: pass.toISOString() })[0];
    expect(after.id).toBe(before.id);
    expect(after.fact).toBe(before.fact);
    expect(after.sources).toEqual(before.sources);
    expect(after.evidenceTier).toBe(before.evidenceTier);
    expect(after.activation!).toBeGreaterThan(before.activation!);
    expect(h.append.mock.calls[0][3]).toEqual({
      principal,
      kind: 'affirm',
      subject: before.id,
      at: pass.toISOString(),
    });
    expect(h.append.mock.calls[0][4]).toEqual({ subjectIsHashed: true, startedAt: pass });
  });
  it('reads the profile once and avoids duplicate affirmations in one pass', async () => {
    const visit = refresh();
    await visit(source, checks);
    await visit(source, checks);
    expect(h.read).toHaveBeenCalledTimes(1);
    expect(h.append).toHaveBeenCalledTimes(1);
  });
  it('does not resurrect a retracted or shredded fact', async () => {
    events.push(
      sealEvent(events[0].hash, { principal, kind: 'retract', subject: events[0].subject, at: '2026-01-01T01:00:00Z' })
    );
    await refresh()(source, checks);
    expect(h.append).not.toHaveBeenCalled();
    h.read.mockResolvedValue({
      principal,
      beliefs: [{ id: 'redacted', shredded: true, sources: [source], lastAffirmedAt: initialAt }],
    });
    await refresh()(source, checks);
    expect(h.append).not.toHaveBeenCalled();
  });
  it('keeps non-document provenance and unrelated sources out of the refresh', async () => {
    h.read.mockResolvedValue({
      principal,
      beliefs: [
        { id: 'a', sources: ['finding:resolution', source], lastAffirmedAt: initialAt },
        { id: 'b', sources: ['111111111111111111111111'], lastAffirmedAt: initialAt },
      ],
    });
    await refresh()(source, checks);
    expect(h.append).not.toHaveBeenCalled();
  });
  it('stops before a write when input changed or the lease was lost', async () => {
    h.matches = false;
    expect((await refresh()(source, checks)).complete).toBe(false);
    h.matches = true;
    h.lease = false;
    expect((await refresh()(source, checks)).complete).toBe(false);
    expect(h.append).not.toHaveBeenCalled();
  });
  it('honors the shred refusal and cleans a source that leaves during append', async () => {
    h.append.mockResolvedValueOnce(null);
    expect((await refresh()(source, checks)).complete).toBe(false);
    h.live = false;
    expect((await refresh()(source, checks)).complete).toBe(false);
    expect(h.shred).toHaveBeenCalledWith('lake', 'lake:test', 'owner', source);
  });
});
