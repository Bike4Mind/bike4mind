import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { EmailJobOverallStatus, EmailJobStatus, EmailSendStatus, NewsletterIssueSchema } from '@bike4mind/common';
import { Logger } from '@bike4mind/observability';

// Passthrough so `dispatch` is the raw (event, ctx, logger) handler - the queue is
// subscribed with batch.partialResponses: true, so dispatch's return value (the
// batchItemFailures contract) is what SQS actually reads.
vi.mock('@bike4mind/server-utils/queueHandlers/utils', () => ({
  dispatchWithLogger: (fn: (...args: unknown[]) => unknown) => fn,
}));

const mockFindJobById = vi.fn();
const mockFindTemplateById = vi.fn();
const mockFindAttemptById = vi.fn();
const mockIncrementCountsBy = vi.fn();
const mockUpdateJob = vi.fn();
const mockCompleteRun = vi.fn();
const mockUpdateCounts = vi.fn().mockResolvedValue(true);
const mockCountAttempts = vi.fn();
const sendMocks = vi.hoisted(() => ({
  publish: vi.fn(),
  smtpSendEmail: vi.fn(),
  claimForSend: vi.fn(),
  failSendBeforeClaim: vi.fn(),
  markSendAccepted: vi.fn(),
  markQueued: vi.fn(),
  recordOutcome: vi.fn(),
  markSendFailed: vi.fn(),
  findUserById: vi.fn(),
  cancelStaleManualTestBatch: vi.fn(),
}));

vi.mock('@bike4mind/database', () => ({
  emailJobRepository: {
    findById: (...args: unknown[]) => mockFindJobById(...args),
    incrementCountsBy: (...args: unknown[]) => mockIncrementCountsBy(...args),
    update: (...args: unknown[]) => mockUpdateJob(...args),
    completeRun: (...args: unknown[]) => mockCompleteRun(...args),
    updateCounts: (...args: unknown[]) => mockUpdateCounts(...args),
  },
  emailSendAttemptRepository: {
    findById: (...args: unknown[]) => mockFindAttemptById(...args),
    count: (...args: unknown[]) => mockCountAttempts(...args),
    claimForSend: sendMocks.claimForSend,
    failSendBeforeClaim: sendMocks.failSendBeforeClaim,
    markSendAccepted: sendMocks.markSendAccepted,
    markQueued: sendMocks.markQueued,
    recordDeliveryOutcome: sendMocks.recordOutcome,
    markSendFailed: sendMocks.markSendFailed,
    cancelStaleManualTestBatch: sendMocks.cancelStaleManualTestBatch,
  },
  emailTemplateRepository: {
    findById: (...args: unknown[]) => mockFindTemplateById(...args),
  },
  userRepository: { findById: sendMocks.findUserById },
  subscriberRepository: { findById: vi.fn() },
}));
vi.mock('@bike4mind/database/models/auth/UserModel', () => ({ userRepository: { findById: sendMocks.findUserById } }));
vi.mock('@bike4mind/database/models/auth/SubscriberModel', () => ({ subscriberRepository: { findById: vi.fn() } }));

// The real queuedMailer runs: the event bus is the seam, and the SMTP mailer must stay untouched.
vi.mock('@bike4mind/server-utils/utils/eventBus', () => ({
  EmailEvents: { Send: { publish: sendMocks.publish } },
}));
vi.mock('@bike4mind/server-utils/utils/mailer/index', () => ({
  default: { sendEmail: sendMocks.smtpSendEmail },
}));

// The sending policy comes from admin settings; the template's own fields are checked by the real resolveCampaignSender.
const resolveSendingPolicy = vi.hoisted(() => vi.fn());
vi.mock('@bike4mind/server-utils/utils/mailer/sender', async importOriginal => ({
  ...(await importOriginal<typeof import('@bike4mind/server-utils/utils/mailer/sender')>()),
  resolveSendingPolicy,
}));

// Bonus links and deadlines are read from the campaign's gear promotions (campaignPools.ts); none
// unless a test sets them.
const mockBonusVariables = vi.hoisted(() => vi.fn());
vi.mock('@bike4mind/server-utils/gearPromotions/campaignPools', async importOriginal => ({
  ...(await importOriginal<typeof import('@bike4mind/server-utils/gearPromotions/campaignPools')>()),
  campaignBonusVariables: mockBonusVariables,
}));

// The run summary has its own tests; here it only has to be the one Slack post a run makes.
const mockPostSummary = vi.hoisted(() => vi.fn());
vi.mock('@bike4mind/server-utils/email/campaignSlackSummary', () => ({ postCampaignRunSummary: mockPostSummary }));

const mockAcquireSlot = vi.hoisted(() => vi.fn());
vi.mock('@bike4mind/server-utils/utils/mailer/sendRateLimiter', () => ({
  acquireSendSlot: mockAcquireSlot,
  CAMPAIGN_RATE_SHARE: 0.8,
  EMAIL_PUBLISH_RATE_KEY: 'email-publish-rate',
  SendRateDeferredError: class SendRateDeferredError extends Error {},
}));
import { SendRateDeferredError } from '@bike4mind/server-utils/utils/mailer/sendRateLimiter';

const mockLogger = {
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  log: vi.fn(),
  updateMetadata: vi.fn(),
} as never;

