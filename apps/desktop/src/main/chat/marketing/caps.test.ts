import { describe, expect, it } from 'vitest';
import {
  automaticRunAllowed,
  BACKOFF_MAX_MS,
  didYouKnowToday,
  draftAllowed,
  draftsToday,
  localDayKey,
  manualRunAllowed,
  nextBackoff,
  redoAllowed,
  RUN_INTERVAL_MS,
  type LedgerDraft,
  type ProductLedger,
} from './caps';

const HOUR_MS = 3_600_000;

// Local wall-clock times, so the day boundary is the machine's own midnight whatever TZ runs the test.
const local = (hour: number, minute = 0, day = 4): Date => new Date(2026, 11, day, hour, minute);

function draft(savedAt: Date, angle: LedgerDraft['angle'] = 'launch_clip'): LedgerDraft {
  return { productionId: `p-${savedAt.getTime()}`, angle, savedAt: savedAt.toISOString(), chainDepth: 0 };
}

function ledger(patch: Partial<ProductLedger> = {}): ProductLedger {
  return { drafts: [], consecutiveFailures: 0, ...patch };
}

describe('localDayKey', () => {
  it('formats the day in the given time zone', () => {
    expect(localDayKey('2026-12-04T03:00:00.000Z', 'UTC')).toBe('2026-12-04');
    expect(localDayKey('2026-12-04T03:00:00.000Z', 'America/New_York')).toBe('2026-12-03');
  });
});

describe('marketing caps', () => {
  it('allows two drafts then refuses the third on the same local day', () => {
    const now = local(15);
    expect(draftAllowed(ledger(), now, 'launch_clip', 2)).toEqual({ ok: true });
    expect(draftAllowed(ledger({ drafts: [draft(local(9))] }), now, 'launch_clip', 2)).toEqual({ ok: true });
    expect(draftAllowed(ledger({ drafts: [draft(local(9)), draft(local(11))] }), now, 'launch_clip', 2)).toEqual({
      ok: false,
      reason: 'daily-cap',
    });
  });

  it('counts drafts by local day, so a draft at 23:59 does not count at 00:01', () => {
    const late = ledger({ drafts: [draft(local(23, 59, 4)), draft(local(23, 58, 4))] });

    expect(draftsToday(late, local(23, 59, 4))).toBe(2);
    expect(draftsToday(late, local(0, 1, 5))).toBe(0);
    expect(draftAllowed(late, local(0, 1, 5), 'launch_clip', 2)).toEqual({ ok: true });
  });

  it('counts a redo chain once: redos are not drafts of the day', () => {
    const now = local(15);
    const redo = (depth: number, angle: LedgerDraft['angle'] = 'launch_clip'): LedgerDraft => ({
      ...draft(local(10 + depth), angle),
      chainDepth: depth,
    });
    const chain = ledger({ drafts: [draft(local(9), 'did_you_know'), redo(1, 'did_you_know'), redo(2), redo(3)] });

    expect(draftsToday(chain, now)).toBe(1);
    expect(didYouKnowToday(chain, now)).toBe(1);
    expect(draftAllowed(chain, now, 'launch_clip', 2)).toEqual({ ok: true });
    expect(manualRunAllowed(chain, now, 2)).toEqual({ ok: true });
  });

  it('allows one did-you-know per day', () => {
    const now = local(15);
    const one = ledger({ drafts: [draft(local(9), 'did_you_know')] });

    expect(draftAllowed(ledger(), now, 'did_you_know', 5)).toEqual({ ok: true });
    expect(didYouKnowToday(one, now)).toBe(1);
    expect(draftAllowed(one, now, 'did_you_know', 5)).toEqual({ ok: false, reason: 'did-you-know-cap' });
    expect(draftAllowed(one, now, 'launch_clip', 5)).toEqual({ ok: true });
    expect(draftAllowed(one, local(9, 0, 5), 'did_you_know', 5)).toEqual({ ok: true });
  });

  it('refuses an automatic run inside the 4 h interval but allows a manual one', () => {
    const lastRun = local(10);
    const state = ledger({ lastAutomaticRunAt: lastRun.toISOString() });
    const justInside = new Date(lastRun.getTime() + RUN_INTERVAL_MS - 1);
    const atInterval = new Date(lastRun.getTime() + RUN_INTERVAL_MS);

    expect(automaticRunAllowed(state, justInside, 2)).toEqual({ ok: false, reason: 'interval' });
    expect(manualRunAllowed(state, justInside, 2)).toEqual({ ok: true });
    expect(automaticRunAllowed(state, atInterval, 2)).toEqual({ ok: true });
  });

  it('refuses an automatic run while backing off but allows a manual one', () => {
    const now = local(12);
    const state = ledger({ consecutiveFailures: 1, backoffUntil: new Date(now.getTime() + 1).toISOString() });

    expect(automaticRunAllowed(state, now, 2)).toEqual({ ok: false, reason: 'backoff' });
    expect(manualRunAllowed(state, now, 2)).toEqual({ ok: true });
    expect(automaticRunAllowed(state, new Date(now.getTime() + 1), 2)).toEqual({ ok: true });
  });

  it('manual run still refuses at the daily cap', () => {
    const now = local(15);
    const full = ledger({ drafts: [draft(local(9)), draft(local(11))] });

    expect(manualRunAllowed(full, now, 2)).toEqual({ ok: false, reason: 'daily-cap' });
    expect(automaticRunAllowed(full, now, 2)).toEqual({ ok: false, reason: 'daily-cap' });
  });

  it('backs off 4 h, 8 h, 16 h, then holds at 24 h', () => {
    const now = local(12);
    const after = (failures: number): number => nextBackoff(failures, now).getTime() - now.getTime();

    expect(after(1)).toBe(4 * HOUR_MS);
    expect(after(2)).toBe(8 * HOUR_MS);
    expect(after(3)).toBe(16 * HOUR_MS);
    expect(after(4)).toBe(24 * HOUR_MS);
    expect(after(50)).toBe(BACKOFF_MAX_MS);
    expect(after(5_000)).toBe(BACKOFF_MAX_MS);
  });

  it('allows redos at depth 0, 1, 2 and refuses at 3', () => {
    expect([0, 1, 2, 3, 4].map(redoAllowed)).toEqual([true, true, true, false, false]);
    expect(redoAllowed(Number.NaN)).toBe(false);
    expect(redoAllowed(-1)).toBe(false);
  });

  it('respects cadence.maxDraftsPerDay = 0 as paused', () => {
    const now = local(15);

    expect(draftAllowed(ledger(), now, 'launch_clip', 0)).toEqual({ ok: false, reason: 'daily-cap' });
    expect(automaticRunAllowed(ledger(), now, 0)).toEqual({ ok: false, reason: 'daily-cap' });
    expect(manualRunAllowed(ledger(), now, 0)).toEqual({ ok: false, reason: 'daily-cap' });
  });
});
