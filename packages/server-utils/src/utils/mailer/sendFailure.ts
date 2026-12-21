/**
 * How the email-send worker (apps/workers/src/events/sendEmail.ts) treats a send the transport refused.
 * - `throttled`: over the sending rate; the send is retried and usually succeeds.
 * - `transient`: a server or network fault worth retrying.
 * - `permanent`: the transport refused this message; a retry would get the same answer.
 */
export type MailSendFailureKind = 'throttled' | 'transient' | 'permanent';

/**
 * The one line the worker logs per email it gives up on. infra/mailAlarms.ts pages on it, so no other
 * line in the email-send worker's log group may contain it.
 */
export const MAIL_SEND_FINAL_FAILURE_LOG = 'Email send failed permanently';

/** Logged, without paging, for each refused attempt that is left to a retry. */
export const MAIL_SEND_RETRY_LOG = 'Email send refused, will retry';

const THROTTLE_ERROR_NAMES = new Set(['TooManyRequestsException', 'Throttling', 'ThrottlingException']);
const THROTTLE_MESSAGE = /maximum sending rate exceeded|throttl/i;
const NETWORK_ERROR_CODES = new Set([
  'ECONNRESET',
  'ECONNREFUSED',
  'ETIMEDOUT',
  'EAI_AGAIN',
  'EPIPE',
  // nodemailer's own codes for a dropped connection or a timeout.
  'ECONNECTION',
  'ETIMEOUT',
  'ESOCKET',
]);
const TRANSIENT_ERROR_NAMES = new Set(['TimeoutError', 'RequestTimeout', 'InternalFailure', 'ServiceUnavailable']);

type ErrorShape = {
  name?: unknown;
  message?: unknown;
  code?: unknown;
  responseCode?: unknown;
  $retryable?: unknown;
  $metadata?: { httpStatusCode?: unknown };
};

export function classifyMailSendError(error: unknown): MailSendFailureKind {
  if (typeof error !== 'object' || error === null) return 'permanent';
  const { name, message, code, responseCode, $retryable, $metadata } = error as ErrorShape;

  if ((typeof name === 'string' && THROTTLE_ERROR_NAMES.has(name)) || isThrottleMessage(message)) return 'throttled';

  const httpStatus = $metadata?.httpStatusCode;
  if (typeof httpStatus === 'number' && httpStatus >= 500) return 'transient';
  if ($retryable) return 'transient';
  if (typeof name === 'string' && TRANSIENT_ERROR_NAMES.has(name)) return 'transient';
  if (typeof code === 'string' && NETWORK_ERROR_CODES.has(code)) return 'transient';
  // SMTP 4xx replies are temporary by definition (RFC 5321); 5xx are final.
  if (typeof responseCode === 'number' && responseCode >= 400 && responseCode < 500) return 'transient';

  return 'permanent';
}

function isThrottleMessage(message: unknown): boolean {
  return typeof message === 'string' && THROTTLE_MESSAGE.test(message);
}
