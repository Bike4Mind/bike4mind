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
 * - An account an open event already reported pages again at REPEAT_PAGE_GROWTH times the amount last
 *   reported for it, whatever the level of the signal that sees it. Checked on every covered breach,
 *   and by newAccountSpendRecheck.ts while an alarm stays red.
 * - Anything that cannot be read or decided alerts, except in the recheck: it posts only with a saved
 *   claim, and otherwise fails, so it never repeats one page every few minutes.
 */
import {
  newAccountSpendEventRepository,
  type NewAccountSpendEvent,
  type NewAccountSpendPost,
  type NewAccountSpendSignal,
  type ReportedSpender,
  type SentSpendAlert,
  type SpendBasis,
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
/** A reported account pages again when it spends this many times the amount last reported for it. */
export const REPEAT_PAGE_GROWTH = 5;
const REPEAT_LIST_LIMIT = 5;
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
  basis: SpendBasis;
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

/** The last reported amount of an account in a breakdown's basis; undefined when there is none. */
export type EarlierAmount = (spender: ReportedSpender) => number | undefined;

/** A reported account whose spending grew enough to page again, in the breakdown's unit and window. */
export type GrownSpender = { userId: string; before: number; now: number };

export type RepeatDecision =
  | { kind: 'post'; event: NewAccountSpendEvent; grown: GrownSpender[] }
  /** `none`: nothing grew enough, or this change posted already. `wait`: a page is being posted. */
  | { kind: 'none' | 'wait'; event: NewAccountSpendEvent };

export type ClearDecision =
  | { kind: 'post'; event: NewAccountSpendEvent; recoveredAt: Date }
  | { kind: 'none' | 'wait'; event: NewAccountSpendEvent };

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
  // A repeat page can come from the recheck or a warning, which leave no page-level mark.
  if (event.page && at.getTime() - event.page.at.getTime() <= EVENT_QUIET_MS) return true;
  return (Object.keys(event.signals) as NewAccountSpendSignal[]).some(signal => {
    const mark = event.signals[signal];
    const pageSignal = SIGNAL_LEVEL[signal] === 'page';
    if (!mark || (pageOnly && !pageSignal)) return false;
    // A stale page mark carried solely for recovery does not hold the new event open.
    if (event.pageUnresolved && pageSignal && event.startedAt.getTime() - mark.at.getTime() >= EVENT_MAX_MS) {
      return false;
    }
    return mark.state === 'red' || at.getTime() - mark.at.getTime() <= EVENT_QUIET_MS;
  });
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

/** A recorded claim can also represent a delivered page whose final database write failed. */
const owesPageRecovery = (event: NewAccountSpendEvent): boolean =>
  !event.resolvedKey && (event.page !== undefined || event.pending.page !== undefined || event.pageUnresolved === true);

/** A warning rollover preserves the old page's recovery and any page signal it is still waiting on. */
function newEvent(stored: NewAccountSpendEvent | null, at: Date, level: SpendAlertLevel): NewAccountSpendEvent {
  const owesRecovery = stored !== null && owesPageRecovery(stored);
  const keepPageSignals = owesRecovery && level === 'warn';
  const signals = Object.fromEntries(
    (Object.keys(stored?.signals ?? {}) as NewAccountSpendSignal[]).flatMap(signal => {
      const mark = stored?.signals[signal];
      if (!mark) return [];
      const recent = at.getTime() - mark.at.getTime() < EVENT_MAX_MS;
      return recent || (keepPageSignals && SIGNAL_LEVEL[signal] === 'page' && mark.state === 'red')
        ? [[signal, mark]]
        : [];
    })
  );
  const pendingRecovery = level === 'warn' ? stored?.pending.resolved : undefined;
  return {
    startedAt: at,
    signals,
    pending: pendingRecovery ? { resolved: pendingRecovery } : {},
    ...(owesRecovery && { pageUnresolved: true }),
  };
}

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

  const marked = withMark(open ?? newEvent(stored, change.at, level), change, 'red');
  // A page needs a resolved line of its own, whatever was resolved before it. A warning never does.
  const event = level === 'page' ? { ...withoutPending(marked, 'resolved'), resolvedKey: undefined } : marked;
  return {
    kind: 'post',
    event: { ...event, pending: { ...event.pending, [level]: claimFor(change, now) } },
    warnedAt: level === 'page' && !event.page ? event.warn?.at : undefined,
  };
}

