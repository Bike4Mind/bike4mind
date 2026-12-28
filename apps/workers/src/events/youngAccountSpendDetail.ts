/**
 * Names the accounts behind a young-account spend alarm. The alarm's metric is a filter over the
 * `llm-usage-settled` lines in every log group that settles completions (infra/llmSpendLogGroups.ts),
 * so a Logs Insights query over the same groups and window splits the very number the alarm measured by
 * account and model. Slack gets account ids, spend, age, model mix and an admin link; never an
 * email or a name. Every failure degrades to a one-line note so the alarm itself still posts.
 */
import { Logger } from '@bike4mind/observability';

import type { ResultField } from '@aws-sdk/client-cloudwatch-logs';

import { rowToObject, runLogsInsightsQuery, type LogsClient } from '../utils/logsInsights';

import { escapeMrkdwn, parseReason, parseStateChangeTime } from './alarmSlackMessage';
import type { CloudWatchAlarmPayload } from './cloudwatchAlarmTypes';

/** Set by infra/dlqAlarms.ts on the relay; comma-separated, the groups infra/llmSpend.ts filters. */
export const LLM_SPEND_LOG_GROUPS_ENV = 'LLM_SPEND_LOG_GROUPS';

export const TOP_ACCOUNT_LIMIT = 5;
const MODELS_PER_ACCOUNT = 3;
/** (account, model) pairs fetched; the top accounts are cut client-side after summing per account. */
const RESULT_ROW_LIMIT = 500;
/** Well inside the relay's 60-second timeout; a typical hour of lines answers in a few seconds. */
const QUERY_DEADLINE_MS = 25_000;
/**
 * The metric filter can count a line that Logs Insights does not return yet, so a call settled seconds
 * before the state change may be missing from the first read. One re-read after this pause catches up.
 */
const CATCH_UP_DELAY_MS = 10_000;
/** The re-read only starts when it can finish inside this, leaving the relay's 60-second timeout room for StopQuery cleanup, the mention read and the Slack post. */
const SECTION_BUDGET_MS = 40_000;
/** Half a cent: the query sums the same lines the metric does, so only rounding may separate them. */
const COVERAGE_TOLERANCE_USD = 0.005;
/** Slack caps a section's text at 3000 characters. */
const SECTION_TEXT_MAX = 2_900;

export const SECTION_TITLE = '*Top accounts in the window*';

/**
 * Match the metric's spend eligibility and require an account id for attribution.
 * Use `spend` as the sum alias because `sum(usd) as usd` shadows the original field.
 */
export const YOUNG_ACCOUNT_SPEND_QUERY = [
  'fields usd, userId, model, accountCreatedAt',
  'filter message = "llm-usage-settled" and isYoungAccount = 1 and not ispresent(spendCapLifted) and usd >= 0 and ispresent(userId)',
  'stats sum(usd) as spend, count(*) as calls, latest(accountCreatedAt) as createdAt by userId, model',
  'sort spend desc',
  `limit ${RESULT_ROW_LIMIT}`,
].join('\n| ');

export interface YoungAccountSpender {
  userId: string;
  usd: number;
  calls: number;
  accountCreatedAt?: Date;
  /** Highest spend first. */
  models: { model: string; usd: number }[];
}

export interface YoungAccountSpend {
  spenders: YoungAccountSpender[];
  /** The query hit RESULT_ROW_LIMIT, so smaller (account, model) pairs are missing from the sums. */
  truncated: boolean;
}

export interface SpendWindow {
  start: Date;
  end: Date;
}

export type { LogsClient };

