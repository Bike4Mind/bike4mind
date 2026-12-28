import { describe, it, expect, beforeAll, afterAll, afterEach } from 'vitest';
import mongoose from 'mongoose';
import { EmailCategory, EmailJobOverallStatus, EmailJobStatus, type NewsletterIssue } from '@bike4mind/common';
import { createMongoServer } from '../../../__test__/createMongoServer';
import { EmailJob, emailJobRepository } from './EmailJobModel';

let server: Awaited<ReturnType<typeof createMongoServer>>;

beforeAll(async () => {
  server = await createMongoServer();
  await mongoose.connect(server.getUri());
}, 60000);

afterAll(async () => {
  await mongoose.disconnect();
  await server?.stop();
}, 60000);

afterEach(async () => {
  await EmailJob.deleteMany({});
});

const createJob = (status: EmailJobStatus) =>
  EmailJob.create({
    name: 'Launch',
    templateId: 'tpl-1',
    category: EmailCategory.MARKETING,
    status,
    createdBy: 'admin-1',
  });

describe('EmailJobRepository.updateIfCurrent', () => {
  it('refuses to write draft content after the scheduler claims the job', async () => {
    const job = await createJob(EmailJobStatus.DRAFT);
    const originalRevision = new Date('2026-01-01T00:00:00Z');
    await EmailJob.updateOne({ _id: job.id }, { $set: { updatedAt: originalRevision } }, { timestamps: false });
    const draft = (await emailJobRepository.findById(job.id))!;

    const scheduled = await emailJobRepository.claimForSchedule(job.id, draft.updatedAt, {});
    expect(scheduled?.updatedAt.getTime()).toBeGreaterThan(originalRevision.getTime());
    expect(await emailJobRepository.updateIfCurrent(draft, { subject: 'Late edit' })).toBeNull();
    expect((await emailJobRepository.findById(job.id))?.subject).toBeUndefined();
  });

  it('refuses a same-status update after a manual send claim', async () => {
    const job = await createJob(EmailJobStatus.DRAFT);
    const draft = (await emailJobRepository.findById(job.id))!;
    const sending = await emailJobRepository.claimForSending(job.id);
    expect(sending?.status).toBe(draft.status);
    expect(await emailJobRepository.updateIfCurrent(draft, { subject: 'Late edit' })).toBeNull();
  });

  it('accepts a legacy job without a timestamp once and rejects that same stale snapshot', async () => {
    const job = await createJob(EmailJobStatus.DRAFT);
    await EmailJob.updateOne({ _id: job.id }, { $unset: { updatedAt: '' } }, { timestamps: false });
    const draft = (await emailJobRepository.findById(job.id))!;
    expect(draft.updatedAt).toBeUndefined();

    const updated = await emailJobRepository.updateIfCurrent(draft, { subject: 'First edit' });
    expect(updated?.subject).toBe('First edit');
    expect(updated?.updatedAt).toBeInstanceOf(Date);
    expect(await emailJobRepository.updateIfCurrent(draft, { subject: 'Late edit' })).toBeNull();
  });
});

describe('EmailJobRepository.claimForStart', () => {
  it('moves a draft job to queued and records who started it', async () => {
    const job = await createJob(EmailJobStatus.DRAFT);

    const claimed = await emailJobRepository.claimForStart(job.id, { startedBy: 'admin-1' });

    expect(claimed?.status).toBe(EmailJobStatus.QUEUED);
    expect(claimed?.startedBy).toBe('admin-1');
  });

  it('returns null and leaves a job that was already started untouched', async () => {
    const job = await createJob(EmailJobStatus.QUEUED);

    const claimed = await emailJobRepository.claimForStart(job.id, { startedBy: 'admin-2' });

    expect(claimed).toBeNull();
    const stored = await EmailJob.findById(job.id);
    expect(stored?.status).toBe(EmailJobStatus.QUEUED);
    expect(stored?.startedBy).toBeUndefined();
  });

  it('returns null for a draft job a manual send has claimed', async () => {
    const job = await createJob(EmailJobStatus.DRAFT);
    await emailJobRepository.claimForSending(job.id, { startedAt: new Date() });

    expect(await emailJobRepository.claimForStart(job.id, { startedBy: 'admin-3' })).toBeNull();
    expect((await EmailJob.findById(job.id))?.status).toBe(EmailJobStatus.DRAFT);
  });

  it('returns null for a missing job', async () => {
    const claimed = await emailJobRepository.claimForStart(new mongoose.Types.ObjectId().toString());

    expect(claimed).toBeNull();
  });
});

