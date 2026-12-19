import { describe, it, expect, vi, beforeEach } from 'vitest';
import { EmailSendStatus } from '@bike4mind/common';

vi.mock('@bike4mind/server-utils/queueHandlers/utils', () => ({
  dispatchWithLogger: (fn: (...args: unknown[]) => unknown) => fn,
}));

const mocks = vi.hoisted(() => ({
  suppress: vi.fn(),
  recordFeedback: vi.fn(),
  reconcileEmailJob: vi.fn(),
}));

vi.mock('@bike4mind/database', () => ({
  emailPreferencesRepository: { suppress: mocks.suppress },
  emailSendAttemptRepository: { recordFeedback: mocks.recordFeedback },
}));
vi.mock('@bike4mind/server-utils/email/reconcileEmailJob', () => ({ reconcileEmailJob: mocks.reconcileEmailJob }));

import { dispatch, processSesFeedback } from './sesFeedback';

const ADDRESS = 'reader@example.org';
const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), updateMetadata: vi.fn() };
const now = new Date('2026-12-18T00:00:00Z');

const bounceEvent = (bounceType: string, bounceSubType = 'General') =>
  JSON.stringify({
    eventType: 'Bounce',
    mail: { messageId: 'ses-msg-1', timestamp: '2026-12-18T00:00:00.000Z', destination: [ADDRESS] },
    bounce: {
      bounceType,
      bounceSubType,
      bouncedRecipients: [{ emailAddress: ADDRESS, status: '5.1.1' }],
      timestamp: '2026-12-18T00:01:00.000Z',
      feedbackId: 'fb-bounce-1',
    },
  });

const complaintEvent = JSON.stringify({
  eventType: 'Complaint',
  mail: { messageId: 'ses-msg-2', destination: [ADDRESS] },
  complaint: {
    complainedRecipients: [{ emailAddress: ADDRESS }],
    complaintFeedbackType: 'abuse',
    timestamp: '2026-12-18T00:02:00.000Z',
    feedbackId: 'fb-complaint-1',
  },
});

const loggedText = () => [...logger.info.mock.calls, ...logger.warn.mock.calls].flat().join('\n');

beforeEach(() => {
  vi.clearAllMocks();
  mocks.recordFeedback.mockResolvedValue({ jobId: 'job-1', applied: true });
});

