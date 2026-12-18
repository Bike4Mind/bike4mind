import { Config } from '../../utils/config';
import { Logger } from '@bike4mind/observability';
import { classifyStage, isPlaceholderValue } from '@bike4mind/common';
import type {
  FeedbackDeliveryStageClass,
  FeedbackDeliverySkipReason,
  FeedbackChannelDelivery,
} from '@bike4mind/common';
import { getSettingsMap, getSettingsValue } from '@bike4mind/utils/settings';
import { adminSettingsRepository } from '@bike4mind/database/models/infra/ops/AdminSettingsModel';
import { buildEmailMirrorMessage, type EmailMirrorPayload } from './emailMirror';
import { buildFeedbackSlackMessage, type FeedbackPromptMetaInput } from './feedbackMessage';
import type { FeedbackDeepLinks } from '../../utils/feedbackDeepLinks';
import {
  recordFeedbackDeliverySuccess,
  recordFeedbackDeliveryFailure,
  recordFeedbackDeliverySkipped,
} from '../../utils/cloudwatch';

// Loaded at the first post: checkBlockedIP's fraud alert puts this module on every API route's import path.
const loadAxios = async () => (await import('axios')).default;

/** Channel-specific Slack incoming-webhook settings (each maps to a dedicated Slack channel). */
type SlackChannelSettingKey =
  | 'SlackSecurityAlertsWebhookUrl'
  | 'SlackGeneralWebhookUrl'
  | 'SlackLiveopsWebhookUrl'
  | 'SlackUserActivityWebhookUrl'
  | 'SlackFeedbackWebhookUrl'
  | 'SlackEmailAuditWebhookUrl'
  | 'SlackSubscriptionsWebhookUrl';

// Trim a raw setting value and normalize an SST placeholder (e.g. 'not-configured', which is
// truthy) to '' so callers' `if (!url)` guards detect the unconfigured state.
function normalizeWebhookUrl(raw: string | undefined): string {
  const trimmed = raw?.trim() || '';
  return isPlaceholderValue(trimmed) ? '' : trimmed;
}

/**
 * Resolves the Slack incoming-webhook URL for a channel, falling back to the
 * admin-configurable default (`SlackDefaultWebhookUrl`) and finally the
 * `SLACK_WEBHOOK_URL` secret. Security alerts use only their dedicated URL; empty disables them.
 * Returns an empty string when no eligible webhook is configured.
 */
export function resolveSlackWebhookUrl(channel: SlackChannelSettingKey, settings: Record<string, string>): string {
  if (channel === 'SlackSecurityAlertsWebhookUrl') return normalizeWebhookUrl(getSettingsValue(channel, settings));
  // Trim each source before the `||` so a padded URL is usable and a whitespace-only value is treated
  // as empty, letting the fallback chain (channel -> SlackDefaultWebhookUrl -> SLACK_WEBHOOK_URL) continue.
  const resolved =
    getSettingsValue(channel, settings)?.trim() ||
    getSettingsValue('SlackDefaultWebhookUrl', settings)?.trim() ||
    Config.SLACK_WEBHOOK_URL?.trim() ||
    '';
  return normalizeWebhookUrl(resolved);
}

type FeedbackSlackRoute =
  | { kind: 'post'; webhookUrl: string; stageClass: FeedbackDeliveryStageClass }
  | { kind: 'skip'; stageClass: FeedbackDeliveryStageClass; reason: FeedbackDeliverySkipReason };

/**
 * Decides where feedback-to-Slack posts go for a given deploy stage, via the shared
 * classifyStage() (@bike4mind/common) - the single source of truth for the
 * production/non-production split, so a future stage rename touches one file.
 *
 * Non-production stages deliberately do NOT fall through resolveSlackWebhookUrl's chain: doing so
 * would leak into SlackDefaultWebhookUrl / the production feedback channel, which is exactly the
 * stage-leak bug this resolver exists to close (a deployed Lambda's NODE_ENV commonly reads
 * 'production' independent of the actual deploy stage, since nothing in infra/ sets it per stage,
 * so the old check could not reliably separate stages).
 *
 * `singleEnvironmentInstall` (a self-host deploy) routes like production - one environment, its
 * own settings store, no shared production channel to leak into - without relabeling `stageClass`
 * itself, so metrics/logs still report the install's real (non-production) stage classification.
 */
export function resolveFeedbackSlackRoute(
  stage: string | undefined,
  settings: Record<string, string>,
  singleEnvironmentInstall = false
): FeedbackSlackRoute {
  const stageClass: FeedbackDeliveryStageClass = classifyStage(stage);

  if (stageClass === 'production' || singleEnvironmentInstall) {
    const webhookUrl = resolveSlackWebhookUrl('SlackFeedbackWebhookUrl', settings);
    return webhookUrl
      ? { kind: 'post', webhookUrl, stageClass }
      : { kind: 'skip', stageClass, reason: 'unconfigured_webhook' };
  }

  const webhookUrl = normalizeWebhookUrl(getSettingsValue('SlackNonProdFeedbackWebhookUrl', settings));
  return webhookUrl
    ? { kind: 'post', webhookUrl, stageClass }
    : { kind: 'skip', stageClass, reason: 'nonprod_unconfigured' };
}