describe('EmailJobRepository.claimForSending', () => {
  it('claims a draft job and stamps the run anchor', async () => {
    const job = await createJob(EmailJobStatus.DRAFT);
    const startedAt = new Date('2026-01-02T03:04:05Z');

    const claimed = await emailJobRepository.claimForSending(job.id, { startedAt });

    expect(claimed?.overallStatus).toBe(EmailJobOverallStatus.SENDING);
    expect(claimed?.startedAt?.toISOString()).toBe(startedAt.toISOString());
  });

  it.each([EmailJobStatus.QUEUED, EmailJobStatus.PROCESSING])(
    'returns null and keeps startedAt for a %s run started by /start or the scheduler',
    async status => {
      const job = await createJob(status);
      const originalStart = new Date('2026-01-01T00:00:00Z');
      await EmailJob.updateOne({ _id: job.id }, { $set: { startedAt: originalStart } });

      const claimed = await emailJobRepository.claimForSending(job.id, { startedAt: new Date() });

      expect(claimed).toBeNull();
      const stored = await EmailJob.findById(job.id);
      expect(stored?.startedAt?.toISOString()).toBe(originalStart.toISOString());
      expect(stored?.overallStatus).not.toBe(EmailJobOverallStatus.SENDING);
    }
  );
});

describe('EmailJobRepository.completeRun', () => {
  const recount = {
    sentCount: 2,
    failedCount: 0,
    cancelledCount: 0,
    overallStatus: EmailJobOverallStatus.COMPLETE,
    completedAt: new Date('2026-01-02T00:00:00Z'),
  };

  it('completes the run whose lastSentAt it read', async () => {
    const lastSentAt = new Date('2026-01-01T00:00:00Z');
    const job = await createJob(EmailJobStatus.PROCESSING);
    await EmailJob.updateOne({ _id: job.id }, { $set: { lastSentAt } });

    expect(await emailJobRepository.completeRun(job.id, lastSentAt, 0, recount)).toBe(true);
    const stored = await EmailJob.findById(job.id);
    expect(stored?.status).toBe(EmailJobStatus.COMPLETED);
    expect(stored?.sentCount).toBe(2);
  });

  it('completes a job that was never claimed through a send (no lastSentAt)', async () => {
    const job = await createJob(EmailJobStatus.PROCESSING);
    expect(await emailJobRepository.completeRun(job.id, undefined, 0, recount)).toBe(true);
  });

  it('leaves a cancelled job cancelled', async () => {
    const job = await createJob(EmailJobStatus.CANCELLED);
    expect(await emailJobRepository.completeRun(job.id, undefined, 0, recount)).toBe(false);
    expect((await EmailJob.findById(job.id))?.status).toBe(EmailJobStatus.CANCELLED);
  });

  it('does not complete a job re-claimed for a newer send after the recount read it', async () => {
    const job = await createJob(EmailJobStatus.COMPLETED);
    await EmailJob.updateOne(
      { _id: job.id },
      { $set: { lastSentAt: new Date('2026-01-03T00:00:00Z'), overallStatus: EmailJobOverallStatus.SENDING } }
    );

    expect(await emailJobRepository.completeRun(job.id, undefined, 0, recount)).toBe(false);
    expect((await EmailJob.findById(job.id))?.overallStatus).toBe(EmailJobOverallStatus.SENDING);
  });

  it('refuses a recount write from a version another recount already advanced', async () => {
    const job = await createJob(EmailJobStatus.PROCESSING);
    const read = await emailJobRepository.findById(job.id);
    const version = (read as { __v?: number } | null)?.__v;
    expect(version).toBe(0);

    expect(
      await emailJobRepository.updateCounts(job.id, version, { sentCount: 1, failedCount: 1, cancelledCount: 0 })
    ).toBe(true);
    expect(
      await emailJobRepository.updateCounts(job.id, version, { sentCount: 2, failedCount: 0, cancelledCount: 0 })
    ).toBe(false);
    expect(await emailJobRepository.completeRun(job.id, undefined, version, recount)).toBe(false);

    const stored = await EmailJob.findById(job.id);
    expect(stored?.status).toBe(EmailJobStatus.PROCESSING);
    expect(stored?.sentCount).toBe(1);
    expect(stored?.failedCount).toBe(1);
    expect(await emailJobRepository.completeRun(job.id, undefined, 1, recount)).toBe(true);
  });
});

