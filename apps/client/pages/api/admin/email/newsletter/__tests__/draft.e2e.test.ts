// @vitest-environment node
/**
 * POST /api/admin/email/newsletter/draft through the REAL baseApi + adminApi chain (apiKeyAuth included) and the
 * real models on a replica set. Key validation, rate limits, the image host and the audit writer are stubbed at
 * their module seams.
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

const h = vi.hoisted(() => ({ validate: vi.fn(), audit: vi.fn(), imageStatus: 200 }));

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
vi.mock('@bike4mind/server-utils/utils/config', async orig => {
  const actual = await orig<{ Config: object }>();
  return {
    ...actual,
    Config: new Proxy(actual.Config, {
      get: (target, key) => (key === 'MAIL_FROM' ? 'news@example.com' : Reflect.get(target, key)),
    }),
  };
});
vi.mock('@server/email/emailImagePreflight', async orig => {
  const actual = await orig<typeof import('@server/email/emailImagePreflight')>();
  const fetcher = (async () =>
    new Response(null, { status: h.imageStatus, headers: { 'content-type': 'image/png' } })) as never;
  return { ...actual, preflightEmailImages: (html: string) => actual.preflightEmailImages(html, { fetcher }) };
});

import { ApiKeyScope } from '@bike4mind/common';
import { EmailJob, EmailTemplate, User, emailJobRepository, emailTemplateRepository } from '@bike4mind/database';
import { SAMPLE_ISSUE } from '@bike4mind/server-utils/email/newsletter/__fixtures__/sampleIssue';
import { renderCampaignEmail } from '@bike4mind/server-utils/email/renderCampaign';
import handler from '../draft';

const OWNER_ID = new mongoose.Types.ObjectId();
// No sign-off name or offer-end slot, so the issue is ready for any author without an offer rule.
const ISSUE = {
  ...SAMPLE_ISSUE,
  id: 'issue-1',
  hero: undefined,
  signoff: { text: 'Thanks for reading.' },
  brief: { ...SAMPLE_ISSUE.brief, expires: undefined },
};

const keyHolds = (...scopes: ApiKeyScope[]) =>
  h.validate.mockResolvedValue({
    isValid: true,
    keyId: 'k1',
    userId: String(OWNER_ID),
    scopes,
    rateLimit: { requestsPerMinute: 60, requestsPerDay: 1000 },
  });

async function post(issue: object = {}, body: object = {}) {
  const { req, res } = createMocks(
    {
      method: 'POST',
      url: '/api/admin/email/newsletter/draft',
      headers: { 'x-api-key': 'sk-test-valid-key', 'content-type': 'application/json' },
      body: JSON.parse(JSON.stringify({ issue: { ...ISSUE, ...issue }, segment: 'logged_in_users', ...body })),
    } as never,
    { eventEmitter: EventEmitter }
  );
  await handler(req as never, res as never);
  return { status: res._getStatusCode(), body: res._getJSONData() };
}

const rows = async () => ({
  templates: await EmailTemplate.collection.find().toArray(),
  jobs: await EmailJob.collection.find().toArray(),
});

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
  vi.clearAllMocks();
  h.imageStatus = 200;
  h.audit.mockResolvedValue(null);
  keyHolds(ApiKeyScope.EMAIL_CAMPAIGNS_WRITE);
  vi.stubEnv('APP_NAME', 'Acme');
  vi.stubEnv('APP_URL', 'https://app.example.com');
  vi.stubEnv('NEXT_PUBLIC_CDN_URL', 'https://cdn.example.com');
  await User.collection.insertMany([
    {
      _id: OWNER_ID,
      username: 'jane',
      name: 'Jane Roe',
      email: 'jane@example.com',
      emailVerified: true,
      adminPermissions: ['email:manage'],
    },
    // The one person in the logged_in_users audience.
    {
      username: 'two',
      name: 'Two',
      email: 'two@example.org',
      emailVerified: true,
      createdAt: new Date('2026-01-01T00:00:00Z'),
      firstValueAt: new Date('2026-01-02T00:00:00Z'),
    },
  ] as never[]);
});
afterEach(async () => {
  vi.unstubAllEnvs();
  // Not dropDatabase: the unique indexes under test have to survive.
  await Promise.all([EmailTemplate, EmailJob, User].map(m => m.collection.deleteMany({})));
});

describe('POST /api/admin/email/newsletter/draft with an API key', () => {
  it('saves the issue once and rewrites the same campaign when it is posted again', async () => {
    const first = await post();
    expect(first.status).toBe(201);
    expect(Object.keys(first.body).sort()).toEqual([
      'adminUrl',
      'audienceCount',
      'campaignId',
      'status',
      'templateId',
      'warnings',
    ]);
    expect(first.body.status).toBe('draft');
    expect(first.body.audienceCount).toBe(1);
    expect(JSON.stringify(first.body)).not.toContain('@');

    const second = await post({ subject: 'A better subject' });
    expect(second.status).toBe(200);
    expect(second.body).toMatchObject({ templateId: first.body.templateId, campaignId: first.body.campaignId });

    const { templates, jobs } = await rows();
    expect([templates.length, jobs.length]).toEqual([1, 1]);
    const template = await emailTemplateRepository.findById(second.body.templateId);
    const job = await emailJobRepository.findById(second.body.campaignId);
    expect(job).toMatchObject({ createdBy: String(OWNER_ID), recipientFilter: { segment: 'logged_in_users' } });
    expect(template).toMatchObject({ fromName: 'Jane Roe at Acme', replyTo: 'jane@example.com' });
    const sent = renderCampaignEmail({
      template: template!,
      variables: {},
      trackingToken: 'tok',
      baseUrl: 'https://app.example.com',
    });
    expect(sent.subject).toBe('A better subject');
  });

  it('refuses a scheduled campaign (409) and leaves it as it was', async () => {
    const { body } = await post();
    await EmailJob.updateOne({ _id: body.campaignId }, { $set: { status: 'scheduled', scheduledAt: new Date() } });
    const before = await rows();
    h.audit.mockClear();

    const refused = await post({ subject: 'Too late' });
    expect(refused).toMatchObject({
      status: 409,
      body: { errorCode: 'campaign_not_draft', campaignId: body.campaignId },
    });
    expect(await rows()).toEqual(before);
    expect(h.audit).not.toHaveBeenCalled();
  });

  it('lists the problems (400) and stores nothing when an image does not load', async () => {
    h.imageStatus = 404;
    const { status, body } = await post();
    expect(status).toBe(400);
    expect(body).toMatchObject({
      errorCode: 'newsletter_not_ready',
      problems: expect.arrayContaining([expect.objectContaining({ code: 'image_unavailable', severity: 'error' })]),
    });
    expect(await rows()).toEqual({ templates: [], jobs: [] });
  });

  it('refuses a key without the campaign scope (403)', async () => {
    keyHolds(ApiKeyScope.AI_GENERATE);
    expect((await post()).status).toBe(403);
    expect(await rows()).toEqual({ templates: [], jobs: [] });
  });

  it('refuses a campaign key whose owner lacks email:manage (403)', async () => {
    await User.collection.updateOne({ _id: OWNER_ID }, { $set: { adminPermissions: ['email:send'] } });
    expect((await post()).status).toBe(403);
    expect(await rows()).toEqual({ templates: [], jobs: [] });
  });
});
