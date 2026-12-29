/**
 * Posts the daily digest of ungraded likely_abuse detections, the count of accounts still active in
 * confirmed abuse cases, and the unsuspended accounts on unreviewed detections whose usage was charged since
 * detection in the window, to the security Slack webhook
 * (AdminSettings SlackSecurityAlertsWebhookUrl; unset turns it off). The message is built by
 * packages/server-utils/src/security/detectionCaseBrief/clearCaseDigest.ts from the same case briefs
 * the Detections page shows. A failed post, or briefs built without all of their evidence (which can
 * miss likely_abuse), throws, so the run lands in the DLQ instead of reading as a quiet day. Unread
 * larger cases do not: they never change which cases are listed, so the digest says so and still posts.
 * Schedule: daily (infra/cron.ts detectionClearCaseDigest); the window ends at the scheduled time, so
 * consecutive runs tile. APP_URL builds the links.
 */
import { SHADOW_DETECTION_LIST_LIMIT, toAbsoluteUrl, type ShadowDetectionAccountPaid } from '@bike4mind/common';
import {
  adminSettingsRepository,
  connectDB,
  shadowDetectionRepository,
  usageEventRepository,
} from '@bike4mind/database';
import { Logger } from '@bike4mind/observability';
import {
  buildClearCaseDigest,
  type ClearCaseDigestInput,
} from '@bike4mind/server-utils/security/detectionCaseBrief/clearCaseDigest';
import { findDetectionAccountPaid } from '@bike4mind/server-utils/security/detectionCaseBrief/detectionAccountPaid';
import {
  spendingNowSince,
  spendingSinceDetection,
} from '@bike4mind/server-utils/security/detectionCaseBrief/spendingSinceDetection';
import {
  isCaseToReview,
  loadUnreviewedCaseBriefs,
  type UnreviewedCase,
  type UnreviewedCaseBriefs,
} from '@bike4mind/server-utils/security/detectionCaseBrief/unreviewedCaseBriefs';
import { Config } from '@bike4mind/server-utils/utils/config';
import { getSettingsMap, getSettingsValue, postMessageToSlack } from '@bike4mind/utils';
import type { ScheduledEvent } from 'aws-lambda';
import { Resource } from 'sst';

const logger = new Logger({ metadata: { service: 'detectionClearCaseDigest' } });

export const DIGEST_WINDOW_HOURS = 24;
const HOUR_MS = 60 * 60_000;

export type ClearCaseDigestResult =
  | { status: 'disabled' }
  | { status: 'nothing_to_report'; scanned: number }
  | { status: 'posted'; scanned: number; clear: number; stillActive: number; spendingNow: number };

export type ClearCaseDigestDeps = {
  readWebhookUrl: () => Promise<string>;
  loadBriefs: (since: Date, until: Date) => Promise<UnreviewedCaseBriefs>;
  countStillActive: () => Promise<number>;
  loadSpendingNow: (since: Date, until: Date) => Promise<ClearCaseDigestInput['spendingNow']>;
  /** Whether each account on these cases paid; empty when it could not be read. */
  loadAccountPaid: (cases: readonly UnreviewedCase[]) => Promise<ShadowDetectionAccountPaid[]>;
  /**
   * The accounts charged since each of these detections, suspended ones included. Only orders the
   * lines, so it is empty when it could not be read.
   */
  loadSpendingSince: (
    cases: readonly UnreviewedCase[],
    until: Date
  ) => Promise<{ detectionId: string; userId: string }[]>;
  postMessage: (webhookUrl: string, text: string) => Promise<boolean>;
  appUrl: string | null;
  now: () => Date;
};