describe('EmailJobRepository scheduling claims', () => {
  it('claimForSchedule matches only a draft job at the expected updatedAt', async () => {
    const job = await createJob(EmailJobStatus.DRAFT);
    const staleAt = new Date(job.updatedAt.getTime() - 1000);

    expect(await emailJobRepository.claimForSchedule(job.id, staleAt, { scheduledAt: new Date() })).toBeNull();

    const claimed = await emailJobRepository.claimForSchedule(job.id, job.updatedAt, { confirmedRecipientCount: 4 });
    expect(claimed?.status).toBe(EmailJobStatus.SCHEDULED);
    expect(claimed?.confirmedRecipientCount).toBe(4);
    expect(await emailJobRepository.claimForSchedule(job.id, job.updatedAt, {})).toBeNull();
  });

  it('claimScheduledForQueue matches only a scheduled job at the expected updatedAt', async () => {
    const cancelled = await createJob(EmailJobStatus.CANCELLED);
    expect(await emailJobRepository.claimScheduledForQueue(cancelled.id, cancelled.updatedAt)).toBeNull();

    const scheduled = await createJob(EmailJobStatus.SCHEDULED);
    const staleAt = new Date(scheduled.updatedAt.getTime() - 1000);
    expect(await emailJobRepository.claimScheduledForQueue(scheduled.id, staleAt)).toBeNull();

    const claimed = await emailJobRepository.claimScheduledForQueue(scheduled.id, scheduled.updatedAt);
    expect(claimed?.status).toBe(EmailJobStatus.QUEUED);
    expect(claimed?.startedBy).toBe('scheduler');
    expect(claimed?.startedAt).toBeInstanceOf(Date);
  });

  it('claimScheduledForQueue skips a scheduled job a manual send has claimed', async () => {
    const job = await createJob(EmailJobStatus.SCHEDULED);
    const sending = await emailJobRepository.claimForSending(job.id, { startedAt: new Date() });
    if (!sending) throw new Error('expected the manual send to claim the job');
    expect(sending.status).toBe(EmailJobStatus.SCHEDULED);

    expect(await emailJobRepository.claimScheduledForQueue(job.id, sending.updatedAt)).toBeNull();
    expect((await EmailJob.findById(job.id))?.status).toBe(EmailJobStatus.SCHEDULED);
  });

  it('transitionStatus with expectedUpdatedAt matches only an unwritten job', async () => {
    const job = await createJob(EmailJobStatus.SCHEDULED);
    const staleAt = new Date(job.updatedAt.getTime() - 1000);
    const { SCHEDULED, FAILED } = EmailJobStatus;

    expect(await emailJobRepository.transitionStatus(job.id, SCHEDULED, FAILED, staleAt)).toBe(false);
    expect(await emailJobRepository.transitionStatus(job.id, SCHEDULED, FAILED, job.updatedAt)).toBe(true);
  });

  it('transitionStatus moves a job only while it is in the from status', async () => {
    const job = await createJob(EmailJobStatus.QUEUED);

    expect(await emailJobRepository.transitionStatus(job.id, EmailJobStatus.SCHEDULED, EmailJobStatus.FAILED)).toBe(
      false
    );
    expect(await emailJobRepository.transitionStatus(job.id, EmailJobStatus.QUEUED, EmailJobStatus.FAILED)).toBe(true);
    expect((await EmailJob.findById(job.id))?.status).toBe(EmailJobStatus.FAILED);
  });
});

