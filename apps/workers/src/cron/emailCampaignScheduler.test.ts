import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  findDueScheduledJobs: vi.fn(),
  claimScheduledForQueue: vi.fn(),
  transitionStatus: vi.fn(),
  failRefusedSchedule: vi.fn(),
  sendToQueue: vi.fn(),
  assertScheduledCampaignSendAllowed: vi.fn(),
  assertBonusTokensResolvable: vi.fn(),
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

vi.mock('sst', () => ({ Resource: { App: { stage: 'test' }, emailJobQueue: { url: 'queue://emailJobQueue' } } }));
vi.mock('@bike4mind/database', () => ({
  connectDB: vi.fn(),
  emailJobRepository: {
    findDueScheduledJobs: h.findDueScheduledJobs,
    claimScheduledForQueue: h.claimScheduledForQueue,
    transitionStatus: h.transitionStatus,
    failRefusedSchedule: h.failRefusedSchedule,
  },
}));
vi.mock('@bike4mind/observability', () => ({
  Logger: class {
    withMetadata() {
      return h.logger;
    }
  },
}));
vi.mock('@bike4mind/server-utils/utils/config', () => ({ Config: { MONGODB_URI: 'mongodb://host/%STAGE%' } }));
vi.mock('@bike4mind/server-utils/utils/sqs', () => ({ sendToQueue: h.sendToQueue }));
vi.mock('@bike4mind/server-utils/email/campaignSendSafeguards', () => ({
  assertScheduledCampaignSendAllowed: h.assertScheduledCampaignSendAllowed,
  assertBonusTokensResolvable: h.assertBonusTokensResolvable,
}));

import { BadRequestError, ConflictError } from '@bike4mind/server-utils/utils/errors';
import { handler } from './emailCampaignScheduler';

const context = { awsRequestId: 'r1', functionName: 'emailCampaignScheduler' } as Parameters<typeof handler>[1];
const updatedAt = new Date('2026-01-01T00:00:00Z');
const job = (id: string) => ({
  id,
  name: `Campaign ${id}`,
  category: 'newsletter',
  recipientFilter: { allUsers: true },
  updatedAt,
});
const claimed = (id: string) => ({ ...job(id), status: 'queued' });

beforeEach(() => {
  vi.clearAllMocks();
  h.claimScheduledForQueue.mockImplementation(async (id: string) => claimed(id));
  h.transitionStatus.mockResolvedValue(true);
  h.failRefusedSchedule.mockResolvedValue(true);
  h.sendToQueue.mockResolvedValue(undefined);
  h.assertScheduledCampaignSendAllowed.mockResolvedValue({ recipientCount: 3, internalOnly: false });
  h.assertBonusTokensResolvable.mockResolvedValue(undefined);
});

