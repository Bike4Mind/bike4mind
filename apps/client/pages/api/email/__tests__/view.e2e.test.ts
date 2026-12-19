import { describe, it, expect, vi, beforeAll, afterAll, afterEach } from 'vitest';
import { createMocks } from 'node-mocks-http';
import mongoose from 'mongoose';
import type { MongoMemoryServer } from 'mongodb-memory-server';
import {
  createMongoServer,
  MONGO_TEST_TIMEOUT_MS,
} from '../../../../../../packages/database/src/__test__/createMongoServer';
import { EmailCategory, EmailJobStatus, EmailSendStatus } from '@bike4mind/common';
import { User } from '@bike4mind/database';
import { EmailJob, emailJobRepository } from '@bike4mind/database/models/infra/email/EmailJobModel';
import { EmailSendAttempt } from '@bike4mind/database/models/infra/email/EmailSendAttemptModel';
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

let server: MongoMemoryServer;
let handler: Handler;

beforeAll(async () => {
  process.env.APP_URL = APP_URL;
  server = await createMongoServer();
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

async function seed(options: { delivered: boolean; testOnly?: boolean; snapshot?: boolean }) {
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
  if (options.snapshot ?? true) {
    await EmailJob.updateOne(
      { _id: job._id },
      { $set: { webVersionSnapshot: buildWebVersionSnapshot({ job: job.toJSON(), template, sentAt: SENT_AT }) } }
    );
  }
  await EmailSendAttempt.create({
    jobId: job.id,
    recipientId: user.id,
    recipientType: 'user',
    recipientEmail: RECIPIENT_EMAIL,
    trackingToken: TRACKING_TOKEN,
    isTestEmail: options.testOnly ?? false,
    status: options.delivered ? EmailSendStatus.SENT : EmailSendStatus.PENDING,
    renderedHtml: `<p>Hi ${RECIPIENT_NAME} ${RECIPIENT_EMAIL} ${TRACKING_TOKEN}</p>`,
  });
  return { job, template };
}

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

  it('never replaces the first snapshot', async () => {
    const { job, template } = await seed({ delivered: true });

    const replaced = await emailJobRepository.saveWebVersionSnapshot(
      job.id,
      buildWebVersionSnapshot({
        job: { variables: { offer: 'Winter sale' } },
        template: { subject: 'S', htmlContent: template.htmlContent },
        sentAt: new Date('2027-01-01T00:00:00Z'),
      })
    );

    expect(replaced).toBe(false);
    expect((await view(WEB_VERSION_TOKEN))._getData()).toContain('Spring sale is live.');
  });

  it('keeps the snapshot out of ordinary job reads', async () => {
    const { job } = await seed({ delivered: true });

    expect((await emailJobRepository.findById(job.id))?.webVersionSnapshot).toBeUndefined();
  });
});
