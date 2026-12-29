import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createMocks } from 'node-mocks-http';
import { ApiKeyScope, EMAIL_CAMPAIGNS_MANAGE, type AdminPermissionId } from '@bike4mind/common';

const h = vi.hoisted(() => ({ adminOptions: undefined as unknown, save: vi.fn(), audit: vi.fn() }));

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
vi.mock('@server/email/saveNewsletterDraft', () => ({ saveNewsletterDraft: h.save }));
vi.mock('@bike4mind/server-utils/utils/adminAudit', () => ({ recordAdminActionFromRequest: h.audit }));

import { BadRequestError } from '@bike4mind/server-utils/utils/errors';
import { SAMPLE_ISSUE } from '@bike4mind/server-utils/email/newsletter/__fixtures__/sampleIssue';
import handler from '../draft';

const ADMIN = { id: 'a'.repeat(24), isAdmin: true, name: 'Jane Roe', email: 'jane@example.com' };
const delegate = (...adminPermissions: AdminPermissionId[]) => ({ ...ADMIN, isAdmin: false, adminPermissions });
const TEMPLATE_ID = 'b'.repeat(24);
const JOB_ID = 'c'.repeat(24);
const ISSUE = { ...SAMPLE_ISSUE, id: 'issue-1' };
const BODY = { issue: ISSUE, segment: 'internal_staff' };

// Rows as stored, addresses included, so a spread into the response or the audit would show.
const SAVED = {
  template: { id: TEMPLATE_ID, name: 'Subject', replyTo: 'jane@example.com', createdBy: ADMIN.id },
  job: { id: JOB_ID, name: 'Subject', status: 'draft', testEmailAddresses: ['tester@example.com'] },
  templateCreated: true,
  jobCreated: true,
  audienceCount: 1234,
  warnings: [{ severity: 'warning', code: 'size', message: 'Large email', where: 'html' }],
};

async function call(body: unknown, extra: Record<string, unknown> = { user: ADMIN }) {
  const { req, res } = createMocks({ method: 'POST' });
  Object.assign(req, { body }, extra);
  await (handler as unknown as (req: unknown, res: unknown) => Promise<unknown>)(req, res);
  return { status: res._getStatusCode(), body: res._getJSONData() };
}