export interface FetchOptions {
  logGroups: string[];
  client?: LogsClient;
  deadlineMs?: number;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

/**
 * The span the alarm evaluated: from the oldest breaching datapoint to the end of the newest
 * one, else the trigger's evaluation span ending at the state change.
 */
export function alarmWindow(alarm: CloudWatchAlarmPayload): SpendWindow | undefined {
  const parsed = parseReason(alarm);
  if (parsed.kind === 'threshold' && parsed.period) {
    return { start: new Date(parsed.earliestStart), end: new Date(parsed.latestStart + parsed.period * 1000) };
  }
  const end = parseStateChangeTime(alarm.StateChangeTime);
  const span = (alarm.Trigger?.Period ?? 0) * (alarm.Trigger?.EvaluationPeriods ?? 1);
  if (!end || span <= 0) return undefined;
  return { start: new Date(end.getTime() - span * 1000), end };
}

/**
 * The USD the alarm measured, when its window is one datapoint; a multi-datapoint window spans
 * overlapping periods, so no single value equals the window's total.
 */
export function measuredWindowUsd(alarm: CloudWatchAlarmPayload): number | undefined {
  const parsed = parseReason(alarm);
  if (parsed.kind !== 'threshold' || parsed.earliestStart !== parsed.latestStart) return undefined;
  const value = Number(parsed.value);
  return Number.isFinite(value) && value > 0 ? value : undefined;
}

const totalUsd = (spenders: YoungAccountSpender[]) => spenders.reduce((sum, spender) => sum + spender.usd, 0);

const fallsShort = (spenders: YoungAccountSpender[], measuredUsd: number | undefined) =>
  measuredUsd !== undefined && totalUsd(spenders) < measuredUsd - COVERAGE_TOLERANCE_USD;

/** Sums the per-(account, model) rows into accounts, highest spend first. */
export function aggregateSpenders(rows: ResultField[][]): YoungAccountSpender[] {
  const byUser = new Map<string, YoungAccountSpender>();
  for (const raw of rows) {
    const row = rowToObject(raw);
    const userId = row.userId?.trim();
    if (!userId) continue;
    const usd = Number(row.spend);
    const calls = Number(row.calls);
    const spender = byUser.get(userId) ?? { userId, usd: 0, calls: 0, models: [] };
    spender.usd += Number.isFinite(usd) ? usd : 0;
    spender.calls += Number.isFinite(calls) ? calls : 0;
    if (row.model) spender.models.push({ model: row.model, usd: Number.isFinite(usd) ? usd : 0 });
    if (!spender.accountCreatedAt && row.createdAt) {
      const created = new Date(row.createdAt);
      if (!Number.isNaN(created.getTime())) spender.accountCreatedAt = created;
    }
    byUser.set(userId, spender);
  }
  const spenders = [...byUser.values()];
  for (const spender of spenders) spender.models.sort((a, b) => b.usd - a.usd);
  return spenders.sort((a, b) => b.usd - a.usd || a.userId.localeCompare(b.userId));
}

/** Runs the query for the window and sums its rows per account. */
export async function fetchYoungAccountSpenders(
  window: SpendWindow,
  options: FetchOptions
): Promise<YoungAccountSpend> {
  const { logGroups, ...queryOptions } = options;
  const rows = await runLogsInsightsQuery(
    { logGroups, window, queryString: YOUNG_ACCOUNT_SPEND_QUERY, limit: RESULT_ROW_LIMIT },
    { deadlineMs: QUERY_DEADLINE_MS, ...queryOptions }
  );
  return { spenders: aggregateSpenders(rows), truncated: rows.length >= RESULT_ROW_LIMIT };
}

export const formatUsd = (usd: number) => (usd >= 0.01 || usd === 0 ? usd.toFixed(2) : usd.toFixed(4));

/** "12 min old", "3 h old", "2 d old" at the end of the window; the alarm's own clock, not now. */
export function formatAccountAge(createdAt: Date | undefined, at: Date): string {
  if (!createdAt) return 'age unknown';
  const minutes = Math.max(0, Math.round((at.getTime() - createdAt.getTime()) / 60_000));
  if (minutes < 60) return `${minutes} min old`;
  const hours = Math.round(minutes / 60);
  if (hours < 48) return `${hours} h old`;
  return `${Math.round(hours / 24)} d old`;
}

/** Same path as the young-account spend post in LiveOps (apps/workers/src/cron/youngAccountSpendAlert.ts). */
export const adminUserUrl = (appUrl: string, userId: string) =>
  `${appUrl.replace(/\/+$/, '')}/admin/users/${encodeURIComponent(userId)}`;

function describeModels(models: YoungAccountSpender['models']): string {
  if (models.length === 0) return 'no model recorded';
  const shown = models.slice(0, MODELS_PER_ACCOUNT).map(m => `${escapeMrkdwn(m.model)} ${formatUsd(m.usd)}`);
  const more = models.length - shown.length;
  return `${shown.join(', ')}${more > 0 ? ` (+${more} more)` : ''}`;
}

export function formatSpenderLine(
  spender: YoungAccountSpender,
  rank: number,
  windowEnd: Date,
  appUrl: string | undefined
): string {
  const link = appUrl ? `  <${adminUserUrl(appUrl, spender.userId)}|admin>` : '';
  return (
    `${rank}. \`${escapeMrkdwn(spender.userId)}\` ${formatUsd(spender.usd)} USD in ${spender.calls} ` +
    `${spender.calls === 1 ? 'call' : 'calls'}, ${formatAccountAge(spender.accountCreatedAt, windowEnd)}: ` +
    `${describeModels(spender.models)}${link}`
  );
}

/** One mrkdwn section listing the top accounts; capped by count and by Slack's section size. */
export function formatYoungAccountSpenders(
  spenders: YoungAccountSpender[],
  options: { windowEnd: Date; appUrl?: string; limit?: number; truncated?: boolean; measuredUsd?: number }
): string {
  const coverage =
    !options.truncated && fallsShort(spenders, options.measuredUsd)
      ? `Named lines add up to ${formatUsd(totalUsd(spenders))} of the ${formatUsd(options.measuredUsd as number)} USD measured; ` +
        'the remaining spend is not represented in this lookup, so a top account may be missing or understated.'
      : undefined;
  if (spenders.length === 0) {
    return [SECTION_TITLE, 'No account is named on the spend lines for this window.', coverage]
      .filter(Boolean)
      .join('\n');
  }
  const limit = options.limit ?? TOP_ACCOUNT_LIMIT;
  const lines = spenders.slice(0, limit).map((s, i) => formatSpenderLine(s, i + 1, options.windowEnd, options.appUrl));
  const assemble = () => {
    const rest = spenders.length - lines.length;
    const noun = rest === 1 ? 'account' : 'accounts';
    // Past the row limit the tail is unseen, so the count is a floor and the sums may run short.
    const footer = options.truncated
      ? `and ${rest > 0 ? `at least ${rest} more ${noun}` : 'possibly more accounts'} (query capped at ${RESULT_ROW_LIMIT} rows)`
      : rest > 0
        ? `and ${rest} more ${noun}`
        : undefined;
    return [SECTION_TITLE, ...lines, footer, coverage].filter(Boolean).join('\n');
  };
  let text = assemble();
  while (text.length > SECTION_TEXT_MAX && lines.length > 1) {
    lines.pop();
    text = assemble();
  }
  return text;
}

const fallback = (reason: string) => `${SECTION_TITLE}\n${escapeMrkdwn(reason)}`;

export type SpenderLookup =
  | { status: 'ok'; window: SpendWindow; spend: YoungAccountSpend; measuredUsd?: number }
  | { status: 'failed'; note: string };

export interface SpenderLookupOptions {
  logGroups?: string[];
  fetch?: typeof fetchYoungAccountSpenders;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

const spendLogGroups = (configured?: string[]) =>
  (configured ?? (process.env[LLM_SPEND_LOG_GROUPS_ENV] ?? '').split(',')).map(name => name.trim()).filter(Boolean);

/** The accounts behind an alarm's window, or a note saying why they could not be listed. Never throws. */
export async function lookupAlarmSpenders(
  alarm: CloudWatchAlarmPayload,
  options: SpenderLookupOptions = {}
): Promise<SpenderLookup> {
  const now = options.now ?? Date.now;
  const started = now();
  const logGroups = spendLogGroups(options.logGroups);
  if (logGroups.length === 0) {
    return { status: 'failed', note: 'Not available: the alarm relay has no spend log group configured.' };
  }
  const window = alarmWindow(alarm);
  if (!window) return { status: 'failed', note: 'Not available: the alarm did not say which window breached.' };
  const fetchSpenders = options.fetch ?? fetchYoungAccountSpenders;
  const measuredUsd = measuredWindowUsd(alarm);
  try {
    let spend = await fetchSpenders(window, { logGroups });
    const canReread = now() - started + CATCH_UP_DELAY_MS + QUERY_DEADLINE_MS <= SECTION_BUDGET_MS;
    if (!spend.truncated && fallsShort(spend.spenders, measuredUsd) && canReread) {
      await (options.sleep ?? (ms => new Promise(resolve => setTimeout(resolve, ms))))(CATCH_UP_DELAY_MS);
      // A failed re-read keeps the first answer: partial accounts beat none.
      try {
        spend = await fetchSpenders(window, { logGroups });
      } catch {
        Logger.warn('[youngAccountSpendDetail] catch-up lookup failed; retaining the first result');
      }
    }
    return { status: 'ok', window, spend, measuredUsd };
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    Logger.warn(`[youngAccountSpendDetail] could not list accounts for ${alarm.AlarmName}: ${reason}`);
    return {
      status: 'failed',
      note: `Could not be loaded (${reason}). Query the LLM spend log groups for the window instead.`,
    };
  }
}

export function spenderLookupSection(lookup: SpenderLookup, appUrl?: string): string {
  if (lookup.status === 'failed') return fallback(lookup.note);
  return formatYoungAccountSpenders(lookup.spend.spenders, {
    windowEnd: lookup.window.end,
    appUrl,
    truncated: lookup.spend.truncated,
    measuredUsd: lookup.measuredUsd,
  });
}

/** The section for an alarm, or a note: a failed lookup must not stop the alarm from posting. */
export async function youngAccountSpendSection(
  alarm: CloudWatchAlarmPayload,
  { appUrl, ...options }: SpenderLookupOptions & { appUrl?: string } = {}
): Promise<string> {
  return spenderLookupSection(await lookupAlarmSpenders(alarm, options), appUrl);
}

/**
 * Whether accounts outside `known` reach the alarm's own line. Spending no line names counts as
 * theirs, and a lookup that cannot answer counts as yes, so uncertainty alerts.
 */
export function otherAccountsReachLine(
  lookup: SpenderLookup,
  known: ReadonlySet<string>,
  alarm: CloudWatchAlarmPayload
): boolean {
  if (lookup.status === 'failed' || lookup.spend.truncated || lookup.measuredUsd === undefined) return true;
  const parsed = parseReason(alarm);
  const line = parsed.kind === 'threshold' ? Number(parsed.threshold) : NaN;
  if (!(line > 0)) return true;
  const { spenders } = lookup.spend;
  const unnamed = Math.max(0, lookup.measuredUsd - totalUsd(spenders));
  return totalUsd(spenders.filter(({ userId }) => !known.has(userId))) + unnamed >= line;
}

/**
 * Every account that spent in the hour before the alarm's window ended. A 5-minute alarm names only
 * its own window, but an hourly signal for the same event measures this hour. Empty when it fails.
 */
export async function trailingHourAccounts(alarm: CloudWatchAlarmPayload): Promise<string[]> {
  const window = alarmWindow(alarm);
  const logGroups = spendLogGroups();
  if (!window || logGroups.length === 0) return [];
  try {
    const start = new Date(window.end.getTime() - 60 * 60_000);
    const { spenders } = await fetchYoungAccountSpenders({ start, end: window.end }, { logGroups });
    return spenders.map(({ userId }) => userId);
  } catch {
    Logger.warn('[youngAccountSpendDetail] trailing-hour lookup failed; keeping the accounts of the window');
    return [];
  }
}
