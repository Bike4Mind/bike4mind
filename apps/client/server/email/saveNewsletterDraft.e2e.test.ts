import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import mongoose from 'mongoose';
import type { MongoMemoryReplSet } from 'mongodb-memory-server';
import {
  EmailJob,
  EmailSendAttempt,
  EmailTemplate,
  User,
  emailJobRepository,
  emailTemplateRepository,
  outsideTransaction,
} from '@bike4mind/database';
import {
  EmailCategory,
  EmailJobOverallStatus,
  EmailJobStatus,
  EmailSendStatus,
  NewsletterIssueSchema,
  type NewsletterProblem,
} from '@bike4mind/common';
import { createResource } from '@bike4mind/resource';
import { SAMPLE_ISSUE } from '@bike4mind/server-utils/email/newsletter/__fixtures__/sampleIssue';
import {
  createMongoReplSet,
  settleAutoIndexBuilds,
  MONGO_TEST_TIMEOUT_MS,
} from '../../../../packages/database/src/__test__/createMongoServer';

vi.setConfig({ testTimeout: MONGO_TEST_TIMEOUT_MS, hookTimeout: MONGO_TEST_TIMEOUT_MS });

const h = vi.hoisted(() => ({ mailFrom: 'news@example.com' as string | undefined }));
vi.mock('@bike4mind/server-utils/utils/config', () => ({
  Config: {
    get MAIL_FROM() {
      return h.mailFrom;
    },
  },
}));

import { saveNewsletterDraft, type SaveNewsletterDraftInput } from './saveNewsletterDraft';
import { withNewsletterTemplateAttachment } from './withNewsletterTemplateAttachment';

const ADMIN = { id: 'admin-1', name: 'Jane Roe', email: 'jane@example.com' };
const ISSUE_ID = 'issue-2026-12';
const PAST = new Date('2026-01-01T00:00:00Z');

// No sign-off name or offer-end slot, so the issue is ready for any author without an offer rule.
const issueWith = (overrides: Record<string, unknown> = {}) => ({
  ...NewsletterIssueSchema.parse({
    ...SAMPLE_ISSUE,
    hero: undefined,
    signoff: { text: 'Thanks for reading.' },
    brief: { ...SAMPLE_ISSUE.brief, expires: undefined },
    ...overrides,
  }),
  id: ISSUE_ID,
});

/** Stands in for the CDN; every render has at least the masthead logo to check. */
const cdn = (status: number) =>
  vi.fn(async () => new Response(null, { status, headers: { 'content-type': 'image/png' } })) as never;

const save = (overrides: Partial<SaveNewsletterDraftInput> = {}, issue: Record<string, unknown> = {}) =>
  saveNewsletterDraft(
    { issue: issueWith(issue), segment: 'internal_staff', admin: ADMIN, ...overrides },
    { fetcher: cdn(200) }
  );

const refusal = async (promise: Promise<unknown>) => {
  const error = await promise.then(
    () => null,
    (e: { statusCode?: number; additionalInfo?: Record<string, unknown> }) => e
  );
  expect(error).not.toBeNull();
  return { status: error?.statusCode, message: (error as Error | null)?.message, ...error?.additionalInfo } as {
    status?: number;
    errorCode?: string;
    problems?: NewsletterProblem[];
    message?: string;
  };
};

/** Every template and campaign as stored, to show a refusal wrote nothing. */
const stored = async () => ({
  templates: await EmailTemplate.collection.find().sort({ _id: 1 }).toArray(),
  jobs: await EmailJob.collection.find().sort({ _id: 1 }).toArray(),
});

const expectUnchanged = async (act: () => Promise<void>) => {
  const before = await stored();
  await act();
  expect(await stored()).toEqual(before);
};

let seq = 0;
const attempt = (jobId: string, status: EmailSendStatus, isTestEmail: boolean) =>
  EmailSendAttempt.create({
    jobId,
    recipientId: `r-${++seq}`,
    recipientType: 'direct',
    recipientEmail: `r${seq}@example.org`,
    trackingToken: `draft-tok-${seq}`,
    status,
    isTestEmail,
  });

const finishTestRun = async (jobId: string) => {
  await attempt(jobId, EmailSendStatus.SENT, true);
  await EmailJob.updateOne(
    { _id: jobId },
    { $set: { status: EmailJobStatus.COMPLETED, overallStatus: EmailJobOverallStatus.COMPLETE, lastSentAt: PAST } }
  );
};

