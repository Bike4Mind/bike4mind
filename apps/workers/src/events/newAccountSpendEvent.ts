/**
 * Turns the four new-account spend signals into one alert per spending event: at most one warning
 * and one page. The signals keep their own metric, window and threshold; this decides which of
 * them posts. Used by the alarm relay (burst, hourlyPage, hourlyWarn) and by the hourly credit
 * ledger check (credits).
 *
 * - An event stays open while a signal is red and for EVENT_QUIET_MS after the last one clears.
 *   A page-level signal counts only page-level signals once the event has paged, so a lingering
 *   warning cannot hold back the page for a later burst.
 * - No event outlives EVENT_MAX_MS, so spending that never stops, or a lost OK, alerts again.
 * - A signal the event already covers still alerts, as a new event, when accounts the event has not
 *   named reach that signal's line on their own.
 * - Anything that cannot be read or decided alerts.
 */
import {
  newAccountSpendEventRepository,
  type NewAccountSpendEvent,
  type NewAccountSpendSignal,
  type SpendAlertMark,
  type StoredNewAccountSpendEvent,
} from '@bike4mind/database';
import { Logger } from '@bike4mind/observability';
import { withinTriageBudget } from './dlqTriageBudget';

const MINUTE_MS = 60_000;
/** The longest window a signal measures: once an event is closed, no signal still counts its spending. */
export const EVENT_QUIET_MS = 60 * MINUTE_MS;
export const EVENT_MAX_MS = 4 * 60 * MINUTE_MS;
/** The shortest window a signal measures: signals this close together measure the same spending. */
export const SAME_SPENDING_MS = 5 * MINUTE_MS;
/** Outlives either Lambda's timeout, so a live poster never loses its claim. */
const CLAIM_LEASE_MS = 3 * MINUTE_MS;
const STATE_BUDGET_MS = 2_000;
/** The first read may also open the database connection. */
const CONNECT_BUDGET_MS = 4_000;
const MAX_SAVE_ATTEMPTS = 5;
const MAX_EVENT_ACCOUNTS = 5_000;

export type SpendAlertLevel = 'warn' | 'page';

const SIGNAL_LEVEL: Record<NewAccountSpendSignal, SpendAlertLevel> = {
  burst: 'page',
  hourlyPage: 'page',
  hourlyWarn: 'warn',
  credits: 'warn',
};

export type SpendSignalChange = {
  signal: NewAccountSpendSignal;
  at: Date;
  /** Same for every delivery of one state change. */
  key: string;
};

export type BreachDecision =
  | { kind: 'post'; event: NewAccountSpendEvent; warnedAt?: Date }
  | { kind: 'covered'; event: NewAccountSpendEvent; sameSpending: boolean };

const isLive = (alert: SpendAlertMark, now: Date) => alert.status === 'sent' || alert.leaseUntil > now;

function isOpen(event: NewAccountSpendEvent, level: SpendAlertLevel, at: Date): boolean {
  const sinceStart = at.getTime() - event.startedAt.getTime();
  if (sinceStart >= EVENT_MAX_MS) return false;
  const pageOnly = level === 'page' && event.page !== undefined;
  const marks = (Object.keys(event.signals) as NewAccountSpendSignal[])
    .filter(signal => !pageOnly || SIGNAL_LEVEL[signal] === 'page')
    .flatMap(signal => event.signals[signal] ?? []);
  return marks.some(mark => mark.state === 'red' || at.getTime() - mark.at.getTime() <= EVENT_QUIET_MS);
}

function withMark(
  event: NewAccountSpendEvent,
  { signal, at }: SpendSignalChange,
  state: 'red' | 'clear'
): NewAccountSpendEvent {
  const current = event.signals[signal];
  // A late redelivery must not overwrite a newer state change.
  if (current && current.at > at) return event;
  return { ...event, signals: { ...event.signals, [signal]: { state, at } } };
}

