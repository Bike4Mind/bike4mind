import { beforeEach, describe, expect, it, vi } from 'vitest';
import { EmailJobOverallStatus, EmailJobStatus, EmailSendStatus } from '@bike4mind/common';

const mocks = vi.hoisted(() => ({
  findJob: vi.fn(),
  updateCounts: vi.fn(),
  completeRun: vi.fn(),
  count: vi.fn(),
  postSummary: vi.fn(),
  recomputePools: vi.fn(),
}));
vi.mock('./campaignSlackSummary', () => ({ postCampaignRunSummary: mocks.postSummary }));
vi.mock('../gearPromotions/campaignPools', () => ({ recomputeCampaignPoolsSafely: mocks.recomputePools }));
vi.mock('@bike4mind/database', () => ({
  emailJobRepository: { findById: mocks.findJob, updateCounts: mocks.updateCounts, completeRun: mocks.completeRun },
  emailSendAttemptRepository: { count: mocks.count },
}));

import { reconcileEmailJob } from './reconcileEmailJob';

type CountFilter = { status?: EmailSendStatus | { $in: EmailSendStatus[] }; createdAt?: unknown };

// Counts the statuses a filter names in a fixed attempt list, the way countDocuments would.
function withAttempts(statuses: EmailSendStatus[], currentRunAttempts = statuses.length) {
  mocks.count.mockImplementation(async ({ status, createdAt }: CountFilter) => {
    if (!status) return createdAt ? currentRunAttempts : statuses.length;
    const wanted = typeof status === 'string' ? [status] : status.$in;
    return statuses.filter(s => wanted.includes(s)).length;
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.findJob.mockResolvedValue({ id: 'job-1', status: EmailJobStatus.PROCESSING });
  mocks.completeRun.mockResolvedValue(true);
  mocks.updateCounts.mockResolvedValue(true);
});

describe('reconcileEmailJob', () => {
  it('completes a job whose attempts are all queued or sent', async () => {
    withAttempts([EmailSendStatus.QUEUED, EmailSendStatus.OPENED]);
    await reconcileEmailJob('job-1');
    expect(mocks.completeRun).toHaveBeenCalledWith(
      'job-1',
      undefined,
      undefined,
      expect.objectContaining({ sentCount: 2, failedCount: 0, overallStatus: EmailJobOverallStatus.COMPLETE })
    );
    expect(mocks.updateCounts).not.toHaveBeenCalled();
  });

  it('turns a completed job PARTIAL when a late worker result fails one attempt, keeping its completedAt', async () => {
    const completedAt = new Date('2026-01-01T00:00:00Z');
    mocks.findJob.mockResolvedValue({ id: 'job-1', status: EmailJobStatus.COMPLETED, completedAt });
    withAttempts([EmailSendStatus.SENT, EmailSendStatus.FAILED]);
    await reconcileEmailJob('job-1');
    expect(mocks.completeRun).toHaveBeenCalledWith(
      'job-1',
      undefined,
      undefined,
      expect.objectContaining({
        sentCount: 1,
        failedCount: 1,
        overallStatus: EmailJobOverallStatus.PARTIAL,
        completedAt,
      })
    );
  });

  it('stamps a fresh completedAt when a rerun finishes', async () => {
    const completedAt = new Date('2026-01-01T00:00:00Z');
    mocks.findJob.mockResolvedValue({ id: 'job-1', status: EmailJobStatus.PROCESSING, completedAt });
    withAttempts([EmailSendStatus.SENT]);
    await reconcileEmailJob('job-1');
    expect(mocks.completeRun.mock.calls[0][3].completedAt).not.toBe(completedAt);
  });

  it('marks the job FAILED when nothing was sent', async () => {
    withAttempts([EmailSendStatus.FAILED, EmailSendStatus.BOUNCED]);
    await reconcileEmailJob('job-1');
    expect(mocks.completeRun).toHaveBeenCalledWith(
      'job-1',
      undefined,
      undefined,
      expect.objectContaining({ overallStatus: EmailJobOverallStatus.FAILED })
    );
  });

  it('only updates counts while an attempt is still pending', async () => {
    withAttempts([EmailSendStatus.SENT, EmailSendStatus.PENDING]);
    await reconcileEmailJob('job-1');
    expect(mocks.completeRun).not.toHaveBeenCalled();
    expect(mocks.updateCounts).toHaveBeenCalledWith('job-1', undefined, {
      sentCount: 1,
      failedCount: 0,
      cancelledCount: 0,
    });
  });

  it('never moves a cancelled job back to completed', async () => {
    mocks.findJob.mockResolvedValue({ id: 'job-1', status: EmailJobStatus.CANCELLED });
    withAttempts([EmailSendStatus.SENT, EmailSendStatus.CANCELLED]);
    await reconcileEmailJob('job-1');
    expect(mocks.completeRun).not.toHaveBeenCalled();
    expect(mocks.updateCounts).toHaveBeenCalledWith('job-1', undefined, {
      sentCount: 1,
      failedCount: 0,
      cancelledCount: 1,
    });
  });

  it('falls back to a counts-only write when the conditional completion does not match', async () => {
    mocks.completeRun.mockResolvedValue(false);
    withAttempts([EmailSendStatus.SENT]);
    await reconcileEmailJob('job-1');
    expect(mocks.updateCounts).toHaveBeenCalledWith('job-1', undefined, {
      sentCount: 1,
      failedCount: 0,
      cancelledCount: 0,
    });
  });

  it('does not close a newer send that has no attempts yet', async () => {
    const lastSentAt = new Date('2026-01-05T00:00:00Z');
    mocks.findJob.mockResolvedValue({
      id: 'job-1',
      status: EmailJobStatus.COMPLETED,
      overallStatus: EmailJobOverallStatus.SENDING,
      lastSentAt,
    });
    withAttempts([EmailSendStatus.SENT], 0);
    await reconcileEmailJob('job-1');
    expect(mocks.completeRun).not.toHaveBeenCalled();
    expect(mocks.count).toHaveBeenCalledWith({
      jobId: 'job-1',
      createdAt: { $gte: lastSentAt },
      testRequestedAt: null,
    });
  });

  it('reads and writes again when another recount advanced the job version first', async () => {
    let statuses = [EmailSendStatus.SENT, EmailSendStatus.PROCESSING];
    mocks.count.mockImplementation(async ({ status }: CountFilter) => {
      if (!status) return statuses.length;
      const wanted = typeof status === 'string' ? [status] : status.$in;
      return statuses.filter(s => wanted.includes(s)).length;
    });
    mocks.findJob
      .mockResolvedValueOnce({ id: 'job-1', status: EmailJobStatus.PROCESSING, __v: 4 })
      .mockResolvedValue({ id: 'job-1', status: EmailJobStatus.PROCESSING, __v: 5 });
    mocks.updateCounts.mockImplementationOnce(async () => {
      statuses = [EmailSendStatus.SENT, EmailSendStatus.FAILED];
      return false;
    });
    await reconcileEmailJob('job-1');
    expect(mocks.updateCounts).toHaveBeenCalledExactlyOnceWith('job-1', 4, {
      sentCount: 1,
      failedCount: 0,
      cancelledCount: 0,
    });
    expect(mocks.completeRun).toHaveBeenCalledExactlyOnceWith(
      'job-1',
      undefined,
      5,
      expect.objectContaining({ sentCount: 1, failedCount: 1, overallStatus: EmailJobOverallStatus.PARTIAL })
    );
  });

  it('writes once when no other recount raced it', async () => {
    withAttempts([EmailSendStatus.SENT, EmailSendStatus.FAILED]);
    await reconcileEmailJob('job-1');
    expect(mocks.completeRun).toHaveBeenCalledTimes(1);
    expect(mocks.findJob).toHaveBeenCalledTimes(1);
  });

  describe('Slack summary', () => {
    it('posts one summary, with counts, when the recount completes the run', async () => {
      withAttempts([EmailSendStatus.QUEUED, EmailSendStatus.FAILED]);
      await reconcileEmailJob('job-1');
      expect(mocks.postSummary).toHaveBeenCalledTimes(1);
      expect(mocks.postSummary).toHaveBeenCalledWith(expect.objectContaining({ id: 'job-1' }), {
        sentCount: 1,
        failedCount: 1,
        cancelledCount: 0,
        overallStatus: EmailJobOverallStatus.PARTIAL,
      });
    });

    it('posts once for a run however many recounts follow its completion', async () => {
      const job = { id: 'job-1', status: EmailJobStatus.PROCESSING };
      mocks.findJob.mockImplementation(async () => ({ ...job }));
      mocks.completeRun.mockImplementation(async () => {
        job.status = EmailJobStatus.COMPLETED;
        return true;
      });
      withAttempts(Array.from({ length: 842 }, () => EmailSendStatus.QUEUED));
      for (let batch = 0; batch < 34; batch++) await reconcileEmailJob('job-1');
      expect(mocks.postSummary).toHaveBeenCalledTimes(1);
      // The campaign's bonuses are re-capped on the delivered count once per completed run too.
      expect(mocks.recomputePools).toHaveBeenCalledTimes(1);
      expect(mocks.recomputePools).toHaveBeenCalledWith({ channel: 'email', id: 'job-1' });
    });

    it("counts only this run's attempts in the summary, while the job keeps its lifetime totals", async () => {
      const lastSentAt = new Date('2026-01-02T00:00:00Z');
      mocks.findJob.mockResolvedValue({ id: 'job-1', status: EmailJobStatus.PROCESSING, lastSentAt });
      // One earlier real email plus one email in this run: lifetime 2 sent, this run 1 sent.
      mocks.count.mockImplementation(async ({ status, createdAt }: CountFilter) => {
        if (!status) return createdAt ? 1 : 2;
        const wanted = typeof status === 'string' ? [status] : status.$in;
        if (!wanted.includes(EmailSendStatus.SENT)) return 0;
        return createdAt ? 1 : 2;
      });
      await reconcileEmailJob('job-1');
      expect(mocks.completeRun).toHaveBeenCalledWith(
        'job-1',
        lastSentAt,
        undefined,
        expect.objectContaining({ sentCount: 2 })
      );
      expect(mocks.postSummary).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'job-1' }),
        expect.objectContaining({ sentCount: 1, failedCount: 0, cancelledCount: 0 })
      );
    });

    it('posts nothing while attempts are still in flight', async () => {
      withAttempts([EmailSendStatus.QUEUED, EmailSendStatus.PENDING]);
      await reconcileEmailJob('job-1');
      expect(mocks.postSummary).not.toHaveBeenCalled();
    });

    it('posts nothing when the completion write loses its race', async () => {
      mocks.completeRun.mockResolvedValue(false);
      withAttempts([EmailSendStatus.QUEUED]);
      await reconcileEmailJob('job-1');
      expect(mocks.postSummary).not.toHaveBeenCalled();
    });
  });
});