const siblingOn = (templateId: string) =>
  EmailJob.create({ name: 'Sibling', templateId, category: EmailCategory.NEWSLETTER, createdBy: 'admin-2' });

let replicaSet: MongoMemoryReplSet;
beforeAll(async () => {
  replicaSet = await createMongoReplSet();
  await mongoose.connect(replicaSet.getUri(), { autoIndex: false });
  await settleAutoIndexBuilds(mongoose);
  await EmailTemplate.createIndexes();
  await EmailJob.createIndexes();
});
afterAll(async () => {
  await mongoose.disconnect();
  await replicaSet?.stop();
});
beforeEach(async () => {
  h.mailFrom = 'news@example.com';
  vi.stubEnv('APP_NAME', 'Acme');
  vi.stubEnv('APP_URL', 'https://app.example.com');
  vi.stubEnv('NEXT_PUBLIC_CDN_URL', 'https://cdn.example.com');
  vi.stubEnv('NEXT_PUBLIC_INTERNAL_STAFF_DOMAINS', 'staff.example');
  await User.collection.insertMany([
    { username: 'one', name: 'One', email: 'one@staff.example', emailVerified: true },
    { username: 'two', name: 'Two', email: 'two@staff.example', emailVerified: true },
    { username: 'out', name: 'Out', email: 'out@example.org', emailVerified: true },
  ] as never[]);
});
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  // Not dropDatabase: the unique indexes under test have to survive.
  await Promise.all([EmailTemplate, EmailJob, EmailSendAttempt, User].map(m => m.collection.deleteMany({})));
});

