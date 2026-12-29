import { CloudWatchClient } from '@aws-sdk/client-cloudwatch';
import { Logger } from '@bike4mind/observability';
import { getSettingsMap } from '@bike4mind/utils';
import { escapeSlackLine, escapeSlackText, toAbsoluteUrl } from '@bike4mind/common';
import { connectDB, counterLogRepository, adminSettingsRepository } from '@bike4mind/database';
import type { ReportedSpender, YoungAccountSpendSummary, YoungAccountSpender } from '@bike4mind/database';
import { stripeCustomerSlackLink } from '@bike4mind/server-utils/integrations/slack/accountLinks';
import {
  ADMIN_LINKS,
  appUrlFromEnv,
  composeAlarmMessage,
  NEW_ACCOUNT_SPEND_TITLES,
  postAlarmToSlack,
  resolveAlarmWebhookUrl,
  resolvedMessage,
  type SlackAlarmMessage,
} from '../events/alarmSlackMessage';
import { readAlarmMention } from '../events/alarmSlackMention';
import {
  claimCreditResolved,
  claimSpendAlert,
  deliverSpendPost,
  repeatPageSection,
  type EarlierAmount,
  type GrownSpender,
  type SpendAlertLevel,
  type SpendBreakdown,
  type SpendSignalChange,
} from '../events/newAccountSpendEvent';
import {
  desiredYoungAccountAlarmThresholds,
  reconcileYoungAccountAlarmThresholds,
} from './youngAccountSpendAlarmThresholds';
import {
  desiredProviderSpendAlarmThresholds,
  reconcileProviderSpendAlarmThresholds,
} from './providerSpendAlarmThresholds';
import { Config } from '@bike4mind/server-utils/utils/config';
import { Resource } from 'sst';
import { z } from 'zod';

const HOUR_MS = 60 * 60 * 1000;
const TOP_SPENDER_LIMIT = 10;
/** Slack rejects a section over 3000 characters, which would drop the whole post. */
const SECTION_TEXT_MAX = 2_900;
const EMAIL_MAX = 64;

export type YoungAccountSpendThresholds = {
  credits: number;
  accounts: number;
};

function parseThreshold(name: string, fallback: number): number {
  const raw = process.env[name]?.trim();
  if (!raw) return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1) {
    throw new Error(`${name} must be an integer >= 1, got "${raw}"`);
  }
  return value;
}

/** Deploy-time ceilings. */
export function readYoungAccountSpendThresholds(): YoungAccountSpendThresholds {
  return {
    credits: parseThreshold('YOUNG_ACCOUNT_SPEND_ALERT_CREDITS', 5000),
    accounts: parseThreshold('YOUNG_ACCOUNT_SPEND_ALERT_ACCOUNTS', 25),
  };
}

/** Alerts only when a ceiling is exceeded, not merely reached. */
export function shouldAlertYoungAccountSpend(
  summary: YoungAccountSpendSummary,
  thresholds: YoungAccountSpendThresholds
): boolean {
  return summary.totalCredits > thresholds.credits || summary.accountCount > thresholds.accounts;
}

function slackLink(url: string, label: string): string {
  return `<${escapeSlackText(url)}|${label}>`;
}

/** Same path as adminOwnerPath in packages/server-utils/src/integrations/slack/subscriptionLifecycle.ts. */
function adminUserLink(userId: string, appUrl: string | undefined): string | null {
  if (!appUrl) return null;
  return slackLink(toAbsoluteUrl(appUrl, `/admin/users/${encodeURIComponent(userId)}`), 'admin');
}

function formatSpenderLine(
  spender: YoungAccountSpender,
  rank: number,
  stage: string,
  appUrl: string | undefined
): string {
  const links = [adminUserLink(spender.userId, appUrl), stripeCustomerSlackLink(spender.stripeCustomerId, stage)];
  return (
    `${rank}. ${spenderName(spender)} ${spender.creditsSpent.toLocaleString('en-US')} credits ` +
    `(created ${new Date(spender.accountCreatedAt).toISOString()}) - ` +
    links.filter((link): link is string => link !== null).join(' | ')
  );
}

/** Who a line is about: the email when known, else the account id. */
const spenderName = ({ userId, email }: Pick<YoungAccountSpender, 'userId' | 'email'>): string =>
  email ? escapeSlackLine(email.slice(0, EMAIL_MAX)) : `\`${escapeSlackText(userId)}\``;

