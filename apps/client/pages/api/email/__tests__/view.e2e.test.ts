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
import { EmailJob } from '@bike4mind/database/models/infra/email/EmailJobModel';
import { EmailSendAttempt } from '@bike4mind/database/models/infra/email/EmailSendAttemptModel';
import { EmailTemplate } from '@bike4mind/database/models/infra/email/EmailTemplateModel';
import { personalizeCampaignContent } from '@bike4mind/server-utils/email/renderCampaign';

vi.setConfig({ testTimeout: MONGO_TEST_TIMEOUT_MS, hookTimeout: MONGO_TEST_TIMEOUT_MS });

type Handler = (req: unknown, res: unknown) => unknown;

vi.mock('@server/middlewares/baseApi', () => ({
  baseApi: () => {
    let get: Handler | undefined;
    const chain = Object.assign((req: unknown, res: unknown) => get?.(req, res), {
      use: () => chain,
      get: (fn: Handler) => ((get = fn), chain),
    });
    return chain;
  },
}));
vi.mock('@bike4mind/server-utils/middlewares/rateLimit', () => ({
  rateLimit: () => (_req: unknown, _res: unknown, next: () => void) => next(),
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

async function seed(options: { delivered: boolean; testOnly?: boolean }) {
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
  });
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

  it('404s once the template is gone', async () => {
    const { template } = await seed({ delivered: true });
    await EmailTemplate.deleteOne({ _id: template.id });

    expect((await view(WEB_VERSION_TOKEN))._getStatusCode()).toBe(404);
  });
});
