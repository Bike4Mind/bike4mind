import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  findDueScheduledJobs: vi.fn(),
  claimScheduledForQueue: vi.fn(),
  transitionStatus: vi.fn(),
  sendToQueue: vi.fn(),
  assertScheduledCampaignSendAllowed: vi.fn(),
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

vi.mock('sst', () => ({ Resource: { App: { stage: 'test' }, emailJobQueue: { url: 'queue://emailJobQueue' } } }));
vi.mock('@bike4mind/database', () => ({
  connectDB: vi.fn(),
  emailJobRepository: {
    findDueScheduledJobs: h.findDueScheduledJobs,
    claimScheduledForQueue: h.claimScheduledForQueue,
    transitionStatus: h.transitionStatus,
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
}));

import { BadRequestError, ConflictError } from '@bike4mind/server-utils/utils/errors';
import { handler } from './emailCampaignScheduler';

const context = { awsRequestId: 'r1', functionName: 'emailCampaignScheduler' } as Parameters<typeof handler>[1];
const job = (id: string) => ({
  id,
  name: `Campaign ${id}`,
  category: 'newsletter',
  recipientFilter: { allUsers: true },
});
const claimed = (id: string) => ({ ...job(id), status: 'queued' });

beforeEach(() => {
  vi.clearAllMocks();
  h.claimScheduledForQueue.mockImplementation(async (id: string) => claimed(id));
  h.transitionStatus.mockResolvedValue(true);
  h.sendToQueue.mockResolvedValue(undefined);
  h.assertScheduledCampaignSendAllowed.mockResolvedValue({ recipientCount: 3, internalOnly: false });
});

describe('emailCampaignScheduler handler', () => {
  it('claims a due campaign before running the send checks, then queues it', async () => {
    h.findDueScheduledJobs.mockResolvedValue([job('job-1')]);

    await handler(undefined as never, context);

    expect(h.claimScheduledForQueue).toHaveBeenCalledWith('job-1');
    expect(h.claimScheduledForQueue.mock.invocationCallOrder[0]).toBeLessThan(
      h.assertScheduledCampaignSendAllowed.mock.invocationCallOrder[0]
    );
    expect(h.assertScheduledCampaignSendAllowed).toHaveBeenCalledWith(expect.objectContaining({ id: 'job-1' }));
    expect(h.transitionStatus).not.toHaveBeenCalled();
    expect(h.sendToQueue).toHaveBeenCalledWith('queue://emailJobQueue', { jobId: 'job-1' });
  });

  it('skips a campaign whose claim fails without checking or queueing it', async () => {
    h.findDueScheduledJobs.mockResolvedValue([job('cancelled'), job('ok')]);
    h.claimScheduledForQueue.mockResolvedValueOnce(null);

    await handler(undefined as never, context);

    expect(h.assertScheduledCampaignSendAllowed).toHaveBeenCalledTimes(1);
    expect(h.sendToQueue).toHaveBeenCalledTimes(1);
    expect(h.sendToQueue).toHaveBeenCalledWith('queue://emailJobQueue', { jobId: 'ok' });
  });

  it.each([new BadRequestError('no recipient count was confirmed'), new ConflictError('already sent')])(
    'marks a refused campaign failed, queues nothing for it, and carries on with the rest',
    async refusal => {
      h.findDueScheduledJobs.mockResolvedValue([job('refused'), job('ok')]);
      h.assertScheduledCampaignSendAllowed.mockRejectedValueOnce(refusal);

      await handler(undefined as never, context);

      expect(h.transitionStatus).toHaveBeenCalledWith('refused', 'queued', 'failed');
      expect(h.sendToQueue).toHaveBeenCalledTimes(1);
      expect(h.sendToQueue).toHaveBeenCalledWith('queue://emailJobQueue', { jobId: 'ok' });
    }
  );

  it('returns a campaign to scheduled when the checks error for a non-refusal reason', async () => {
    h.findDueScheduledJobs.mockResolvedValue([job('flaky')]);
    h.assertScheduledCampaignSendAllowed.mockRejectedValueOnce(new Error('connection timed out'));

    await handler(undefined as never, context);

    expect(h.transitionStatus).toHaveBeenCalledWith('flaky', 'queued', 'scheduled');
    expect(h.transitionStatus).not.toHaveBeenCalledWith('flaky', 'queued', 'failed');
    expect(h.sendToQueue).not.toHaveBeenCalled();
  });
});