function creditsRepeatSection(
  grown: readonly GrownSpender[],
  spenders: readonly YoungAccountSpender[],
  appUrl: string | undefined
): string {
  const byId = new Map(spenders.map(spender => [spender.userId, spender]));
  return repeatPageSection(grown, ({ userId, before, now }) => {
    const link = adminUserLink(userId, appUrl);
    const name = spenderName(byId.get(userId) ?? { userId, email: null });
    return `${name} ${formatCount(before)} credits then, ${formatCount(now)} credits now, each over one hour${link ? ` ${link}` : ''}`;
  });
}

const formatCount = (value: number) => value.toLocaleString('en-US');

/** The same card shape as the CloudWatch alarm relay, so it sits in the alarms channel beside them. */
export function buildYoungAccountSpendMessage(
  summary: YoungAccountSpendSummary,
  thresholds: YoungAccountSpendThresholds,
  window: { start: Date; end: Date },
  stage: string,
  appUrl: string | undefined,
  mention?: string,
  notes: string[] = [],
  level: SpendAlertLevel = 'warn'
): SlackAlarmMessage {
  const topSpenders = summary.topSpenders.slice(0, TOP_SPENDER_LIMIT);
  const fields = [
    `*Window*\n${window.start.toISOString()} to ${window.end.toISOString()}`,
    `*Credits (ceiling)*\n${formatCount(summary.totalCredits)} (${formatCount(thresholds.credits)})`,
    `*Accounts (ceiling)*\n${formatCount(summary.accountCount)} (${formatCount(thresholds.accounts)})`,
  ];
  const sections = [
    'Accounts under 7 days old spent more credits in the last hour than the ceiling, or more of them ' +
      'spent than the account ceiling. Credit farms spend their free credits fast.',
    ...notes,
  ];
  if (topSpenders.length > 0) {
    const lines = topSpenders.map((spender, index) => formatSpenderLine(spender, index + 1, stage, appUrl));
    const title = `*Top ${topSpenders.length} by credits*`;
    let text = `${title}\n${lines.join('\n')}`;
    while (text.length > SECTION_TEXT_MAX && lines.length > 1) {
      lines.pop();
      text = `${title}\n${lines.join('\n')}\nand ${topSpenders.length - lines.length} more`;
    }
    sections.push(text);
  }
  const origin = appUrl?.replace(/\/+$/, '');
  const buttons = origin
    ? [{ label: ADMIN_LINKS['spend-monitor'].label, url: `${origin}${ADMIN_LINKS['spend-monitor'].path}` }]
    : [];

  return composeAlarmMessage({
    stage,
    level,
    title: NEW_ACCOUNT_SPEND_TITLES[level],
    mention,
    fields,
    sections,
    buttons,
    context: [
      escapeSlackText(stage),
      level === 'page' ? 'page' : 'warning',
      'credit ledger, accounts under 7 days old',
    ],
    summary: `${formatCount(summary.totalCredits)} credits across ${formatCount(summary.accountCount)} young accounts in the last hour`,
  });
}

const scheduledEventSchema = z.object({ time: z.iso.datetime() });