describe('reconcileEmailJob with test attempts', () => {
  type Attempt = { status: EmailSendStatus; isTestEmail: boolean; testRequestedAt?: Date; createdAt?: Date };
  type Filter = Omit<CountFilter, 'createdAt'> & {
    isTestEmail?: { $ne: true } | true;
    testRequestedAt?: null;
    createdAt?: { $gte: Date };
  };

  function withMixedAttempts(attempts: Attempt[]) {
    mocks.count.mockImplementation(async ({ status, isTestEmail, testRequestedAt, createdAt }: Filter) => {
      const wanted = !status ? undefined : typeof status === 'string' ? [status] : status.$in;
      return attempts.filter(
        a =>
          (isTestEmail === undefined || a.isTestEmail === (isTestEmail === true)) &&
          (testRequestedAt !== null || a.testRequestedAt === undefined) &&
          (!createdAt || (a.createdAt && a.createdAt >= createdAt.$gte)) &&
          (!wanted || wanted.includes(a.status))
      ).length;
    });
  }

  it('leaves a draft with only test attempts a draft', async () => {
    mocks.findJob.mockResolvedValue({ id: 'job-1', status: EmailJobStatus.DRAFT });
    withMixedAttempts([{ status: EmailSendStatus.SENT, isTestEmail: true }]);

    await reconcileEmailJob('job-1');

    expect(mocks.completeRun).not.toHaveBeenCalled();
    expect(mocks.updateCounts).toHaveBeenCalledWith('job-1', undefined, {
      sentCount: 0,
      failedCount: 0,
      cancelledCount: 0,
    });
  });

  it('counts only real attempts as sent in a real run', async () => {
    withMixedAttempts([
      { status: EmailSendStatus.SENT, isTestEmail: false },
      { status: EmailSendStatus.SENT, isTestEmail: true },
    ]);

    await reconcileEmailJob('job-1');

    expect(mocks.completeRun).toHaveBeenCalledWith(
      'job-1',
      undefined,
      undefined,
      expect.objectContaining({ sentCount: 1, overallStatus: EmailJobOverallStatus.COMPLETE })
    );
  });

  it('still completes a job a test send claimed before tests stopped claiming it', async () => {
    mocks.findJob.mockResolvedValue({
      id: 'job-1',
      status: EmailJobStatus.DRAFT,
      overallStatus: EmailJobOverallStatus.SENDING,
    });
    withMixedAttempts([{ status: EmailSendStatus.FAILED, isTestEmail: true }]);

    await reconcileEmailJob('job-1');

    expect(mocks.completeRun).toHaveBeenCalledWith(
      'job-1',
      undefined,
      undefined,
      expect.objectContaining({ sentCount: 0, failedCount: 0, overallStatus: EmailJobOverallStatus.FAILED })
    );
  });

  it.each([EmailJobStatus.DRAFT, EmailJobStatus.SCHEDULED])(
    'preserves a %s campaign and its version when a manual test finishes',
    async status => {
      mocks.findJob.mockResolvedValue({
        id: 'job-1',
        status,
        __v: 4,
        sentCount: 1,
        failedCount: 0,
        cancelledCount: 0,
      });
      withMixedAttempts([
        { status: EmailSendStatus.SENT, isTestEmail: false },
        { status: EmailSendStatus.FAILED, isTestEmail: true, testRequestedAt: new Date() },
      ]);

      await reconcileEmailJob('job-1');

      expect(mocks.completeRun).not.toHaveBeenCalled();
      expect(mocks.updateCounts).not.toHaveBeenCalled();
      expect(mocks.postSummary).not.toHaveBeenCalled();
    }
  );

  it.each([EmailJobStatus.DRAFT, EmailJobStatus.QUEUED])(
    'does not complete a real claim with status %s before its own attempts exist',
    async status => {
      const startedAt = new Date('2026-01-05T00:00:00Z');
      mocks.findJob.mockResolvedValue({
        id: 'job-1',
        status,
        overallStatus: status === EmailJobStatus.DRAFT ? EmailJobOverallStatus.SENDING : EmailJobOverallStatus.DRAFT,
        startedAt,
      });
      withMixedAttempts([
        { status: EmailSendStatus.SENT, isTestEmail: true, testRequestedAt: startedAt, createdAt: startedAt },
        { status: EmailSendStatus.SENT, isTestEmail: false, createdAt: new Date('2026-01-04T00:00:00Z') },
      ]);

      await reconcileEmailJob('job-1');

      expect(mocks.completeRun).not.toHaveBeenCalled();
    }
  );

  it('completes a real run while a manual test is pending', async () => {
    withMixedAttempts([
      { status: EmailSendStatus.SENT, isTestEmail: false },
      { status: EmailSendStatus.PENDING, isTestEmail: true, testRequestedAt: new Date() },
    ]);

    await reconcileEmailJob('job-1');

    expect(mocks.completeRun).toHaveBeenCalledExactlyOnceWith(
      'job-1',
      undefined,
      undefined,
      expect.objectContaining({ sentCount: 1 })
    );
  });
});
