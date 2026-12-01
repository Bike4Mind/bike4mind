import { ADMIN_STATUS_PAGE_TAB_SLUG } from '@bike4mind/common';
import { connectDB } from '@bike4mind/database';
import { Logger } from '@bike4mind/observability';
import type { AutoDraftNotifier } from '@bike4mind/server-utils/status/autoDraft';
import { cloudWatchMetricSink, noopMetricSink } from '@bike4mind/server-utils/status/metrics';
import { runStatusTick, type TickResult } from '@bike4mind/server-utils/status/tick';
import { Config } from '@bike4mind/server-utils/utils/config';
import { postMessageToSlack } from '@bike4mind/utils';
import { Resource } from 'sst';

const STATUS_PAGE_ADMIN_PATH = `/admin?tab=${ADMIN_STATUS_PAGE_TAB_SLUG}`;

/** Pings the alarms channel; a refused post throws, and the tick retries it while the draft sits unpublished. */
async function slackNotifier(): Promise<AutoDraftNotifier | null> {
  const { appUrlFromEnv, resolveAlarmWebhookUrl, SECRET_PLACEHOLDER, stageLabel } =
    await import('../events/alarmSlackMessage');
  let webhook = '';
  try {
    webhook = resolveAlarmWebhookUrl(Resource).trim();
  } catch {
    return null;
  }
  if (!webhook || webhook === SECRET_PLACEHOLDER) return null;
  const appUrl = appUrlFromEnv();
  const stage = stageLabel(Resource.App.stage);

  return async notification => {
    const names = notification.componentNames.join(', ');
    const lead =
      notification.kind === 'created'
        ? `Status page: a draft incident was created for ${names}.`
        : `Status page: the draft incident for ${names} is still unpublished after ${notification.minutesOpen} minutes.`;
    const link = appUrl ? ` Review it at ${appUrl}${STATUS_PAGE_ADMIN_PATH}` : '';
    if (!(await postMessageToSlack(webhook, `[${stage}] ${lead}${link}`))) {
      throw new Error('Slack did not accept the message');
    }
  };
}

/** One scheduled tick. Hosted passes `emitMetrics: true`; the self-host worker has no CloudWatch or alarms channel. */
export async function runStatusTickCron(options: { emitMetrics: boolean; now?: Date }): Promise<TickResult> {
  return runStatusTick(
    { trigger: 'scheduled', now: options.now ?? new Date() },
    {
      metrics: options.emitMetrics ? cloudWatchMetricSink : noopMetricSink,
      notify: options.emitMetrics ? await slackNotifier() : null,
    }
  );
}

/** Cron handler for rate(1 minute); a failed tick throws so the run lands in the dead-letter queue. */
export async function handler(event?: { time?: string }) {
  await connectDB(Config.MONGODB_URI.replace('%STAGE%', Resource.App.stage), undefined, {
    autoIndex: false,
    autoCreate: false,
  });
  const result = await runStatusTickCron({ emitMetrics: true, now: event?.time ? new Date(event.time) : new Date() });
  Logger.info('status tick', { report: 'status-tick', ...result });
  return { status: result.ran ? 'success' : 'skipped', ...result };
}