describe('EmailJobRepository.transitionStatus unset', () => {
  it('clears the named fields in the same write', async () => {
    const job = await createJob(EmailJobStatus.QUEUED);
    await EmailJob.updateOne({ _id: job._id }, { $set: { startedBy: 'admin-1', startedAt: new Date() } }).exec();

    await emailJobRepository.transitionStatus(job.id, EmailJobStatus.QUEUED, EmailJobStatus.DRAFT, undefined, [
      'startedAt',
      'startedBy',
    ]);

    const after = await EmailJob.findById(job.id);
    expect(after?.status).toBe(EmailJobStatus.DRAFT);
    expect(after?.startedAt).toBeUndefined();
    expect(after?.startedBy).toBeUndefined();
  });
});

describe('EmailJob computedVariables bounds', () => {
  it.each([
    ['a key with a dot', { key: 'a.b', kind: 'offerEndsAt', offsetHours: 1 }],
    ['zero hours', { key: 'ends', kind: 'offerEndsAt', offsetHours: 0 }],
    ['too many hours', { key: 'ends', kind: 'offerEndsAt', offsetHours: 8761 }],
  ])('rejects %s', async (_label, rule) => {
    const job = new EmailJob({
      name: 'Launch',
      templateId: 'tpl-1',
      category: EmailCategory.MARKETING,
      createdBy: 'admin-1',
      computedVariables: [rule],
    });
    await expect(job.validate()).rejects.toThrow();
  });
});

describe('EmailJobRepository claim revision precondition', () => {
  it('checks a manual test without modifying the campaign version or allowing an active campaign', async () => {
    const job = await createJob(EmailJobStatus.DRAFT);
    expect(await emailJobRepository.findSendable(job.id, new Date(job.updatedAt.getTime() - 1))).toBeNull();
    expect(await emailJobRepository.findSendable(job.id, job.updatedAt)).toMatchObject({
      status: EmailJobStatus.DRAFT,
      updatedAt: job.updatedAt,
      __v: 0,
    });
    expect(await EmailJob.findById(job.id).lean()).toMatchObject({ updatedAt: job.updatedAt, __v: 0 });

    await emailJobRepository.claimForSending(job.id);
    expect(await emailJobRepository.findSendable(job.id)).toBeNull();
  });

  it('claims for sending only while the job is unchanged since it was read', async () => {
    const job = await createJob(EmailJobStatus.DRAFT);
    const readAt = job.updatedAt;
    await EmailJob.updateOne(
      { _id: job._id },
      { $set: { updatedAt: new Date(readAt.getTime() + 1000) } },
      { timestamps: false }
    ).exec();

    expect(await emailJobRepository.claimForSending(job.id, {}, readAt)).toBeNull();
    const fresh = await EmailJob.findById(job._id);
    expect(await emailJobRepository.claimForSending(job.id, {}, fresh!.updatedAt)).not.toBeNull();
  });

  it('claims for start only while the job is unchanged since it was read', async () => {
    const job = await createJob(EmailJobStatus.DRAFT);
    const readAt = job.updatedAt;
    await EmailJob.updateOne(
      { _id: job._id },
      { $set: { updatedAt: new Date(readAt.getTime() + 1000) } },
      { timestamps: false }
    ).exec();

    expect(await emailJobRepository.claimForStart(job.id, {}, readAt)).toBeNull();
  });
});

