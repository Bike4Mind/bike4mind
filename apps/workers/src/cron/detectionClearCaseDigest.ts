/**
 * Posts the daily digest of ungraded likely_abuse detections to the security Slack webhook
 * (AdminSettings SlackSecurityAlertsWebhookUrl; unset turns it off). The message is built by
 * packages/server-utils/src/security/detectionCaseBrief/clearCaseDigest.ts from the same case briefs
 * the Detections page shows. A failed post throws, so the run lands in the DLQ.
 * Schedule: daily (infra/cron.ts detectionClearCaseDigest). APP_URL builds the links.
 */
import { toAbsoluteUrl } from '@bike4mind/common';
import { adminSettingsRepository, connectDB } from '@bike4mind/database';
import { Logger } from '@bike4mind/observability';
import { buildClearCaseDigest } from '@bike4mind/server-utils/security/detectionCaseBrief/clearCaseDigest';
import {
  loadUnreviewedCaseBriefs,
  type UnreviewedCaseBriefs,
} from '@bike4mind/server-utils/security/detectionCaseBrief/unreviewedCaseBriefs';
import { Config } from '@bike4mind/server-utils/utils/config';
import { getSettingsMap, getSettingsValue, postMessageToSlack } from '@bike4mind/utils';
import { Resource } from 'sst';

const logger = new Logger({ metadata: { service: 'detectionClearCaseDigest' } });

export const DIGEST_WINDOW_HOURS = 24;
const HOUR_MS = 60 * 60_000;

export type ClearCaseDigestResult =
  | { status: 'disabled' }
  | { status: 'nothing_to_report'; scanned: number }
  | { status: 'posted'; scanned: number; clear: number };

export type ClearCaseDigestDeps = {
  readWebhookUrl: () => Promise<string>;
  loadBriefs: (since: Date) => Promise<UnreviewedCaseBriefs>;
  postMessage: (webhookUrl: string, text: string) => Promise<boolean>;
  appUrl: string | null;
  now: () => Date;
};

export async function runDetectionClearCaseDigest(deps: ClearCaseDigestDeps): Promise<ClearCaseDigestResult> {
  const webhookUrl = (await deps.readWebhookUrl()).trim();
  if (!webhookUrl) return { status: 'disabled' };

  const since = new Date(deps.now().getTime() - DIGEST_WINDOW_HOURS * HOUR_MS);
  const { cases, accounts, truncated } = await deps.loadBriefs(since);
  const { appUrl } = deps;
  const text = buildClearCaseDigest({
    cases,
    accounts,
    truncated,
    windowHours: DIGEST_WINDOW_HOURS,
    toAppUrl: path => (appUrl ? toAbsoluteUrl(appUrl, path) : null),
  });
  if (!text) return { status: 'nothing_to_report', scanned: cases.length };

  if (!(await deps.postMessage(webhookUrl, text))) throw new Error('Detection clear-case digest was not delivered');
  return {
    status: 'posted',
    scanned: cases.length,
    clear: cases.filter(entry => entry.brief.conclusion === 'likely_abuse').length,
  };
}

const liveDeps = (): ClearCaseDigestDeps => ({
  readWebhookUrl: async () => {
    const settings = await getSettingsMap(
      { adminSettings: adminSettingsRepository },
      { skipCache: true, names: ['SlackSecurityAlertsWebhookUrl'] }
    );
    return getSettingsValue('SlackSecurityAlertsWebhookUrl', settings, '');
  },
  loadBriefs: since =>
    loadUnreviewedCaseBriefs({
      since,
      onDeviceSpreadError: error =>
        logger.warn('[detectionClearCaseDigest] device baseline unreadable; briefs carry no device links', {
          errorName: error instanceof Error ? error.name : typeof error,
        }),
    }),
  postMessage: postMessageToSlack,
  appUrl: process.env.APP_URL?.trim() || null,
  now: () => new Date(),
});

export const handler = async () => {
  await connectDB(Config.MONGODB_URI.replace('%STAGE%', Resource.App.stage));
  const result = await runDetectionClearCaseDigest(liveDeps());
  logger.info('[detectionClearCaseDigest] done', result);
  return result;
};
