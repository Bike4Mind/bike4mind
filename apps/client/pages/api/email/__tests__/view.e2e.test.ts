import { describe, it, expect, vi, beforeAll, afterAll, afterEach } from 'vitest';
import { createMocks } from 'node-mocks-http';
import mongoose from 'mongoose';
import type { MongoMemoryReplSet } from 'mongodb-memory-server';
import {
  createMongoReplSet,
  MONGO_TEST_TIMEOUT_MS,
} from '../../../../../../packages/database/src/__test__/createMongoServer';
import { EmailCategory, EmailJobStatus, EmailSendStatus } from '@bike4mind/common';
import { User } from '@bike4mind/database/models/auth/UserModel';
import { EmailJob, emailJobRepository } from '@bike4mind/database/models/infra/email/EmailJobModel';
import {
  EmailSendAttempt,
  emailSendAttemptRepository,
} from '@bike4mind/database/models/infra/email/EmailSendAttemptModel';
import { EmailTemplate } from '@bike4mind/database/models/infra/email/EmailTemplateModel';
import { buildWebVersionSnapshot, personalizeCampaignContent } from '@bike4mind/server-utils/email/renderCampaign';

vi.setConfig({ testTimeout: MONGO_TEST_TIMEOUT_MS, hookTimeout: MONGO_TEST_TIMEOUT_MS });

type Handler = (req: unknown, res: unknown) => unknown;

const mw = vi.hoisted(() => ({ used: [] as unknown[], rateLimitOptions: [] as unknown[] }));

vi.mock('@server/middlewares/baseApi', () => ({
  baseApi: () => {
    let get: Handler | undefined;
    const chain = Object.assign((req: unknown, res: unknown) => get?.(req, res), {
      use: (middleware: unknown) => (mw.used.push(middleware), chain),
      get: (fn: Handler) => ((get = fn), chain),
    });
    return chain;
  },
}));
vi.mock('@bike4mind/server-utils/middlewares/rateLimit', () => ({
  rateLimit: (options: unknown) => {
    mw.rateLimitOptions.push(options);
    return Object.assign((_req: unknown, _res: unknown, next: () => void) => next(), { rateLimitOptions: options });
  },
}));

const APP_URL = 'https://app.example.test';
const RECIPIENT_EMAIL = 'zebediah.quill@example.test';
const RECIPIENT_NAME = 'Zebediah Quill';
const TRACKING_TOKEN = 'attempt-tracking-token-7f3a';
const WEB_VERSION_TOKEN = 'AbCdEfGhIjKlMnOpQrStUv';

const TEMPLATE_HTML =
  '<html><head><title>t</title></head><body><p>Hi {{userFirstName}} ({{userEmail}}), {{offer}} is live.</p>' +
  '<a href="https://shop.example.test/deal">Shop</a> <a href="{{unsubscribeUrl}}">Unsubscribe</a> ' +
  '<a href="{{webVersionUrl}}">View online</a></body></html>';

const EXPECTED_CSP =
  "default-src 'none'; img-src https: data:; style-src 'unsafe-inline' https:; font-src https: data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

let server: MongoMemoryReplSet;
let handler: Handler;

beforeAll(async () => {
  process.env.APP_URL = APP_URL;
  server = await createMongoReplSet();
  await mongoose.connect(server.getUri());
  handler = (await import('../view/[token]')).default as unknown as Handler;
});

afterAll(async () => {
  await mongoose.disconnect();
  await server?.stop();
});

afterEach(async () => {
  await mongoose.connection.dropDatabase();
});

const SENT_AT = new Date('2026-03-01T10:00:00Z');