describe('EmailJobRepository.hasLiveJobForTemplate', () => {
  it('is true while a campaign using the template is scheduled, queued, processing or sending', async () => {
    expect(await emailJobRepository.hasLiveJobForTemplate('tpl-1')).toBe(false);
    const job = await createJob(EmailJobStatus.DRAFT);
    expect(await emailJobRepository.hasLiveJobForTemplate('tpl-1')).toBe(false);

    for (const status of [EmailJobStatus.SCHEDULED, EmailJobStatus.QUEUED, EmailJobStatus.PROCESSING]) {
      await EmailJob.updateOne({ _id: job._id }, { $set: { status } }).exec();
      expect(await emailJobRepository.hasLiveJobForTemplate('tpl-1')).toBe(true);
    }

    await EmailJob.updateOne(
      { _id: job._id },
      { $set: { status: EmailJobStatus.COMPLETED, overallStatus: EmailJobOverallStatus.SENDING } }
    ).exec();
    expect(await emailJobRepository.hasLiveJobForTemplate('tpl-1')).toBe(true);
    expect(await emailJobRepository.hasLiveJobForTemplate('tpl-2')).toBe(false);
  });
});

describe('EmailJob web version token', () => {
  it('gives each new job its own 128-bit base64url token', async () => {
    const first = await createJob(EmailJobStatus.DRAFT);
    const second = await createJob(EmailJobStatus.DRAFT);

    expect(first.webVersionToken).toMatch(/^[A-Za-z0-9_-]{22}$/);
    expect(second.webVersionToken).toMatch(/^[A-Za-z0-9_-]{22}$/);
    expect(first.webVersionToken).not.toBe(second.webVersionToken);
    expect((await EmailJob.findById(first.id).lean())?.webVersionToken).toBe(first.webVersionToken);
  });

  it('rejects a second job with the same token', async () => {
    const first = await createJob(EmailJobStatus.DRAFT);
    await EmailJob.init();

    await expect(
      EmailJob.create({
        name: 'Dup',
        templateId: 'tpl-1',
        category: EmailCategory.MARKETING,
        createdBy: 'admin-1',
        webVersionToken: first.webVersionToken,
      })
    ).rejects.toThrow(/duplicate key/);
  });

  it('reads a job created before tokens without inventing one, and ensureWebVersionToken stores one once', async () => {
    const job = await createJob(EmailJobStatus.DRAFT);
    await EmailJob.collection.updateOne({ _id: job._id }, { $unset: { webVersionToken: '' } });

    expect((await emailJobRepository.findById(job.id))?.webVersionToken).toBeUndefined();

    const token = await emailJobRepository.ensureWebVersionToken(job.id);
    expect(token).toMatch(/^[A-Za-z0-9_-]{22}$/);
    expect(await emailJobRepository.ensureWebVersionToken(job.id)).toBe(token);
    expect((await emailJobRepository.findByWebVersionToken(token!))?.id).toBe(job.id);
  });

  it('finds nothing for an unknown token', async () => {
    await createJob(EmailJobStatus.DRAFT);
    expect(await emailJobRepository.findByWebVersionToken('ZZZZZZZZZZZZZZZZZZZZZZ')).toBeNull();
  });
});