/**
 * Decides a repeat page. `grown` is asked about the event as stored now, so of two checks that saw
 * the same growth only one posts.
 */
export function applyRepeat(
  stored: NewAccountSpendEvent,
  claim: SpendPostClaim,
  grown: (event: NewAccountSpendEvent) => GrownSpender[],
  now: Date
): RepeatDecision {
  if (stored.page?.key === claim.key) return { kind: 'none', event: stored };
  if (isLive(stored.pending.page, now)) return { kind: 'wait', event: stored };
  const spenders = grown(stored);
  if (spenders.length === 0) return { kind: 'none', event: stored };
  const event = {
    ...withoutPending(stored, 'resolved'),
    resolvedKey: undefined,
  };
  return { kind: 'post', event: { ...event, pending: { ...event.pending, page: claim } }, grown: spenders };
}

/** Posts once when the last active signal clears and a page recovery is still owed. */
export function applyClear(stored: NewAccountSpendEvent, change: SpendSignalChange, now: Date): ClearDecision {
  // A delayed OK can clear a signal carried from a prior event, but cannot open a new mark for it.
  const lastChangedAt = stored.signals[change.signal]?.at ?? stored.startedAt;
  if (lastChangedAt > change.at) return { kind: 'none', event: stored };
  if (isLive(stored.pending.resolved, now)) return { kind: 'wait', event: stored };
  const event = withMark(stored, change, 'clear');
  const anyRed = Object.values(event.signals).some(mark => mark?.state === 'red');
  if (anyRed || !owesPageRecovery(event)) return { kind: 'none', event };
  if (isLive(stored.pending.page, now)) return { kind: 'wait', event: stored };
  // Delivery order can differ from state-change order.
  const recoveredAt = Object.values(event.signals).reduce(
    (latest, mark) => (mark && mark.at > latest ? mark.at : latest),
    change.at
  );
  return {
    kind: 'post',
    recoveredAt,
    event: { ...event, pending: { ...event.pending, resolved: claimFor(change, now) } },
  };
}

/**
 * Each account at the most any of the lists reported for it, with its latest report,
 * main spenders and big amounts first.
 */
function mergeReported(...lists: (readonly ReportedSpender[] | undefined)[]): ReportedSpender[] {
  const merged = new Map<string, ReportedSpender>();
  for (const spender of lists.flatMap(list => list ?? [])) {
    const { userId, main, usd, credits, last } = spender;
    const other = merged.get(userId);
    const latest = (other?.last?.at.getTime() ?? 0) > (last?.at.getTime() ?? 0) ? other?.last : last;
    merged.set(userId, {
      userId,
      main: main || (other?.main ?? false),
      usd: Math.max(usd, other?.usd ?? 0),
      credits: Math.max(credits, other?.credits ?? 0),
      ...(latest && { last: latest }),
    });
  }
  return [...merged.values()].sort((a, b) => Number(b.main) - Number(a.main) || b.usd - a.usd || b.credits - a.credits);
}

const reportOf = ({ unit, basis, line, spenders }: SpendBreakdown, at: Date): ReportedSpender[] =>
  spenders.map(({ userId, amount }) => ({
    userId,
    main: amount >= line * MAIN_SPENDER_SHARE,
    usd: 0,
    credits: 0,
    [unit]: amount,
    last: { basis, amount, at },
  }));

/** Every account the event reported, at either level. */
export const reportedSpenders = (event: NewAccountSpendEvent): ReportedSpender[] =>
  mergeReported(event.warn?.reported, event.page?.reported);

/**
 * Whether the event still describes spending that is going on: `red` are the signals whose alarm is
 * active now. EVENT_MAX_MS does not apply to a signal that never cleared.
 */
export const isUnderWay = (event: NewAccountSpendEvent, red: readonly NewAccountSpendSignal[], now: Date): boolean =>
  red.some(signal => event.signals[signal]?.state === 'red') || isOpen(event, 'warn', now);

