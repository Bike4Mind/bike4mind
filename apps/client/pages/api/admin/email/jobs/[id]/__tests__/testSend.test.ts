// @vitest-environment node
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createMocks } from 'node-mocks-http';
import { BadRequestError } from '@bike4mind/common';

type RouteFn = (req: unknown, res: unknown) => unknown;

const h = vi.hoisted(() => ({
  assertBonusTokens: vi.fn(),
  findById: vi.fn(),
  update: vi.fn(),
  claimForSending: vi.fn(),
  findSendable: vi.fn(),
  claimForStart: vi.fn(),
  sendToQueue: vi.fn(),
  assertCampaignSendAllowed: vi.fn(),
}));

vi.mock('@server/middlewares/adminApi', () => ({
  adminApi: () => {
    const routes: Record<string, RouteFn> = {};
    const chain = Object.assign(
      (req: unknown, res: unknown) => routes[(req as { method?: string }).method ?? 'GET']?.(req, res),
      {
        get: (fn: RouteFn) => ((routes.GET = fn), chain),
        post: (fn: RouteFn) => ((routes.POST = fn), chain),
        put: (fn: RouteFn) => ((routes.PUT = fn), chain),
      }
    );
    return chain;
  },
}));
vi.mock('@bike4mind/database', () => ({
  emailJobRepository: {
    findById: h.findById,
    update: h.update,
    claimForSending: h.claimForSending,
    findSendable: h.findSendable,
    claimForStart: h.claimForStart,
  },
  withTransaction: (fn: () => Promise<unknown>) => fn(),
}));
vi.mock('@bike4mind/server-utils/utils/sqs', () => ({ sendToQueue: h.sendToQueue }));
vi.mock('@bike4mind/server-utils/utils/dlqRegistry', () => ({
  getSourceQueueUrl: (name: string) => `queue://${name}`,
}));
vi.mock('@bike4mind/server-utils/utils/adminAudit', () => ({
  recordAdminActionFromRequest: vi.fn(),
  definedKeys: (value: Record<string, unknown>) => Object.keys(value).filter(key => value[key] !== undefined),
}));
vi.mock('@bike4mind/server-utils/email/campaignSendSafeguards', async importOriginal => ({
  ...(await importOriginal<typeof import('@bike4mind/server-utils/email/campaignSendSafeguards')>()),
  assertBonusTokensResolvable: h.assertBonusTokens,
  assertCampaignSendAllowed: h.assertCampaignSendAllowed,
}));

import testSendHandler from '../test-send';

type Handler = (req: unknown, res: unknown) => Promise<void>;

const call = async (
  body: Record<string, unknown> = {},
  user: Record<string, unknown> = {},
  extra: Record<string, unknown> = {}
) => {
  const { req, res } = createMocks({ method: 'POST', query: { id: 'job-1' }, body });
  (req as Record<string, unknown>).user = {
    id: 'admin-1',
    isAdmin: true,
    name: 'Admin',
    email: 'me@example.com',
    ...user,
  };
  Object.assign(req, extra);
  await (testSendHandler as Handler)(req, res);
  return res;
};

// No audience at all: the test send must not need one.
const draftJob = {
  id: 'job-1',
  name: 'Launch',
  templateId: 'tpl-1',
  category: 'newsletter',
  testEmailAddresses: [],
  status: 'draft',
  updatedAt: new Date('2026-01-01T00:00:00Z'),
};

beforeEach(() => {
  vi.clearAllMocks();
  h.findById.mockResolvedValue(draftJob);
  h.findSendable.mockResolvedValue(draftJob);
  h.sendToQueue.mockResolvedValue(undefined);
  h.assertCampaignSendAllowed.mockResolvedValue({ recipientCount: null, internalOnly: false });
});