/** Decides one breach. `separate` means its spending is already known to come from other accounts. */
export function applyBreach(
  stored: NewAccountSpendEvent | null,
  change: SpendSignalChange,
  now: Date,
  separate = false
): BreachDecision {
  const level = SIGNAL_LEVEL[change.signal];
  const own = [stored?.warn, stored?.page].find(alert => alert?.key === change.key);
  if (stored && own) {
    if (own.status === 'sent') return { kind: 'covered', event: stored, sameSpending: true };
    // The first delivery claimed the alert and did not confirm the post.
    return claim(stored, change, level, now);
  }

  const open = stored !== null && isOpen(stored, level, change.at) ? stored : null;
  if (open) {
    const cover = level === 'page' ? open.page : (open.page ?? open.warn);
    if (!cover || !isLive(cover, now)) return claim(open, change, level, now);
    const sameSpending = Math.abs(change.at.getTime() - cover.at.getTime()) <= SAME_SPENDING_MS;
    if (sameSpending || !separate) return { kind: 'covered', event: withMark(open, change, 'red'), sameSpending };
  }

  const expired = stored !== null && change.at.getTime() - stored.startedAt.getTime() >= EVENT_MAX_MS;
  return claim(
    {
      startedAt: change.at,
      // Signals still red belong to the new event too, except after the cap, where an OK may be lost.
      signals: stored && !expired ? stored.signals : {},
      // The accounts of the event still open are already reported, so only others start another one.
      accountIds: open?.accountIds ?? [],
    },
    change,
    level,
    now
  );
}

function claim(
  event: NewAccountSpendEvent,
  change: SpendSignalChange,
  level: SpendAlertLevel,
  now: Date
): BreachDecision {
  const alert: SpendAlertMark = {
    key: change.key,
    at: change.at,
    status: 'pending',
    leaseUntil: new Date(now.getTime() + CLAIM_LEASE_MS),
  };
  return {
    kind: 'post',
    event: { ...withMark(event, change, 'red'), [level]: alert },
    warnedAt: level === 'page' && event.warn?.status === 'sent' ? event.warn.at : undefined,
  };
}

/** Marks a signal clear. `resolved` is true for the change that leaves no signal red, once per event. */
export function applyClear(
  event: NewAccountSpendEvent,
  change: SpendSignalChange
): { event: NewAccountSpendEvent; resolved: boolean } {
  const next = withMark(event, change, 'clear');
  const anyRed = Object.values(next.signals).some(mark => mark?.state === 'red');
  const alerted = next.warn !== undefined || next.page !== undefined;
  const resolved = !anyRed && alerted && (!next.resolvedKey || next.resolvedKey === change.key);
  return { event: resolved ? { ...next, resolvedKey: change.key } : next, resolved };
}

/** Reads, changes and writes the event, starting over when another signal wrote in between. */
async function updateEvent<T extends { event: NewAccountSpendEvent | null }>(
  change: (stored: NewAccountSpendEvent | null) => T,
  connect?: () => Promise<unknown>
): Promise<T> {
  return withinTriageBudget(Date.now() + (connect ? CONNECT_BUDGET_MS : STATE_BUDGET_MS), async () => {
    await connect?.();
    for (let attempt = 0; attempt < MAX_SAVE_ATTEMPTS; attempt++) {
      const stored: StoredNewAccountSpendEvent | null = await newAccountSpendEventRepository.load();
      const result = change(stored?.event ?? null);
      if (!result.event || result.event === stored?.event) return result;
      if (await newAccountSpendEventRepository.save(stored?.revision ?? null, result.event)) return result;
    }
    throw new Error('the spend event kept changing');
  });
}

const reason = (error: unknown) => (error instanceof Error ? error.message : String(error));

export type SpendAlertClaim =
  | { post: false }
  | {
      post: true;
      /** mrkdwn sections saying how this alert relates to earlier ones. */
      notes: string[];
    };

const clock = (at: Date) => `${at.toISOString().slice(11, 16)} UTC`;

const STATE_UNAVAILABLE_NOTE =
  '*Event check failed*\nCould not check whether this spending was already reported, so this alert may repeat one.';
const SEPARATE_NOTE =
  '*New event*\nAn earlier spending alert is still open, but accounts it did not name reach this line on their own.';

