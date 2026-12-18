import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  findDueScheduledJobs: vi.fn(),
  update: vi.fn(),
  sendToQueue: vi.fn(),
  assertScheduledCampaignSendAllowed: vi.fn(),
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

vi.mock('sst', () => ({ Resource: { App: { stage: 'test' }, emailJobQueue: { url: 'queue://emailJobQueue' } } }));
vi.mock('@bike4mind/database', () => ({
  connectDB: vi.fn(),
  emailJobRepository: { findDueScheduledJobs: h.findDueScheduledJobs, update: h.update },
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

import { handler } from './emailCampaignScheduler';

const context = { awsRequestId: 'r1', functionName: 'emailCampaignScheduler' } as Parameters<typeof handler>[1];
const job = (id: string) => ({
  id,
  name: `Campaign ${id}`,
  category: 'newsletter',
  recipientFilter: { allUsers: true },
});

beforeEach(() => {
  vi.clearAllMocks();
  h.update.mockResolvedValue(undefined);
  h.sendToQueue.mockResolvedValue(undefined);
  h.assertScheduledCampaignSendAllowed.mockResolvedValue({ recipientCount: 3, internalOnly: false });
});

describe('emailCampaignScheduler handler', () => {
  it('runs the send checks before queueing a due campaign', async () => {
    h.findDueScheduledJobs.mockResolvedValue([job('job-1')]);

    await handler(undefined as never, context);

    expect(h.assertScheduledCampaignSendAllowed).toHaveBeenCalledWith(job('job-1'));
    expect(h.assertScheduledCampaignSendAllowed.mock.invocationCallOrder[0]).toBeLessThan(
      h.update.mock.invocationCallOrder[0]
    );
    expect(h.update).toHaveBeenCalledWith({ id: 'job-1', status: 'queued', startedBy: 'scheduler' });
    expect(h.sendToQueue).toHaveBeenCalledWith('queue://emailJobQueue', { jobId: 'job-1' });
  });

  it('marks a refused campaign failed, queues nothing for it, and carries on with the rest', async () => {
    h.findDueScheduledJobs.mockResolvedValue([job('refused'), job('ok')]);
    h.assertScheduledCampaignSendAllowed.mockRejectedValueOnce(new Error('no recipient count was confirmed'));

    await handler(undefined as never, context);

    expect(h.update).toHaveBeenCalledWith({ id: 'refused', status: 'failed' });
    expect(h.update).not.toHaveBeenCalledWith(expect.objectContaining({ id: 'refused', status: 'queued' }));
    expect(h.sendToQueue).toHaveBeenCalledTimes(1);
    expect(h.sendToQueue).toHaveBeenCalledWith('queue://emailJobQueue', { jobId: 'ok' });
  });
});
