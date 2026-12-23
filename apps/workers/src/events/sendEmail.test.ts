import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  send: vi.fn(),
  sendTestEmail: vi.fn(),
  getMailBody: vi.fn(),
  recordOutcome: vi.fn(),
  connectDB: vi.fn(),
  acquire: vi.fn(),
  logger: { updateMetadata: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
// Adapts an EventBridge-shaped event into the (event, logger) call the wrapped callback receives.
vi.mock('@workers/utils/eventContext', () => ({
  withEventContext:
    (fn: (event: unknown, logger: unknown) => unknown) => (event: { 'detail-type': string; detail: unknown }) =>
      fn({ event: event['detail-type'], properties: event.detail }, mocks.logger),
}));
vi.mock('@bike4mind/server-utils/utils/eventBus', () => ({
  EmailEvents: { Send: { schema: { parse: (value: unknown) => value } } },
}));
vi.mock('@bike4mind/server-utils/utils/mailer/index', () => ({
  default: {
    // The worker uses trySendEmail; mocks.send stands in for the transport call, resolving or rejecting.
    trySendEmail: (...args: unknown[]) =>
      Promise.resolve(mocks.send(...args)).then(
        result => ({ ok: true, result }),
        error => ({ ok: false, error, loggedRecipient: '', subject: '' })
      ),
    sendTestEmail: mocks.sendTestEmail,
    transport: { kind: 'ses', describe: () => 'SES configurationSet=none' },
  },
}));
vi.mock('@bike4mind/database', () => ({ connectDB: mocks.connectDB }));
vi.mock('@bike4mind/server-utils/utils/config', () => ({
  Config: { MONGODB_URI: 'mongodb://db.example/%STAGE%', STAGE: 'qa' },
}));
vi.mock('@bike4mind/server-utils/utils/mailer/mailBodyStore', () => ({ getMailBody: mocks.getMailBody }));
vi.mock('@bike4mind/server-utils/utils/mailer/deliveryOutcome', () => ({
  recordEmailDeliveryOutcome: mocks.recordOutcome,
}));
vi.mock('@bike4mind/server-utils/utils/mailer/sendRateLimiter', () => ({
  acquireSendSlot: mocks.acquire,
  EMAIL_SEND_RATE_KEY: 'email-send-rate',
  SendRateDeferredError: class SendRateDeferredError extends Error {},
}));
import { SendRateDeferredError } from '@bike4mind/server-utils/utils/mailer/sendRateLimiter';
import { MAIL_SEND_FINAL_FAILURE_LOG, MAIL_SEND_RETRY_LOG } from '@bike4mind/server-utils/utils/mailer/sendFailure';
import { CAMPAIGN_SEND_SLOT_HORIZON_MS, handler, MailBodyMissingError, MailSendRetryableError } from './sendEmail';

const sesError = (name: string, message: string, httpStatusCode = 400) =>
  Object.assign(new Error(message), { name, $metadata: { httpStatusCode } });
const rejected = () => sesError('MessageRejected', 'Email address is not verified.');
const throttled = () => sesError('TooManyRequestsException', 'Maximum sending rate exceeded.', 429);

/** Every logged line (message plus metadata) that the mail alarm's metric filter would count. */
const finalFailureLines = () =>
  [...mocks.logger.info.mock.calls, ...mocks.logger.warn.mock.calls, ...mocks.logger.error.mock.calls].filter(call =>
    JSON.stringify(call).includes(MAIL_SEND_FINAL_FAILURE_LOG)
  );

beforeEach(() => {
  vi.clearAllMocks();
  mocks.send.mockResolvedValue({ messageId: 'synthetic-id' });
  mocks.sendTestEmail.mockResolvedValue({ success: true, messageId: 'test-id' });
  mocks.acquire.mockResolvedValue(0);
});

afterEach(() => {
  vi.unstubAllEnvs();
});

type Attachment = { filename: string; content: string; contentType: string };
type Detail = Record<string, unknown>;

const deliver = (detail: Detail) => handler({ 'detail-type': 'email.send', detail } as never);

async function send(category?: 'otc', attachments?: Attachment[], to = 'test@example.org') {
  await deliver({ to, subject: 'Test', body: 'Body', category, attachments });
}

const everyLoggedValue = () =>
  JSON.stringify([
    mocks.logger.updateMetadata.mock.calls,
    mocks.logger.info.mock.calls,
    mocks.logger.warn.mock.calls,
    mocks.logger.error.mock.calls,
  ]);

it('passes the category through so the transport can pick the configuration set', async () => {
  await send('otc');
  expect(mocks.send).toHaveBeenCalledWith('test@example.org', { subject: 'Test', html: 'Body' }, { category: 'otc' });
  mocks.send.mockClear();
  await send();
  expect(mocks.send).toHaveBeenCalledWith(
    'test@example.org',
    { subject: 'Test', html: 'Body' },
    { category: undefined }
  );
});

it('passes List-Unsubscribe headers to the transport', async () => {
  const headers = {
    'List-Unsubscribe': '<https://app.example.test/api/email/lake-digest/one-click?token=t>',
    'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click' as const,
  };
  await deliver({ to: 'test@example.org', subject: 'Test', body: 'Body', headers });
  expect(mocks.send).toHaveBeenCalledWith(
    'test@example.org',
    { subject: 'Test', html: 'Body', headers },
    { category: undefined }
  );
});

it('passes a campaign From, Reply-To and text part to the transport', async () => {
  await deliver({
    to: 'test@example.org',
    subject: 'Test',
    body: 'Body',
    text: 'Body text',
    from: '"News" <news@example.org>',
    replyTo: 'hello@example.org',
  });
  expect(mocks.send).toHaveBeenCalledWith(
    'test@example.org',
    {
      subject: 'Test',
      html: 'Body',
      text: 'Body text',
      from: '"News" <news@example.org>',
      replyTo: 'hello@example.org',
    },
    { category: undefined }
  );
});

it('decodes base64 attachments back into buffers', async () => {
  await send(undefined, [
    { filename: 'a.txt', content: Buffer.from('hello').toString('base64'), contentType: 'text/plain' },
  ]);
  expect(mocks.send).toHaveBeenCalledWith(
    'test@example.org',
    {
      subject: 'Test',
      html: 'Body',
      attachments: [{ filename: 'a.txt', content: Buffer.from('hello'), contentType: 'text/plain' }],
    },
    { category: undefined }
  );
});

describe('a send the transport refuses', () => {
  it('logs exactly one final-failure line for a refused message and does not retry it', async () => {
    mocks.send.mockRejectedValue(rejected());
    await expect(send()).resolves.toBeUndefined();
    expect(finalFailureLines()).toHaveLength(1);
    expect(mocks.logger.error).toHaveBeenCalledExactlyOnceWith(
      MAIL_SEND_FINAL_FAILURE_LOG,
      expect.objectContaining({ error: 'MessageRejected: Email address is not verified.' })
    );
  });

  it('throws a throttled send back for a retry and logs no final-failure line', async () => {
    mocks.send.mockRejectedValue(throttled());
    const attempt = send();
    await expect(attempt).rejects.toBeInstanceOf(MailSendRetryableError);
    await expect(attempt).rejects.not.toThrow(MAIL_SEND_FINAL_FAILURE_LOG);
    expect(mocks.logger.warn).toHaveBeenCalledExactlyOnceWith(
      MAIL_SEND_RETRY_LOG,
      expect.objectContaining({ failure: 'throttled' })
    );
    expect(mocks.logger.error).not.toHaveBeenCalled();
    expect(finalFailureLines()).toHaveLength(0);
  });

  it('logs no final-failure line across a throttled attempt and the retry that delivers', async () => {
    mocks.send.mockRejectedValueOnce(throttled()).mockResolvedValueOnce({ messageId: 'synthetic-id' });
    await expect(send()).rejects.toBeInstanceOf(MailSendRetryableError);
    await expect(send()).resolves.toBeUndefined();
    expect(finalFailureLines()).toHaveLength(0);
    expect(mocks.logger.info).toHaveBeenCalledWith('Email delivered successfully', expect.anything());
  });

  it('retries a server fault without counting it as a final failure', async () => {
    mocks.send.mockRejectedValue(sesError('InternalFailure', 'Service error', 500));
    await expect(send()).rejects.toBeInstanceOf(MailSendRetryableError);
    expect(mocks.logger.warn).toHaveBeenCalledWith(
      MAIL_SEND_RETRY_LOG,
      expect.objectContaining({ failure: 'transient' })
    );
    expect(finalFailureLines()).toHaveLength(0);
  });
});

it('skips delivery to a sink domain and logs the skip instead of a failure', async () => {
  vi.stubEnv('MAIL_SINK_DOMAINS', 'test.com');
  await send('otc', undefined, 'alice-e2e@test.com');
  expect(mocks.send).not.toHaveBeenCalled();
  expect(mocks.logger.error).not.toHaveBeenCalled();
  expect(mocks.logger.info).toHaveBeenCalledWith(
    expect.stringContaining('sink domain'),
    expect.objectContaining({ to: 'alice-e2e@test.com', sinkDomain: 'test.com' })
  );
});

it('still delivers to other domains when a sink list is set', async () => {
  vi.stubEnv('MAIL_SINK_DOMAINS', 'test.com');
  await send(undefined, undefined, 'alice@mail.test.com');
  expect(mocks.send).toHaveBeenCalledWith(
    'alice@mail.test.com',
    { subject: 'Test', html: 'Body' },
    { category: undefined }
  );
});

it('delivers everything when no sink list is set', async () => {
  vi.stubEnv('MAIL_SINK_DOMAINS', '');
  await send(undefined, undefined, 'alice-e2e@test.com');
  expect(mocks.send).toHaveBeenCalledTimes(1);
});

it('passes the plain-text body into the mail data', async () => {
  await deliver({ to: 'test@example.org', subject: 'Test', body: 'Body', text: 'Plain body' });
  expect(mocks.send).toHaveBeenCalledWith(
    'test@example.org',
    { subject: 'Test', html: 'Body', text: 'Plain body' },
    expect.anything()
  );
});

it('leaves the text key off the mail data when the event has none', async () => {
  await send();
  expect(mocks.send.mock.calls[0][1]).not.toHaveProperty('text');
});

it('passes mirror and logRecipient through as send options', async () => {
  await deliver({
    to: 'test@example.org',
    subject: 'Test',
    body: 'Body',
    category: 'otc',
    mirror: false,
    logRecipient: false,
  });
  expect(mocks.send).toHaveBeenCalledWith(
    'test@example.org',
    { subject: 'Test', html: 'Body' },
    { category: 'otc', mirror: false, logRecipient: false }
  );
});

it('names the recipient in its logs by default', async () => {
  await send();
  expect(mocks.logger.updateMetadata).toHaveBeenCalledWith(expect.objectContaining({ to: 'test@example.org' }));
  expect(mocks.logger.info).toHaveBeenCalledWith(
    'Email delivered successfully',
    expect.objectContaining({ to: 'test@example.org' })
  );
  mocks.send.mockRejectedValue(rejected());
  await send();
  expect(mocks.logger.error).toHaveBeenCalledWith(
    MAIL_SEND_FINAL_FAILURE_LOG,
    expect.objectContaining({ to: 'test@example.org' })
  );
});

it('keeps the recipient out of every log line after a delivery when logRecipient is false', async () => {
  await deliver({ to: 'private@example.org', subject: 'Test', body: 'Body', logRecipient: false });
  expect(mocks.send).toHaveBeenCalledTimes(1);
  expect(mocks.logger.updateMetadata).toHaveBeenCalledWith(expect.objectContaining({ to: '[redacted]' }));
  expect(mocks.logger.info).toHaveBeenCalledWith(
    'Email delivered successfully',
    expect.objectContaining({ to: '[redacted]' })
  );
  expect(everyLoggedValue()).not.toContain('private@example.org');
});

it('keeps the recipient out of every log line after a failed delivery when logRecipient is false', async () => {
  mocks.send.mockRejectedValue(rejected());
  await deliver({ to: 'private@example.org', subject: 'Test', body: 'Body', logRecipient: false });
  expect(mocks.logger.error).toHaveBeenCalledWith(
    MAIL_SEND_FINAL_FAILURE_LOG,
    expect.objectContaining({ to: '[redacted]' })
  );
  expect(everyLoggedValue()).not.toContain('private@example.org');
});

it('keeps the recipient out of every log line on a sink skip when logRecipient is false', async () => {
  vi.stubEnv('MAIL_SINK_DOMAINS', 'test.com');
  await deliver({ to: 'private@test.com', subject: 'Test', body: 'Body', logRecipient: false });
  expect(mocks.send).not.toHaveBeenCalled();
  expect(mocks.logger.info).toHaveBeenCalledWith(
    expect.stringContaining('sink domain'),
    expect.objectContaining({ to: '[redacted]', sinkDomain: 'test.com' })
  );
  expect(everyLoggedValue()).not.toContain('private@test.com');
});

it('still names the recipient when logRecipient is true', async () => {
  await deliver({ to: 'test@example.org', subject: 'Test', body: 'Body', logRecipient: true });
  expect(mocks.logger.updateMetadata).toHaveBeenCalledWith(expect.objectContaining({ to: 'test@example.org' }));
});

it('answers a mail test request with the transport result and the transport name, without sending mail', async () => {
  const result = await handler({ mailTest: { to: 'qa@example.org' } });
  expect(result).toEqual({ success: true, messageId: 'test-id', transport: 'ses' });
  expect(mocks.sendTestEmail).toHaveBeenCalledWith('qa@example.org');
  expect(mocks.send).not.toHaveBeenCalled();
});

it('connects the database before a mail test, so the sender setting can be read', async () => {
  mocks.sendTestEmail.mockImplementation(async () => {
    expect(mocks.connectDB).toHaveBeenCalledWith('mongodb://db.example/qa');
    return { success: true, messageId: 'test-id' };
  });
  await handler({ mailTest: { to: 'qa@example.org' } });
  expect(mocks.sendTestEmail).toHaveBeenCalledOnce();
});

it('returns a failed test send as the result, with the transport name', async () => {
  mocks.sendTestEmail.mockResolvedValue({ success: false, error: 'relay refused the sender' });
  await expect(handler({ mailTest: { to: 'qa@example.org' } })).resolves.toEqual({
    success: false,
    error: 'relay refused the sender',
    transport: 'ses',
  });
});

it('refuses a mail test to a sink domain without sending it', async () => {
  vi.stubEnv('MAIL_SINK_DOMAINS', 'test.com');
  await expect(handler({ mailTest: { to: 'qa@test.com' } })).resolves.toEqual({
    success: false,
    error: 'Mail to test.com is not delivered on this stage.',
    transport: 'ses',
  });
  expect(mocks.sendTestEmail).not.toHaveBeenCalled();
  expect(mocks.send).not.toHaveBeenCalled();
  expect(mocks.connectDB).not.toHaveBeenCalled();
});

it('does not let an email.send event ask for the test path', async () => {
  await deliver({ to: 'test@example.org', subject: 'Test', body: 'Body', mailTest: { to: 'other@example.org' } });
  expect(mocks.sendTestEmail).not.toHaveBeenCalled();
  expect(mocks.send).toHaveBeenCalledTimes(1);
  expect(mocks.send.mock.calls[0][0]).toBe('test@example.org');
});

describe('an event whose body was offloaded', () => {
  const key = 'queued-mail/0b6f2f3c-7d8e-4a51-9c3e-2f1d5e6a7b8c.json';
  const s3Error = (name: string, httpStatusCode: number) =>
    Object.assign(new Error(name), { name, $metadata: { httpStatusCode } });
  const deliverRef = (to = 'test@example.org') => deliver({ to, subject: 'Test', bodyRef: { key } });

  it('reads the body and text back from the store and sends them', async () => {
    mocks.getMailBody.mockResolvedValue({ html: '<p>stored html</p>', text: 'stored text' });
    await deliverRef();
    expect(mocks.getMailBody).toHaveBeenCalledWith(key);
    expect(mocks.send).toHaveBeenCalledWith(
      'test@example.org',
      { subject: 'Test', html: '<p>stored html</p>', text: 'stored text' },
      { category: undefined }
    );
    expect(everyLoggedValue()).not.toContain('stored html');
  });

  it('leaves the text key off when the stored body has none', async () => {
    mocks.getMailBody.mockResolvedValue({ html: '<p>stored html</p>' });
    await deliverRef();
    expect(mocks.send.mock.calls[0][1]).toEqual({ subject: 'Test', html: '<p>stored html</p>' });
  });

  it.each([
    ['NoSuchKey', 404],
    ['AccessDenied', 403],
  ])('throws a clear error naming the expiry when S3 answers %s', async (name, status) => {
    mocks.getMailBody.mockRejectedValue(s3Error(name, status));
    const failure = deliverRef();
    await expect(failure).rejects.toBeInstanceOf(MailBodyMissingError);
    await expect(failure).rejects.toThrow(`mail body ${key} could not be read (S3 ${name}): it has expired`);
    expect(mocks.send).not.toHaveBeenCalled();
  });

  it('rethrows any other store failure as is, so EventBridge retries it', async () => {
    const throttled = s3Error('SlowDown', 503);
    mocks.getMailBody.mockRejectedValue(throttled);
    await expect(deliverRef()).rejects.toBe(throttled);
    expect(mocks.send).not.toHaveBeenCalled();
  });

  it('never reads the store for a sink-domain recipient', async () => {
    vi.stubEnv('MAIL_SINK_DOMAINS', 'test.com');
    await deliverRef('alice-e2e@test.com');
    expect(mocks.getMailBody).not.toHaveBeenCalled();
    expect(mocks.send).not.toHaveBeenCalled();
  });

  it('is not read for an inline body', async () => {
    await send();
    expect(mocks.getMailBody).not.toHaveBeenCalled();
    expect(mocks.send).toHaveBeenCalledWith(
      'test@example.org',
      { subject: 'Test', html: 'Body' },
      { category: undefined }
    );
  });
});

describe('delivery outcome write-back', () => {
  const ref = { kind: 'emailAttempt', attemptId: 'attempt-1' };
  const sendWithRef = (to = 'test@example.org') => deliver({ to, subject: 'Test', body: 'Body', ref });

  it('records a delivered send against its ref', async () => {
    await sendWithRef();
    expect(mocks.recordOutcome).toHaveBeenCalledExactlyOnceWith(ref, {
      ok: true,
      at: expect.any(Date),
      messageId: 'synthetic-id',
    });
  });

  it('records a refused send as failed, persisted, without retrying it', async () => {
    mocks.send.mockRejectedValue(rejected());
    await expect(sendWithRef()).resolves.toBeUndefined();
    expect(mocks.recordOutcome).toHaveBeenCalledExactlyOnceWith(
      ref,
      { ok: false, error: expect.any(String) },
      { requirePersistence: true }
    );
  });

  it('lets a refused send retry, with no final-failure line yet, if its failure cannot be recorded', async () => {
    mocks.send.mockRejectedValue(rejected());
    mocks.recordOutcome.mockRejectedValueOnce(new Error('write failed'));
    await expect(sendWithRef()).rejects.toThrow('write failed');
    expect(finalFailureLines()).toHaveLength(0);
  });

  it('records a throttled send as failed and still throws so the retry can overwrite it', async () => {
    mocks.send.mockRejectedValue(throttled());
    await expect(sendWithRef()).rejects.toBeInstanceOf(MailSendRetryableError);
    expect(mocks.recordOutcome).toHaveBeenCalledExactlyOnceWith(ref, { ok: false, error: expect.any(String) });
  });

  it('records a sink-domain skip as failed without throwing or retrying', async () => {
    vi.stubEnv('MAIL_SINK_DOMAINS', 'test.com');
    await expect(sendWithRef('qa@test.com')).resolves.toBeUndefined();
    expect(mocks.send).not.toHaveBeenCalled();
    expect(mocks.recordOutcome).toHaveBeenCalledExactlyOnceWith(
      ref,
      { ok: false, error: 'Recipient domain is not delivered on this stage' },
      { requirePersistence: true }
    );
  });

  it('lets a sink-domain event retry if its skip cannot be recorded', async () => {
    vi.stubEnv('MAIL_SINK_DOMAINS', 'test.com');
    const unavailable = new Error('database unavailable');
    mocks.recordOutcome.mockRejectedValueOnce(unavailable);
    await expect(sendWithRef('qa@test.com')).rejects.toBe(unavailable);
    expect(mocks.send).not.toHaveBeenCalled();
  });

  it.each([
    [
      'an expired body',
      Object.assign(new Error('NoSuchKey'), { name: 'NoSuchKey', $metadata: { httpStatusCode: 404 } }),
    ],
    [
      'a throttled read',
      Object.assign(new Error('SlowDown'), { name: 'SlowDown', $metadata: { httpStatusCode: 503 } }),
    ],
  ])('records a failed send when the offloaded body cannot be read (%s) and still throws', async (_, s3Error) => {
    mocks.getMailBody.mockRejectedValue(s3Error);
    await expect(
      deliver({ to: 'test@example.org', subject: 'Test', bodyRef: { key: 'queued-mail/x.json' }, ref })
    ).rejects.toThrow();
    expect(mocks.send).not.toHaveBeenCalled();
    expect(mocks.recordOutcome).toHaveBeenCalledExactlyOnceWith(ref, {
      ok: false,
      error: 'The queued message body could not be read',
    });
  });

  it('routes an incident alert ref to the write-back unchanged', async () => {
    const incidentRef = { kind: 'incidentAlert', incidentId: 'incident-1', alert: 'escalation' };
    await deliver({ to: 'test@example.org', subject: 'Test', body: 'Body', ref: incidentRef });
    expect(mocks.recordOutcome).toHaveBeenCalledExactlyOnceWith(incidentRef, {
      ok: true,
      at: expect.any(Date),
      messageId: 'synthetic-id',
    });
  });

  it('writes nothing back for mail published without a ref', async () => {
    await send();
    mocks.send.mockRejectedValueOnce(rejected()).mockRejectedValueOnce(throttled());
    await send();
    await expect(send()).rejects.toThrow();
    expect(mocks.recordOutcome).not.toHaveBeenCalled();
  });
});

describe('send-rate cap', () => {
  const ref = { kind: 'emailAttempt', attemptId: 'attempt-1' };

  it('takes a send slot on the shared key before handing the mail to the transport', async () => {
    await deliver({ to: 'test@example.org', subject: 'Test', body: 'Body', category: 'otc' });
    expect(mocks.acquire).toHaveBeenCalledExactlyOnceWith({
      key: 'email-send-rate',
      maxWaitMs: 8_000,
      retryForMs: 4_000,
    });
    expect(mocks.acquire.mock.invocationCallOrder[0]).toBeLessThan(mocks.send.mock.invocationCallOrder[0]);
  });

  it('holds campaign mail to a short slot horizon so transactional mail is never queued far behind it', async () => {
    await deliver({ to: 'test@example.org', subject: 'Test', body: 'Body', ref });
    expect(mocks.acquire).toHaveBeenCalledExactlyOnceWith({
      key: 'email-send-rate',
      maxWaitMs: CAMPAIGN_SEND_SLOT_HORIZON_MS,
      retryForMs: 12_000,
    });
    expect(CAMPAIGN_SEND_SLOT_HORIZON_MS).toBeLessThan(8_000);
  });

  it('rethrows a deferred transactional slot without sending or writing an outcome, so the event retries', async () => {
    mocks.acquire.mockRejectedValueOnce(new SendRateDeferredError('deferred'));
    await expect(deliver({ to: 'test@example.org', subject: 'Test', body: 'Body' })).rejects.toBeInstanceOf(
      SendRateDeferredError
    );
    expect(mocks.send).not.toHaveBeenCalled();
    expect(mocks.recordOutcome).not.toHaveBeenCalled();
  });

  it('fails a campaign attempt that is still deferred after its retry window instead of leaving it queued', async () => {
    mocks.acquire.mockRejectedValueOnce(new SendRateDeferredError('deferred'));
    await deliver({ to: 'test@example.org', subject: 'Test', body: 'Body', ref });
    expect(mocks.send).not.toHaveBeenCalled();
    expect(mocks.recordOutcome).toHaveBeenCalledExactlyOnceWith(
      ref,
      { ok: false, error: expect.any(String) },
      { requirePersistence: true }
    );
  });

  it('lets an unsent campaign event retry if its pacing failure cannot be recorded', async () => {
    const unavailable = new Error('database unavailable');
    mocks.acquire.mockRejectedValueOnce(new SendRateDeferredError('deferred'));
    mocks.recordOutcome.mockRejectedValueOnce(unavailable);

    await expect(deliver({ to: 'test@example.org', subject: 'Test', body: 'Body', ref })).rejects.toBe(unavailable);
    expect(mocks.send).not.toHaveBeenCalled();
  });

  it('takes no slot for a sink-domain recipient', async () => {
    vi.stubEnv('MAIL_SINK_DOMAINS', 'sink.example');
    await deliver({ to: 'a@sink.example', subject: 'Test', body: 'Body' });
    expect(mocks.acquire).not.toHaveBeenCalled();
  });

  it('paces the System Health test send too, and reports a deferral instead of sending', async () => {
    await handler({ mailTest: { to: 'qa@example.org' } });
    expect(mocks.acquire).toHaveBeenCalledOnce();
    mocks.acquire.mockRejectedValueOnce(new SendRateDeferredError('deferred'));
    mocks.sendTestEmail.mockClear();
    const result = await handler({ mailTest: { to: 'qa@example.org' } });
    expect(result).toMatchObject({ success: false, transport: 'ses' });
    expect(mocks.sendTestEmail).not.toHaveBeenCalled();
  });
});