export async function runDetectionClearCaseDigest(deps: ClearCaseDigestDeps): Promise<ClearCaseDigestResult> {
  const webhookUrl = (await deps.readWebhookUrl()).trim();
  if (!webhookUrl) return { status: 'disabled' };

  const until = deps.now();
  const since = new Date(until.getTime() - DIGEST_WINDOW_HOURS * HOUR_MS);
  const { cases, accounts, truncated, evidenceReadFailed, largerCasesReadFailed } = await deps.loadBriefs(since, until);
  if (evidenceReadFailed) throw new Error('Detection briefs were built without all of their evidence');
  const stillActive = await deps.countStillActive();
  const spendingNow = await deps.loadSpendingNow(since, until);
  const toReview = cases.filter(isCaseToReview);
  const [accountPaid, spendingSince] = await Promise.all([
    deps.loadAccountPaid(toReview),
    deps.loadSpendingSince(toReview, until),
  ]);
  const { appUrl } = deps;
  const text = buildClearCaseDigest({
    cases,
    accounts,
    accountPaid: new Map(accountPaid.map(entry => [entry.userId, entry])),
    spendingDetectionIds: new Set(
      spendingSince.flatMap(({ detectionId, userId }) =>
        accounts.get(userId)?.status === 'suspended' ? [] : [detectionId]
      )
    ),
    truncated,
    largerCasesReadFailed,
    windowHours: DIGEST_WINDOW_HOURS,
    stillActiveCount: stillActive,
    spendingNow,
    toAppUrl: path => (appUrl ? toAbsoluteUrl(appUrl, path) : null),
  });
  if (!text) return { status: 'nothing_to_report', scanned: cases.length };

  if (!(await deps.postMessage(webhookUrl, text))) throw new Error('Detection clear-case digest was not delivered');
  return {
    status: 'posted',
    scanned: cases.length,
    clear: toReview.length,
    stillActive,
    spendingNow: spendingNow.accounts,
  };
}

/** The scheduled time of an EventBridge run; a hand invocation without one uses the current time. */
export function scheduledTime(event: Partial<Pick<ScheduledEvent, 'time'>> | undefined): Date {
  const scheduled = event?.time ? new Date(event.time) : null;
  return scheduled && Number.isFinite(scheduled.getTime()) ? scheduled : new Date();
}

export const liveDeps = (scheduledAt: Date): ClearCaseDigestDeps => ({
  readWebhookUrl: async () => {
    const settings = await getSettingsMap(
      { adminSettings: adminSettingsRepository },
      { skipCache: true, names: ['SlackSecurityAlertsWebhookUrl'] }
    );
    return getSettingsValue('SlackSecurityAlertsWebhookUrl', settings, '');
  },
  loadBriefs: (since, until) =>
    loadUnreviewedCaseBriefs({
      since,
      until,
      // So the rest line never says one of these still needs review.
      includeLargerCases: true,
      onEvidenceReadError: (read, error) =>
        logger.warn('[detectionClearCaseDigest] case evidence unreadable; briefs are incomplete', {
          read,
          errorName: error instanceof Error ? error.name : typeof error,
        }),
    }),
  countStillActive: async () => (await shadowDetectionRepository.findConfirmedStillActive()).userIds.length,
  loadSpendingNow: async (since, until) => {
    const listed = await shadowDetectionRepository.listUnreviewedSince(new Date(0), SHADOW_DETECTION_LIST_LIMIT + 1, {
      until,
    });
    const spending = await spendingNowSince(
      listed.slice(0, SHADOW_DETECTION_LIST_LIMIT),
      since,
      windows => usageEventRepository.creditsChargedInWindows(windows, until),
      userIds => shadowDetectionRepository.findSuspended(userIds)
    );
    return { ...spending, truncated: listed.length > SHADOW_DETECTION_LIST_LIMIT };
  },
  loadAccountPaid: cases => {
    const warn = (error: unknown) =>
      logger.warn('[detectionClearCaseDigest] account payments unreadable; paid accounts are not ranked lower', {
        errorName: error instanceof Error ? error.name : typeof error,
      });
    return findDetectionAccountPaid(
      cases.flatMap(({ item }) => item.userIds),
      warn
    ).catch((error: unknown) => {
      warn(error);
      return [];
    });
  },
  loadSpendingSince: (cases, until) =>
    spendingSinceDetection(
      cases.map(({ item }) => item),
      windows => usageEventRepository.creditsChargedInWindows(windows, until)
    ).catch((error: unknown) => {
      logger.warn('[detectionClearCaseDigest] spending unreadable; spending cases are not listed first', {
        errorName: error instanceof Error ? error.name : typeof error,
      });
      return [];
    }),
  postMessage: postMessageToSlack,
  appUrl: process.env.APP_URL?.trim() || null,
  now: () => scheduledAt,
});

export const handler = async (event?: Partial<Pick<ScheduledEvent, 'time'>>) => {
  await connectDB(Config.MONGODB_URI.replace('%STAGE%', Resource.App.stage));
  const result = await runDetectionClearCaseDigest(liveDeps(scheduledTime(event)));
  logger.info('[detectionClearCaseDigest] done', result);
  return result;
};