describe('POST /api/admin/email/jobs/:id/test-send', () => {
  it('sends a draft with no audience to the caller, as an audience-free test', async () => {
    const res = await call();

    expect(res._getStatusCode()).toBe(200);
    expect(h.assertCampaignSendAllowed).toHaveBeenCalledWith(
      expect.objectContaining({ jobId: 'job-1', testMode: true })
    );
    expect(h.sendToQueue).toHaveBeenCalledExactlyOnceWith('queue://emailJobQueue', {
      jobId: 'job-1',
      testRun: {
        id: expect.any(String),
        requestedAt: expect.any(String),
        jobUpdatedAt: draftJob.updatedAt.toISOString(),
      },
      testMode: true,
      audienceFreeTest: true,
      testRecipients: ['me@example.com'],
      testSubjectIndicator: true,
      triggeredBy: 'Admin',
      staffOnly: false,
    });
  });

  it("leaves the job's status as it was instead of claiming it for sending", async () => {
    await call();
    expect(h.findSendable).toHaveBeenCalledWith('job-1', draftJob.updatedAt);
    expect(h.claimForSending).not.toHaveBeenCalled();
    expect(h.update).not.toHaveBeenCalled();
  });

  it('sends to the given addresses, normalized and deduped', async () => {
    await call({ testRecipients: ['A@example.com', 'a@example.com ', 'b@example.com'] });
    expect(h.sendToQueue.mock.calls[0][1].testRecipients).toEqual(['a@example.com', 'b@example.com']);
  });

  it.each([
    ['a malformed address', { testRecipients: ['not-an-address'] }],
    ['too many addresses', { testRecipients: Array.from({ length: 11 }, (_, i) => `t${i}@example.com`) }],
    ['an unknown field', { recipientFilter: { allUsers: true } }],
  ])('refuses %s and enqueues nothing', async (_name, body) => {
    await expect(call(body)).rejects.toThrow(BadRequestError);
    expect(h.sendToQueue).not.toHaveBeenCalled();
  });

  it('refuses when no address is given and the caller has none', async () => {
    await expect(call({}, { email: undefined })).rejects.toThrow('no email address');
    expect(h.findSendable).not.toHaveBeenCalled();
  });

  it('checks the test addresses with the caller as sender, so a key is held to staff addresses', async () => {
    await call({ testRecipients: ['me@staff.example'] });
    expect(h.assertCampaignSendAllowed).toHaveBeenCalledWith(
      expect.objectContaining({
        testRecipients: ['me@staff.example'],
        sender: { actor: 'session', mayBroadSend: true },
      })
    );
  });

  describe('from an API key, through the real send check', () => {
    const asKey = { apiKeyInfo: { scopes: ['email-campaigns:write'] } };

    beforeEach(async () => {
      vi.stubEnv('NEXT_PUBLIC_INTERNAL_STAFF_DOMAINS', 'staff.example');
      const actual = await vi.importActual<typeof import('@bike4mind/server-utils/email/campaignSendSafeguards')>(
        '@bike4mind/server-utils/email/campaignSendSafeguards'
      );
      h.assertCampaignSendAllowed.mockImplementation(actual.assertCampaignSendAllowed);
    });
    afterEach(() => {
      vi.unstubAllEnvs();
    });

    it('sends an audience-free test to staff addresses, restricted to staff at dispatch', async () => {
      const res = await call({ testRecipients: ['me@staff.example'] }, {}, asKey);

      expect(res._getStatusCode()).toBe(200);
      expect(h.sendToQueue).toHaveBeenCalledExactlyOnceWith(
        'queue://emailJobQueue',
        expect.objectContaining({ audienceFreeTest: true, testRecipients: ['me@staff.example'], staffOnly: true })
      );
    });

    it('refuses a test to an address outside the staff domains and claims nothing', async () => {
      await expect(
        call({ testRecipients: ['me@staff.example', 'x@outside.example'] }, {}, asKey)
      ).rejects.toMatchObject({ statusCode: 403, additionalInfo: { errorCode: 'internal_only_for_agents' } });
      expect(h.findSendable).not.toHaveBeenCalled();
      expect(h.sendToQueue).not.toHaveBeenCalled();
    });
  });

  it('refuses a bonus token no bonus fills and claims nothing', async () => {
    h.assertBonusTokens.mockRejectedValueOnce(new BadRequestError('no bonus fills it'));

    await expect(call()).rejects.toMatchObject({ statusCode: 400 });
    expect(h.assertBonusTokens).toHaveBeenCalledWith(expect.objectContaining({ id: 'job-1', templateId: 'tpl-1' }));
    expect(h.findSendable).not.toHaveBeenCalled();
    expect(h.sendToQueue).not.toHaveBeenCalled();
  });

  it('enqueues nothing while the job is already sending', async () => {
    h.findSendable.mockResolvedValue(null);
    h.findById.mockResolvedValueOnce(draftJob).mockResolvedValueOnce({ ...draftJob, overallStatus: 'sending' });
    await expect(call()).rejects.toThrow('currently being sent');
    expect(h.sendToQueue).not.toHaveBeenCalled();
  });

  it('requires the content that passed the send checks to still be current before enqueuing', async () => {
    h.findSendable.mockResolvedValue(null);
    await expect(call()).rejects.toMatchObject({ statusCode: 409 });
    expect(h.findSendable).toHaveBeenCalledWith(draftJob.id, draftJob.updatedAt);
    expect(h.sendToQueue).not.toHaveBeenCalled();
  });
});
