/**
 * Turns the four new-account spend signals into one alert per spending event: at most one warning
 * and one page. The signals keep their own metric, window and threshold; this decides which of
 * them posts. Used by the alarm relay (burst, hourlyPage, hourlyWarn) and by the hourly credit
 * ledger check (credits).
 *
 * - An event stays open while a signal is red and for EVENT_QUIET_MS after the last one clears.
 *   A page-level signal counts only page-level signals once the event has paged, so a lingering
 *   warning cannot hold back the page for a later burst.
 * - No event outlives EVENT_MAX_MS, so the next breach after that alerts even if an OK was lost.
 * - A signal the event already covers still alerts when spending not reported yet reaches that
 *   signal's line on its own (unreportedReachesLine).
 * - Only a delivered alert covers a signal. While one is still being posted, other signals fail and
 *   are retried by Lambda, so none is dropped behind a post that never arrives.
 * - Anything that cannot be read or decided alerts.
 */
import {
  newAccountSpendEventRepository,
  type NewAccountSpendEvent,
  type NewAccountSpendPost,
  type NewAccountSpendSignal,
  type ReportedSpender,
  type SentSpendAlert,
  type SpendPostClaim,
  type StoredNewAccountSpendEvent,
} from '@bike4mind/database';
import { Logger } from '@bike4mind/observability';
import { withinTriageBudget } from './dlqTriageBudget';

const MINUTE_MS = 60_000;
/** The longest window a signal measures: once an event is closed, no signal still counts its spending. */
export const EVENT_QUIET_MS = 60 * MINUTE_MS;
export const EVENT_MAX_MS = 4 * 60 * MINUTE_MS;
/**
 * Each outlives its poster's Lambda timeout (relay 60 s, credit check 2 min), so a live poster keeps
 * its claim, and ends before Lambda's last async retry (about 3 min), so a killed one is retried.
 */
const RELAY_LEASE_MS = 90_000;
const CREDIT_CHECK_LEASE_MS = 150_000;
const STATE_BUDGET_MS = 2_000;
/** The first read may also open the database connection. */
const CONNECT_BUDGET_MS = 4_000;
const MAX_SAVE_ATTEMPTS = 5;
const MAX_REPORTED_ACCOUNTS = 5_000;
/** An account behind this much of a line is part of the event, however much more it spends. */
const MAIN_SPENDER_SHARE = 0.25;
/** The shortest window a signal measures: signals this close together measure much of the same spending. */
const SAME_SPENDING_MS = 5 * MINUTE_MS;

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

/** The spending behind one breach, in the unit its signal measures. */
export type SpendBreakdown = {
  unit: 'usd' | 'credits';
  line: number;
  spenders: { userId: string; amount: number }[];
  /** Spending no account could be named for. */
  unseen: number;
  /** For a signal that also breaches when more accounts than this spend anything. */
  accountCeiling?: number;
};

export type BreachDecision =
  | { kind: 'post'; event: NewAccountSpendEvent; warnedAt?: Date }
  /** An open event reported this already, unless spending beyond `reported` breaches on its own. */
  | { kind: 'covered'; event: NewAccountSpendEvent; reported: ReportedSpender[]; cover: SentSpendAlert }
  /** Another delivery of this same change posted. */
  | { kind: 'delivered'; event: NewAccountSpendEvent }
  /** An alert that would cover this one is still being posted. */
  | { kind: 'wait'; event: NewAccountSpendEvent };

export type ClearDecision = { kind: 'post' | 'none' | 'wait'; event: NewAccountSpendEvent };

/** Another signal's alert is still being posted. Thrown so Lambda retries this signal later. */
export class SpendAlertInFlightError extends Error {
  constructor(key: string) {
    super(`another new-account spend message is still being posted; retrying ${key}`);
    this.name = 'SpendAlertInFlightError';
  }
}

const isLive = (claim: SpendPostClaim | undefined, now: Date) => claim !== undefined && claim.leaseUntil > now;