describe('processSesFeedback', () => {
  it('suppresses the address and marks the attempt BOUNCED on a permanent bounce', async () => {
    const outcome = await processSesFeedback(bounceEvent('Permanent'), logger, now);

    expect(outcome).toEqual({ result: 'recorded', kind: 'bounce', suppressed: 1, attempt: 'updated' });
    expect(mocks.suppress).toHaveBeenCalledWith(ADDRESS, 'bounce', new Date('2026-12-18T00:01:00.000Z'));
    expect(mocks.recordFeedback).toHaveBeenCalledWith(
      'ses-msg-1',
      expect.objectContaining({ kind: 'bounce', type: 'Permanent', subType: 'General', feedbackId: 'fb-bounce-1' }),
      EmailSendStatus.BOUNCED
    );
    expect(mocks.reconcileEmailJob).toHaveBeenCalledWith('job-1');
    expect(loggedText()).not.toContain(ADDRESS);
  });

  it.each(['Transient', 'Undetermined'])('only records a %s bounce: no suppression, no status', async type => {
    const outcome = await processSesFeedback(bounceEvent(type, 'MailboxFull'), logger, now);

    expect(outcome).toMatchObject({ result: 'recorded', kind: 'bounce', suppressed: 0 });
    expect(mocks.suppress).not.toHaveBeenCalled();
    expect(mocks.recordFeedback).toHaveBeenCalledWith('ses-msg-1', expect.objectContaining({ type }), undefined);
    expect(mocks.reconcileEmailJob).not.toHaveBeenCalled();
  });

  it('suppresses the address and marks the attempt COMPLAINED on a complaint', async () => {
    const outcome = await processSesFeedback(complaintEvent, logger, now);

    expect(outcome).toEqual({ result: 'recorded', kind: 'complaint', suppressed: 1, attempt: 'updated' });
    expect(mocks.suppress).toHaveBeenCalledWith(ADDRESS, 'complaint', new Date('2026-12-18T00:02:00.000Z'));
    expect(mocks.recordFeedback).toHaveBeenCalledWith(
      'ses-msg-2',
      expect.objectContaining({ kind: 'complaint', type: 'abuse', feedbackId: 'fb-complaint-1' }),
      EmailSendStatus.COMPLAINED
    );
    expect(mocks.reconcileEmailJob).toHaveBeenCalledWith('job-1');
  });

  it('reads the EventBridge envelope the rule delivers, as well as a bare SES event', async () => {
    const envelope = JSON.stringify({
      version: '0',
      'detail-type': 'Email Complaint Received',
      source: 'aws.ses',
      detail: JSON.parse(complaintEvent),
    });
    await expect(processSesFeedback(envelope, logger, now)).resolves.toMatchObject({ kind: 'complaint' });
  });

  it('drops an EventBridge event from another source as malformed', async () => {
    const envelope = JSON.stringify({ source: 'aws.s3', detail: JSON.parse(complaintEvent) });
    await expect(processSesFeedback(envelope, logger, now)).resolves.toEqual({ result: 'malformed' });
    expect(mocks.suppress).not.toHaveBeenCalled();
  });

  it('on a duplicate delivery writes no new status but recounts the job again (idempotent)', async () => {
    mocks.recordFeedback.mockResolvedValue({ jobId: 'job-1', applied: false });

    const outcome = await processSesFeedback(bounceEvent('Permanent'), logger, now);

    // suppress is itself idempotent (EmailPreferencesRepository.suppress keeps the first reason).
    expect(outcome).toMatchObject({ result: 'recorded', attempt: 'already-recorded' });
    expect(mocks.reconcileEmailJob).toHaveBeenCalledExactlyOnceWith('job-1');
  });

  it('corrects the job totals on retry when the recount failed after the status write', async () => {
    mocks.recordFeedback
      .mockResolvedValueOnce({ jobId: 'job-1', applied: true })
      .mockResolvedValueOnce({ jobId: 'job-1', applied: false });
    mocks.reconcileEmailJob.mockRejectedValueOnce(new Error('db down'));

    await expect(processSesFeedback(complaintEvent, logger, now)).rejects.toThrow('db down');
    await expect(processSesFeedback(complaintEvent, logger, now)).resolves.toMatchObject({
      attempt: 'already-recorded',
    });

    expect(mocks.reconcileEmailJob).toHaveBeenCalledTimes(2);
    expect(mocks.reconcileEmailJob).toHaveBeenLastCalledWith('job-1');
  });

  it('still suppresses when the message id matches no campaign attempt', async () => {
    mocks.recordFeedback.mockResolvedValue(null);

    await processSesFeedback(complaintEvent, logger, now);

    expect(mocks.suppress).toHaveBeenCalledTimes(1);
    expect(mocks.reconcileEmailJob).not.toHaveBeenCalled();
    expect(loggedText()).toContain('not-matched');
    expect(loggedText()).not.toContain(ADDRESS);
  });

  it.each([
    ['not JSON', 'not json'],
    ['missing mail', JSON.stringify({ eventType: 'Bounce' })],
    ['bounce without recipients', JSON.stringify({ eventType: 'Bounce', mail: { messageId: 'm' }, bounce: {} })],
  ])('acknowledges a malformed record (%s) without writing', async (_label, body) => {
    await expect(processSesFeedback(body, logger, now)).resolves.toEqual({ result: 'malformed' });
    expect(mocks.suppress).not.toHaveBeenCalled();
    expect(mocks.recordFeedback).not.toHaveBeenCalled();
  });

  it('ignores other event types', async () => {
    const delivery = JSON.stringify({ eventType: 'Delivery', mail: { messageId: 'm', destination: [ADDRESS] } });
    await expect(processSesFeedback(delivery, logger, now)).resolves.toEqual({
      result: 'ignored',
      eventType: 'Delivery',
    });
    expect(mocks.suppress).not.toHaveBeenCalled();
    expect(loggedText()).not.toContain(ADDRESS);
  });
});

describe('dispatch', () => {
  it('reports only the record whose write failed, so SQS retries just that one', async () => {
    mocks.suppress.mockRejectedValueOnce(new Error('db down'));
    const event = {
      Records: [
        { messageId: 'sqs-1', body: bounceEvent('Permanent') },
        { messageId: 'sqs-2', body: complaintEvent },
      ],
    };

    const result = await (dispatch as unknown as (e: unknown, c: unknown, l: unknown) => Promise<unknown>)(
      event,
      {},
      logger
    );

    expect(result).toEqual({ batchItemFailures: [{ itemIdentifier: 'sqs-1' }] });
  });
});