describe('saveNewsletterDraft content', () => {
  it('creates one template and one draft campaign from the issue', async () => {
    const result = await save();

    expect(result).toMatchObject({ templateCreated: true, jobCreated: true, audienceCount: 2 });
    expect(result.warnings.every(w => w.severity === 'warning')).toBe(true);
    expect(result.template).toMatchObject({
      name: 'Sample subject line',
      subject: 'Sample subject line',
      category: EmailCategory.NEWSLETTER,
      fromName: 'Jane Roe at Acme',
      replyTo: 'jane@example.com',
      newsletterIssueId: ISSUE_ID,
      createdBy: 'admin-1',
      isActive: true,
    });
    expect(result.template.fromAddress).toBeUndefined();
    expect(result.template.slug).toMatch(/^newsletter-[0-9a-f]{16}$/);
    expect(result.template.variables).toContain('unsubscribeUrl');
    expect(result.template.htmlContent).toContain('Jane Roe');
    expect(result.job).toMatchObject({
      name: 'Sample subject line',
      templateId: result.template.id,
      status: EmailJobStatus.DRAFT,
      overallStatus: EmailJobOverallStatus.DRAFT,
      recipientFilter: { segment: 'internal_staff' },
      computedVariables: [],
      newsletter: { issueId: ISSUE_ID },
      createdBy: 'admin-1',
    });
  });

  it('rewrites the same two rows on a second save, keeping a from address set in the console', async () => {
    const first = await save({ offerEndsInHours: 48 });
    await emailTemplateRepository.update({ id: first.template.id, fromAddress: 'desk@example.com' });
    await emailJobRepository.update({ id: first.job.id, subject: 'Console override' });

    const second = await save({ admin: { ...ADMIN, name: '', email: '' } }, { subject: 'New subject' });

    expect(second).toMatchObject({ templateCreated: false, jobCreated: false });
    expect([second.template.id, second.job.id]).toEqual([first.template.id, first.job.id]);
    expect(second.template).toMatchObject({ subject: 'New subject', fromAddress: 'desk@example.com' });
    expect(second.template.fromName).toBeUndefined();
    expect(second.template.replyTo).toBeUndefined();
    expect(second.job).toMatchObject({ name: 'New subject', computedVariables: [] });
    expect(second.job.subject).toBeUndefined();
    const { templates, jobs } = await stored();
    expect([templates.length, jobs.length]).toEqual([1, 1]);
  });

  it('stores the issue as authored and its coverage, and replaces both on a second save', async () => {
    const lead = ['github:example/app#1'];
    const first = await save({}, { sources: lead, features: [{ title: 'Also', sources: ['whats-new:a1'] }] });
    expect(first.job.newsletter?.coverage).toEqual([
      { source: 'github:example/app#1', featured: true },
      { source: 'whats-new:a1', featured: false },
    ]);
    const issue = await emailJobRepository.findNewsletterIssue(first.job.id);
    expect(issue).toMatchObject({ id: ISSUE_ID, sources: lead, signoff: { text: 'Thanks for reading.' } });
    expect(issue?.signoff).not.toHaveProperty('name');

    const second = await save({}, { subject: 'New subject', features: [{ title: 'Also' }] });
    expect(second.job.id).toBe(first.job.id);
    expect(second.job.newsletter).toEqual({ issueId: ISSUE_ID, coverage: [] });
    const replaced = await emailJobRepository.findNewsletterIssue(first.job.id);
    expect(replaced?.subject).toBe('New subject');
    expect(replaced).not.toHaveProperty('sources');
  });

  it('adds the issue and coverage to a draft saved before they were stored', async () => {
    const { job } = await save();
    await EmailJob.collection.updateOne(
      { _id: new mongoose.Types.ObjectId(job.id) },
      { $set: { newsletter: { issueId: ISSUE_ID } } }
    );
    const again = await save({}, { sources: ['whats-new:a1'] });
    expect(again.job.id).toBe(job.id);
    expect(again.job.newsletter?.coverage).toEqual([{ source: 'whats-new:a1', featured: true }]);
    expect(await emailJobRepository.findNewsletterIssue(job.id)).toMatchObject({ id: ISSUE_ID });
  });

  it('restores the template and coverage of a campaign that was moved to another template', async () => {
    const { job, template } = await save({}, { sources: ['whats-new:a1'] });
    const moved = await emailJobRepository.updateIfCurrent(job, { templateId: 'f'.repeat(24) }, [
      'newsletter.coverage',
    ]);
    expect(moved?.newsletter).toEqual({ issueId: ISSUE_ID });

    const again = await save({}, { sources: ['whats-new:a1'] });
    expect(again.job).toMatchObject({ id: job.id, templateId: template.id });
    expect(again.job.newsletter?.coverage).toEqual([{ source: 'whats-new:a1', featured: true }]);
  });

  it('fills the offer end token only when a rule is given', async () => {
    const offer = { cta: { ...SAMPLE_ISSUE.cta, note: 'Ends [OFFER ENDS?].' } };
    const { status, errorCode, problems } = await refusal(save({}, offer));
    expect({ status, errorCode }).toEqual({ status: 400, errorCode: 'newsletter_not_ready' });
    expect(problems).toContainEqual(expect.objectContaining({ severity: 'error', code: 'conditional_token' }));

    const { job } = await save({ offerEndsInHours: 48 }, offer);
    expect(job.computedVariables).toMatchObject([{ key: 'offerEndsAt', kind: 'offerEndsAt', offsetHours: 48 }]);
  });

  it('refuses while a hosted image does not load', async () => {
    const input = { issue: issueWith(), segment: 'internal_staff' as const, admin: ADMIN };
    const { problems } = await refusal(saveNewsletterDraft(input, { fetcher: cdn(404) }));
    expect(problems).toContainEqual(expect.objectContaining({ severity: 'error', code: 'image_unavailable' }));
    expect(await stored()).toEqual({ templates: [], jobs: [] });
  });
});

describe('saveNewsletterDraft readiness refusals write nothing', () => {
  it.each([
    ['another sign-off name', { signoff: { name: 'John Doe' } }, 'signoff_mismatch'],
    ['an image off the CDN', { hero: { image: 'https://elsewhere.example.com/a.png' } }, 'off_cdn_image'],
    ['a preheader over the limit', { preheader: 'p'.repeat(256) }, 'preheader_too_long'],
  ])('refuses %s', async (_case, issue, code) => {
    await save();
    await expectUnchanged(async () => {
      const result = await refusal(save({}, { subject: 'Changed', ...issue }));
      expect(result).toMatchObject({ status: 400, errorCode: 'newsletter_not_ready' });
      expect(result.problems).toContainEqual(expect.objectContaining({ severity: 'error', code }));
    });
  });

  it('refuses when no global sender is configured', async () => {
    h.mailFrom = '';
    const { problems } = await refusal(save());
    expect(problems).toContainEqual(expect.objectContaining({ severity: 'error', code: 'sender_unavailable' }));
    expect(await stored()).toEqual({ templates: [], jobs: [] });
  });

  it('refuses when the MAIL_FROM secret was never set on self-host', async () => {
    h.mailFrom = createResource({}).MAIL_FROM.value;
    const { status, problems } = await refusal(save());
    expect(status).toBe(400);
    expect(problems).toContainEqual(
      expect.objectContaining({
        severity: 'error',
        code: 'sender_unavailable',
        message: expect.stringContaining('No global sender is configured'),
      })
    );
    expect(await stored()).toEqual({ templates: [], jobs: [] });
  });
});