/**
 * The reported accounts that reached REPEAT_PAGE_GROWTH times their last reported amount. An account
 * that was a minor part of its alert must also reach the line by itself, so cents do not page.
 * By default only accounts last reported in the breakdown's own basis are compared.
 */
export function grownSpenders(
  { basis, line, spenders }: SpendBreakdown,
  reported: readonly ReportedSpender[],
  before: EarlierAmount = ({ last }) => (last?.basis === basis ? last.amount : undefined)
): GrownSpender[] {
  const current = new Map(spenders.map(({ userId, amount }) => [userId, amount]));
  return reported
    .flatMap(spender => {
      const earlier = before(spender);
      const now = current.get(spender.userId) ?? 0;
      if (!earlier || now < earlier * REPEAT_PAGE_GROWTH || !(spender.main || now >= line)) return [];
      return [{ userId: spender.userId, before: earlier, now }];
    })
    .sort((a, b) => b.now - a.now);
}

/** The section that marks a page as a repeat. `describe` names one account with both amounts. */
export function repeatPageSection(grown: readonly GrownSpender[], describe: (spender: GrownSpender) => string): string {
  const rest = grown.length - REPEAT_LIST_LIMIT;
  return [
    '*Repeat page*',
    `Already reported, and now at ${REPEAT_PAGE_GROWTH} times the last reported amount or more:`,
    ...grown.slice(0, REPEAT_LIST_LIMIT).map(describe),
    ...(rest > 0 ? [`and ${rest} more`] : []),
  ].join('\n');
}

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
      /** Not empty for a repeat page, which is page level whatever the signal's own level. */
      grown: GrownSpender[];
    };

const clock = (at: Date) => `${at.toISOString().slice(11, 16)} UTC`;

const STATE_UNAVAILABLE_NOTE =
  '*Event check failed*\nCould not check whether this spending was already reported, so this alert may repeat one.';
const SEPARATE_NOTE =
  '*More spending*\nAn earlier spending alert is still open, but spending it did not report may reach this line on its own.';

/**
 * Whether this breach posts; a claimed post goes through deliverSpendPost. `breakdown` is
 * asked for only when the open event already covers the breach, and `earlier` for amounts last
 * reported in another basis. Throws SpendAlertInFlightError when it is too early to tell.
 */
export async function claimSpendAlert(
  change: SpendSignalChange,
  breakdown: () => Promise<SpendBreakdown>,
  connect?: () => Promise<unknown>,
  earlier?: (reported: readonly ReportedSpender[]) => Promise<EarlierAmount>
): Promise<SpendAlertClaim> {
  const { signal, key } = change;
  try {
    let decision = await updateEvent(stored => applyBreach(stored, change, new Date()), connect);
    let notes = decision.kind === 'post' && decision.warnedAt ? [sameEventNote(decision.warnedAt)] : [];
    if (decision.kind === 'covered') {
      const { event } = decision;
      const spending = await breakdown();
      const before = await earlier?.(reportedSpenders(event));
      const grown = (current: NewAccountSpendEvent) => grownSpenders(spending, reportedSpenders(current), before);
      if (grown(event).length > 0) {
        const claim = await claimRepeatPage(claimFor(change, new Date()), grown);
        if (claim === 'wait') throw new SpendAlertInFlightError(key);
        if (claim.length > 0) return { post: true, notes: [], grown: claim };
        // Another check posted this growth during the lookup, so compare with what it reported.
        decision = await updateEvent(stored => applyBreach(stored, change, new Date()));
      }
      if (
        decision.kind === 'covered' &&
        unreportedReachesLine(spending, decision.reported, decision.cover, change.at)
      ) {
        decision = await updateEvent(stored => applyBreach(stored, change, new Date(), true));
        notes = [SEPARATE_NOTE];
      }
    }
    if (decision.kind === 'wait') throw new SpendAlertInFlightError(key);
    if (decision.kind === 'post') return { post: true, notes, grown: [] };
    Logger.info(`[newAccountSpendEvent] ${signal} breach is already reported: ${key}`);
    return { post: false };
  } catch (error) {
    if (error instanceof SpendAlertInFlightError) throw error;
    Logger.error(`[newAccountSpendEvent] event state unavailable for ${key}; alerting: ${reason(error)}`);
    return { post: true, notes: [STATE_UNAVAILABLE_NOTE], grown: [] };
  }
}