describe('emailCampaignScheduler handler', () => {
  it('runs the send checks before claiming a due real campaign, then queues it as a real send', async () => {
    h.findDueScheduledJobs.mockResolvedValue([job('job-1')]);

    await handler(undefined as never, context);

    expect(h.assertScheduledCampaignSendAllowed).toHaveBeenCalledWith(expect.objectContaining({ id: 'job-1' }));
    expect(h.assertScheduledCampaignSendAllowed.mock.invocationCallOrder[0]).toBeLessThan(
      h.claimScheduledForQueue.mock.invocationCallOrder[0]
    );
    expect(h.claimScheduledForQueue).toHaveBeenCalledWith('job-1', updatedAt);
    expect(h.claimScheduledForQueue.mock.invocationCallOrder[0]).toBeLessThan(
      h.sendToQueue.mock.invocationCallOrder[0]
    );
    expect(h.transitionStatus).not.toHaveBeenCalled();
    expect(h.failRefusedSchedule).not.toHaveBeenCalled();
    expect(h.sendToQueue).toHaveBeenCalledWith('queue://emailJobQueue', {
      jobId: 'job-1',
      triggeredBy: 'scheduler',
      staffOnly: false,
    });
  });

  it('queues a due test-mode campaign as a test send to its test addresses only', async () => {
    const testJob = {
      ...job('job-t'),
      newsletterRevision: '0e32cc1b-ac9d-4776-a364-4f5bde053e15',
      isTestMode: true,
      testEmailAddresses: ['qa@staff.example', 'qa@staff.example', 'dev@staff.example'],
    };
    h.findDueScheduledJobs.mockResolvedValue([testJob]);
    h.claimScheduledForQueue.mockResolvedValueOnce({ ...testJob, status: 'queued' });
    h.assertScheduledCampaignSendAllowed.mockResolvedValue({ recipientCount: null, internalOnly: false });

    await handler(undefined as never, context);

    expect(h.assertScheduledCampaignSendAllowed).toHaveBeenCalledWith(testJob);
    expect(h.sendToQueue).toHaveBeenCalledWith('queue://emailJobQueue', {
      jobId: 'job-t',
      newsletterRevision: testJob.newsletterRevision,
      testMode: true,
      testRecipients: ['qa@staff.example', 'dev@staff.example'],
      testSubjectIndicator: true,
      triggeredBy: 'scheduler',
      staffOnly: false,
    });
  });

  it('hands an internal-only check result to the orchestrator as a staff-only restriction', async () => {
    h.findDueScheduledJobs.mockResolvedValue([job('job-1')]);
    h.assertScheduledCampaignSendAllowed.mockResolvedValue({ recipientCount: 2, internalOnly: true });

    await handler(undefined as never, context);

    expect(h.sendToQueue).toHaveBeenCalledWith(
      'queue://emailJobQueue',
      expect.objectContaining({ jobId: 'job-1', staffOnly: true })
    );
  });

  it('skips a campaign whose claim returns null without queueing it', async () => {
    h.findDueScheduledJobs.mockResolvedValue([job('edited'), job('ok')]);
    h.claimScheduledForQueue.mockResolvedValueOnce(null);

    await handler(undefined as never, context);

    expect(h.sendToQueue).toHaveBeenCalledTimes(1);
    expect(h.sendToQueue).toHaveBeenCalledWith('queue://emailJobQueue', {
      jobId: 'ok',
      triggeredBy: 'scheduler',
      staffOnly: false,
    });
  });

  it.each([new BadRequestError('no recipient count was confirmed'), new ConflictError('already sent')])(
    'conditionally marks a refused campaign failed, never claims it, and carries on with the rest',
    async refusal => {
      h.findDueScheduledJobs.mockResolvedValue([job('refused'), job('ok')]);
      h.assertScheduledCampaignSendAllowed.mockRejectedValueOnce(refusal);

      await handler(undefined as never, context);

      expect(h.failRefusedSchedule).toHaveBeenCalledWith(expect.objectContaining({ id: 'refused', updatedAt }));
      expect(h.claimScheduledForQueue).not.toHaveBeenCalledWith('refused', expect.anything());
      expect(h.sendToQueue).toHaveBeenCalledTimes(1);
      expect(h.sendToQueue).toHaveBeenCalledWith('queue://emailJobQueue', {
        jobId: 'ok',
        triggeredBy: 'scheduler',
        staffOnly: false,
      });
    }
  );

  it('marks a due campaign failed, never claiming it, when a bonus token it uses no longer resolves', async () => {
    h.findDueScheduledJobs.mockResolvedValue([job('bonus-gone'), job('ok')]);
    h.assertBonusTokensResolvable.mockRejectedValueOnce(new BadRequestError('no bonus fills {{bonusEndsAt}}'));

    await handler(undefined as never, context);

    expect(h.assertBonusTokensResolvable).toHaveBeenCalledWith(expect.objectContaining({ id: 'bonus-gone' }));
    expect(h.failRefusedSchedule).toHaveBeenCalledWith(expect.objectContaining({ id: 'bonus-gone', updatedAt }));
    expect(h.claimScheduledForQueue).not.toHaveBeenCalledWith('bonus-gone', expect.anything());
    expect(h.sendToQueue).toHaveBeenCalledTimes(1);
  });

  it('leaves a campaign scheduled, with no write and no claim, when the checks error for a non-refusal reason', async () => {
    h.findDueScheduledJobs.mockResolvedValue([job('flaky')]);
    h.assertScheduledCampaignSendAllowed.mockRejectedValueOnce(new Error('connection timed out'));

    await handler(undefined as never, context);

    expect(h.transitionStatus).not.toHaveBeenCalled();
    expect(h.failRefusedSchedule).not.toHaveBeenCalled();
    expect(h.claimScheduledForQueue).not.toHaveBeenCalled();
    expect(h.sendToQueue).not.toHaveBeenCalled();
  });

  it('returns a claimed campaign to scheduled when enqueueing throws', async () => {
    h.findDueScheduledJobs.mockResolvedValue([job('unsent')]);
    h.sendToQueue.mockRejectedValueOnce(new Error('sqs down'));

    await handler(undefined as never, context);

    expect(h.transitionStatus).toHaveBeenCalledWith('unsent', 'queued', 'scheduled');
  });
});