describe('saveNewsletterDraft state refusals write nothing', () => {
  const FAILED = { status: EmailJobStatus.FAILED, overallStatus: EmailJobOverallStatus.FAILED };
  const CANCELLED = { status: EmailJobStatus.CANCELLED, overallStatus: EmailJobOverallStatus.PARTIAL };

  it.each([
    ['scheduled', { status: EmailJobStatus.SCHEDULED }, 'is scheduled or sending'],
    ['queued', { status: EmailJobStatus.QUEUED }, 'is scheduled or sending'],
    ['processing', { status: EmailJobStatus.PROCESSING }, 'is scheduled or sending'],
    ['sending from draft', { overallStatus: EmailJobOverallStatus.SENDING }, 'is scheduled or sending'],
    ['cancelled', CANCELLED, 'was cancelled'],
    ['failed in a real run', { ...FAILED, onlyTestRunsFailed: false }, 'to real recipients failed'],
    ['failed in an unrecorded run', FAILED, 'to real recipients failed'],
    [
      'tested after a real run failed',
      { ...FAILED, status: EmailJobStatus.COMPLETED, onlyTestRunsFailed: false },
      'to real recipients failed',
    ],
    ['completed without any attempt', { status: EmailJobStatus.COMPLETED }, 'has already been run'],
  ])('refuses a campaign that is %s, naming its state', async (_case, state, reason) => {
    const { job } = await save();
    await EmailJob.updateOne({ _id: job.id }, { $set: state });
    await expectUnchanged(async () => {
      expect(await refusal(save({}, { subject: 'Late' }))).toMatchObject({
        status: 409,
        errorCode: 'campaign_not_draft',
        campaignId: job.id,
        message: expect.stringContaining(reason),
      });
    });
  });

  it('refuses a failed test run that also has a real attempt', async () => {
    const { job } = await save();
    await EmailJob.updateOne({ _id: job.id }, { $set: { ...FAILED, onlyTestRunsFailed: true } });
    await attempt(job.id, EmailSendStatus.FAILED, false);
    expect(await refusal(save())).toMatchObject({
      errorCode: 'campaign_not_draft',
      message: expect.stringContaining('already has a send to real recipients'),
    });
  });

  it.each([EmailSendStatus.SENT, EmailSendStatus.FAILED])(
    'refuses a campaign that still reads as draft but has a real %s attempt',
    async status => {
      const { job } = await save();
      await attempt(job.id, status, false);
      await expectUnchanged(async () => {
        expect(await refusal(save({}, { subject: 'Late' }))).toMatchObject({ errorCode: 'campaign_not_draft' });
      });
    }
  );

  it('refuses a test-run campaign that also has a real attempt', async () => {
    const { job } = await save();
    await finishTestRun(job.id);
    await attempt(job.id, EmailSendStatus.FAILED, false);
    expect(await refusal(save())).toMatchObject({ errorCode: 'campaign_not_draft' });
  });

  it('refuses while another campaign on the template is scheduled', async () => {
    const { template } = await save();
    const sibling = await siblingOn(template.id);
    await EmailJob.updateOne({ _id: sibling.id }, { $set: { status: EmailJobStatus.SCHEDULED } });
    await expectUnchanged(async () => {
      expect(await refusal(save({}, { subject: 'Late' }))).toMatchObject({ errorCode: 'campaign_not_draft' });
    });
  });

  it.each([EmailSendStatus.SENT, EmailSendStatus.FAILED])(
    'refuses once another campaign on the template has a real %s attempt',
    async status => {
      const { template, job } = await save();
      const sibling = await siblingOn(template.id);
      await finishTestRun(sibling.id);
      await attempt(sibling.id, status, false);
      await expectUnchanged(async () => {
        expect(await refusal(save({}, { subject: 'Late' }))).toMatchObject({
          status: 409,
          errorCode: 'campaign_not_draft',
          campaignId: job.id,
          message: expect.stringContaining('Another campaign on the same template already has a send'),
        });
      });
    }
  );

  it.each([
    ['recorded', { ...FAILED, onlyTestRunsFailed: false }],
    ['unrecorded', FAILED],
  ])('refuses once another campaign on the template had a real run fail (%s)', async (_case, state) => {
    const { template } = await save();
    const sibling = await siblingOn(template.id);
    await EmailJob.updateOne({ _id: sibling.id }, { $set: state });
    await expectUnchanged(async () => {
      expect(await refusal(save({}, { subject: 'Late' }))).toMatchObject({
        errorCode: 'campaign_not_draft',
        message: expect.stringContaining('Another campaign on the same template had a send'),
      });
    });
  });

  it('saves while another campaign on the template only had a test run fail', async () => {
    const { template } = await save();
    const sibling = await siblingOn(template.id);
    await EmailJob.updateOne({ _id: sibling.id }, { $set: { ...FAILED, onlyTestRunsFailed: true } });
    expect((await save({}, { subject: 'Newer' })).template.subject).toBe('Newer');
  });

  it('saves while another campaign on the template has only test attempts', async () => {
    const { template } = await save();
    await finishTestRun((await siblingOn(template.id)).id);
    expect((await save({}, { subject: 'Newer' })).template.subject).toBe('Newer');
  });

  it("refuses another admin's issue id", async () => {
    await save();
    await expectUnchanged(async () => {
      const other = { id: 'admin-2', name: 'John Doe', email: 'john@example.com' };
      expect(await refusal(save({ admin: other }))).toMatchObject({ status: 409, errorCode: 'issue_id_taken' });
    });
  });

  it('refuses when an unrelated template already holds the slug', async () => {
    const { template } = await save();
    await EmailJob.deleteMany({});
    await EmailTemplate.updateOne({ _id: template.id }, { $unset: { newsletterIssueId: '' } });
    await expectUnchanged(async () => {
      const result = await refusal(save());
      expect(result).toMatchObject({ status: 409, errorCode: 'slug_taken', templateId: template.id });
      expect(result.message).toContain(template.slug);
      expect(result.message).not.toMatch(/save it again/i);
    });
  });
});