function isOpen(event: NewAccountSpendEvent, level: SpendAlertLevel, at: Date): boolean {
  if (at.getTime() - event.startedAt.getTime() >= EVENT_MAX_MS) return false;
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

const claimFor = ({ signal, key, at }: SpendSignalChange, now: Date): SpendPostClaim => ({
  key,
  at,
  leaseUntil: new Date(now.getTime() + (signal === 'credits' ? CREDIT_CHECK_LEASE_MS : RELAY_LEASE_MS)),
});

function withoutPending(event: NewAccountSpendEvent, post: NewAccountSpendPost): NewAccountSpendEvent {
  const { [post]: _dropped, ...pending } = event.pending;
  return { ...event, pending };
}

/** Signals still red belong to a new event too, but one red past the cap may have lost its OK. */
const recentSignals = (stored: NewAccountSpendEvent | null, at: Date): NewAccountSpendEvent['signals'] =>
  Object.fromEntries(
    Object.entries(stored?.signals ?? {}).filter(([, mark]) => at.getTime() - mark.at.getTime() < EVENT_MAX_MS)
  );

/** Decides one breach. `separate` means spending not reported yet is known to breach on its own. */
export function applyBreach(
  stored: NewAccountSpendEvent | null,
  change: SpendSignalChange,
  now: Date,
  separate = false
): BreachDecision {
  const level = SIGNAL_LEVEL[change.signal];
  if (stored && [stored.warn?.key, stored.page?.key].includes(change.key)) return { kind: 'delivered', event: stored };
  // A page never waits for a warning.
  const posting = level === 'page' ? [stored?.pending.page] : [stored?.pending.page, stored?.pending.warn];
  if (stored && posting.some(claim => isLive(claim, now))) return { kind: 'wait', event: stored };

  const open = stored && isOpen(stored, level, change.at) ? stored : null;
  const cover = level === 'page' ? open?.page : (open?.page ?? open?.warn);
  if (open && cover && !separate) {
    const reported = mergeReported(open.page?.reported, level === 'warn' ? open.warn?.reported : undefined);
    return { kind: 'covered', event: withMark(open, change, 'red'), reported, cover };
  }

  const base = open ?? { startedAt: change.at, signals: recentSignals(stored, change.at), pending: {} };
  // The alert needs a resolved line of its own, whatever was resolved before it.
  const event = { ...withoutPending(withMark(base, change, 'red'), 'resolved'), resolvedKey: undefined };
  return {
    kind: 'post',
    event: { ...event, pending: { ...event.pending, [level]: claimFor(change, now) } },
    warnedAt: level === 'page' && !event.page ? event.warn?.at : undefined,
  };
}

/** Marks a signal clear. `post` is for the change that leaves no signal red after an alert. */
export function applyClear(stored: NewAccountSpendEvent, change: SpendSignalChange, now: Date): ClearDecision {
  if (isLive(stored.pending.resolved, now)) return { kind: 'wait', event: stored };
  const event = withMark(stored, change, 'clear');
  const anyRed = Object.values(event.signals).some(mark => mark?.state === 'red');
  const alerted = event.warn ?? event.page ?? event.pending.warn ?? event.pending.page;
  if (anyRed || !alerted || event.resolvedKey) return { kind: 'none', event };
  return { kind: 'post', event: { ...event, pending: { ...event.pending, resolved: claimFor(change, now) } } };
}

/** Each account at the most any of the lists reported for it, main spenders and big amounts first. */
function mergeReported(...lists: (readonly ReportedSpender[] | undefined)[]): ReportedSpender[] {
  const merged = new Map<string, ReportedSpender>();
  for (const { userId, main, usd, credits } of lists.flatMap(list => list ?? [])) {
    const other = merged.get(userId);
    merged.set(userId, {
      userId,
      main: main || (other?.main ?? false),
      usd: Math.max(usd, other?.usd ?? 0),
      credits: Math.max(credits, other?.credits ?? 0),
    });
  }
  return [...merged.values()].sort((a, b) => Number(b.main) - Number(a.main) || b.usd - a.usd || b.credits - a.credits);
}

const reportOf = ({ unit, line, spenders }: SpendBreakdown): ReportedSpender[] =>
  spenders.map(({ userId, amount }) => ({
    userId,
    main: amount >= line * MAIN_SPENDER_SHARE,
    usd: 0,
    credits: 0,
    [unit]: amount,
  }));

/**
 * Whether the spending behind a covered breach that was not reported yet reaches the line by itself.
 * A main spender of an earlier alert adds nothing; a minor one adds what it spent beyond the report,
 * so its own later burst still alerts.
 */
export function unreportedReachesLine(
  { unit, line, spenders, unseen, accountCeiling }: SpendBreakdown,
  reported: readonly ReportedSpender[],
  cover: Pick<SentSpendAlert, 'at' | 'unseenUsd'>,
  at: Date
): boolean {
  const before = new Map(reported.map(spender => [spender.userId, spender]));
  if (accountCeiling !== undefined && spenders.filter(({ userId }) => !before.has(userId)).length > accountCeiling) {
    return true;
  }
  const growth = spenders.reduce((sum, { userId, amount }) => {
    const earlier = before.get(userId);
    return earlier?.main ? sum : sum + Math.max(0, amount - (earlier?.[unit] ?? 0));
  }, 0);
  // What the earlier alert could not name is most likely what this one sees moments later.
  const sameSpending = unit === 'usd' && Math.abs(at.getTime() - cover.at.getTime()) <= SAME_SPENDING_MS;
  return growth + unseen - (sameSpending ? cover.unseenUsd : 0) >= line;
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
  '*More spending*\nAn earlier spending alert is still open, but spending it did not report may reach this line on its own.';

/**
 * Whether this breach posts; a claimed post goes through deliverSpendPost. `breakdown` is
 * asked for only when the open event already covers the breach. Throws SpendAlertInFlightError when it is too early to tell.
 */
export async function claimSpendAlert(
  change: SpendSignalChange,
  breakdown: () => Promise<SpendBreakdown>,
  connect?: () => Promise<unknown>
): Promise<SpendAlertClaim> {
  const { signal, key } = change;
  try {
    let decision = await updateEvent(stored => applyBreach(stored, change, new Date()), connect);
    let notes = decision.kind === 'post' && decision.warnedAt ? [sameEventNote(decision.warnedAt)] : [];
    if (decision.kind === 'covered') {
      const { reported, cover } = decision;
      const separate = unreportedReachesLine(await breakdown(), reported, cover, change.at);
      if (separate) {
        decision = await updateEvent(stored => applyBreach(stored, change, new Date(), true));
        notes = [SEPARATE_NOTE];
      }
    }
    if (decision.kind === 'wait') throw new SpendAlertInFlightError(key);
    if (decision.kind === 'post') return { post: true, notes };
    Logger.info(`[newAccountSpendEvent] ${signal} breach is already reported: ${key}`);
    return { post: false };
  } catch (error) {
    if (error instanceof SpendAlertInFlightError) throw error;
    Logger.error(`[newAccountSpendEvent] event state unavailable for ${key}; alerting: ${reason(error)}`);
    return { post: true, notes: [STATE_UNAVAILABLE_NOTE] };
  }
}

const sameEventNote = (warnedAt: Date) => `*Same event*\nWarned at ${clock(warnedAt)}; now at the page line.`;

/** Best effort: a claim left pending expires, and the next signal then posts. */
async function settleClaim(
  key: string,
  settle: (event: NewAccountSpendEvent, post: NewAccountSpendPost, claim: SpendPostClaim) => NewAccountSpendEvent
): Promise<void> {
  try {
    await updateEvent(stored => {
      const post = (['warn', 'page', 'resolved'] as const).find(kind => stored?.pending[kind]?.key === key);
      const claim = post && stored?.pending[post];
      return { event: stored && post && claim ? settle(withoutPending(stored, post), post, claim) : stored };
    });
  } catch (error) {
    Logger.warn(`[newAccountSpendEvent] could not settle the claim ${key}: ${reason(error)}`);
  }
}

/**
 * Makes a claimed post. A failure gives the claim up and rethrows, so the retry posts it; success
 * records the alert with the spending it reported.
 */
export async function deliverSpendPost(
  key: string,
  post: () => Promise<void>,
  breakdown?: SpendBreakdown
): Promise<void> {
  try {
    await post();
  } catch (error) {
    await settleClaim(key, event => event);
    throw error;
  }
  await settleClaim(key, (event, kind, { at }) => {
    if (kind === 'resolved') return { ...event, resolvedKey: key };
    const reported = mergeReported(event[kind]?.reported, breakdown && reportOf(breakdown)).slice(
      0,
      MAX_REPORTED_ACCOUNTS
    );
    return { ...event, [kind]: { key, at, reported, unseenUsd: breakdown?.unit === 'usd' ? breakdown.unseen : 0 } };
  });
}

/** Whether a relayed OK posts the resolved line: once per alert, when the last signal clears. */
export async function claimSpendResolved(
  change: SpendSignalChange,
  connect?: () => Promise<unknown>
): Promise<boolean> {
  return claimResolved(change, () => true, true, connect);
}

/** The credit check reports every quiet hour, so it only counts as a change when credits were red. */
export async function claimCreditResolved(change: SpendSignalChange): Promise<boolean> {
  return claimResolved(
    change,
    ({ signals: { credits } }) =>
      // The second case is a retry of the run that cleared it.
      credits !== undefined && (credits.state === 'red' || credits.at.getTime() === change.at.getTime()),
    false
  );
}

/** `fallback` answers when there is no event to go by. */
async function claimResolved(
  change: SpendSignalChange,
  isChange: (event: NewAccountSpendEvent) => boolean,
  fallback: boolean,
  connect?: () => Promise<unknown>
): Promise<boolean> {
  try {
    const decision = await updateEvent<{ event: null; kind: 'unknown' } | ClearDecision>(stored => {
      if (!stored) return { event: null, kind: 'unknown' };
      return isChange(stored) ? applyClear(stored, change, new Date()) : { event: stored, kind: 'none' };
    }, connect);
    if (decision.kind === 'wait') throw new SpendAlertInFlightError(change.key);
    return decision.kind === 'unknown' ? fallback : decision.kind === 'post';
  } catch (error) {
    if (error instanceof SpendAlertInFlightError) throw error;
    Logger.warn(`[newAccountSpendEvent] event state unavailable for ${change.key}: ${reason(error)}`);
    return fallback;
  }
}
