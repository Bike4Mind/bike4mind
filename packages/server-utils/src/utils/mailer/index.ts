import { isPlaceholderValue, SELF_HOST_SETTINGS_HINT } from '@bike4mind/common';
import { Logger } from '@bike4mind/observability';
import { Config } from '../config';
import { postEmailMirrorToSlack } from '../../integrations/slack/slack';
import { extractBodyPreview, inferEmailType } from '../../integrations/slack/emailMirror';
import { SmtpTransport } from './smtpTransport';
import { SesTransport } from './sesTransport';
import {
  resolveMailTransportKind,
  type MailCategory,
  type MailSendResult,
  type MailTransport,
  type MailTransportKind,
} from './transport';
import { getMailConfigStatus, isUnauthenticatedSmtpRelay, type EmailConfigStatus } from './configStatus';
import { enforceSendingDomain, resolveMailSender, resolveSendingPolicy } from './sender';

export {
  SMTP_DNS_TIMEOUT_MS,
  SMTP_CONNECTION_TIMEOUT_MS,
  SMTP_GREETING_TIMEOUT_MS,
  SMTP_SOCKET_TIMEOUT_MS,
} from './smtpTransport';
export { resolveMailTransportKind } from './transport';
export type { MailCategory, MailSendContext, MailSendResult, MailTransport, MailTransportKind } from './transport';
export {
  getMailConfigStatus,
  isUnauthenticatedSmtpRelay,
  requiredMailSecrets,
  statusTransportKind,
} from './configStatus';
export type { EmailConfigStatus, MailSecretName } from './configStatus';

export interface SendEmailOptions {
  /** Post the redacted copy to the email-audit Slack channel. Default true. */
  mirror?: boolean;
  /** Name the recipient in the delivery log lines. Default true. */
  logRecipient?: boolean;
  /** Lets the transport route the category through its own SES configuration set. */
  category?: MailCategory;
}

export type MailSendOutcome =
  { ok: true; result: MailSendResult } | { ok: false; error: unknown; loggedRecipient: string; subject: string };

export interface TestEmailResult {
  success: boolean;
  messageId?: string;
  error?: string;
}

/**
 * Builds the transport the process should send through. Both configuration sets come from the
 * Lambda environment (infra/eventBus.ts); the SMTP settings are the MAIL_* secrets.
 */
export function createMailTransport(kind: MailTransportKind = resolveMailTransportKind()): MailTransport {
  const otcConfigurationSet = process.env.OTC_SES_CONFIGURATION_SET || undefined;
  if (kind === 'ses') {
    return new SesTransport({ configurationSet: process.env.SES_CONFIGURATION_SET || undefined, otcConfigurationSet });
  }
  const noAuth = isUnauthenticatedSmtpRelay();
  return new SmtpTransport({
    host: Config.MAIL_HOST,
    port: Config.MAIL_PORT,
    username: noAuth ? undefined : Config.MAIL_USERNAME,
    password: noAuth ? undefined : Config.MAIL_PASSWORD,
    otcConfigurationSet,
  });
}

export class MailService {
  // Account-tied support address from the SUPPORT_EMAIL secret; no brand fallback.
  // Undefined when unset/placeholder so consumers never receive the 'not-configured' default.
  supportEmail = isPlaceholderValue(Config.SUPPORT_EMAIL) ? undefined : Config.SUPPORT_EMAIL;

  readonly transport: MailTransport;

  constructor(transport: MailTransport = createMailTransport()) {
    this.transport = transport;
    this.validateConfig();
  }

  private validateConfig() {
    const { missingSecrets } = this.getConfigStatus();
    if (missingSecrets.length > 0) {
      const fix =
        process.env.B4M_SELF_HOST === 'true'
          ? SELF_HOST_SETTINGS_HINT
          : `Set them via: ./for-env {stage} npx sst secret set ${missingSecrets[0]} ...`;
      Logger.warn(
        `Mail configuration incomplete (${this.transport.kind}) - emails will fail. ` +
          `Missing or placeholder values: ${missingSecrets.join(', ')}. ${fix}`
      );
    }
  }

  /** Config status for this service's transport. The status routes call getMailConfigStatus directly so they never load the mailer. */
  getConfigStatus(): EmailConfigStatus {
    return getMailConfigStatus(this.transport.kind);
  }