async function seed(options: { delivered: boolean; testOnly?: boolean; snapshot?: boolean; legacy?: boolean }) {
  const user = await User.create({
    name: RECIPIENT_NAME,
    username: `zq-${Math.random().toString(36).slice(2, 10)}`,
    email: RECIPIENT_EMAIL,
    password: null,
    hasUsablePassword: false,
  });
  const template = await EmailTemplate.create({
    name: 'Launch',
    slug: `launch-${Math.random().toString(36).slice(2, 10)}`,
    subject: 'Big {{offer}}',
    htmlContent: TEMPLATE_HTML,
    category: EmailCategory.MARKETING,
    createdBy: 'admin-1',
  });
  const job = await EmailJob.create({
    name: 'Launch',
    templateId: template.id,
    category: EmailCategory.MARKETING,
    status: options.delivered ? EmailJobStatus.COMPLETED : EmailJobStatus.DRAFT,
    variables: { offer: 'Spring sale' },
    createdBy: 'admin-1',
    webVersionToken: WEB_VERSION_TOKEN,
    startedAt: SENT_AT,
  });
  const candidate =
    (options.snapshot ?? true) ? buildWebVersionSnapshot({ job: job.toJSON(), template, sentAt: SENT_AT }) : undefined;
  if (options.legacy && candidate) {
    await EmailJob.updateOne({ _id: job._id }, { $set: { webVersionSnapshot: candidate } });
  }
  const attempt = await EmailSendAttempt.create({
    jobId: job.id,
    recipientId: user.id,
    recipientType: 'user',
    recipientEmail: RECIPIENT_EMAIL,
    trackingToken: TRACKING_TOKEN,
    isTestEmail: options.testOnly ?? false,
    status: options.legacy && options.delivered ? EmailSendStatus.SENT : EmailSendStatus.PENDING,
    ...(!options.legacy && (candidate ? { webVersionCandidate: candidate } : { webVersionSourceAttemptId: null })),
    renderedHtml: `<p>Hi ${RECIPIENT_NAME} ${RECIPIENT_EMAIL} ${TRACKING_TOKEN}</p>`,
  });
  if (!options.legacy && options.delivered) await transportSuccess(attempt.id, 'seed');
  return { job, template, attempt };
}

const transportSuccess = (id: string, messageId: string) =>
  emailSendAttemptRepository.recordDeliveryOutcome(id, { ok: true, at: new Date(), messageId });

const runAttempt = (jobId: string, trackingToken: string, fields: Record<string, unknown> = {}) =>
  EmailSendAttempt.create({
    jobId,
    recipientId: trackingToken,
    recipientType: 'direct',
    recipientEmail: 'another@example.test',
    trackingToken,
    status: EmailSendStatus.PENDING,
    ...fields,
  });

const candidateFor = (offer: string) =>
  buildWebVersionSnapshot({
    job: { variables: { offer } },
    template: { subject: 'Offer', htmlContent: TEMPLATE_HTML },
    sentAt: SENT_AT,
  });

async function view(token: string) {
  const { req, res } = createMocks({ method: 'GET', query: { token } });
  await handler(req, res);
  return res;
}

const expectPageHeaders = (res: Awaited<ReturnType<typeof view>>) => {
  expect(res.getHeader('Content-Security-Policy')).toBe(EXPECTED_CSP);
  expect(res.getHeader('X-Robots-Tag')).toBe('noindex');
  expect(res.getHeader('Content-Type')).toBe('text/html; charset=utf-8');
  expect(res.getHeader('Referrer-Policy')).toBe('no-referrer');
};

