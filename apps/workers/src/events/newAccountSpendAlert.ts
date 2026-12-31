/**
 * Relays the three new-account spend alarms (infra/llmSpend.ts) as one alert per spending event;
 * newAccountSpendEvent.ts holds the rules. The fourth signal, the credit ledger check, lives in
 * apps/workers/src/cron/youngAccountSpendAlert.ts and shares the same event. CloudWatch notifies only
 * when an alarm changes state; newAccountSpendRecheck.ts covers the time an alarm stays red.
 */
import type { NewAccountSpendSignal } from '@bike4mind/database';

import { alarmSuffix, escapeMrkdwn, parseStateChangeTime, type FormatOptions } from './alarmSlackMessage';
import type { CloudWatchAlarmPayload } from './cloudwatchAlarmTypes';
import {
  claimSpendAlert,
  claimSpendResolved,
  deliverSpendPost,
  repeatPageSection,
  type GrownSpender,
  type SpendSignalChange,
} from './newAccountSpendEvent';
import { connectRelayDb } from './relayDb';
import {
  adminUserUrl,
  alarmSpendBreakdown,
  formatUsd,
  lookupAlarmSpenders,
  spenderLookupSection,
} from './youngAccountSpendDetail';

const DB_TIMEOUT_MS = 3_000;

const HOURLY_PAGE_SUFFIX = 'young-account-spend-rate';

/** Alarm name suffixes set in infra/llmSpend.ts. */
export const SIGNAL_BY_SUFFIX: ReadonlyMap<string, NewAccountSpendSignal> = new Map([
  ['llm-spend-young-accounts', 'burst'],
  [HOURLY_PAGE_SUFFIX, 'hourlyPage'],
  ['young-account-spend-rate-warn', 'hourlyWarn'],
]);

/** The signal change an alarm payload carries, or undefined for any other alarm. */
export function spendSignalChange(alarm: CloudWatchAlarmPayload, stage: string): SpendSignalChange | undefined {
  const signal = SIGNAL_BY_SUFFIX.get(alarmSuffix(alarm.AlarmName ?? '', stage));
  if (!signal) return undefined;
  return {
    signal,
    at: parseStateChangeTime(alarm.StateChangeTime) ?? new Date(),
    key: `${signal}:${alarm.NewStateValue}:${alarm.StateChangeTime}`,
  };
}

export const connectSpendDb = () => connectRelayDb(DB_TIMEOUT_MS);

export type PostSpendAlarm = (
  alarm: CloudWatchAlarmPayload,
  details: string[],
  options?: Pick<FormatOptions, 'spendEventRecoveredAt'>
) => Promise<void>;

/** The hourly page name, so repeat pages discovered by a warning post at page level. */
export const asHourlyPage = (alarm: CloudWatchAlarmPayload): CloudWatchAlarmPayload => ({
  ...alarm,
  AlarmName: alarm.AlarmName.replace(/young-account-spend-rate-warn$/, HOURLY_PAGE_SUFFIX),
});

/** Names the accounts of a repeat page the way the top-accounts list does, with both amounts. */
export const usdRepeatSection = (grown: readonly GrownSpender[], span: string, appUrl: string | undefined): string =>
  repeatPageSection(grown, ({ userId, before, now }) => {
    const link = appUrl ? `  <${adminUserUrl(appUrl, userId)}|admin>` : '';
    return `\`${escapeMrkdwn(userId)}\` ${formatUsd(before)} USD then, ${formatUsd(now)} USD now, each over ${span}${link}`;
  });

/** Calls `post` with the alarm's extra sections when the event has not covered it yet. */
export async function relaySpendAlarm(
  alarm: CloudWatchAlarmPayload,
  change: SpendSignalChange,
  appUrl: string | undefined,
  post: PostSpendAlarm
): Promise<void> {
  if (alarm.NewStateValue !== 'ALARM') {
    const recoveredAt = await claimSpendResolved(change, connectSpendDb);
    if (recoveredAt) {
      await deliverSpendPost(change.key, () => post(alarm, [], { spendEventRecoveredAt: recoveredAt }));
    }
    return;
  }

  // Started before the claim so the event check adds nothing to the time a page takes.
  const lookup = lookupAlarmSpenders(alarm);
  const breakdown = async () => alarmSpendBreakdown(await lookup, alarm);
  const claim = await claimSpendAlert(change, breakdown, connectSpendDb);
  if (!claim.post) return;

  const found = await lookup;
  const spending = await breakdown();
  const isRepeat = claim.grown.length > 0;
  const span = spending.basis === 'usd-hour' ? 'one hour' : '5 minutes';
  const repeat = isRepeat ? [usdRepeatSection(claim.grown, span, appUrl)] : [];
  await deliverSpendPost(
    change.key,
    () =>
      post(isRepeat ? asHourlyPage(alarm) : alarm, [...repeat, ...claim.notes, spenderLookupSection(found, appUrl)]),
    spending
  );
}