export type SlackPostOutcome = 'sent' | 'unconfigured' | 'failed';

// An empty SlackSecurityAlertsWebhookUrl is the documented way to turn security alerts off, so it is
// warned about once per process rather than logged as an error on every alert.
let securityAlertsDisabledWarned = false;

function logUnconfiguredWebhook(channel: SlackChannelSettingKey): void {
  if (channel !== 'SlackSecurityAlertsWebhookUrl') {
    Logger.error(`Error posting message to Slack: no eligible webhook configured for ${channel}`);
    return;
  }
  if (securityAlertsDisabledWarned) return;
  securityAlertsDisabledWarned = true;
  Logger.warn('Slack security alerts are disabled: SlackSecurityAlertsWebhookUrl is not set');
}

/**
 * Posts to a Slack channel (LiveOps by default), swallowing errors, and reports whether the message
 * was sent, skipped because no webhook is configured, or failed. Use this over postMessageToSlack
 * when a caller treats "turned off" differently from "broken".
 */
export async function postMessageToSlackWithOutcome(
  message: string,
  channel: SlackChannelSettingKey = 'SlackLiveopsWebhookUrl',
  options: { timeoutMs?: number } = {}
): Promise<SlackPostOutcome> {
  try {
    const settings = await getSettingsMap({ adminSettings: adminSettingsRepository });
    const slackWebhookUrl = resolveSlackWebhookUrl(channel, settings);

    if (!slackWebhookUrl) {
      logUnconfiguredWebhook(channel);
      return 'unconfigured';
    }

    const axios = await loadAxios();
    await axios.post(
      slackWebhookUrl,
      { text: message },
      {
        headers: { 'Content-Type': 'application/json' },
        timeout: options.timeoutMs ?? 10_000,
      }
    );
    return 'sent';
  } catch (error) {
    Logger.error('Error posting message to Slack:', error);
    return 'failed';
  }
}

/**
 * Posts to the LiveOps channel, swallowing errors as before, but reports whether a message was
 * actually delivered (true) or the post was unconfigured/failed (false). A caller that must not lose
 * the signal - e.g. deduping an alert as "sent" - needs to tell the two apart; everyone else ignores
 * the result.
 */
export async function postMessageToSlack(
  message: string,
  channel: SlackChannelSettingKey = 'SlackLiveopsWebhookUrl',
  options: { timeoutMs?: number } = {}
): Promise<boolean> {
  return (await postMessageToSlackWithOutcome(message, channel, options)) === 'sent';
}

/**
 * A single options object rather than the positional list this used to be: the first six fields
 * are all strings, so a transposed pair (username/userEmail, organization/type) type-checks
 * cleanly and surfaces only as a wrong Slack message.
 */
export interface PostFeedbackToSlackInput {
  type: string;
  organization: string;
  username: string;
  userEmail: string;
  userId: string;
  content: string;
  promptMeta?: FeedbackPromptMetaInput | null;
  /** Absolute deep links to the record and the conversation; null when APP_URL is unset. */
  links?: FeedbackDeepLinks | null;
}