describe('saveNewsletterDraft after a test run', () => {
  it('can be saved, tested and saved again, keeping the send history', async () => {
    const first = await save();
    await finishTestRun(first.job.id);
    const second = await save({}, { subject: 'Second' });
    await finishTestRun(first.job.id);
    const third = await save({}, { subject: 'Third' });

    expect([second.job.id, third.job.id]).toEqual([first.job.id, first.job.id]);
    expect(third.job).toMatchObject({ name: 'Third', status: EmailJobStatus.COMPLETED, lastSentAt: PAST });
    expect(third.template.subject).toBe('Third');
  });

  it('can be saved again after a test run that failed, with or without attempts', async () => {
    const { job } = await save();
    const failed = {
      status: EmailJobStatus.FAILED,
      overallStatus: EmailJobOverallStatus.FAILED,
      onlyTestRunsFailed: true,
    };
    await EmailJob.updateOne({ _id: job.id }, { $set: failed });
    expect((await save({}, { subject: 'Second' })).template.subject).toBe('Second');

    const pendingTest = await attempt(job.id, EmailSendStatus.PENDING, true);
    const third = await save({}, { subject: 'Third' });
    expect(third.job).toMatchObject({ id: job.id, name: 'Third', status: EmailJobStatus.FAILED });
    expect(third.job.newsletterRevision).toEqual(expect.any(String));
    expect((await EmailSendAttempt.findById(pendingTest.id))?.status).toBe(EmailSendStatus.CANCELLED);
  });

  it('preserves the previous content and test attempt while the transport outcome is pending', async () => {
    const first = await save();
    await EmailJob.updateOne(
      { _id: first.job.id },
      { $set: { status: EmailJobStatus.FAILED, onlyTestRunsFailed: true } }
    );
    const processing = await attempt(first.job.id, EmailSendStatus.PROCESSING, true);

    await expectUnchanged(async () => {
      expect(await refusal(save({}, { subject: 'Second' }))).toMatchObject({
        status: 409,
        errorCode: 'campaign_changed',
      });
    });
    expect((await EmailSendAttempt.findById(processing.id))?.status).toBe(EmailSendStatus.PROCESSING);
  });
});