  /** Sends the System Health test email; the email-send worker runs it for sendLiveTestEmail (./testEmail). */
  async sendTestEmail(to: string): Promise<TestEmailResult> {
    try {
      await this.transport.verify();

      const { from } = await resolveMailSender();
      if (!from) throw new Error('No global sender is configured');
      const result = await this.transport.send({
        from,
        to,
        subject: 'System Health Test Email',
        text: `This is a test email from the System Health admin panel.\n\nIf you received this, your email configuration is working correctly.\n\nTimestamp: ${new Date().toISOString()}`,
        html: `
          <h2>System Health Test Email</h2>
          <p>This is a test email from the System Health admin panel.</p>
          <p>If you received this, your email configuration is working correctly.</p>
          <p><small>Timestamp: ${new Date().toISOString()}</small></p>
        `,
      });

      Logger.info(`Test email sent successfully to ${to} (messageId: ${result.messageId})`);

      return {
        success: true,
        messageId: result.messageId,
      };
    } catch (e: unknown) {
      const errorMessage = describeTransportError(e, this.transport.kind);

      Logger.error(`Test email failed to ${to}. Transport: ${this.transport.describe()}. Error: ${errorMessage}`);

      return {
        success: false,
        error: errorMessage,
      };
    }
  }

  /**
   * `mirror: false` skips the email-audit Slack copy and `logRecipient: false` keeps the address out
   * of the delivery logs, for mail whose recipients or existence should stay in the mailbox.
   * Never throws: a refused send is logged here and returns false.
   */
  async sendEmail(
    to: string | string[],
    data: unknown,
    options: SendEmailOptions = {}
  ): Promise<MailSendResult | false> {
    const outcome = await this.trySendEmail(to, data, options);
    if (outcome.ok) return outcome.result;
    const e = outcome.error as { message?: string; code?: string; name?: string; command?: string; stack?: string };
    Logger.error(
      `Email delivery failed to ${outcome.loggedRecipient} (subject: ${outcome.subject}). ` +
        `Transport: ${this.transport.describe()}. ` +
        `Error: ${e?.message}`,
      e?.code ? `SMTP code: ${e.code}` : e?.name && e.name !== 'Error' ? `Error: ${e.name}` : '',
      e?.command ? `SMTP command: ${e.command}` : '',
      e?.stack ? `\nStack: ${e.stack}` : ''
    );
    return false;
  }

  /**
   * sendEmail without its failure log: a refused send comes back with the transport's error, for a caller
   * that decides itself whether the failure is final (apps/workers/src/events/sendEmail.ts).
   */
  async trySendEmail(to: string | string[], data: unknown, options: SendEmailOptions = {}): Promise<MailSendOutcome> {
    const { mirror = true, logRecipient = true, category } = options;
    const recipient = to instanceof Array ? to.join(', ') : to;
    const loggedRecipient = logRecipient ? recipient : '[redacted]';
    const subject = (data as { subject?: string })?.subject || 'unknown';

    try {
      const { from: requestedFrom, ...content } = (typeof data === 'object' && data !== null ? data : {}) as {
        from?: unknown;
      } & Record<string, unknown>;
      // Only a requested From needs the domain lists; every other send keeps the one settings read.
      const from =
        typeof requestedFrom === 'string'
          ? enforceSendingDomain(requestedFrom, await resolveSendingPolicy())
          : (await resolveMailSender()).from;
      if (!from) throw new Error('No global sender is configured');
      const result = await this.transport.send({ ...content, from, to: recipient }, { category });

      Logger.info(`Email sent successfully to ${loggedRecipient} (messageId: ${result.messageId})`);

      // Mirror a redacted copy to the email-audit Slack channel. Awaited (not
      // fire-and-forget) so the POST completes before a Lambda freezes the
      // process; postEmailMirrorToSlack swallows its own errors, so this can
      // neither throw nor change the email result. bodyPreview is redacted in
      // extractBodyPreview - raw tokens never reach Slack.
      if (mirror) {
        await postEmailMirrorToSlack({
          to: recipient,
          subject,
          emailType: inferEmailType(subject),
          bodyPreview: extractBodyPreview(data),
        });
      }

      return { ok: true, result };
    } catch (error) {
      return { ok: false, error, loggedRecipient, subject };
    }
  }
}

function describeTransportError(e: unknown, kind: MailTransportKind): string {
  const error = e as Error & { code?: string; name?: string };
  if (error.code) return `${error.message} (SMTP code: ${error.code})`;
  if (kind === 'ses' && error.name && error.name !== 'Error') return `${error.message} (SES error: ${error.name})`;
  return error.message;
}

const mailer = new MailService();
export default mailer;
