/**
 * Alarm -> Slack Notifier
 *
 * Subscribes to the shared alarm SNS topic (originally DLQ-only, now also carries
 * non-DLQ operational alarms such as feedbackDeliveryFailures - see infra/alarms.ts)
 * and posts a plain-English message to Slack when a subscribed alarm changes state.
 *
 * ALARM transitions get the full explanation. An OK that follows an ALARM posts a short resolved line
 * for page-level alarms only; for the others it still closes the state kept for the alarm.
 * INSUFFICIENT_DATA, and an OK that follows it, are skipped.
 * Cost alarms go to SLACK_COST_ALARMS_WEBHOOK_URL when set; everything else, and cost alarms
 * without it, go to SLACK_ALARMS_WEBHOOK_URL when set, otherwise the error-reporting channel.
 * Production page-level alarms carry the mention token from the per-stage SSM parameter.
 * Alarms whose catalog entry asks for a detail get it loaded first (young-account spend lists
 * the accounts behind the breach; provider spend breaks the window down by account age, source,
 * model and account; a refused-request burst names its top IPs, paths and signup accounts; new-account
 * API keys list the accounts that made them and what those accounts share); a failed load posts the
 * alarm with a note instead.
 * The new-account spend alarms share one alert per spending event; see newAccountSpendAlert.ts. A
 * schedule also invokes this handler to recheck them while one is active (newAccountSpendRecheck.ts).
 * The refused-request burst posts each source once a day; an alarm with nothing new is logged, not
 * posted, and neither is its recovery. A schedule also invokes this handler to recheck that alarm
 * while it is active (refusedRequestRecheck.ts).
 */

import type { SNSEvent } from 'aws-lambda';
import { Resource } from 'sst';

import {
  alarmCatalogEntry,
  alarmCategory,
  appUrlFromEnv,
  formatAlarmSlackMessage,
  isCloudWatchAlarm,
  isRelayedStateChange,
  postAlarmToSlack,
  resolveAlarmWebhookUrl,
  type FormatOptions,
} from './alarmSlackMessage';
import { readAlarmMention } from './alarmSlackMention';
import { newAccountKeysSection } from './newAccountKeysDetail';
import { providerSpendSection } from './providerSpendDetail';
import { relaySpendAlarm, spendSignalChange, type PostSpendAlarm } from './newAccountSpendAlert';
import {
  isNewAccountSpendRecheck,
  recheckSpendGrowth,
  type NewAccountSpendRecheckEvent,
} from './newAccountSpendRecheck';
import { refusedRequestBurstNotice } from './refusedRequestBurstDetail';
import { clearAlarmQuiet, markAlarmQuiet, wasAlarmQuiet } from './refusedRequestPostLimit';
import {
  activeRefusedRequestAlarm,
  isRefusedRequestRecheck,
  type RefusedRequestRecheckEvent,
} from './refusedRequestRecheck';
import type { CloudWatchAlarmPayload } from './cloudwatchAlarmTypes';
import { collectDlqTriage, finishDlqTriageDelivery, canNotifyDlqTriage } from './dlqTriage';
import { Logger } from '@bike4mind/observability';

async function loadDetails(
  alarm: CloudWatchAlarmPayload,
  stage: string,
  appUrl: string | undefined
): Promise<string[]> {
  if (alarm.NewStateValue !== 'ALARM') return [];
  const detail = alarmCatalogEntry(alarm, stage)?.detail;
  if (detail === 'provider-spend') return [await providerSpendSection(alarm, { appUrl })];
  if (detail === 'new-account-keys') return [await newAccountKeysSection(alarm, { appUrl })];
  return [];
}

/**
 * Posts a refused-request burst alarm, unless every source behind it was already posted in the last
 * day. A recovery below page level only clears the alarm's quiet flag.
 */