describe('EmailJobRepository newsletter drafts', () => {
  const PAST = new Date('2026-01-01T00:00:00Z');
  const updates = {
    name: 'Second subject',
    templateId: 'tpl-1',
    category: EmailCategory.NEWSLETTER,
    recipientFilter: { segment: 'internal_staff' as const },
    variables: {},
    computedVariables: [],
  };

  const newsletterJob = async (status = EmailJobStatus.DRAFT, extra: Record<string, unknown> = {}) => {
    const job = await EmailJob.create({
      name: 'First subject',
      templateId: 'tpl-1',
      category: EmailCategory.NEWSLETTER,
      status,
      createdBy: 'admin-1',
      ...extra,
    });
    await EmailJob.updateOne({ _id: job.id }, { $set: { updatedAt: PAST } }, { timestamps: false });
    return (await emailJobRepository.findById(job.id))!;
  };

  it('finds the campaign by issue id and leaves the reference unset on any other', async () => {
    const other = await newsletterJob();
    const job = await newsletterJob(EmailJobStatus.DRAFT, { newsletter: { issueId: 'issue-1' } });

    expect((await emailJobRepository.findByNewsletterIssueId('issue-1'))?.id).toBe(job.id);
    expect(await emailJobRepository.findByNewsletterIssueId('issue-2')).toBeNull();
    expect(other.newsletter).toBeUndefined();
  });

  it('writes the update, clears unset fields and defeats a schedule claim made on the earlier read', async () => {
    const job = await newsletterJob(EmailJobStatus.DRAFT, { subject: 'Override' });

    const saved = await emailJobRepository.updateIfCurrent(job, updates, ['subject']);
    expect(saved).toMatchObject({ name: 'Second subject', recipientFilter: { segment: 'internal_staff' } });
    expect(saved?.subject).toBeUndefined();
    expect(await emailJobRepository.claimForSchedule(job.id, job.updatedAt, {})).toBeNull();
  });

  it('advances updatedAt when nothing else differs', async () => {
    const job = await newsletterJob(EmailJobStatus.DRAFT, updates);
    const saved = await emailJobRepository.updateIfCurrent(job, updates);
    expect(saved!.updatedAt.getTime()).toBeGreaterThan(PAST.getTime());
  });

  it.each([
    ['scheduled since the read', { status: EmailJobStatus.SCHEDULED }],
    ['sending', { overallStatus: EmailJobOverallStatus.SENDING }],
    ['written since the read', { updatedAt: new Date('2026-01-02T00:00:00Z') }],
  ])('refuses a campaign that is %s', async (_case, change) => {
    const job = await newsletterJob();
    await EmailJob.updateOne({ _id: job.id }, { $set: change }, { timestamps: false });

    expect(await emailJobRepository.updateIfCurrent(job, updates)).toBeNull();
    expect((await emailJobRepository.findById(job.id))?.name).toBe('First subject');
  });

  it('touches the other campaigns on the template only', async () => {
    const self = await newsletterJob();
    const sibling = await newsletterJob();
    const elsewhere = await newsletterJob(EmailJobStatus.DRAFT, { templateId: 'tpl-2' });

    await emailJobRepository.touchOthersOnTemplate('tpl-1', self.id, 'newer');

    const at = async (id: string) => (await emailJobRepository.findById(id))!.updatedAt.getTime();
    expect(await at(self.id)).toBe(PAST.getTime());
    expect(await at(elsewhere.id)).toBe(PAST.getTime());
    expect(await at(sibling.id)).toBeGreaterThan(PAST.getTime());
    expect((await emailJobRepository.findById(sibling.id))?.newsletterRevision).toBe('newer');
    expect(await emailJobRepository.claimForSchedule(sibling.id, sibling.updatedAt, {})).toBeNull();
  });

  it('refuses an obsolete worker and preserves a failed real run on any current worker failure', async () => {
    const job = await newsletterJob(EmailJobStatus.FAILED, {
      newsletterRevision: 'newer',
      onlyTestRunsFailed: false,
    });

    expect(await emailJobRepository.markOrchestrationProcessing(job.id, undefined)).toBe(false);
    expect(await emailJobRepository.markOrchestrationProcessing(job.id, 'newer')).toBe(true);
    await emailJobRepository.failOrchestration(job.id, undefined, true);
    expect((await emailJobRepository.findById(job.id))?.status).toBe(EmailJobStatus.PROCESSING);
    await emailJobRepository.failOrchestration(job.id, 'newer', true);

    expect(await emailJobRepository.findById(job.id)).toMatchObject({
      status: EmailJobStatus.FAILED,
      overallStatus: EmailJobOverallStatus.FAILED,
      onlyTestRunsFailed: false,
    });
  });

  it('lists the campaigns on a template, leaving one out', async () => {
    const self = await newsletterJob();
    const sibling = await newsletterJob(EmailJobStatus.COMPLETED);
    await newsletterJob(EmailJobStatus.DRAFT, { templateId: 'tpl-2' });

    expect(await emailJobRepository.idsOnTemplate('tpl-1', self.id)).toEqual([sibling.id]);
    expect((await emailJobRepository.idsOnTemplate('tpl-1')).sort()).toEqual([self.id, sibling.id].sort());
  });

  it.each([
    [EmailJobStatus.FAILED, false, true],
    [EmailJobStatus.COMPLETED, false, true],
    [EmailJobStatus.FAILED, undefined, true],
    [EmailJobStatus.FAILED, true, false],
    [EmailJobStatus.COMPLETED, undefined, false],
  ])('reads a %s campaign with onlyTestRunsFailed %s as a failed real run: %s', async (status, marker, expected) => {
    const job = await newsletterJob(status, { onlyTestRunsFailed: marker });
    expect(await emailJobRepository.hasFailedRealRunOnTemplate('tpl-1')).toBe(expected);
    expect(await emailJobRepository.hasFailedRealRunOnTemplate('tpl-1', job.id)).toBe(false);
    expect(await emailJobRepository.hasFailedRealRunOnTemplate('tpl-2')).toBe(false);
  });

  it.each([
    ['no run', undefined, true],
    ['only failed test runs', true, true],
    ['a failed real run', false, false],
  ])('fails a refused schedule after %s with onlyTestRunsFailed %s -> %s', async (_case, before, after) => {
    const job = await newsletterJob(EmailJobStatus.SCHEDULED, { onlyTestRunsFailed: before });

    expect(await emailJobRepository.failRefusedSchedule(job)).toBe(true);

    expect(await emailJobRepository.findById(job.id)).toMatchObject({
      status: EmailJobStatus.FAILED,
      onlyTestRunsFailed: after,
    });
    expect(await emailJobRepository.hasFailedRealRunOnTemplate('tpl-1')).toBe(!after);
  });

  it('leaves a job alone when its refused schedule was cancelled or rewritten since the read', async () => {
    const cancelled = await newsletterJob(EmailJobStatus.CANCELLED);
    const rewritten = await newsletterJob(EmailJobStatus.SCHEDULED);
    await EmailJob.updateOne({ _id: rewritten.id }, { $set: { name: 'Edited' } });

    expect(await emailJobRepository.failRefusedSchedule(cancelled)).toBe(false);
    expect(await emailJobRepository.failRefusedSchedule(rewritten)).toBe(false);
    expect((await emailJobRepository.findById(rewritten.id))?.status).toBe(EmailJobStatus.SCHEDULED);
  });

  it('does not fail a scheduled campaign already claimed by a manual send', async () => {
    const job = await newsletterJob(EmailJobStatus.SCHEDULED, { overallStatus: EmailJobOverallStatus.SENDING });
    expect(await emailJobRepository.failRefusedSchedule(job)).toBe(false);
    expect(await emailJobRepository.findById(job.id)).toMatchObject({
      status: EmailJobStatus.SCHEDULED,
      overallStatus: EmailJobOverallStatus.SENDING,
    });
  });

  it('can leave one campaign out of the live check', async () => {
    const live = await newsletterJob(EmailJobStatus.SCHEDULED);
    expect(await emailJobRepository.hasLiveJobForTemplate('tpl-1')).toBe(true);
    expect(await emailJobRepository.hasLiveJobForTemplate('tpl-1', live.id)).toBe(false);
    await newsletterJob(EmailJobStatus.QUEUED);
    expect(await emailJobRepository.hasLiveJobForTemplate('tpl-1', live.id)).toBe(true);
  });
});