describe('saveNewsletterDraft races', () => {
  it('makes one template and one campaign from concurrent first saves', async () => {
    const results = await Promise.all([save(), save({}, { subject: 'Other tab' })]);

    expect(new Set(results.map(r => r.job.id)).size).toBe(1);
    expect(results.filter(r => r.jobCreated)).toHaveLength(1);
    const { templates, jobs } = await stored();
    expect([templates.length, jobs.length]).toEqual([1, 1]);
    expect(jobs[0].name).toBe(templates[0].subject);
  });

  it('saves over a template another save of the issue stored between its reads', async () => {
    const first = await save();
    vi.spyOn(emailTemplateRepository, 'findByNewsletterIssueId').mockResolvedValueOnce(null);
    expect((await save({}, { subject: 'Newer' })).template).toMatchObject({ id: first.template.id, subject: 'Newer' });
  });

  /** Runs `act` after the save has passed its first check and before its transaction starts. */
  const duringRender = (act: () => Promise<unknown>) => {
    const real = emailJobRepository.hasLiveJobForTemplate.bind(emailJobRepository);
    vi.spyOn(emailJobRepository, 'hasLiveJobForTemplate').mockImplementationOnce(async (...args) => {
      const live = await real(...args);
      await act();
      return live;
    });
  };
  /** Runs `act` inside the save's transaction, after its checks and before its first write. */
  const insideTransaction = (act: () => Promise<unknown>) => {
    const real = emailTemplateRepository.update.bind(emailTemplateRepository);
    vi.spyOn(emailTemplateRepository, 'update').mockImplementationOnce(async (...args: Parameters<typeof real>) => {
      await outsideTransaction(act);
      return real(...args);
    });
  };

  it('keeps the approved copy when a newly attached sibling is scheduled during the save', async () => {
    const { template } = await save();
    insideTransaction(async () => {
      const sibling = await withNewsletterTemplateAttachment(template, () => siblingOn(template.id));
      expect(
        await emailJobRepository.claimForSchedule(sibling.id, sibling.updatedAt, { scheduledAt: PAST })
      ).not.toBeNull();
    });

    expect(await refusal(save({}, { subject: 'Late' }))).toMatchObject({ errorCode: 'campaign_not_draft' });
    expect((await emailTemplateRepository.findById(template.id))?.subject).toBe(template.subject);
  });

  it('requires the template category used for the count to remain current', async () => {
    const { template } = await save();
    duringRender(() => emailTemplateRepository.update({ id: template.id, category: EmailCategory.TRANSACTIONAL }));

    expect(await refusal(save({}, { subject: 'Late' }))).toMatchObject({ errorCode: 'campaign_changed' });
    expect((await emailTemplateRepository.findById(template.id))?.subject).toBe(template.subject);
  });

  const target = async (which: 'the campaign' | 'a sibling') => {
    const first = await save();
    const id = which === 'the campaign' ? first.job.id : (await siblingOn(first.template.id)).id;
    const read = (await emailJobRepository.findById(id))!;
    return { first, schedule: () => emailJobRepository.claimForSchedule(id, read.updatedAt, { scheduledAt: PAST }) };
  };

  describe.each(['the campaign', 'a sibling'] as const)('against scheduling %s', which => {
    it.each([
      ['before the transaction', duringRender],
      ['inside the transaction', insideTransaction],
    ])('refuses and keeps the approved content when the schedule lands %s', async (_when, interleave) => {
      const { schedule } = await target(which);
      let scheduled: unknown;
      interleave(async () => (scheduled = await schedule()));

      expect(await refusal(save({}, { subject: 'Late' }))).toMatchObject({ errorCode: 'campaign_not_draft' });
      expect(scheduled).not.toBeNull();
      expect((await stored()).templates[0].subject).toBe('Sample subject line');
    });

    it('defeats a schedule made on a read from before the save', async () => {
      const { schedule } = await target(which);
      await save({}, { subject: 'Newer' });
      expect(await schedule()).toBeNull();
    });
  });
});