async function relayRefusedRequestBurst(
  alarm: CloudWatchAlarmPayload,
  stage: string,
  options: FormatOptions,
  recheck = false
): Promise<void> {
  const bare = formatAlarmSlackMessage(alarm, stage, options);
  const webhookUrl = resolveAlarmWebhookUrl(Resource, alarmCategory(alarm, stage));

  if (alarm.NewStateValue !== 'ALARM') {
    // Read first: it also clears the flag, which must not outlive a recovery that posts nothing.
    if ((await wasAlarmQuiet(alarm.AlarmName)) || !bare) {
      Logger.info('refused-request-warning-recovery-not-posted', { alarmName: alarm.AlarmName });
      return;
    }
    await postAlarmToSlack(webhookUrl, bare);
    return;
  }
  if (!bare) return;

  const notice = await refusedRequestBurstNotice(alarm, { appUrl: options.appUrl, recheck });
  if (!notice.post) {
    // A recheck that finds nothing new says nothing about whether the alarm itself was posted.
    if (!recheck && !notice.alreadyAnnounced) await markAlarmQuiet(alarm.AlarmName);
    return;
  }
  const message = formatAlarmSlackMessage(alarm, stage, { ...options, details: [notice.section] }) ?? bare;
  try {
    await postAlarmToSlack(webhookUrl, message);
  } catch (error) {
    await notice.settle(false);
    throw error;
  }
  await notice.settle(true);
  await clearAlarmQuiet(alarm.AlarmName);
}

const spendAlarmPoster =
  (stage: string, options: FormatOptions): PostSpendAlarm =>
  async (alarm, details, spendOptions) => {
    const message = formatAlarmSlackMessage(alarm, stage, { ...options, details, ...spendOptions });
    if (!message) throw new Error(`no Slack message for ${alarm.AlarmName}`);
    await postAlarmToSlack(resolveAlarmWebhookUrl(Resource, alarmCategory(alarm, stage)), message);
  };

export const handler = async (
  event: SNSEvent | RefusedRequestRecheckEvent | NewAccountSpendRecheckEvent
): Promise<void> => {
  const readOptions = async (): Promise<FormatOptions> => ({
    appUrl: appUrlFromEnv(),
    mention: await readAlarmMention(),
  });
  if (isRefusedRequestRecheck(event)) {
    const alarm = await activeRefusedRequestAlarm(new Date());
    if (alarm) await relayRefusedRequestBurst(alarm, Resource.App.stage, await readOptions(), true);
    return;
  }
  if (isNewAccountSpendRecheck(event)) {
    await recheckSpendGrowth(new Date(), appUrlFromEnv(), async (alarm, details) =>
      spendAlarmPoster(Resource.App.stage, await readOptions())(alarm, details)
    );
    return;
  }
  const options = await readOptions();
  for (const record of event.Records) {
    let payload: unknown;
    try {
      payload = JSON.parse(record.Sns.Message);
    } catch {
      // Not a CloudWatch alarm payload, skip silently
      continue;
    }
    if (!isCloudWatchAlarm(payload)) continue;

    const stage = Resource.App.stage;
    if (!isRelayedStateChange(payload, stage)) continue;
    if (alarmCatalogEntry(payload, stage)?.detail === 'refused-request-burst') {
      await relayRefusedRequestBurst(payload, stage, options);
      continue;
    }
    const spendChange = spendSignalChange(payload, stage);
    if (spendChange) {
      await relaySpendAlarm(payload, spendChange, options.appUrl, spendAlarmPoster(stage, options));
      continue;
    }
    // Formatted once without details, so a change that posts nothing never pays for a log query.
    const bare = formatAlarmSlackMessage(payload, stage, options);
    if (!bare) continue;
    const details = await loadDetails(payload, stage, options.appUrl);
    let triage =
      payload.NewStateValue === 'ALARM'
        ? await collectDlqTriage(payload.AlarmName, options.appUrl).catch(() => {
            Logger.warn('[DLQ Triage] Recommendation unavailable; forwarding base alarm');
            return null;
          })
        : null;
    if (triage && !(await canNotifyDlqTriage(triage))) triage = null;
    if (triage) details.push(triage.section);
    const message =
      details.length > 0 ? (formatAlarmSlackMessage(payload, stage, { ...options, details }) ?? bare) : bare;

    const delivery = await postAlarmToSlack(resolveAlarmWebhookUrl(Resource, alarmCategory(payload, stage)), message, {
      atMostOnce: !!triage,
    });
    if (triage) await finishDlqTriageDelivery(triage, delivery.state === 'delivered');
    if (delivery.state !== 'delivered') {
      Logger.warn('[DLQ Triage] Slack delivery unconfirmed; retrying the base alarm without recommendations');
      throw new Error('Alarm Slack delivery was not confirmed');
    }
  }
};