describe('EmailJobRepository newsletter issue', () => {
  const issue: NewsletterIssue = {
    layout: 'dispatch',
    subject: 'Hi',
    title: 'A title',
    cta: { label: 'Go', url: 'https://example.com' },
    footer: { entity: 'Example Co', postalAddress: '1 Example Street' },
  };
  const coverage = [{ source: 'whats-new:1', featured: true }];
  const withNewsletter = (newsletter: object, status = EmailJobStatus.COMPLETED) =>
    EmailJob.create({
      name: 'Launch',
      templateId: 'tpl-1',
      category: EmailCategory.NEWSLETTER,
      status,
      createdBy: 'admin-1',
      newsletter,
    });

  it('leaves coverage absent, not empty, unless it was written', async () => {
    const issueOnly = await withNewsletter({ issue });
    const idOnly = await withNewsletter({ issueId: 'issue-1' });
    const cited = await withNewsletter({ issueId: 'issue-2', issue, coverage: [] });
    for (const { id } of [issueOnly, idOnly])
      expect((await emailJobRepository.findById(id))?.newsletter?.coverage).toBeUndefined();
    expect((await emailJobRepository.listNewsletterHistoryCandidates()).map(job => job.id)).toEqual([cited.id]);
  });

  it('keeps the issue JSON out of ordinary reads', async () => {
    const { id } = await withNewsletter({ issueId: 'issue-1', issue, coverage });
    const { data } = await emailJobRepository.listJobs({ page: 1, limit: 10 });
    const [candidate] = await emailJobRepository.listNewsletterHistoryCandidates();
    for (const job of [await emailJobRepository.findById(id), data[0], candidate])
      expect(job?.newsletter).toEqual({ issueId: 'issue-1', coverage });
    expect(await emailJobRepository.findNewsletterIssue(id)).toEqual(issue);
    expect(await emailJobRepository.findNewsletterSubject(id)).toBe('Hi');
    const { id: plainId } = await createJob(EmailJobStatus.DRAFT);
    expect(await emailJobRepository.findNewsletterIssue(plainId)).toBeNull();
    expect(await emailJobRepository.findNewsletterSubject(plainId)).toBeNull();
  });

  it.each([
    ['no newsletter', undefined],
    ['the same issue id', { issueId: 'issue-1' }],
    ['a cloned issue', { issue }],
  ])('attaches to a campaign with %s', async (_case, newsletter) => {
    const { id } = await withNewsletter(newsletter as object);
    const attached = await emailJobRepository.attachNewsletterIssue(id, { issueId: 'issue-1', issue, coverage });
    expect(attached?.newsletter).toEqual({ issueId: 'issue-1', coverage });
    expect(await emailJobRepository.findNewsletterIssue(id)).toEqual(issue);
  });

  it.each([
    ['is cancelled', {}, EmailJobStatus.CANCELLED],
    ['has another issue id', { issueId: 'issue-9' }, EmailJobStatus.COMPLETED],
    ['has coverage, even empty', { issueId: 'issue-1', coverage: [] }, EmailJobStatus.COMPLETED],
  ])('refuses to attach when the campaign %s', async (_case, newsletter, status) => {
    const { id } = await withNewsletter(newsletter, status);
    const before = await EmailJob.collection.findOne({ _id: new mongoose.Types.ObjectId(id) });
    expect(await emailJobRepository.attachNewsletterIssue(id, { issueId: 'issue-1', issue, coverage })).toBeNull();
    expect(await EmailJob.collection.findOne({ _id: new mongoose.Types.ObjectId(id) })).toEqual(before);
  });
});