/** Alarm names are set by infra/cron.ts from infra/llmSpend.ts; empty where that stage has no alarms. */
async function applyAlarmThresholdOverrides(logger: Logger): Promise<void> {
  const page = process.env.YOUNG_ACCOUNT_SPEND_ALARM_NAME?.trim();
  const warn = process.env.YOUNG_ACCOUNT_SPEND_WARN_ALARM_NAME?.trim();
  if (!page || !warn) {
    logger.log('young-account-alarm-threshold-reconcile-skipped', { reason: 'alarm names not configured' });
    return;
  }
  try {
    const settings = await getSettingsMap({ adminSettings: adminSettingsRepository });
    await reconcileYoungAccountAlarmThresholds({
      client: new CloudWatchClient({}),
      alarmNames: { page, warn },
      desired: desiredYoungAccountAlarmThresholds(settings),
      logger,
    });
  } catch (error) {
    logger.error('young-account-alarm-threshold-reconcile-failed', {
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

/** Alarm names are set by infra/youngAccountSpendAlert.ts from infra/providerSpend.ts; empty where that stage has none. */
async function applyProviderSpendAlarmOverrides(logger: Logger): Promise<void> {
  const alarmNames = {
    openai: process.env.PROVIDER_SPEND_ALARM_NAME_OPENAI?.trim(),
    anthropic: process.env.PROVIDER_SPEND_ALARM_NAME_ANTHROPIC?.trim(),
  };
  if (!alarmNames.openai && !alarmNames.anthropic) {
    logger.log('provider-spend-alarm-threshold-reconcile-skipped', { reason: 'alarm names not configured' });
    return;
  }
  try {
    const settings = await getSettingsMap({ adminSettings: adminSettingsRepository });
    await reconcileProviderSpendAlarmThresholds({
      client: new CloudWatchClient({}),
      alarmNames,
      desired: desiredProviderSpendAlarmThresholds(settings),
      logger,
    });
  } catch (error) {
    logger.error('provider-spend-alarm-threshold-reconcile-failed', {
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

export async function handler(event: unknown) {
  const logger = new Logger().withMetadata({ cron: 'youngAccountSpendAlert', stage: Resource.App.stage });

  if (Resource.App.stage !== 'production') {
    return { status: 'skipped', reason: 'non-production environment' };
  }

  const thresholds = readYoungAccountSpendThresholds();
  // Event time stays fixed across delayed delivery and retries, so hourly windows stay adjacent.
  const end = new Date(scheduledEventSchema.parse(event).time);
  const start = new Date(end.getTime() - HOUR_MS);

  await connectDB(Config.MONGODB_URI.replace('%STAGE%', Resource.App.stage), logger);
  try {
    return await alertOnYoungAccountSpend(start, end, thresholds, logger);
  } finally {
    // Runs on quiet hours and failed alerts alike, so an override never waits on a breach.
    await applyAlarmThresholdOverrides(logger);
    await applyProviderSpendAlarmOverrides(logger);
  }
}

/** For accounts last reported in USD, the credits they spent in the hour before that report. */
async function creditsWhenReported(reported: readonly ReportedSpender[]): Promise<EarlierAmount> {
  const hours = new Map<number, Map<string, number>>();
  for (const { last } of reported) {
    if (!last || last.basis === 'credits-hour' || hours.has(last.at.getTime())) continue;
    const { topSpenders } = await counterLogRepository.findYoungAccountSpend(
      new Date(last.at.getTime() - HOUR_MS),
      last.at,
      Infinity
    );
    hours.set(last.at.getTime(), new Map(topSpenders.map(({ userId, creditsSpent }) => [userId, creditsSpent])));
  }
  return ({ userId, last }) =>
    last?.basis === 'credits-hour' ? last.amount : last && hours.get(last.at.getTime())?.get(userId);
}

async function alertOnYoungAccountSpend(
  start: Date,
  end: Date,
  thresholds: YoungAccountSpendThresholds,
  logger: Logger
) {
  // Every spender, not only the ones listed: the event compares and records more than those.
  const summary = await counterLogRepository.findYoungAccountSpend(start, end, Infinity);
  logger.log('young-account-spend', {
    windowStart: start.toISOString(),
    windowEnd: end.toISOString(),
    totalCredits: summary.totalCredits,
    accountCount: summary.accountCount,
    thresholds,
  });

  const { totalCredits, accountCount } = summary;
  const change: SpendSignalChange = { signal: 'credits', at: end, key: `credits:${end.toISOString()}` };
  const webhookUrl = resolveAlarmWebhookUrl(Resource, 'abuse');

  if (!shouldAlertYoungAccountSpend(summary, thresholds)) {
    const recoveredAt = await claimCreditResolved(change);
    if (recoveredAt) {
      const context = ['category abuse', 'credit ledger, accounts under 7 days old'];
      // Claimed only for an event that paged.
      const title = NEW_ACCOUNT_SPEND_TITLES.page;
      await deliverSpendPost(change.key, () =>
        postAlarmToSlack(webhookUrl, resolvedMessage({ stage: Resource.App.stage, title, when: recoveredAt, context }))
      );
    }
    return { status: 'ok', totalCredits, accountCount };
  }

  const breakdown: SpendBreakdown = {
    unit: 'credits',
    basis: 'credits-hour',
    line: thresholds.credits,
    spenders: summary.topSpenders.map(({ userId, creditsSpent }) => ({ userId, amount: creditsSpent })),
    unseen: 0,
    accountCeiling: thresholds.accounts,
  };
  const claim = await claimSpendAlert(change, async () => breakdown, undefined, creditsWhenReported);
  if (!claim.post) return { status: 'covered', totalCredits, accountCount };

  const appUrl = appUrlFromEnv();
  if (!appUrl) {
    // Still post: a spend alert without admin links beats no alert at all.
    logger.error('young-account spend alert has no SERVER_DOMAIN; admin links omitted');
  }
  const isRepeat = claim.grown.length > 0;
  const notes = isRepeat
    ? [creditsRepeatSection(claim.grown, summary.topSpenders, appUrl), ...claim.notes]
    : claim.notes;
  const post = async () =>
    postAlarmToSlack(
      webhookUrl,
      buildYoungAccountSpendMessage(
        summary,
        thresholds,
        { start, end },
        Resource.App.stage,
        appUrl,
        await readAlarmMention(),
        notes,
        isRepeat ? 'page' : 'warn'
      )
    );
  await deliverSpendPost(change.key, post, breakdown);
  return { status: 'alerted', totalCredits, accountCount };
}