/**
 * Whether this breach posts. `otherAccountsBreach` is asked only about a breach the open event
 * already covers: do the accounts outside `known` reach the signal's line on their own?
 */
export async function claimSpendAlert(
  change: SpendSignalChange,
  otherAccountsBreach: (known: ReadonlySet<string>) => Promise<boolean>,
  connect?: () => Promise<unknown>
): Promise<SpendAlertClaim> {
  try {
    const first = await updateEvent(stored => applyBreach(stored, change, new Date()), connect);
    if (first.kind === 'post') {
      const notes = first.warnedAt ? [`*Same event*\nWarned at ${clock(first.warnedAt)}; now at the page line.`] : [];
      return { post: true, notes };
    }
    const { signal, key } = change;
    if (!first.sameSpending) {
      const separate = await otherAccountsBreach(new Set(first.event.accountIds)).catch(error => {
        Logger.warn(`[newAccountSpendEvent] could not compare accounts for ${key}; alerting: ${reason(error)}`);
        return true;
      });
      if (separate) {
        const second = await updateEvent(stored => applyBreach(stored, change, new Date(), true));
        if (second.kind === 'post') return { post: true, notes: [SEPARATE_NOTE] };
      }
    }
    Logger.info(`[newAccountSpendEvent] ${signal} breach is part of an event already reported: ${key}`);
    return { post: false };
  } catch (error) {
    Logger.error(`[newAccountSpendEvent] event state unavailable for ${change.key}; alerting: ${reason(error)}`);
    return { post: true, notes: [STATE_UNAVAILABLE_NOTE] };
  }
}

/** Best effort: a claim left pending expires, and the next signal then alerts. */
async function updateClaim(key: string, change: (event: NewAccountSpendEvent) => NewAccountSpendEvent): Promise<void> {
  try {
    await updateEvent(stored => ({ event: stored && change(stored) }));
  } catch (error) {
    Logger.warn(`[newAccountSpendEvent] could not update the alert claim ${key}: ${reason(error)}`);
  }
}

const levelOf = (event: NewAccountSpendEvent, key: string): SpendAlertLevel | undefined =>
  (['warn', 'page'] as const).find(level => event[level]?.key === key);

/** Records a delivered alert and the accounts behind it. */
export const confirmSpendAlert = (key: string, accountIds: readonly string[]) =>
  updateClaim(key, event => {
    const level = levelOf(event, key);
    const alert = level && event[level];
    if (!alert) return event;
    return {
      ...event,
      [level]: { ...alert, status: 'sent' },
      accountIds: [...new Set([...event.accountIds, ...accountIds])].slice(0, MAX_EVENT_ACCOUNTS),
    };
  });

/** Gives up a claim whose post failed, so the retry or the next signal alerts. */
export const releaseSpendAlert = (key: string) =>
  updateClaim(key, event => {
    const level = levelOf(event, key);
    if (!level || event[level]?.status !== 'pending') return event;
    return { ...event, [level]: undefined };
  });

/** Whether a relayed OK posts the resolved line: once per event, when its last signal clears. */
export async function shouldPostSpendResolved(
  change: SpendSignalChange,
  connect?: () => Promise<unknown>
): Promise<boolean> {
  try {
    const result = await updateEvent(
      stored => (stored ? applyClear(stored, change) : { event: null, resolved: true }),
      connect
    );
    return result.resolved;
  } catch (error) {
    Logger.warn(`[newAccountSpendEvent] event state unavailable for ${change.key}: ${reason(error)}`);
    return true;
  }
}

/** The credit check reports every quiet hour, so it only counts as a change when credits were red. */
export async function clearCreditSignal(change: SpendSignalChange): Promise<boolean> {
  try {
    const result = await updateEvent(stored => {
      const relevant = stored?.signals.credits?.state === 'red' || stored?.resolvedKey === change.key;
      return stored && relevant ? applyClear(stored, change) : { event: stored, resolved: false };
    });
    return result.resolved;
  } catch (error) {
    Logger.warn(`[newAccountSpendEvent] could not clear ${change.key}: ${reason(error)}`);
    return false;
  }
}
