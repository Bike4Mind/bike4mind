/**
 * Pages again for an account an open spending event already reported, while an alarm stays red.
 * CloudWatch notifies only when an alarm changes state, so growth behind a red alarm sends nothing.
 *
 * Every comparison is between two one-hour USD totals of the same account. An alert that measured
 * something else (5 minutes, or credits) is matched with the hour that ended when it was raised.
 * Any failure is thrown, not posted: the relay's dead-letter queue has an alarm of its own.
 */
import { randomUUID } from 'crypto';

import { CloudWatchClient, DescribeAlarmsCommand } from '@aws-sdk/client-cloudwatch';
import type { NewAccountSpendSignal, ReportedSpender } from '@bike4mind/database';
import { Logger } from '@bike4mind/observability';
import { Resource } from 'sst';

import type { CloudWatchAlarmPayload } from './cloudwatchAlarmTypes';
import { connectSpendDb, SIGNAL_BY_SUFFIX, usdRepeatSection, type PostSpendAlarm } from './newAccountSpendAlert';
import {
  claimRecheckPage,
  deliverSpendPost,
  grownSpenders,
  isUnderWay,
  loadSpendEvent,
  REPEAT_PAGE_GROWTH,
  reportedSpenders,
  type EarlierAmount,
  type SpendBreakdown,
} from './newAccountSpendEvent';
import { fetchYoungAccountSpenders, formatYoungAccountSpenders, spendLogGroups } from './youngAccountSpendDetail';

/** The schedule's input; must match the EventTarget input in infra/dlqAlarms.ts. */
export const NEW_ACCOUNT_SPEND_RECHECK = 'new-account-spend';
export type NewAccountSpendRecheckEvent = { recheck: typeof NEW_ACCOUNT_SPEND_RECHECK };

const HOUR_SECONDS = 3600;
const REQUEST_TIMEOUT_MS = 5_000;

export const isNewAccountSpendRecheck = (event: object): event is NewAccountSpendRecheckEvent =>
  'recheck' in event && event.recheck === NEW_ACCOUNT_SPEND_RECHECK;

let defaultClient: CloudWatchClient | undefined;

/** The spend signals whose alarm is active, and the live hourly page alarm (its line can be overridden). */
async function readSpendAlarms() {
  const client = (defaultClient ??= new CloudWatchClient({ maxAttempts: 2 }));
  const prefix = `${Resource.App.name}-${Resource.App.stage}-`;
  const { MetricAlarms = [] } = await client.send(
    new DescribeAlarmsCommand({ AlarmNames: [...SIGNAL_BY_SUFFIX.keys()].map(suffix => `${prefix}${suffix}`) }),
    { abortSignal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) }
  );
  const alarms = MetricAlarms.flatMap(alarm => {
    const signal = SIGNAL_BY_SUFFIX.get(alarm.AlarmName?.slice(prefix.length) ?? '');
    return signal ? [{ signal, alarm }] : [];
  });
  const red: NewAccountSpendSignal[] = alarms
    .filter(({ alarm }) => alarm.StateValue === 'ALARM')
    .map(({ signal }) => signal);
  return { red, hourlyPage: alarms.find(({ signal }) => signal === 'hourlyPage')?.alarm };
}

const hourEnding = (end: Date) =>
  fetchYoungAccountSpenders(
    { start: new Date(end.getTime() - HOUR_SECONDS * 1000), end },
    { logGroups: spendLogGroups() }
  );

/** Reads the last-reported hour of each account, looking up the hours no alert recorded. */
async function reportedHours(reported: readonly ReportedSpender[]): Promise<EarlierAmount> {
  const ends = new Set(reported.flatMap(({ last }) => (last && last.basis !== 'usd-hour' ? [last.at.getTime()] : [])));
  const hours = new Map(
    await Promise.all(
      [...ends].map(async end => {
        const { spenders } = await hourEnding(new Date(end));
        return [end, new Map(spenders.map(({ userId, usd }) => [userId, usd]))] as const;
      })
    )
  );
  return ({ userId, last }) =>
    last?.basis === 'usd-hour' ? last.amount : last && hours.get(last.at.getTime())?.get(userId);
}

export async function recheckSpendGrowth(now: Date, appUrl: string | undefined, post: PostSpendAlarm): Promise<void> {
  const { red, hourlyPage } = await readSpendAlarms();
  if (red.length === 0) return;
  const event = await loadSpendEvent(connectSpendDb);
  if (!event || !isUnderWay(event, red, now)) return;
  const reported = reportedSpenders(event);
  if (reported.length === 0) return;

  const [current, before] = await Promise.all([hourEnding(now), reportedHours(reported)]);
  const spending: SpendBreakdown = {
    unit: 'usd',
    basis: 'usd-hour',
    line: hourlyPage?.Threshold ?? Infinity,
    spenders: current.spenders.map(({ userId, usd }) => ({ userId, amount: usd })),
    unseen: 0,
  };
  const key = `recheck:${randomUUID()}`;
  const grown = await claimRecheckPage(key, now, stored => grownSpenders(spending, reportedSpenders(stored), before));
  if (grown.length === 0) return;

  Logger.info('[newAccountSpendRecheck] paging again for reported accounts', { accounts: grown.length });
  const noun = grown.length === 1 ? 'account' : 'accounts';
  const alarm: CloudWatchAlarmPayload = {
    AlarmName: `${Resource.App.name}-${Resource.App.stage}-young-account-spend-rate`,
    AlarmArn: hourlyPage?.AlarmArn,
    NewStateValue: 'ALARM',
    OldStateValue: 'ALARM',
    NewStateReason: `Repeat page: ${grown.length} ${noun} from an earlier spending alert reached ${REPEAT_PAGE_GROWTH} times the amount last reported.`,
    StateChangeTime: now.toISOString(),
    Trigger: { Threshold: hourlyPage?.Threshold, Period: HOUR_SECONDS },
  };
  const topAccounts = formatYoungAccountSpenders(current.spenders, {
    windowEnd: now,
    appUrl,
    truncated: current.truncated,
  });
  await deliverSpendPost(key, () => post(alarm, [usdRepeatSection(grown, 'one hour', appUrl), topAccounts]), spending);
}
