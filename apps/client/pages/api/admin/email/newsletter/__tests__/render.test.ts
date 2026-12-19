import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createMocks } from 'node-mocks-http';
import { EMAIL_CAMPAIGNS_READ, type AdminPermissionId } from '@bike4mind/common';

const h = vi.hoisted(() => ({ adminOptions: undefined as unknown }));

vi.mock('@server/middlewares/adminApi', async () => {
  const mock = await (await import('@server/middlewares/__tests__/adminApiMock')).adminApiMock();
  return {
    ...mock,
    adminApi: (options: Parameters<typeof mock.adminApi>[0]) => {
      h.adminOptions = options;
      return mock.adminApi(options);
    },
  };
});

import { SAMPLE_ISSUE } from '@bike4mind/server-utils/email/newsletter/__fixtures__/sampleIssue';
import handler from '../render';

const ADMIN = { id: 'a'.repeat(24), isAdmin: true, username: 'admin', email: 'admin@example.com' };
const delegate = (...adminPermissions: AdminPermissionId[]) => ({ ...ADMIN, isAdmin: false, adminPermissions });

async function call(body: unknown, extra: Record<string, unknown> = { user: ADMIN }) {
  const { req, res } = createMocks({ method: 'POST', body: body as never });
  Object.assign(req, extra);
  await (handler as unknown as (req: unknown, res: unknown) => Promise<unknown>)(req, res);
  return { status: res._getStatusCode(), body: res._getJSONData() };
}

describe('POST /api/admin/email/newsletter/render', () => {
  beforeEach(() => {
    vi.stubEnv('NEXT_PUBLIC_CDN_URL', 'https://cdn.example.com');
    vi.stubEnv('APP_URL', 'https://app.example.com');
  });
  afterEach(() => vi.unstubAllEnvs());

  it('renders the sample issue into campaign parts with no errors', async () => {
    const { status, body } = await call(SAMPLE_ISSUE, { user: delegate('support:read') });
    expect(status).toBe(200);
    expect(body.subject).toBe(SAMPLE_ISSUE.subject);
    expect(body.preheader).toBe(SAMPLE_ISSUE.preheader);
    expect(body.html).toContain('href="{{unsubscribeUrl}}"');
    expect(body.text).toContain('{{unsubscribeUrl}}');
    expect(body.problems.filter((p: { severity: string }) => p.severity === 'error')).toEqual([]);
    // The route cannot know the sending job, so the offer-end token stays a warning, never an error.
    expect(body.problems).toEqual(
      expect.arrayContaining([expect.objectContaining({ severity: 'warning', code: 'conditional_token' })])
    );
  });

  it('returns readiness errors in a 200 for a relative image and an unfilled slot', async () => {
    const issue = {
      ...SAMPLE_ISSUE,
      hero: { ...SAMPLE_ISSUE.hero, image: 'hero.png' },
      intro: ['[LABEL: write the opener]'],
    };
    const { status, body } = await call(issue);
    expect(status).toBe(200);
    const codes = body.problems
      .filter((p: { severity: string }) => p.severity === 'error')
      .map((p: { code: string }) => p.code);
    expect(codes).toEqual(expect.arrayContaining(['relative_image', 'unfilled_slot']));
  });

  it('400s a malformed issue with the Zod issues', async () => {
    const { title: _title, ...untitled } = SAMPLE_ISSUE;
    await expect(call(untitled)).rejects.toMatchObject({
      statusCode: 400,
      additionalInfo: { issues: expect.arrayContaining([expect.objectContaining({ path: 'title' })]) },
    });
  });

  it.each([
    ['a string', 'not an issue'],
    ['an array', [SAMPLE_ISSUE]],
  ])('400s %s body', async (_label, body) => {
    await expect(call(body)).rejects.toMatchObject({ statusCode: 400 });
  });

  it('403s a user without email campaign read access', async () => {
    await expect(call(SAMPLE_ISSUE, { user: delegate('users:moderate') })).rejects.toMatchObject({ statusCode: 403 });
  });

  it('is a signed-in-only admin route that no API key can call', () => {
    expect(h.adminOptions).toMatchObject({ adminPermissions: { POST: EMAIL_CAMPAIGNS_READ }, auth: 'jwtOnly' });
    expect(h.adminOptions).not.toHaveProperty('requiredScopes');
  });
});
