import { GetAccountCommand, SESv2Client } from '@aws-sdk/client-sesv2';
import { SmtpTransport, type SmtpTransportOptions } from '../../utils/mailer/smtpTransport';
import type { MailProbeTarget, ProbeResult, SesAccountState, StatusProbe } from '../registry';
import { networkErrorClass } from './shared';

export const MAIL_DEGRADED_LATENCY_MS = 5_000;
/** Under the tick's own per-probe timeout, so no socket outlives the probe. */
export const SMTP_PROBE_TIMEOUT_MS = 8_000;

const abortError = () => Object.assign(new Error('aborted'), { name: 'AbortError' });

/** Connects, greets and authenticates, then closes; nothing is sent. Credentials stay in this closure. */
export function createSmtpVerifier(
  options: Omit<SmtpTransportOptions, 'otcConfigurationSet' | 'timeoutMs'> & { timeoutMs?: number }
): (signal?: AbortSignal) => Promise<void> {
  return async signal => {
    if (signal?.aborted) throw abortError();
    const transport = new SmtpTransport({ ...options, timeoutMs: options.timeoutMs ?? SMTP_PROBE_TIMEOUT_MS });
    const close = () => transport.transporter.close();
    let onAbort: () => void = () => undefined;
    // verify() takes no signal, so the abort is raced; a pending verify still ends on the transport's own timeouts.
    const aborted = new Promise<never>((_, reject) => {
      onAbort = () => {
        close();
        reject(abortError());
      };
      signal?.addEventListener('abort', onAbort, { once: true });
    });
    try {
      await Promise.race([transport.verify(), aborted]);
    } finally {
      signal?.removeEventListener('abort', onAbort);
      close();
    }
  };
}

let sesClient: SESv2Client | undefined;

/** Reads the SES account's sending state; nothing is sent. */
export async function readSesAccount(signal?: AbortSignal): Promise<SesAccountState> {
  sesClient ??= new SESv2Client({});
  const account = await sesClient.send(new GetAccountCommand({}), { abortSignal: signal });
  return { sendingEnabled: account.SendingEnabled, enforcementStatus: account.EnforcementStatus };
}

type Failure = Pick<ProbeResult, 'errorClass' | 'errorDetail'>;

/** Fixed text per class: an SMTP error message carries the server's own reply. */
function smtpFailure(error: unknown, aborted: boolean): Failure {
  const code = (error as { code?: unknown } | null)?.code;
  if (aborted || code === 'ETIMEDOUT' || networkErrorClass(error) === 'timeout') {
    return { errorClass: 'timeout', errorDetail: 'The mail server did not answer in time' };
  }
  if (code === 'EAUTH') return { errorClass: 'smtp_auth', errorDetail: 'The mail server rejected the credentials' };
  if (code === 'ETLS') return { errorClass: 'smtp_tls', errorDetail: 'The mail server did not complete TLS' };
  return { errorClass: 'smtp_connection', errorDetail: 'The mail server could not be reached' };
}

function isAccessDenied(error: unknown): boolean {
  const { name, $metadata } = (error ?? {}) as { name?: unknown; $metadata?: { httpStatusCode?: number } };
  return name === 'AccessDeniedException' || $metadata?.httpStatusCode === 403;
}

function sesOutcome(account: SesAccountState): Pick<ProbeResult, 'outcome' | 'errorClass' | 'errorDetail'> {
  if (account.sendingEnabled === false || account.enforcementStatus === 'SHUTDOWN') {
    return { outcome: 'fail', errorClass: 'ses_sending_disabled', errorDetail: 'Sending is disabled for the account' };
  }
  // Sending continues under review, so it reads as healthy with a note.
  if (account.enforcementStatus === 'PROBATION') {
    return { outcome: 'ok', errorClass: 'ses_under_review', errorDetail: 'The account is under review' };
  }
  return { outcome: 'ok' };
}

export const mailTransportProbe: StatusProbe = {
  key: 'mail.transport',
  componentKey: 'notifications',
  tier: 'public',
  intervalSec: 300,
  hysteresis: { fail: 2, recover: 2 },
  failImpact: 'partial',
  async run(ctx) {
    const mail: MailProbeTarget | null = ctx.mail;
    if (!mail) return { outcome: 'skipped', errorClass: 'not_configured' };
    const start = ctx.nowMs();
    if (mail.kind === 'smtp') {
      try {
        await mail.verify(ctx.signal);
        const latencyMs = ctx.nowMs() - start;
        return { outcome: latencyMs > MAIL_DEGRADED_LATENCY_MS ? 'degraded' : 'ok', latencyMs };
      } catch (error) {
        return { outcome: 'fail', latencyMs: ctx.nowMs() - start, ...smtpFailure(error, ctx.signal?.aborted === true) };
      }
    }
    try {
      const account = await mail.account(ctx.signal);
      return { ...sesOutcome(account), latencyMs: ctx.nowMs() - start };
    } catch (error) {
      // A role without the read grant says nothing about sending, so it must not read as an outage.
      if (isAccessDenied(error)) return { outcome: 'skipped', errorClass: 'not_authorized' };
      const errorClass = networkErrorClass(error) === 'timeout' ? 'timeout' : 'ses_error';
      return { outcome: 'fail', errorClass, errorDetail: 'The SES account status could not be read' };
    }
  },
};
