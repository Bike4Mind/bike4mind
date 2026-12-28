// @vitest-environment node
/**
 * GET and POST /api/admin/email/newsletter/history through the REAL baseApi + adminApi chain (apiKeyAuth included) and the
 * real models on a replica set. Key validation, rate limits and the audit writer are stubbed at their module seams.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'events';
import { createMocks } from 'node-mocks-http';
import mongoose from 'mongoose';
import type { MongoMemoryReplSet } from 'mongodb-memory-server';
import {
  createMongoReplSet,
  settleAutoIndexBuilds,
  MONGO_TEST_TIMEOUT_MS,
} from '../../../../../../../../packages/database/src/__test__/createMongoServer';

vi.setConfig({ testTimeout: MONGO_TEST_TIMEOUT_MS, hookTimeout: MONGO_TEST_TIMEOUT_MS });

const h = vi.hoisted(() => ({ validate: vi.fn(), audit: vi.fn() }));

vi.mock('@bike4mind/server-utils/utils/apiKeyTrust', () => ({
  resolveUntrustedKeyLimits: async (_owner: unknown, key: { rateLimit: unknown }) => ({
    rateLimit: key.rateLimit,
    ownerUntrusted: false,
  }),
}));
vi.mock('@bike4mind/server-utils/utils/apiKeyRateLimitCheck', async orig => ({
  ...(await orig<Record<string, unknown>>()),
  checkApiKeyRateLimit: async () => ({ allowed: true, retryAfter: undefined, headers: {} }),
}));
vi.mock('@bike4mind/server-utils/middlewares/rateLimit', () => ({
  rateLimit: () => (_req: unknown, _res: unknown, next: () => void) => next(),
}));
vi.mock('@bike4mind/services/userApiKeyService/validate', async orig => ({
  ...(await orig<Record<string, unknown>>()),
  validateUserApiKey: h.validate,
}));
vi.mock('@bike4mind/database', async orig => ({
  ...(await orig<Record<string, unknown>>()),
  connectDB: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('@bike4mind/database/connect', () => ({ connectDB: vi.fn().mockResolvedValue(undefined) }));
vi.mock('@server/auth/auth', async orig => ({
  ...(await orig<Record<string, unknown>>()),
  auth: (_req: unknown, _res: unknown, next: () => void) => next(),
}));
vi.mock('@bike4mind/server-utils/utils/adminAudit', () => ({ recordAdminActionFromRequest: h.audit }));
import {
  ApiKeyScope,
  EmailCategory,
  EmailJobStatus,
  EmailSendStatus,
  NewsletterIssueSchema,
  newsletterCoverage,
} from '@bike4mind/common';
import { EmailJob, EmailSendAttempt, EmailTemplate, User, emailJobRepository } from '@bike4mind/database';
import { SAMPLE_ISSUE } from '@bike4mind/server-utils/email/newsletter/__fixtures__/sampleIssue';
import handler from '../history';
import cloneHandler from '../../jobs/[id]/clone';
import jobHandler from '../../jobs/[id]/index';

const OWNER_ID = new mongoose.Types.ObjectId();
const day = (n: number) => new Date(Date.UTC(2026, 10, n));
const issueWith = (id: string) => ({
  ...SAMPLE_ISSUE,
  id,
  sources: ['github:example/app#12'],
  features: [{ title: 'Also', sources: ['https://example.com/post'] }],
});
const newsletterOf = (issueId: string) => {
  const issue = NewsletterIssueSchema.parse(issueWith(issueId));
  return { issueId, issue, coverage: newsletterCoverage(issue) };
};

const keyHolds = (...scopes: ApiKeyScope[]) =>
  h.validate.mockResolvedValue({
    isValid: true,
    keyId: 'k1',
    userId: String(OWNER_ID),
    scopes,
    rateLimit: { requestsPerMinute: 60, requestsPerDay: 1000 },
  });

async function call(method: 'GET' | 'POST' | 'PUT', body?: object, { route = handler, query = {} } = {}) {
  const { req, res } = createMocks(
    {
      method,
      url: '/api/admin/email/newsletter/history',
      headers: { 'x-api-key': 'sk-test-valid-key', 'content-type': 'application/json' },
      query,
      ...(body && { body: JSON.parse(JSON.stringify(body)) }),
    } as never,
    { eventEmitter: EventEmitter }
  );
  await route(req as never, res as never);
  return { status: res._getStatusCode(), body: res._getJSONData() };
}
const edit = (id: string, body: object) => call('PUT', body, { route: jobHandler, query: { id } });
const attach = (campaignId: string, issueId = 'issue-1') => call('POST', { campaignId, issue: issueWith(issueId) });
const listedIds = async () => (await call('GET')).body.issues.map((entry: { campaignId: string }) => entry.campaignId);

let seq = 0;
const attempt = (jobId: string, extra: Record<string, unknown> = {}) =>
  EmailSendAttempt.create({
    jobId,
    recipientId: `r-${++seq}`,
    recipientType: 'direct',
    recipientEmail: `reader${seq}@recipient.test`,
    trackingToken: `history-tok-${seq}`,
    status: EmailSendStatus.SENT,
    ...extra,
  });

async function campaign(extra: Record<string, unknown> = {}, templateSubject = 'Template subject') {
  const template = await EmailTemplate.create({
    name: 'Weekly',
    slug: `weekly-${++seq}`,
    subject: templateSubject,
    htmlContent: '<p>Hi</p>',
    category: EmailCategory.NEWSLETTER,
    createdBy: 'admin-1',
  });
  const job = await EmailJob.create({
    name: 'Weekly',
    templateId: template.id,
    category: EmailCategory.NEWSLETTER,
    status: EmailJobStatus.COMPLETED,
    createdBy: 'admin-1',
    ...extra,
  });
  return job.id as string;
}
async function sentCampaign(extra: Record<string, unknown> = {}) {
  const id = await campaign(extra);
  await attempt(id);
  return id;
}

const rows = async () => ({
  templates: await EmailTemplate.collection.find().sort({ _id: 1 }).toArray(),
  jobs: await EmailJob.collection.find().sort({ _id: 1 }).toArray(),
});

let replicaSet: MongoMemoryReplSet;
beforeAll(async () => {
  replicaSet = await createMongoReplSet();
  await mongoose.connect(replicaSet.getUri(), { autoIndex: false });
  await settleAutoIndexBuilds(mongoose);
  await EmailJob.createIndexes();
});
afterAll(async () => {
  await mongoose.disconnect();
  await replicaSet?.stop();
});
beforeEach(async () => {
  vi.clearAllMocks();
  h.audit.mockResolvedValue(null);
  keyHolds(ApiKeyScope.EMAIL_CAMPAIGNS_WRITE);
  await User.collection.insertOne({
    _id: OWNER_ID,
    username: 'jane',
    name: 'Jane Roe',
    email: 'jane@example.com',
    emailVerified: true,
    adminPermissions: ['email:manage'],
  } as never);
});
afterEach(async () => {
  // Not dropDatabase: the unique index under test has to survive.
  await Promise.all([EmailTemplate, EmailJob, EmailSendAttempt, User].map(m => m.collection.deleteMany({})));
});

describe('GET /api/admin/email/newsletter/history', () => {
  it('lists sent issues newest first, with since as the last send', async () => {
    const older = await sentCampaign({ newsletter: newsletterOf('issue-1'), startedAt: day(4), subject: 'Override' });
    const newer = await sentCampaign({ newsletter: newsletterOf('issue-2'), startedAt: day(11) });

    expect(await call('GET')).toEqual({
      status: 200,
      body: {
        since: day(11).toISOString(),
        issues: [
          {
            campaignId: newer,
            issueId: 'issue-2',
            subject: SAMPLE_ISSUE.subject,
            sentAt: day(11).toISOString(),
            featuredSources: ['github:example/app#12'],
            otherSources: ['https://example.com/post'],
          },
          expect.objectContaining({ campaignId: older, subject: 'Override', sentAt: day(4).toISOString() }),
        ],
      },
    });
  });

  it('is empty, with a null since, when nothing was sent', async () => {
    expect((await call('GET')).body).toEqual({ since: null, issues: [] });
  });

  it('leaves out every campaign that did not reach real recipients or was cancelled', async () => {
    const sent = await sentCampaign({ newsletter: newsletterOf('sent'), startedAt: day(4) });

    await campaign({ newsletter: newsletterOf('draft'), status: EmailJobStatus.DRAFT });
    const tested = await campaign({ newsletter: newsletterOf('tested'), startedAt: day(20) });
    await attempt(tested, { isTestEmail: true });
    const failed = await campaign({ newsletter: newsletterOf('failed'), startedAt: day(21) });
    await attempt(failed, { status: EmailSendStatus.FAILED });
    await attempt(failed, { status: EmailSendStatus.PENDING });
    await campaign({ newsletter: newsletterOf('cancelled'), status: EmailJobStatus.CANCELLED, startedAt: day(22) });
    await sentCampaign({
      newsletter: newsletterOf('cancelled-midway'),
      status: EmailJobStatus.CANCELLED,
      startedAt: day(23),
    });
    await sentCampaign({ startedAt: day(24) });
    await sentCampaign({ newsletter: { issueId: 'before-coverage' }, startedAt: day(25) });

    const { body } = await call('GET');
    expect(body.issues.map((entry: { campaignId: string }) => entry.campaignId)).toEqual([sent]);
    expect(body.since).toBe(day(4).toISOString());
  });

  it('lists an issue once after a clone of its campaign is sent too', async () => {
    const source = await sentCampaign({ newsletter: newsletterOf('issue-1'), startedAt: day(4) });
    const clone = await call('POST', {}, { route: cloneHandler, query: { id: source } });
    expect(clone.status).toBe(201);
    await attempt(clone.body.id);

    const copy = await EmailJob.collection.findOne({ _id: new mongoose.Types.ObjectId(clone.body.id as string) });
    expect(Object.keys(copy?.newsletter)).toEqual(['issue']);
    expect(copy?.newsletter.issue).toEqual(newsletterOf('issue-1').issue);
    expect(await listedIds()).toEqual([source]);
  });

  it('dates a send without startedAt by its first real delivery, not by a later test', async () => {
    const id = await campaign({ newsletter: newsletterOf('issue-1'), lastSentAt: day(20) });
    await attempt(id, { isTestEmail: true, createdAt: day(1) });
    await attempt(id, { createdAt: day(3) });
    await attempt(id, { createdAt: day(5) });

    expect((await call('GET')).body.since).toBe(day(3).toISOString());
  });

  it('dates a send by its first real delivery when a later test moved startedAt', async () => {
    const id = await campaign({ newsletter: newsletterOf('issue-1'), startedAt: day(20) });
    await attempt(id, { createdAt: day(3) });
    await attempt(id, { isTestEmail: true, createdAt: day(20) });

    const { body } = await call('GET');
    expect([body.since, body.issues[0].sentAt]).toEqual([day(3).toISOString(), day(3).toISOString()]);
  });

  it('keeps the subject once the template is deleted', async () => {
    const id = await sentCampaign({ newsletter: newsletterOf('issue-1'), startedAt: day(4) });
    await EmailTemplate.collection.deleteMany({});

    const { status, body } = await call('GET');
    expect(status).toBe(200);
    expect(body.issues).toEqual([expect.objectContaining({ campaignId: id, subject: SAMPLE_ISSUE.subject })]);
  });

  describe('after a campaign edit', () => {
    const otherTemplateId = async () =>
      (await EmailJob.findById(await campaign({ status: EmailJobStatus.DRAFT }, 'Unrelated promo')))!.templateId;
    const draft = () => campaign({ newsletter: newsletterOf('issue-1'), status: EmailJobStatus.DRAFT });

    it('leaves out an issue whose campaign was sent with another template', async () => {
      const id = await draft();
      expect((await edit(id, { templateId: await otherTemplateId() })).status).toBe(200);
      await attempt(id);

      expect((await call('GET')).body).toEqual({ since: null, issues: [] });
      expect((await EmailJob.findById(id))?.newsletter?.issueId).toBe('issue-1');
    });

    it('keeps the issue when the edit leaves the template unchanged', async () => {
      const id = await draft();
      const { templateId } = (await EmailJob.findById(id))!;
      expect((await edit(id, { name: 'Renamed', subject: 'New', templateId })).status).toBe(200);
      await attempt(id);

      expect(await listedIds()).toEqual([id]);
    });

    it('keeps the whole entry when the template changes after the send', async () => {
      const id = await sentCampaign({ newsletter: newsletterOf('issue-1') });
      const before = (await call('GET')).body;
      expect(before.issues).toEqual([expect.objectContaining({ campaignId: id })]);
      expect((await edit(id, { templateId: await otherTemplateId() })).status).toBe(200);

      expect((await call('GET')).body).toEqual(before);
    });
  });
});

describe('POST /api/admin/email/newsletter/history', () => {
  it('attaches an issue, writing only the newsletter field', async () => {
    const id = await sentCampaign({ startedAt: day(4) });
    const before = await rows();

    const { status, body } = await attach(id);

    expect(status).toBe(200);
    expect(body).toEqual({
      campaignId: id,
      issueId: 'issue-1',
      subject: SAMPLE_ISSUE.subject,
      sentAt: day(4).toISOString(),
      featuredSources: ['github:example/app#12'],
      otherSources: ['https://example.com/post'],
    });
    const after = await rows();
    expect(after.templates).toEqual(before.templates);
    const { newsletter, ...rest } = after.jobs[0];
    expect(rest).toEqual(before.jobs[0]);
    expect(newsletter).toEqual(newsletterOf('issue-1'));
    expect((await call('GET')).body).toEqual({ since: body.sentAt, issues: [body] });
    expect(h.audit).toHaveBeenCalledExactlyOnceWith(
      expect.anything(),
      expect.objectContaining({
        action: 'email.job.newsletter_attached',
        target: { kind: 'settings', id, displayName: SAMPLE_ISSUE.subject },
        details: { issueId: 'issue-1', sourceCount: 2 },
      })
    );
  });

  it('gives the subject as the campaign template carries it, without markup', async () => {
    const id = await sentCampaign();
    const issue = { ...issueWith('issue-1'), subject: 'Meet *Example* 2.0' };
    const attached = await call('POST', { campaignId: id, issue });

    expect(attached).toMatchObject({ status: 200, body: { subject: 'Meet Example 2.0' } });
    expect((await call('GET')).body.issues).toEqual([attached.body]);
    expect((await emailJobRepository.findNewsletterIssue(id))?.subject).toBe('Meet *Example* 2.0');
  });

  it('completes a campaign that holds only the same issue id', async () => {
    const id = await sentCampaign({ newsletter: { issueId: 'issue-1' } });
    expect((await attach(id)).status).toBe(200);
    expect(await listedIds()).toEqual([id]);
  });

  it.each([
    [
      'a campaign with only a test send',
      'campaign_not_sent',
      async () => {
        const id = await campaign();
        await attempt(id, { isTestEmail: true });
        return id;
      },
    ],
    ['a cancelled campaign', 'campaign_not_sent', () => sentCampaign({ status: EmailJobStatus.CANCELLED })],
    [
      'a campaign that has its issue',
      'issue_already_attached',
      () => sentCampaign({ newsletter: newsletterOf('issue-1') }),
    ],
    [
      'a campaign saved from another issue',
      'issue_already_attached',
      () => sentCampaign({ newsletter: { issueId: 'issue-9' } }),
    ],
    [
      'an issue id another campaign has',
      'issue_id_taken',
      async () => {
        await sentCampaign({ newsletter: newsletterOf('issue-1') });
        return sentCampaign();
      },
    ],
  ])('refuses %s (409 %s) and writes nothing', async (_case, errorCode, seed) => {
    const id = await seed();
    const before = await rows();
    expect(await attach(id)).toMatchObject({ status: 409, body: { errorCode } });
    expect(await rows()).toEqual(before);
    expect(h.audit).not.toHaveBeenCalled();
  });

  it('lets one of two concurrent attaches win', async () => {
    const id = await sentCampaign();
    const results = await Promise.all([attach(id, 'issue-1'), attach(id, 'issue-2')]);
    expect(results.map(result => result.status).sort()).toEqual([200, 409]);
    const winner = results.find(result => result.status === 200);
    expect((await call('GET')).body.issues).toEqual([winner?.body]);
  });

  it('answers 404 for an unknown campaign and 400 for an invalid body', async () => {
    expect((await attach(String(new mongoose.Types.ObjectId()))).status).toBe(404);
    expect((await attach('not-an-id')).status).toBe(404);
    const id = await sentCampaign();
    const { id: _id, ...unidentified } = issueWith('x');
    expect((await call('POST', { campaignId: id, issue: unidentified })).status).toBe(400);
    expect((await call('POST', { campaignId: id, issue: issueWith('x'), coverage: [] })).status).toBe(400);
  });
});

describe('newsletter history access', () => {
  it('never returns a recipient, on either method', async () => {
    const id = await sentCampaign({
      recipientFilter: { specificEmails: ['listed@recipient.test'] },
      testEmailAddresses: ['tester@recipient.test'],
    });
    const attached = await attach(id);
    const listed = await call('GET');
    expect([attached.status, listed.status, listed.body.issues.length]).toEqual([200, 200, 1]);
    expect(JSON.stringify([attached.body, listed.body])).not.toMatch(/@|recipient/i);
  });

  it('lets a read-only admin list but not attach', async () => {
    keyHolds(ApiKeyScope.ADMIN);
    await User.collection.updateOne({ _id: OWNER_ID }, { $set: { adminPermissions: ['email:send'] } });
    const id = await sentCampaign();
    expect((await call('GET')).status).toBe(200);
    expect((await attach(id)).status).toBe(403);
  });

  it('refuses a key without the campaign scope (403)', async () => {
    keyHolds(ApiKeyScope.AI_GENERATE);
    expect((await call('GET')).status).toBe(403);
    expect((await attach(await sentCampaign())).status).toBe(403);
  });
});
