import type { ProductMarketingAngle } from '@bike4mind/common';

const HOUR_MS = 3_600_000;
const MINUTE_MS = 60_000;
const DAY_MS = 86_400_000;

/** At most one automatic run per product per interval (a user click bypasses it, not the daily cap). */
export const RUN_INTERVAL_MS = 4 * HOUR_MS;
export const MAX_DID_YOU_KNOW_PER_DAY = 1;
/** Redos per draft, so a chain holds at most MAX_REDOS + 1 Productions. */
export const MAX_REDOS = 3;
export const RUN_WALL_CLOCK_MS = 45 * MINUTE_MS;
export const BACKOFF_BASE_MS = RUN_INTERVAL_MS;
export const BACKOFF_MAX_MS = 24 * HOUR_MS;
export const RUN_FOLDER_RETENTION_MS = 14 * DAY_MS;

// Per-run tool caps.
/** A boot that failed may be retried once; each attempt runs the approved install, start and seed. */
export const MAX_BOOTS_PER_RUN = 2;
export const MAX_CAPTURES_PER_RUN = 48;
export const MAX_VOICE_CALLS_PER_RUN = 4;
export const MAX_TTS_CHARS = 1_500;
/** Renders that passed their check and started; a failed check never spends one. */
export const MAX_RENDERS_PER_RUN = 6;
/** `hyperframes check` runs, from marketing_check and from each render's own check; bounds a fix loop. */
export const MAX_CHECKS_PER_RUN = 15;
export const MAX_UPLOADS_PER_DRAFT = 40;
/** Music beds marketing_music may generate per run; reusing a kept or owned bed is free and uncounted. */
export const MAX_MUSIC_CALLS_PER_RUN = 1;

export type LedgerDraft = {
  productionId: string;
  angle: ProductMarketingAngle;
  savedAt: string;
  /** 0 for an original draft, n for its n-th redo. */
  chainDepth: number;
  feature?: string;
  commitSha?: string;
};

/**
 * Per-product cap bookkeeping. `drafts` is appended by saveDraft as each draft lands; the other
 * fields have one writer, the runner teardown, through MarketingStore.recordRun.
 */
export type ProductLedger = {
  drafts: LedgerDraft[];
  lastAutomaticRunAt?: string;
  consecutiveFailures: number;
  backoffUntil?: string;
  cursorSha?: string;
};

export type CapDecision<Reason extends string> = { ok: true } | { ok: false; reason: Reason };

/** YYYY-MM-DD of `iso` in `timeZone`, or in the machine's own zone when omitted. */
export function localDayKey(iso: string, timeZone?: string): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(new Date(iso));
  const part = (type: Intl.DateTimeFormatPartTypes): string => parts.find(entry => entry.type === type)?.value ?? '';
  return `${part('year')}-${part('month')}-${part('day')}`;
}

/** Today's original drafts: a redo (chainDepth > 0) belongs to its original's chain, which counts once. */
function draftsOnDayOf(ledger: ProductLedger, now: Date): LedgerDraft[] {
  const today = localDayKey(now.toISOString());
  return ledger.drafts.filter(draft => draft.chainDepth === 0 && localDayKey(draft.savedAt) === today);
}

export function draftsToday(ledger: ProductLedger, now: Date): number {
  return draftsOnDayOf(ledger, now).length;
}

export function didYouKnowToday(ledger: ProductLedger, now: Date): number {
  return draftsOnDayOf(ledger, now).filter(draft => draft.angle === 'did_you_know').length;
}

function atDailyCap(ledger: ProductLedger, now: Date, maxDraftsPerDay: number): boolean {
  return draftsToday(ledger, now) >= maxDraftsPerDay;
}

// A stored timestamp that does not parse reads as "now", so a damaged ledger holds runs back rather than releasing them.
function timeOf(iso: string, now: Date): number {
  const time = Date.parse(iso);
  return Number.isNaN(time) ? now.getTime() : time;
}

export function automaticRunAllowed(
  ledger: ProductLedger,
  now: Date,
  maxDraftsPerDay: number
): CapDecision<'interval' | 'backoff' | 'daily-cap'> {
  if (atDailyCap(ledger, now, maxDraftsPerDay)) return { ok: false, reason: 'daily-cap' };
  if (ledger.backoffUntil && now.getTime() < timeOf(ledger.backoffUntil, now)) return { ok: false, reason: 'backoff' };
  if (ledger.lastAutomaticRunAt && now.getTime() < timeOf(ledger.lastAutomaticRunAt, now) + RUN_INTERVAL_MS) {
    return { ok: false, reason: 'interval' };
  }
  return { ok: true };
}

/** A user click bypasses the interval and the backoff, never the daily cap. A redo is not checked here: only redoAllowed limits it. */
export function manualRunAllowed(ledger: ProductLedger, now: Date, maxDraftsPerDay: number): CapDecision<'daily-cap'> {
  return atDailyCap(ledger, now, maxDraftsPerDay) ? { ok: false, reason: 'daily-cap' } : { ok: true };
}

/** A new original draft's caps; a redo skips these and is limited by redoAllowed alone. */
export function draftAllowed(
  ledger: ProductLedger,
  now: Date,
  angle: ProductMarketingAngle,
  maxDraftsPerDay: number
): CapDecision<'daily-cap' | 'did-you-know-cap'> {
  if (atDailyCap(ledger, now, maxDraftsPerDay)) return { ok: false, reason: 'daily-cap' };
  if (angle === 'did_you_know' && didYouKnowToday(ledger, now) >= MAX_DID_YOU_KNOW_PER_DAY) {
    return { ok: false, reason: 'did-you-know-cap' };
  }
  return { ok: true };
}

/** `chainDepth` is the depth of the draft being redone; an original has depth 0. */
export function redoAllowed(chainDepth: number): boolean {
  return Number.isInteger(chainDepth) && chainDepth >= 0 && chainDepth < MAX_REDOS;
}

/** When the next automatic run may start after `consecutiveFailures` failures in a row (counting the latest). */
export function nextBackoff(consecutiveFailures: number, now: Date): Date {
  // A count that is not a finite number backs off the longest, never the shortest.
  const exponent = Number.isFinite(consecutiveFailures) ? Math.max(0, Math.floor(consecutiveFailures) - 1) : 32;
  const delay = Math.min(BACKOFF_BASE_MS * 2 ** exponent, BACKOFF_MAX_MS);
  return new Date(now.getTime() + delay);
}
