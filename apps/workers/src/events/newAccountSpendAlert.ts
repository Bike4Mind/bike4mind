/**
 * Relays the three new-account spend alarms (infra/llmSpend.ts) as one alert per spending event;
 * newAccountSpendEvent.ts holds the rules. The fourth signal, the credit ledger check, lives in
 * apps/workers/src/cron/youngAccountSpendAlert.ts and shares the same event.
 */
import type { NewAccountSpendSignal } from '@bike4mind/database';

import { alarmSuffix, parseStateChangeTime } from './alarmSlackMessage';
import type { CloudWatchAlarmPayload } from './cloudwatchAlarmTypes';
import {
  accountsBehind,
  claimSpendAlert,
  claimSpendResolved,
  deliverSpendPost,
  type SpendSignalChange,
} from './newAccountSpendEvent';
import { connectRelayDb } from './relayDb';
import { lookupAlarmSpenders, otherAccountsReachLine, spenderLookupSection } from './youngAccountSpendDetail';

const DB_TIMEOUT_MS = 3_000;

/** Alarm name suffixes set in infra/llmSpend.ts. */
const SIGNAL_BY_SUFFIX: ReadonlyMap<string, NewAccountSpendSignal> = new Map([
  ['llm-spend-young-accounts', 'burst'],
  ['young-account-spend-rate', 'hourlyPage'],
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

const connect = () => connectRelayDb(DB_TIMEOUT_MS);

/** Calls `post` with the alarm's extra sections when the event has not covered it yet. */
export async function relaySpendAlarm(
  alarm: CloudWatchAlarmPayload,
  change: SpendSignalChange,
  appUrl: string | undefined,
  post: (details: string[]) => Promise<void>
): Promise<void> {
  if (alarm.NewStateValue !== 'ALARM') {
    if (await claimSpendResolved(change, connect)) await deliverSpendPost(change.key, () => post([]));
    return;
  }

  // Started before the claim so the event check adds nothing to the time a page takes.
  const lookup = lookupAlarmSpenders(alarm);
  const claim = await claimSpendAlert(
    change,
    async known => otherAccountsReachLine(await lookup, known, alarm),
    connect
  );
  if (!claim.post) return;

  const found = await lookup;
  const reported =
    found.status === 'ok'
      ? accountsBehind(found.spend.spenders.map(({ userId, usd }) => ({ userId, spent: usd })))
      : [];
  await deliverSpendPost(change.key, () => post([...claim.notes, spenderLookupSection(found, appUrl)]), reported);
}
