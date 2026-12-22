import { describe, expect, it } from 'vitest';
import { classifyMailSendError } from './sendFailure';

const awsError = (name: string, message: string, httpStatusCode?: number, extra: Record<string, unknown> = {}) =>
  Object.assign(new Error(message), { name, $metadata: { httpStatusCode }, ...extra });
const smtpError = (responseCode: number, message: string) => Object.assign(new Error(message), { responseCode });

describe('classifyMailSendError', () => {
  it.each([
    ['an SES v2 rate refusal', awsError('TooManyRequestsException', 'Maximum sending rate exceeded.', 429)],
    ['an SES v1 rate refusal', awsError('Throttling', 'Maximum sending rate exceeded.', 400)],
    ['an SMTP rate refusal', smtpError(454, 'Throttling failure: Maximum sending rate exceeded.')],
  ])('treats %s as throttled', (_label, error) => {
    expect(classifyMailSendError(error)).toBe('throttled');
  });

  it.each([
    ['an SES server fault', awsError('InternalFailure', 'Service error', 500)],
    ['an SDK-retryable error', awsError('SomethingNew', 'try again', undefined, { $retryable: {} })],
    ['a dropped connection', Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' })],
    ['an SMTP temporary reply', smtpError(451, 'Temporary local problem')],
  ])('treats %s as transient', (_label, error) => {
    expect(classifyMailSendError(error)).toBe('transient');
  });

  it.each([
    ['a rejected message', awsError('MessageRejected', 'Email address is not verified.', 400)],
    ['an unverified sender domain', awsError('MailFromDomainNotVerifiedException', 'not verified', 400)],
    ['an SMTP permanent reply', smtpError(550, 'Mailbox unavailable')],
    ['a plain error', new Error('Sending domain example.org is blocked')],
    ['a non-error value', 'boom'],
  ])('treats %s as permanent', (_label, error) => {
    expect(classifyMailSendError(error)).toBe('permanent');
  });
});