import { buildSendingPolicy } from '@bike4mind/server-utils/utils/mailer/sender';
import { dispatch } from './emailBatch';
import { PREVIEW_TRACKING_TOKEN, renderCampaignForRecipient } from '@bike4mind/server-utils/email/renderCampaign';
import { renderNewsletterIssue } from '@bike4mind/server-utils/email/newsletter/renderNewsletterIssue';
import { SAMPLE_ISSUE, SAMPLE_RENDER_OPTIONS } from '@bike4mind/server-utils/email/newsletter/__fixtures__/sampleIssue';

function makeSqsEvent(messages: Array<{ messageId: string; body: Record<string, unknown> }>) {
  return {
    Records: messages.map(m => ({ messageId: m.messageId, body: JSON.stringify(m.body) })),
  } as never;
}

const basePayload = (jobId: string, attemptIds: string[]) => ({
  jobId,
  attemptIds,
  templateId: 'template-1',
  batchIndex: 0,
  totalBatches: 1,
});

describe('emailBatch dispatch', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resolveSendingPolicy.mockResolvedValue(buildSendingPolicy('Example <noreply@example.com>'));
    mockCountAttempts.mockResolvedValue(0);
    mockBonusVariables.mockResolvedValue({ gearLinks: {}, deadlines: {} });
  });

  it('skips a stale batch when the newsletter changes between the campaign and template reads', async () => {
    const job = { id: 'job-1', status: EmailJobStatus.FAILED, variables: {} };
    mockFindJobById.mockResolvedValueOnce(job).mockResolvedValueOnce({ ...job, newsletterRevision: 'newer' });
    mockFindTemplateById.mockResolvedValue({ id: 'template-1', newsletterIssueId: 'issue-1' });

    const result = await dispatch(
      makeSqsEvent([{ messageId: 'stale', body: basePayload(job.id, ['attempt-1']) }]),
      {} as never,
      mockLogger
    );

    expect(result).toEqual({ batchItemFailures: [] });
    expect(mockFindAttemptById).not.toHaveBeenCalled();
    expect(sendMocks.publish).not.toHaveBeenCalled();
  });

  it('reports only the failing record in batchItemFailures, still processing the rest', async () => {
    mockFindJobById.mockImplementation(async (jobId: string) => {
      if (jobId === 'job-bad') {
        throw new Error('db unavailable');
      }
      return { id: jobId, status: EmailJobStatus.PROCESSING, variables: {} };
    });
    mockFindTemplateById.mockResolvedValue({ id: 'template-1', subject: 'hi', htmlContent: '<p>hi</p>' });
    // No pending attempts -> the good record short-circuits before touching the mailer.
    mockFindAttemptById.mockResolvedValue(null);

    const event = makeSqsEvent([
      { messageId: 'msg-good', body: basePayload('job-good', ['attempt-1']) },
      { messageId: 'msg-bad', body: basePayload('job-bad', ['attempt-2']) },
    ]);

    const result = await dispatch(event, {} as never, mockLogger);

    expect(result).toEqual({ batchItemFailures: [{ itemIdentifier: 'msg-bad' }] });
  });

  it('retires a manual test batch when a non-newsletter campaign changed after fanout', async () => {
    const updatedAt = new Date('2026-03-01T09:59:00.000Z');
    const job = { id: 'job-1', status: EmailJobStatus.DRAFT, updatedAt, variables: {} };
    mockFindJobById
      .mockResolvedValueOnce(job)
      .mockResolvedValueOnce({ ...job, updatedAt: new Date('2026-03-01T10:00:00.000Z') });
    mockFindTemplateById.mockResolvedValue({ id: 'template-1' });

    const result = await dispatch(
      makeSqsEvent([
        {
          messageId: 'stale',
          body: { ...basePayload(job.id, ['attempt-1']), testJobUpdatedAt: updatedAt.toISOString() },
        },
      ]),
      {} as never,
      mockLogger
    );

    expect(result).toEqual({ batchItemFailures: [] });
    expect(sendMocks.cancelStaleManualTestBatch).toHaveBeenCalledExactlyOnceWith(job.id, ['attempt-1']);
    expect(sendMocks.publish).not.toHaveBeenCalled();
  });

  it('returns an empty batchItemFailures when every record succeeds', async () => {
    mockFindJobById.mockResolvedValue({ id: 'job-good', status: EmailJobStatus.PROCESSING, variables: {} });
    mockFindTemplateById.mockResolvedValue({ id: 'template-1', subject: 'hi', htmlContent: '<p>hi</p>' });
    mockFindAttemptById.mockResolvedValue(null);

    const event = makeSqsEvent([
      { messageId: 'msg-1', body: basePayload('job-good', ['attempt-1']) },
      { messageId: 'msg-2', body: basePayload('job-good', ['attempt-2']) },
    ]);

    const result = await dispatch(event, {} as never, mockLogger);

    expect(result).toEqual({ batchItemFailures: [] });
    expect(mockUpdateJob).not.toHaveBeenCalled();
  });
});