export async function postFeedbackToSlack(input: PostFeedbackToSlackInput): Promise<FeedbackChannelDelivery> {
  const { type, organization, username, userEmail, userId, content, promptMeta, links } = input;
  try {
    const settings = await getSettingsMap({ adminSettings: adminSettingsRepository });
    const route = resolveFeedbackSlackRoute(Config.STAGE, settings, process.env.B4M_SELF_HOST === 'true');

    if (route.kind === 'skip') {
      // 'nonprod_unconfigured' is the expected default until an operator opts a stage in - warn,
      // not error. 'unconfigured_webhook' means the production feedback channel itself is
      // unconfigured, which is a real operational gap.
      const log = route.reason === 'unconfigured_webhook' ? Logger.error : Logger.warn;
      log(
        `Skipping feedback-to-Slack post (stage=${route.stageClass}, reason=${route.reason}): ` +
          (route.reason === 'unconfigured_webhook'
            ? 'no SlackFeedbackWebhookUrl / SlackDefaultWebhookUrl set in admin settings or config'
            : 'no SlackNonProdFeedbackWebhookUrl configured for this non-production stage')
      );
      await recordFeedbackDeliverySkipped('slack', route.stageClass, route.reason, Config.STAGE);
      return { outcome: 'skipped', reason: route.reason };
    }

    // Prefix non-prod posts with the stage name so a mis-pointed non-prod webhook is self-evident
    // in the receiving channel.
    const stagePrefix = route.stageClass === 'nonprod' ? `*[${Config.STAGE}]*\n` : '';
    const message = buildFeedbackSlackMessage({
      stagePrefix,
      type,
      organization,
      username,
      userEmail,
      userId,
      content,
      promptMeta,
      links,
    });

    const axios = await loadAxios();
    try {
      await axios.post(
        route.webhookUrl,
        { text: message },
        {
          headers: { 'Content-Type': 'application/json' },
        }
      );
    } catch (postError) {
      const errorType = axios.isAxiosError(postError) ? String(postError.response?.status ?? 'network') : 'unknown';
      await recordFeedbackDeliveryFailure('slack', route.stageClass, errorType, Config.STAGE);
      Logger.error('Error posting feedback to Slack:', postError);
      return { outcome: 'failed', reason: 'error' };
    }
    await recordFeedbackDeliverySuccess('slack', route.stageClass);
    return { outcome: 'delivered' };
  } catch (error) {
    // Reached before `route` exists (e.g. getSettingsMap rejects on a Mongo timeout), so classify
    // from Config.STAGE directly rather than route.stageClass. Without this, a settings-store
    // outage is invisible to feedbackDeliveryFailures - the submitter gets the warning toast, but
    // the alarm never sees it.
    await recordFeedbackDeliveryFailure('slack', classifyStage(Config.STAGE), 'unhandled', Config.STAGE);
    Logger.error('Error posting feedback to Slack:', error);
    return { outcome: 'failed', reason: 'error' };
  }
}

export const EMAIL_MIRROR_TIMEOUT_MS = 5_000;

/**
 * Mirror a copy of an outbound email to the email-audit Slack channel for
 * real-time visibility into what the platform is sending - broken links, wrong
 * content, or abuse coming through the contact form show up instantly. Routes
 * to the dedicated `SlackEmailAuditWebhookUrl` channel (should be PRIVATE,
 * need-to-know - the payload contains recipient PII). `payload.bodyPreview`
 * MUST already be redacted (see `emailMirror.ts`); this poster never touches
 * raw email content. Best-effort: a Slack failure is logged and swallowed so
 * it can never break email delivery.
 */
export async function postEmailMirrorToSlack(payload: EmailMirrorPayload): Promise<void> {
  await postToEmailAuditChannel(buildEmailMirrorMessage(payload), 'Error mirroring outbound email to Slack:');
}

/**
 * Posts one message to the email-audit channel (`SlackEmailAuditWebhookUrl`). Best-effort: unconfigured
 * is silent and a failure is logged and swallowed, so it can never break a send.
 */
export async function postToEmailAuditChannel(
  text: string,
  errorPrefix = 'Error posting to the email-audit Slack channel:'
): Promise<void> {
  try {
    const settings = await getSettingsMap({ adminSettings: adminSettingsRepository });
    const slackWebhookUrl = getSettingsValue('SlackEmailAuditWebhookUrl', settings);

    // Unconfigured is the expected default - stay silent (debug only) so we don't
    // spam error logs on every email when the mirror channel isn't set up yet.
    if (!slackWebhookUrl) {
      Logger.debug('[email-mirror] SlackEmailAuditWebhookUrl not configured - skipping post');
      return;
    }

    const axios = await loadAxios();
    await axios.post(
      slackWebhookUrl,
      { text },
      // Bounded because MailService.sendEmail awaits this inside a request that has already done
      // its real work; a hung webhook must not push the route past the Lambda timeout.
      { headers: { 'Content-Type': 'application/json' }, timeout: EMAIL_MIRROR_TIMEOUT_MS }
    );
  } catch (error) {
    Logger.error(errorPrefix, error);
  }
}

export async function postLowCreditsNotificationToSlack(
  userId: string,
  username: string,
  email: string,
  currentCredits: number,
  organization?: { id: string; name: string } | null
): Promise<void> {
  try {
    // Low-credit alerts are operational notifications -> LiveOps channel.
    const settings = await getSettingsMap({ adminSettings: adminSettingsRepository });
    const slackWebhookUrl = resolveSlackWebhookUrl('SlackLiveopsWebhookUrl', settings);
    if (!slackWebhookUrl) {
      Logger.error(
        'Error posting low credits notification to Slack: no SlackLiveopsWebhookUrl / SlackDefaultWebhookUrl set in admin settings or config'
      );
      return;
    }

    const message = `⚠️ *Low Credits Alert*\n*User:* ${username} (${email})\n*User ID:* ${userId}\n*Current Credits:* ${currentCredits}\n${organization ? `*Organization:* ${organization.name} (${organization.id})` : ''}`;

    const axios = await loadAxios();
    await axios.post(
      slackWebhookUrl,
      { text: message },
      {
        headers: { 'Content-Type': 'application/json' },
      }
    );
  } catch (error) {
    Logger.error('Error posting low credits notification to Slack:', error);
  }
}