describe('GET /email/view/<token>', () => {
  it('is rate limited per IP under its own bucket', () => {
    expect(mw.rateLimitOptions).toEqual([{ limit: 60, windowMs: 60 * 1000, bucket: 'GET /email/view' }]);
    expect(mw.used).toContainEqual(expect.objectContaining({ rateLimitOptions: mw.rateLimitOptions[0] }));
  });

  it('serves the sent campaign with job variables and no recipient data, tracking or unsubscribe token', async () => {
    await seed({ delivered: true });

    const res = await view(WEB_VERSION_TOKEN);

    expect(res._getStatusCode()).toBe(200);
    expectPageHeaders(res);
    const html = res._getData() as string;
    for (const leaked of [
      RECIPIENT_EMAIL,
      RECIPIENT_NAME,
      'Zebediah',
      TRACKING_TOKEN,
      '/api/email/track/',
      '#token=',
    ]) {
      expect(html).not.toContain(leaked);
    }
    expect(html).toContain('Spring sale is live.');
    expect(html).toContain('Hi there (),');
    expect(html).toContain('<meta name="robots" content="noindex">');
    expect(html).toContain('href="https://shop.example.test/deal"');
    expect(html).toContain(`href="${APP_URL}/profile?tab=settings&amp;subtab=general"`);
    expect(html).toContain(`href="${APP_URL}/email/view/${WEB_VERSION_TOKEN}"`);
  });

  it('is the template rendered with the neutral variables', async () => {
    const { template } = await seed({ delivered: true });

    const res = await view(WEB_VERSION_TOKEN);

    const expected = personalizeCampaignContent({
      template: { subject: template.subject, htmlContent: template.htmlContent },
      variables: {
        offer: 'Spring sale',
        userFirstName: 'there',
        userName: 'there',
        userEmail: '',
        recipientEmail: '',
      },
      unsubscribeUrl: `${APP_URL}/profile?tab=settings&subtab=general`,
      webVersionUrl: `${APP_URL}/email/view/${WEB_VERSION_TOKEN}`,
    });
    expect(res._getData()).toBe(expected.html.replace('<head>', '<head><meta name="robots" content="noindex">'));
  });

  it.each([
    ['an unknown token', 'ZZZZZZZZZZZZZZZZZZZZZZ'],
    ['a malformed token', 'not a token!'],
    ['an over-long token', `${WEB_VERSION_TOKEN}x`],
  ])('404s for %s', async (_label, token) => {
    await seed({ delivered: true });

    const res = await view(token);

    expect(res._getStatusCode()).toBe(404);
    expectPageHeaders(res);
    expect(res._getData()).not.toContain('Spring sale');
  });

  it('404s for a campaign that has not been sent', async () => {
    await seed({ delivered: false });

    const res = await view(WEB_VERSION_TOKEN);

    expect(res._getStatusCode()).toBe(404);
    expect(res._getData()).not.toContain('Spring sale');
  });

  it('404s for a campaign sent only as a test', async () => {
    await seed({ delivered: true, testOnly: true });

    const res = await view(WEB_VERSION_TOKEN);

    expect(res._getStatusCode()).toBe(404);
  });

  it('404s when the real run delivered nothing and only a later staff-only run delivered', async () => {
    const { job } = await seed({ delivered: false });
    await EmailSendAttempt.create({
      jobId: job.id,
      recipientId: 'staff-1',
      recipientType: 'direct',
      recipientEmail: 'ann@staff.example',
      trackingToken: 'staff-run-tok',
      isStaffOnly: true,
      status: EmailSendStatus.SENT,
    });

    const res = await view(WEB_VERSION_TOKEN);

    expect(res._getStatusCode()).toBe(404);
    expect(res._getData()).not.toContain('Spring sale');
  });

  it('404s for a campaign whose runs never froze a web version (staff-only or test runs only)', async () => {
    await seed({ delivered: true, snapshot: false });

    const res = await view(WEB_VERSION_TOKEN);

    expect(res._getStatusCode()).toBe(404);
    expect(res._getData()).not.toContain('Spring sale');
  });

  it('keeps showing what went out after the template, job and send anchor change', async () => {
    const { job, template } = await seed({ delivered: true });
    const before = (await view(WEB_VERSION_TOKEN))._getData();

    await EmailTemplate.updateOne({ _id: template.id }, { $set: { htmlContent: '<p>Edited {{offer}}</p>' } });
    await EmailJob.updateOne(
      { _id: job.id },
      { $set: { variables: { offer: 'Winter sale' }, subject: 'Edited', startedAt: new Date('2027-01-01T00:00:00Z') } }
    );
    const after = await view(WEB_VERSION_TOKEN);

    expect(after._getStatusCode()).toBe(200);
    expect(after._getData()).toBe(before);
    expect(after._getData()).toContain('Spring sale is live.');

    await EmailTemplate.deleteOne({ _id: template.id });
    expect((await view(WEB_VERSION_TOKEN))._getData()).toBe(before);
  });

  it('serves the first successful run, even when a zero-delivery run retries late', async () => {
    const { job, attempt: firstRun } = await seed({ delivered: false });
    const failed = { ok: false, error: 'The transport rejected this attempt' } as const;
    await emailSendAttemptRepository.recordDeliveryOutcome(firstRun.id, failed);
    const nextAnchor = await runAttempt(job.id, 'next-anchor', { webVersionCandidate: candidateFor('Winter sale') });
    const nextRecipient = await runAttempt(job.id, 'next-recipient', { webVersionSourceAttemptId: nextAnchor.id });
    await emailSendAttemptRepository.recordDeliveryOutcome(nextAnchor.id, failed);
    await emailSendAttemptRepository.markQueued(nextRecipient.id, { sentAt: new Date(), retryCount: 0 });
    expect((await view(WEB_VERSION_TOKEN))._getStatusCode()).toBe(404);

    await transportSuccess(nextRecipient.id, 'next-message');
    const published = await view(WEB_VERSION_TOKEN);
    expect(published._getStatusCode()).toBe(200);
    expect(published._getData()).toContain('Winter sale is live.');

    const bounce = { kind: 'bounce', type: 'Permanent', feedbackId: 'feedback-1', at: new Date() } as const;
    await emailSendAttemptRepository.recordFeedback('next-message', bounce, EmailSendStatus.BOUNCED);
    await emailSendAttemptRepository.recordFeedback('next-message', bounce, EmailSendStatus.BOUNCED);
    await transportSuccess(firstRun.id, 'late-old-message');
    await transportSuccess(nextRecipient.id, 'next-message');
    expect((await view(WEB_VERSION_TOKEN))._getData()).toBe(published._getData());
  });

  it('elects one matching snapshot when two run outcomes arrive concurrently', async () => {
    const { job, attempt: first } = await seed({ delivered: false });
    const second = await runAttempt(job.id, 'concurrent-anchor', { webVersionCandidate: candidateFor('Winter sale') });

    await Promise.all([transportSuccess(first.id, 'first-message'), transportSuccess(second.id, 'second-message')]);

    const stored = await emailJobRepository.findByWebVersionToken(WEB_VERSION_TOKEN);
    expect([first.id, second.id]).toContain(stored?.webVersionDeliveredAttemptId);
    const offer = stored?.webVersionDeliveredAttemptId === first.id ? 'Spring sale' : 'Winter sale';
    expect((await view(WEB_VERSION_TOKEN))._getData()).toContain(`${offer} is live.`);
  });

  it('publishes a proven new run after an unbound legacy candidate delivered nothing', async () => {
    const { job, attempt } = await seed({ delivered: false, legacy: true });
    await emailSendAttemptRepository.recordDeliveryOutcome(attempt.id, { ok: false, error: 'Not accepted' });
    const next = await runAttempt(job.id, 'legacy-next', { webVersionCandidate: candidateFor('Winter sale') });

    await transportSuccess(next.id, 'legacy-next-message');

    expect((await view(WEB_VERSION_TOKEN))._getData()).toContain('Winter sale is live.');
  });

  it('keeps an unbound legacy success private instead of publishing a later run in its place', async () => {
    const { job } = await seed({ delivered: true, legacy: true });
    const next = await runAttempt(job.id, 'new-anchor', { webVersionCandidate: candidateFor('Winter sale') });
    expect((await view(WEB_VERSION_TOKEN))._getStatusCode()).toBe(404);

    await transportSuccess(next.id, 'new-message');

    expect((await view(WEB_VERSION_TOKEN))._getStatusCode()).toBe(404);
    const stored = await emailJobRepository.findByWebVersionToken(WEB_VERSION_TOKEN);
    expect(stored?.webVersionSnapshot?.variables).toMatchObject({ offer: 'Spring sale' });
    expect(stored?.webVersionDeliveredAttemptId).toBeNull();
  });

  it('publishes confirmed transport success without downgrading a pre-existing click', async () => {
    const { attempt } = await seed({ delivered: false });
    await emailSendAttemptRepository.recordClick(TRACKING_TOKEN, 'https://shop.example.test/deal');
    expect((await view(WEB_VERSION_TOKEN))._getStatusCode()).toBe(404);

    await transportSuccess(attempt.id, 'clicked-message');

    expect((await view(WEB_VERSION_TOKEN))._getStatusCode()).toBe(200);
    expect(await EmailSendAttempt.findById(attempt.id).lean()).toMatchObject({
      status: EmailSendStatus.CLICKED,
      providerMessageId: 'clicked-message',
    });
  });

  it('does not expose a mixed run when only its internal recipients succeeded', async () => {
    const { job } = await seed({ delivered: false });
    const staff = await runAttempt(job.id, 'mixed-staff', {
      recipientEmail: 'ann@staff.example',
      isStaffOnly: false,
      webVersionSourceAttemptId: null,
    });
    await transportSuccess(staff.id, 'staff-message');
    expect((await view(WEB_VERSION_TOKEN))._getStatusCode()).toBe(404);
  });

  it('keeps snapshot bodies out of ordinary job and attempt reads', async () => {
    const { job, attempt } = await seed({ delivered: true });

    expect((await emailJobRepository.findById(job.id))?.webVersionSnapshot).toBeUndefined();
    expect((await emailSendAttemptRepository.findById(attempt.id))?.webVersionCandidate).toBeUndefined();
  });
});