/** Reads the event for the recheck. Throws when it cannot. */
export async function loadSpendEvent(connect: () => Promise<unknown>): Promise<NewAccountSpendEvent | null> {
  return withinTriageBudget(Date.now() + CONNECT_BUDGET_MS, async () => {
    await connect();
    return (await newAccountSpendEventRepository.load())?.event ?? null;
  });
}

/** Claims a repeat page for the accounts `grown` finds; none means there is nothing to post. Throws when the state cannot be read or saved. */
async function claimRepeatPage(
  claim: SpendPostClaim,
  grown: (event: NewAccountSpendEvent) => GrownSpender[]
): Promise<GrownSpender[] | 'wait'> {
  const decision = await updateEvent<RepeatDecision | { kind: 'none'; event: null }>(stored =>
    stored ? applyRepeat(stored, claim, grown, new Date()) : { kind: 'none', event: null }
  );
  if (decision.kind === 'wait') return 'wait';
  return decision.kind === 'post' ? decision.grown : [];
}

/** The recheck's claim. A page being posted right now is left to the next run. */
export async function claimRecheckPage(
  key: string,
  at: Date,
  grown: (event: NewAccountSpendEvent) => GrownSpender[]
): Promise<GrownSpender[]> {
  const claim = { key, at, leaseUntil: new Date(Date.now() + RELAY_LEASE_MS) };
  const claimed = await claimRepeatPage(claim, grown);
  return claimed === 'wait' ? [] : claimed;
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
    if (kind === 'resolved') return { ...event, resolvedKey: key, pageUnresolved: undefined };
    const reported = mergeReported(event[kind]?.reported, breakdown && reportOf(breakdown, at)).slice(
      0,
      MAX_REPORTED_ACCOUNTS
    );
    // A repeat page past the cap opens the next event, so the other signals do not post it again.
    const startedAt = isOpen(event, 'warn', at) ? event.startedAt : at;
    return {
      ...event,
      startedAt,
      [kind]: { key, at, reported, unseenUsd: breakdown?.unit === 'usd' ? breakdown.unseen : 0 },
    };
  });
}

/** The time to report when a relayed OK claims the recovery. */
export async function claimSpendResolved(
  change: SpendSignalChange,
  connect?: () => Promise<unknown>
): Promise<Date | undefined> {
  return claimResolved(change, () => true, SIGNAL_LEVEL[change.signal] === 'page', connect);
}

/** The credit check reports every quiet hour, so it only counts as a change when credits were red. */
export async function claimCreditResolved(change: SpendSignalChange): Promise<Date | undefined> {
  return claimResolved(
    change,
    ({ signals: { credits } }) =>
      // The second case is a retry of the run that cleared it.
      credits !== undefined && (credits.state === 'red' || credits.at.getTime() === change.at.getTime()),
    false
  );
}

/** An OK from a page alarm can still report recovery if there is no stored event. */
async function claimResolved(
  change: SpendSignalChange,
  isChange: (event: NewAccountSpendEvent) => boolean,
  postWithoutEvent: boolean,
  connect?: () => Promise<unknown>
): Promise<Date | undefined> {
  try {
    const decision = await updateEvent<{ event: null; kind: 'unknown' } | ClearDecision>(stored => {
      if (!stored) return { event: null, kind: 'unknown' };
      return isChange(stored) ? applyClear(stored, change, new Date()) : { event: stored, kind: 'none' };
    }, connect);
    if (decision.kind === 'wait') throw new SpendAlertInFlightError(change.key);
    if (decision.kind === 'unknown') return postWithoutEvent ? change.at : undefined;
    return decision.kind === 'post' ? decision.recoveredAt : undefined;
  } catch (error) {
    if (error instanceof SpendAlertInFlightError) throw error;
    Logger.warn(`[newAccountSpendEvent] event state unavailable for ${change.key}: ${reason(error)}`);
    throw error;
  }
}