describe('POST /api/admin/email/newsletter/draft', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.save.mockResolvedValue(SAVED);
    h.audit.mockResolvedValue(null);
    vi.stubEnv('APP_URL', 'https://app.example.com');
  });
  afterEach(() => vi.unstubAllEnvs());

  it.each([
    ['a signed-in admin', { user: delegate('email:manage') }],
    ['an API key', { user: ADMIN, apiKeyInfo: { scopes: [ApiKeyScope.ADMIN] } }],
  ])('answers %s with ids, a count and a link, and no address', async (_label, extra) => {
    const { status, body } = await call({ ...BODY, segment: 'logged_in_users' }, extra);
    expect(status).toBe(201);
    expect(body).toEqual({
      templateId: TEMPLATE_ID,
      campaignId: JOB_ID,
      status: 'draft',
      audienceCount: 1234,
      adminUrl: `https://app.example.com/admin?tab=email-marketing&emailCampaign=${JOB_ID}`,
      warnings: SAVED.warnings,
    });
    expect(JSON.stringify(body)).not.toContain('@');
  });

  it('answers 200 with the stored status when the campaign already existed', async () => {
    h.save.mockResolvedValue({
      ...SAVED,
      templateCreated: false,
      jobCreated: false,
      job: { ...SAVED.job, status: 'completed' },
    });
    const { status, body } = await call(BODY);
    expect(status).toBe(200);
    expect(body.status).toBe('completed');
    expect(h.audit.mock.calls.map(([, entry]) => entry.action)).toEqual([
      'email.template.updated',
      'email.job.updated',
    ]);
  });

  it('takes the sender from the caller and trims the issue id', async () => {
    await call({ ...BODY, issue: { ...ISSUE, id: '  issue-1  ' }, offerEndsInHours: 48 });
    expect(h.save).toHaveBeenCalledTimes(1);
    expect(h.save.mock.calls[0][0]).toMatchObject({
      issue: { id: 'issue-1' },
      segment: 'internal_staff',
      offerEndsInHours: 48,
      admin: { id: ADMIN.id, name: 'Jane Roe', email: 'jane@example.com' },
    });
  });

  it('audits both rows against the caller, with no address', async () => {
    await call(BODY);
    expect(h.audit).toHaveBeenCalledTimes(2);
    expect(h.audit.mock.calls.every(([req]) => req.user.id === ADMIN.id)).toBe(true);
    const entries = h.audit.mock.calls.map(([, entry]) => entry);
    expect(entries).toEqual([
      expect.objectContaining({
        action: 'email.template.created',
        target: { kind: 'settings', id: TEMPLATE_ID, displayName: 'Subject' },
        details: { campaignId: JOB_ID },
      }),
      expect.objectContaining({
        action: 'email.job.created',
        target: { kind: 'settings', id: JOB_ID, displayName: 'Subject' },
        details: { templateId: TEMPLATE_ID, segment: 'internal_staff', audienceCount: 1234 },
      }),
    ]);
    expect(JSON.stringify(entries)).not.toContain('@');
  });

  const { id: _id, ...WITHOUT_ID } = ISSUE;
  it.each<[string, unknown]>([
    ['a null body', null],
    ['an array body', [BODY]],
    ['an issue without an id', { ...BODY, issue: WITHOUT_ID }],
    ['a blank issue id', { ...BODY, issue: { ...ISSUE, id: '   ' } }],
    ['a missing segment', { issue: ISSUE }],
    ['an unknown segment', { ...BODY, segment: 'everyone' }],
    ['a raw recipient filter', { ...BODY, recipientFilter: { allUsers: true } }],
    ['a sender in the body', { ...BODY, fromName: 'Someone Else' }],
    ['a sender in the issue', { ...BODY, issue: { ...ISSUE, replyTo: 'other@example.com' } }],
    ['a zero offer end', { ...BODY, offerEndsInHours: 0 }],
    ['a fractional offer end', { ...BODY, offerEndsInHours: 1.5 }],
    ['an offer end past the limit', { ...BODY, offerEndsInHours: 8761 }],
  ])('400s %s without saving', async (_label, body) => {
    await expect(call(body)).rejects.toMatchObject({
      statusCode: 400,
      additionalInfo: { issues: expect.arrayContaining([expect.objectContaining({ message: expect.any(String) })]) },
    });
    expect(h.save).not.toHaveBeenCalled();
    expect(h.audit).not.toHaveBeenCalled();
  });

  it.each([
    ['only reads campaigns', delegate('support:read')],
    ['only sends campaigns', delegate('email:send')],
    ['has no admin permission', delegate()],
  ])('403s a user who %s', async (_label, user) => {
    await expect(call(BODY, { user })).rejects.toMatchObject({ statusCode: 403 });
    expect(h.save).not.toHaveBeenCalled();
  });

  it('passes a refusal through and audits nothing', async () => {
    h.save.mockRejectedValue(new BadRequestError('Not ready', { errorCode: 'newsletter_not_ready', problems: [] }));
    await expect(call(BODY)).rejects.toMatchObject({
      statusCode: 400,
      additionalInfo: { errorCode: 'newsletter_not_ready' },
    });
    expect(h.audit).not.toHaveBeenCalled();
  });

  it('fails before saving when the app URL is not configured', async () => {
    vi.stubEnv('APP_URL', '');
    await expect(call(BODY)).rejects.toThrow('APP_URL');
    expect(h.save).not.toHaveBeenCalled();
  });

  it('admits full-admin and email campaign keys on the manage permission', () => {
    expect(h.adminOptions).toMatchObject({
      adminPermissions: { POST: EMAIL_CAMPAIGNS_MANAGE },
      requiredScopes: [ApiKeyScope.ADMIN, ApiKeyScope.EMAIL_CAMPAIGNS_WRITE],
    });
  });
});