describe('emailBatch delivery through the event bus', () => {
  const pendingAttempt = (overrides: Record<string, unknown> = {}) => ({
    id: 'attempt-1',
    status: EmailSendStatus.PENDING,
    recipientEmail: 'to@example.org',
    recipientId: 'user-1',
    recipientType: 'user',
    trackingToken: 'tok-1',
    retryCount: 0,
    ...overrides,
  });

  const run = async (attemptIds = ['attempt-1']) => {
    const result = dispatch(
      makeSqsEvent([{ messageId: 'msg-1', body: basePayload('job-1', attemptIds) }]),
      {} as never,
      mockLogger
    );
    await vi.runAllTimersAsync();
    return result;
  };

  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    vi.stubEnv('APP_URL', 'https://app.example.com');
    vi.stubEnv('B4M_SELF_HOST', 'false');
    vi.spyOn(Logger, 'error').mockImplementation(() => {});
    resolveSendingPolicy.mockResolvedValue(buildSendingPolicy('Example <noreply@example.com>'));
    mockCountAttempts.mockResolvedValue(0);
    mockBonusVariables.mockResolvedValue({ gearLinks: {}, deadlines: {} });
    mockFindJobById.mockResolvedValue({ id: 'job-1', status: EmailJobStatus.PROCESSING, variables: {} });
    mockFindTemplateById.mockResolvedValue({
      id: 'template-1',
      subject: 'Hi {{userName}}',
      htmlContent: '<p>Hello {{userName}}</p>',
    });
    mockFindAttemptById.mockResolvedValue(pendingAttempt());
    sendMocks.findUserById.mockResolvedValue({ name: 'Ada Lovelace' });
    sendMocks.claimForSend.mockResolvedValue(true);
    sendMocks.failSendBeforeClaim.mockResolvedValue(true);
    sendMocks.markSendAccepted.mockResolvedValue(true);
    sendMocks.markQueued.mockResolvedValue(true);
    sendMocks.publish.mockResolvedValue({ FailedEntryCount: 0, Entries: [{ EventId: 'event-1' }] });
    mockAcquireSlot.mockResolvedValue(0);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it('fails the record and sends nothing when no sender is configured anywhere', async () => {
    resolveSendingPolicy.mockResolvedValue(buildSendingPolicy(''));

    await expect(run()).resolves.toEqual({ batchItemFailures: [{ itemIdentifier: 'msg-1' }] });
    expect(sendMocks.claimForSend).not.toHaveBeenCalled();
    expect(sendMocks.publish).not.toHaveBeenCalled();
  });

  it('records accepted mail and retries pending mail when the global sender disappears', async () => {
    const acceptedAt = new Date('2026-01-02T00:00:00Z');
    resolveSendingPolicy.mockResolvedValue(buildSendingPolicy(''));
    mockFindAttemptById.mockImplementation(async (attemptId: string) =>
      attemptId === 'attempt-1'
        ? pendingAttempt()
        : pendingAttempt({
            id: 'attempt-2',
            status: EmailSendStatus.PROCESSING,
            sendAccepted: { at: acceptedAt, queued: true },
          })
    );

    await expect(run(['attempt-1', 'attempt-2'])).resolves.toEqual({
      batchItemFailures: [{ itemIdentifier: 'msg-1' }],
    });
    expect(sendMocks.markQueued).toHaveBeenCalledExactlyOnceWith('attempt-2', {
      sentAt: acceptedAt,
      retryCount: 0,
    });
    expect(sendMocks.claimForSend).not.toHaveBeenCalled();
    expect(sendMocks.publish).not.toHaveBeenCalled();
  });

  it('sends exactly what the shared preview render produces for the same recipient, modulo the token', async () => {
    const template = {
      id: 'template-1',
      subject: 'Hi {{userFirstName}}, {{promo.code}}',
      preheader: 'Teaser {{promo.code}}',
      htmlContent:
        '<html><body><p>Hello {{userName}} ({{(x)}})</p><a href="https://example.com/a">a</a>' +
        '<a href="{{unsubscribeUrl}}">Unsubscribe</a> <a href="{{preferencesUrl}}">Preferences</a></body></html>',
    };
    const job = {
      id: 'job-1',
      status: EmailJobStatus.PROCESSING,
      variables: new Map([
        ['promo.code', 'SAVE$&10'],
        ['(x)', '<b>'],
      ]),
    };
    mockFindJobById.mockResolvedValue(job);
    mockFindTemplateById.mockResolvedValue(template);

    await expect(run()).resolves.toEqual({ batchItemFailures: [] });
    const sent = sendMocks.publish.mock.calls[0][0];

    const preview = await renderCampaignForRecipient({
      job,
      template: template as never,
      recipientId: 'user-1',
      recipientType: 'user',
      email: 'to@example.org',
      trackingToken: 'tok-1',
      baseUrl: 'https://app.example.com',
    });
    const untracked = await renderCampaignForRecipient({
      job,
      template: template as never,
      recipientId: 'user-1',
      recipientType: 'user',
      email: 'to@example.org',
      trackingToken: PREVIEW_TRACKING_TOKEN,
      baseUrl: 'https://app.example.com',
    });

    expect(sent.subject).toBe('Hi Ada, SAVE$&10');
    expect(sent.text.startsWith('Teaser SAVE$&10\n\n')).toBe(true);
    expect(sent.subject).toBe(preview.subject);
    expect(sent.body).toBe(preview.html);
    expect(sent.text).toBe(preview.text);
    expect(sent.body).toContain('href="https://app.example.com/email/unsubscribe#token=tok-1">Preferences');
    expect(untracked.html).not.toContain('/api/email/track/');
    expect(untracked.text).toBe(preview.text.split('tok-1').join(PREVIEW_TRACKING_TOKEN));
  });

  it("links {{webVersionUrl}} to the job's web version, with a value that cannot replace it", async () => {
    mockFindJobById.mockResolvedValue({
      id: 'job-1',
      status: EmailJobStatus.PROCESSING,
      variables: { webVersionUrl: 'https://evil.example' },
      webVersionToken: 'AbCdEfGhIjKlMnOpQrStUv',
    });
    mockFindTemplateById.mockResolvedValue({
      id: 'template-1',
      subject: 'S',
      htmlContent: '<body><a href="{{webVersionUrl}}">View online</a></body>',
      textContent: 'View online: {{webVersionUrl}}',
    });

    await expect(run()).resolves.toEqual({ batchItemFailures: [] });

    const sent = sendMocks.publish.mock.calls[0][0];
    const url = 'https://app.example.com/email/view/AbCdEfGhIjKlMnOpQrStUv';
    expect(sent.body).toContain(`href="${url}"`);
    expect(sent.body).not.toContain('/api/email/track/click/');
    expect(sent.text).toBe(`View online: ${url}`);
    expect(sent.body).not.toContain('evil.example');
  });

  it('sends a rendered newsletter issue exactly as the shared preview renders it', async () => {
    const issue = renderNewsletterIssue(NewsletterIssueSchema.parse(SAMPLE_ISSUE), SAMPLE_RENDER_OPTIONS);
    const template = {
      id: 'template-1',
      subject: issue.subject,
      preheader: issue.preheader,
      htmlContent: issue.html,
      textContent: issue.text,
    };
    const job = {
      id: 'job-1',
      status: EmailJobStatus.PROCESSING,
      variables: new Map<string, string>(),
      computedVariables: [{ key: 'offerEndsAt', kind: 'offerEndsAt' as const, offsetHours: 48 }],
      startedAt: new Date('2026-03-01T10:15:00Z'),
    };
    mockFindJobById.mockResolvedValue(job);
    mockFindTemplateById.mockResolvedValue(template);

    await expect(run()).resolves.toEqual({ batchItemFailures: [] });
    const sent = sendMocks.publish.mock.calls[0][0];

    const render = (trackingToken: string) =>
      renderCampaignForRecipient({
        job,
        template: template as never,
        recipientId: 'user-1',
        recipientType: 'user',
        email: 'to@example.org',
        trackingToken,
        baseUrl: 'https://app.example.com',
        sendStartedAt: job.startedAt,
      });
    const preview = await render('tok-1');
    const untracked = await render(PREVIEW_TRACKING_TOKEN);

    expect(sent.subject).toBe(preview.subject);
    expect(sent.body).toBe(preview.html);
    expect(sent.text).toBe(preview.text);
    expect(untracked.html).not.toContain('/api/email/track/');
    expect(sent.body + sent.text).not.toContain('{{');
    expect(sent.body).toContain('2026-03-03 10:15 UTC');
    expect(sent.body).toContain('href="https://app.example.com/email/unsubscribe#token=tok-1"');
    expect(sent.body.split(issue.preheader)).toHaveLength(2);
  });

  it('sends with the job subject override in place of the template subject', async () => {
    mockFindJobById.mockResolvedValue({
      id: 'job-1',
      status: EmailJobStatus.PROCESSING,
      variables: {},
      subject: 'Issue 1 for {{userName}}',
    });

    await expect(run()).resolves.toEqual({ batchItemFailures: [] });

    expect(sendMocks.publish.mock.calls[0][0].subject).toBe('Issue 1 for Ada Lovelace');
  });

  it('fills the campaign bonus deadlines in the sent mail', async () => {
    mockBonusVariables.mockResolvedValue({
      gearLinks: {},
      deadlines: { bonusEndsAt: 'Monday, December 21, 2026, 12:00 PM CT', 'bonusClaimBy:voice': 'Later CT' },
    });
    mockFindJobById.mockResolvedValue({
      id: 'job-1',
      status: EmailJobStatus.PROCESSING,
      variables: { offer: '{{details}}', details: 'Ends {{bonusEndsAt}}', bonusEndsAt: 'Old value' },
    });
    mockFindTemplateById.mockResolvedValue({
      id: 'template-1',
      subject: '{{offer}}',
      htmlContent: '<p>Claim by {{bonusClaimBy:voice}}</p>',
    });

    await expect(run()).resolves.toEqual({ batchItemFailures: [] });

    expect(mockBonusVariables).toHaveBeenCalledWith({ channel: 'email', id: 'job-1' }, 'https://app.example.com');
    expect(sendMocks.publish.mock.calls[0][0].subject).toBe('Ends Monday, December 21, 2026, 12:00 PM CT');
    expect(JSON.stringify(sendMocks.publish.mock.calls[0][0])).toContain('Claim by Later CT');
  });

  it('fails an unaccepted attempt before rendering when a queued campaign lost its bonus', async () => {
    mockFindTemplateById.mockResolvedValue({ id: 'template-1', subject: 'Ends {{bonusEndsAt}}', htmlContent: '' });

    await expect(run()).resolves.toEqual({ batchItemFailures: [] });

    expect(sendMocks.failSendBeforeClaim).toHaveBeenCalledExactlyOnceWith('attempt-1', {
      staleBefore: expect.any(Date),
      errorMessage: '[EMAIL_UNRESOLVED_BONUS_TOKEN] {{bonusEndsAt}}',
    });
    expect(sendMocks.findUserById).not.toHaveBeenCalled();
    expect(mockAcquireSlot).not.toHaveBeenCalled();
    expect(sendMocks.markSendFailed).not.toHaveBeenCalled();
    expect(sendMocks.publish).not.toHaveBeenCalled();
  });

  it('fails an attempt when personalization introduces an unresolved bonus token', async () => {
    sendMocks.findUserById.mockResolvedValue({ name: 'Ada {{bonusEndsAt}}' });

    await expect(run()).resolves.toEqual({ batchItemFailures: [] });

    expect(sendMocks.findUserById).toHaveBeenCalledWith('user-1');
    expect(sendMocks.failSendBeforeClaim).toHaveBeenCalledExactlyOnceWith(
      'attempt-1',
      expect.objectContaining({
        errorMessage: '[EMAIL_UNRESOLVED_BONUS_TOKEN] {{bonusEndsAt}}',
      })
    );
    expect(mockAcquireSlot).not.toHaveBeenCalled();
    expect(sendMocks.publish).not.toHaveBeenCalled();
  });

  it('redelivers the record when another invocation still owns the unresolved attempt', async () => {
    mockFindTemplateById.mockResolvedValue({ id: 'template-1', subject: 'Ends {{bonusEndsAt}}', htmlContent: '' });
    mockFindAttemptById.mockResolvedValue(pendingAttempt({ status: EmailSendStatus.PROCESSING }));
    sendMocks.failSendBeforeClaim.mockResolvedValue(false);

    await expect(run()).resolves.toEqual({ batchItemFailures: [{ itemIdentifier: 'msg-1' }] });

    expect(sendMocks.failSendBeforeClaim).toHaveBeenCalledOnce();
    expect(sendMocks.markSendFailed).not.toHaveBeenCalled();
    expect(sendMocks.publish).not.toHaveBeenCalled();
  });

  it('finishes recording an accepted send even if the campaign later lost its bonus', async () => {
    const at = new Date('2026-01-02T00:00:00Z');
    mockFindTemplateById.mockResolvedValue({ id: 'template-1', subject: 'Ends {{bonusEndsAt}}', htmlContent: '' });
    mockFindAttemptById.mockResolvedValue(
      pendingAttempt({ status: EmailSendStatus.PROCESSING, sendAccepted: { at, queued: true } })
    );

    await expect(run()).resolves.toEqual({ batchItemFailures: [] });

    expect(sendMocks.markQueued).toHaveBeenCalledExactlyOnceWith('attempt-1', { sentAt: at, retryCount: 0 });
    expect(sendMocks.failSendBeforeClaim).not.toHaveBeenCalled();
    expect(sendMocks.publish).not.toHaveBeenCalled();
  });

  it('retries when APP_URL is missing, without failing the attempt for bonus content', async () => {
    vi.stubEnv('APP_URL', undefined);
    mockFindTemplateById.mockResolvedValue({ id: 'template-1', subject: 'Ends {{bonusEndsAt}}', htmlContent: '' });

    await expect(run()).resolves.toEqual({ batchItemFailures: [{ itemIdentifier: 'msg-1' }] });

    expect(mockBonusVariables).not.toHaveBeenCalled();
    expect(sendMocks.failSendBeforeClaim).not.toHaveBeenCalled();
    expect(sendMocks.publish).not.toHaveBeenCalled();
  });

  it.each([
    { kind: 'claimed send', testRequestedAt: undefined, expected: 'Ends 2026-03-03 10:15 UTC' },
    { kind: 'manual test', testRequestedAt: new Date('2026-04-01T09:15:00Z'), expected: 'Ends 2026-04-03 09:15 UTC' },
  ])('anchors an offer end rule to the $kind start time', async ({ testRequestedAt, expected }) => {
    mockFindJobById.mockResolvedValue({
      id: 'job-1',
      status: EmailJobStatus.PROCESSING,
      variables: {},
      subject: 'Ends {{ends}}',
      computedVariables: [{ key: 'ends', kind: 'offerEndsAt', offsetHours: 48 }],
      startedAt: new Date('2026-03-01T10:15:00Z'),
      lastSentAt: new Date('2026-02-01T08:00:00Z'),
    });
    if (testRequestedAt) mockFindAttemptById.mockResolvedValue(pendingAttempt({ isTestEmail: true, testRequestedAt }));

    await expect(run()).resolves.toEqual({ batchItemFailures: [] });

    expect(sendMocks.publish.mock.calls[0][0].subject).toBe(expected);
    if (testRequestedAt) expect(mockCountAttempts).not.toHaveBeenCalled();
  });

  it.each([undefined, '', '   '])('keeps the template subject when the job override is %j', async subject => {
    mockFindJobById.mockResolvedValue({ id: 'job-1', status: EmailJobStatus.PROCESSING, variables: {}, subject });

    await expect(run()).resolves.toEqual({ batchItemFailures: [] });

    expect(sendMocks.publish.mock.calls[0][0].subject).toBe('Hi Ada Lovelace');
  });

  it('publishes the rendered mail with its attempt ref and marks the attempt queued', async () => {
    mockCountAttempts.mockImplementation(async (filter: { status?: unknown }) => {
      if (filter.status === undefined) return 1;
      const statuses = (filter.status as { $in?: string[] }).$in ?? [filter.status];
      return statuses.includes(EmailSendStatus.QUEUED) ? 1 : 0;
    });
    mockCompleteRun.mockResolvedValue(true);

    await expect(run()).resolves.toEqual({ batchItemFailures: [] });

    expect(sendMocks.publish).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        to: 'to@example.org',
        subject: 'Hi Ada Lovelace',
        body: expect.stringContaining('Hello Ada Lovelace'),
        ref: { kind: 'emailAttempt', attemptId: 'attempt-1' },
        mirror: false,
        logRecipient: false,
      })
    );
    expect(mockPostSummary).toHaveBeenCalledTimes(1);
    expect(sendMocks.publish.mock.calls[0][0].body).toContain('/api/email/track/open/tok-1');
    expect(sendMocks.publish.mock.calls[0][0].text).toBe('Hello Ada Lovelace');
    expect(sendMocks.publish.mock.calls[0][0].headers).toEqual({
      'List-Unsubscribe': '<https://app.example.com/api/email/one-click-unsubscribe?token=tok-1>',
      'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
    });
    expect(sendMocks.publish.mock.calls[0][0]).not.toHaveProperty('from');
    expect(sendMocks.publish.mock.calls[0][0]).not.toHaveProperty('replyTo');
    expect(sendMocks.smtpSendEmail).not.toHaveBeenCalled();
    expect(sendMocks.claimForSend).toHaveBeenCalledExactlyOnceWith(
      'attempt-1',
      expect.objectContaining({ renderedSubject: 'Hi Ada Lovelace' })
    );
    expect(sendMocks.claimForSend.mock.invocationCallOrder[0]).toBeLessThan(
      sendMocks.publish.mock.invocationCallOrder[0]
    );
    expect(sendMocks.markQueued).toHaveBeenCalledWith('attempt-1', expect.objectContaining({ retryCount: 0 }));
    expect(sendMocks.recordOutcome).not.toHaveBeenCalled();
    expect(mockIncrementCountsBy).not.toHaveBeenCalled();
    expect(mockCompleteRun).toHaveBeenCalledWith(
      'job-1',
      undefined,
      undefined,
      expect.objectContaining({ sentCount: 1, failedCount: 0, overallStatus: EmailJobOverallStatus.COMPLETE })
    );
  });

  it("sends from the template's sender fields", async () => {
    mockFindTemplateById.mockResolvedValue({
      id: 'template-1',
      subject: 'Hi',
      htmlContent: '<p>Hello</p>',
      fromName: 'Product team',
      fromAddress: 'news@example.com',
      replyTo: 'hello@example.com',
    });

    await run();

    expect(sendMocks.publish).toHaveBeenCalledWith(
      expect.objectContaining({ from: '"Product team" <news@example.com>', replyTo: 'hello@example.com' })
    );
  });

  it('sends a name alone under the global address', async () => {
    mockFindTemplateById.mockResolvedValue({
      id: 'template-1',
      subject: 'Hi',
      htmlContent: '<p>Hello</p>',
      fromName: 'News',
    });

    await run();

    expect(sendMocks.publish).toHaveBeenCalledWith(expect.objectContaining({ from: '"News" <noreply@example.com>' }));
  });

  it('drops a name alone when the global sender domain is blocked, sending from the global sender', async () => {
    vi.spyOn(Logger, 'warn').mockImplementation(() => {});
    resolveSendingPolicy.mockResolvedValue(
      buildSendingPolicy('Example <noreply@example.com>', { blocked: ['example.com'] })
    );
    mockFindTemplateById.mockResolvedValue({
      id: 'template-1',
      subject: 'Hi',
      htmlContent: '<p>Hello</p>',
      fromName: 'News',
      replyTo: 'hello@example.net',
    });

    await run();

    expect(sendMocks.publish).toHaveBeenCalledOnce();
    expect(sendMocks.publish.mock.calls[0][0]).not.toHaveProperty('from');
    expect(sendMocks.publish.mock.calls[0][0]).not.toHaveProperty('replyTo');
  });

  it('drops a template address whose domain was removed from the sending domains since it was saved', async () => {
    vi.spyOn(Logger, 'warn').mockImplementation(() => {});
    mockFindTemplateById.mockResolvedValue({
      id: 'template-1',
      subject: 'Hi',
      htmlContent: '<p>Hello</p>',
      fromAddress: 'news@example.org',
    });

    await run();

    expect(sendMocks.publish).toHaveBeenCalledOnce();
    expect(sendMocks.publish.mock.calls[0][0]).not.toHaveProperty('from');
  });

  it('sends from a template address on a configured sending domain', async () => {
    resolveSendingPolicy.mockResolvedValue(
      buildSendingPolicy('Example <noreply@example.com>', { allowed: ['example.org'] })
    );
    mockFindTemplateById.mockResolvedValue({
      id: 'template-1',
      subject: 'Hi',
      htmlContent: '<p>Hello</p>',
      fromAddress: 'news@example.org',
    });

    await run();

    expect(sendMocks.publish).toHaveBeenCalledWith(expect.objectContaining({ from: 'news@example.org' }));
  });

  it('sends from an allowed template address when there is no global sender', async () => {
    resolveSendingPolicy.mockResolvedValue(buildSendingPolicy('', { allowed: ['example.org'] }));
    mockFindTemplateById.mockResolvedValue({
      id: 'template-1',
      subject: 'Hi',
      htmlContent: '<p>Hello</p>',
      fromAddress: 'news@example.org',
    });

    await expect(run()).resolves.toEqual({ batchItemFailures: [] });

    expect(sendMocks.publish).toHaveBeenCalledWith(expect.objectContaining({ from: 'news@example.org' }));
  });

  it('falls back to the global sender when the template address is off the sending domain', async () => {
    vi.spyOn(Logger, 'warn').mockImplementation(() => {});
    mockFindTemplateById.mockResolvedValue({
      id: 'template-1',
      subject: 'Hi',
      htmlContent: '<p>Hello</p>',
      fromAddress: 'news@attacker.test',
    });

    await run();

    expect(sendMocks.publish).toHaveBeenCalledOnce();
    expect(sendMocks.publish.mock.calls[0][0]).not.toHaveProperty('from');
  });

  it('records a self-host send as sent, since that result is the delivery itself', async () => {
    vi.stubEnv('B4M_SELF_HOST', 'true');
    sendMocks.smtpSendEmail.mockResolvedValue({ messageId: 'smtp-1' });

    await run();

    expect(sendMocks.publish).not.toHaveBeenCalled();
    expect(sendMocks.recordOutcome).toHaveBeenCalledWith(
      'attempt-1',
      { ok: true, at: expect.any(Date) },
      { retryCount: 0 }
    );
    expect(sendMocks.markQueued).not.toHaveBeenCalled();
  });

  it('keeps going when the worker already wrote the outcome before the queue write', async () => {
    sendMocks.markQueued.mockResolvedValue(false);

    await expect(run()).resolves.toEqual({ batchItemFailures: [] });

    expect(sendMocks.publish).toHaveBeenCalledTimes(1);
  });

  it('prefixes the subject on a test send', async () => {
    mockFindAttemptById.mockResolvedValue(pendingAttempt({ testSubjectIndicator: true }));

    await run();

    expect(sendMocks.publish).toHaveBeenCalledWith(expect.objectContaining({ subject: '[TEST] Hi Ada Lovelace' }));
  });

  it('retries a publish that fails and marks the attempt queued once one goes through', async () => {
    sendMocks.publish.mockRejectedValueOnce(new Error('bus unreachable'));

    await run();

    expect(sendMocks.publish).toHaveBeenCalledTimes(2);
    expect(sendMocks.markQueued).toHaveBeenCalledWith('attempt-1', expect.objectContaining({ retryCount: 1 }));
  });

  const loggedText = () =>
    JSON.stringify(
      [mockLogger.info, mockLogger.warn, mockLogger.error, mockLogger.log].flatMap(
        fn => (fn as ReturnType<typeof vi.fn>).mock.calls
      )
    );

  it('keeps the recipient address out of the logs when a publish succeeds after a retry', async () => {
    sendMocks.publish.mockRejectedValueOnce(new Error('bus unreachable'));

    await run();

    const logged = loggedText();
    expect(logged).not.toContain('to@example.org');
    expect(logged).toContain('Retry 1/3 for attempt attempt-1');
    expect(logged).toContain('Email for attempt attempt-1 succeeded after 1 retries');
  });

  it('keeps the recipient address out of the logs when every publish is rejected', async () => {
    sendMocks.publish.mockRejectedValue(new Error('bus unreachable'));

    await run();

    const logged = loggedText();
    expect(logged).not.toContain('to@example.org');
    expect(logged).toContain('Failed to send attempt attempt-1 after 3 attempts');
  });

  it('marks the attempt failed when every publish is rejected', async () => {
    sendMocks.publish.mockRejectedValue(new Error('bus unreachable'));

    await expect(run()).resolves.toEqual({ batchItemFailures: [] });

    expect(sendMocks.publish).toHaveBeenCalledTimes(3);
    expect(sendMocks.markSendFailed).toHaveBeenCalledWith(
      'attempt-1',
      expect.objectContaining({
        errorMessage: expect.stringContaining('Failed after 3 attempts'),
        retryCount: 3,
      })
    );
    expect(sendMocks.smtpSendEmail).not.toHaveBeenCalled();
    expect(sendMocks.markQueued).not.toHaveBeenCalled();
  });

  it('marks the attempt failed when the bus rejects the entry without throwing', async () => {
    sendMocks.publish.mockResolvedValue({
      FailedEntryCount: 1,
      Entries: [{ ErrorCode: 'ThrottlingException', ErrorMessage: 'slow down' }],
    });

    await run();

    expect(sendMocks.publish).toHaveBeenCalledTimes(3);
    expect(sendMocks.markSendFailed).toHaveBeenCalledWith(
      'attempt-1',
      expect.objectContaining({ errorMessage: expect.stringContaining('Failed after 3 attempts') })
    );
  });
  it('sends once when the status write fails after the mail was accepted, retrying only the write', async () => {
    sendMocks.markQueued.mockRejectedValueOnce(new Error('write conflict')).mockResolvedValue(true);

    await expect(run()).resolves.toEqual({ batchItemFailures: [] });

    expect(sendMocks.publish).toHaveBeenCalledTimes(1);
    expect(sendMocks.markQueued).toHaveBeenCalledTimes(2);
    expect(sendMocks.markSendFailed).not.toHaveBeenCalled();
  });

  it('keeps one send and fails the record when every status write fails, leaving a sent marker', async () => {
    sendMocks.markQueued.mockRejectedValue(new Error('db unavailable'));

    await expect(run()).resolves.toEqual({ batchItemFailures: [{ itemIdentifier: 'msg-1' }] });

    expect(sendMocks.publish).toHaveBeenCalledTimes(1);
    expect(sendMocks.markQueued).toHaveBeenCalledTimes(3);
    expect(sendMocks.markSendAccepted).toHaveBeenCalledExactlyOnceWith('attempt-1', {
      at: expect.any(Date),
      queued: true,
    });
    expect(sendMocks.markSendFailed).not.toHaveBeenCalled();
  });

  it.each(['Example <noreply@example.com>', ''])(
    'finishes an accepted send on redelivery with global From %j',
    async globalFrom => {
      const acceptedAt = new Date('2026-01-02T00:00:00Z');
      resolveSendingPolicy.mockResolvedValue(buildSendingPolicy(globalFrom));
      mockFindAttemptById.mockResolvedValue(
        pendingAttempt({ status: EmailSendStatus.PROCESSING, sendAccepted: { at: acceptedAt, queued: true } })
      );

      await expect(run()).resolves.toEqual({ batchItemFailures: [] });

      expect(sendMocks.publish).not.toHaveBeenCalled();
      expect(sendMocks.claimForSend).not.toHaveBeenCalled();
      expect(sendMocks.markQueued).toHaveBeenCalledExactlyOnceWith('attempt-1', { sentAt: acceptedAt, retryCount: 0 });
    }
  );

  it('sends a stale PROCESSING attempt on redelivery once its lease is reclaimed', async () => {
    mockFindAttemptById.mockResolvedValue(pendingAttempt({ status: EmailSendStatus.PROCESSING }));

    await expect(run()).resolves.toEqual({ batchItemFailures: [] });

    expect(sendMocks.claimForSend).toHaveBeenCalledWith(
      'attempt-1',
      expect.objectContaining({ staleBefore: expect.any(Date) })
    );
    expect(sendMocks.publish).toHaveBeenCalledTimes(1);
    expect(sendMocks.markQueued).toHaveBeenCalledTimes(1);
  });

  it('does not send an attempt another invocation holds, and fails the record so it is retried', async () => {
    mockFindAttemptById.mockResolvedValue(pendingAttempt({ status: EmailSendStatus.PROCESSING }));
    sendMocks.claimForSend.mockResolvedValue(false);

    await expect(run()).resolves.toEqual({ batchItemFailures: [{ itemIdentifier: 'msg-1' }] });

    expect(sendMocks.publish).not.toHaveBeenCalled();
    expect(sendMocks.markQueued).not.toHaveBeenCalled();
    expect(sendMocks.markSendFailed).not.toHaveBeenCalled();
  });

  it('paces each publish on the publish-rate key before claiming the attempt', async () => {
    await expect(run()).resolves.toEqual({ batchItemFailures: [] });

    expect(mockAcquireSlot).toHaveBeenCalledExactlyOnceWith({
      key: 'email-publish-rate',
      maxWaitMs: 20_000,
      rateShare: 0.8,
    });
    expect(mockAcquireSlot.mock.invocationCallOrder[0]).toBeLessThan(
      sendMocks.claimForSend.mock.invocationCallOrder[0]
    );
    expect(sendMocks.publish).toHaveBeenCalledOnce();
  });

  it('redelivers a pace-deferred attempt without claiming it or recording a send failure', async () => {
    mockAcquireSlot.mockRejectedValueOnce(new SendRateDeferredError('deferred'));

    await expect(run()).resolves.toEqual({ batchItemFailures: [{ itemIdentifier: 'msg-1' }] });

    expect(sendMocks.claimForSend).not.toHaveBeenCalled();
    expect(sendMocks.publish).not.toHaveBeenCalled();
    expect(sendMocks.markSendFailed).not.toHaveBeenCalled();
  });

  it('redelivers the original record and only publishes the deferred attempt on retry', async () => {
    const event = makeSqsEvent([{ messageId: 'msg-1', body: basePayload('job-1', ['attempt-1', 'attempt-2']) }]);
    const queued = new Set<string>();
    mockFindAttemptById.mockImplementation(async (id: string) =>
      pendingAttempt({ id, ...(queued.has(id) && { status: EmailSendStatus.QUEUED }) })
    );
    sendMocks.markQueued.mockImplementation(async (id: string) => {
      queued.add(id);
      return true;
    });
    mockAcquireSlot.mockResolvedValueOnce(0).mockRejectedValueOnce(new SendRateDeferredError('deferred'));

    await expect(dispatch(event, {} as never, mockLogger)).resolves.toEqual({
      batchItemFailures: [{ itemIdentifier: 'msg-1' }],
    });
    expect([...queued]).toEqual(['attempt-1']);

    await expect(dispatch(event, {} as never, mockLogger)).resolves.toEqual({ batchItemFailures: [] });
    expect([...queued]).toEqual(['attempt-1', 'attempt-2']);
    expect(sendMocks.publish.mock.calls).toEqual([
      [expect.objectContaining({ ref: { kind: 'emailAttempt', attemptId: 'attempt-1' } })],
      [expect.objectContaining({ ref: { kind: 'emailAttempt', attemptId: 'attempt-2' } })],
    ]);
  });

  it('stops taking slots once the invocation runs short of time and leaves the rest unclaimed for redelivery', async () => {
    const result = dispatch(
      makeSqsEvent([{ messageId: 'msg-1', body: basePayload('job-1', ['attempt-1']) }]),
      { getRemainingTimeInMillis: () => 25_000 } as never,
      mockLogger
    );
    await vi.runAllTimersAsync();

    await expect(result).resolves.toEqual({ batchItemFailures: [{ itemIdentifier: 'msg-1' }] });
    expect(mockAcquireSlot).not.toHaveBeenCalled();
    expect(sendMocks.claimForSend).not.toHaveBeenCalled();
  });

  it('bounds each slot wait by the time the invocation has left', async () => {
    const result = dispatch(
      makeSqsEvent([{ messageId: 'msg-1', body: basePayload('job-1', ['attempt-1']) }]),
      { getRemainingTimeInMillis: () => 40_000 } as never,
      mockLogger
    );
    await vi.runAllTimersAsync();

    await expect(result).resolves.toEqual({ batchItemFailures: [] });
    expect(mockAcquireSlot).toHaveBeenCalledWith(expect.objectContaining({ maxWaitMs: 10_000 }));
  });

  it('skips an attempt that moved on before it could be claimed', async () => {
    sendMocks.claimForSend.mockResolvedValue(false);
    mockFindAttemptById
      .mockResolvedValueOnce(pendingAttempt())
      .mockResolvedValue(pendingAttempt({ status: EmailSendStatus.QUEUED }));

    await expect(run()).resolves.toEqual({ batchItemFailures: [] });

    expect(sendMocks.publish).not.toHaveBeenCalled();
  });
});
