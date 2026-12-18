// @vitest-environment node
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { createMocks } from 'node-mocks-http';
import { BadRequestError } from '@bike4mind/common';

type RouteFn = (req: unknown, res: unknown) => unknown;

const h = vi.hoisted(() => ({
  findById: vi.fn(),
  update: vi.fn(),
  claimForSending: vi.fn(),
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
  assertCampaignSendAllowed: h.assertCampaignSendAllowed,
}));

import testSendHandler from '../test-send';

type Handler = (req: unknown, res: unknown) => Promise<void>;

const call = async (body: Record<string, unknown> = {}, user: Record<string, unknown> = {}) => {
  const { req, res } = createMocks({ method: 'POST', query: { id: 'job-1' }, body });
  (req as Record<string, unknown>).user = {
    id: 'admin-1',
    isAdmin: true,
    name: 'Admin',
    email: 'me@example.com',
    ...user,
  };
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
};

beforeEach(() => {
  vi.clearAllMocks();
  h.findById.mockResolvedValue(draftJob);
  h.claimForSending.mockResolvedValue(draftJob);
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
      testMode: true,
      audienceFreeTest: true,
      testRecipients: ['me@example.com'],
      testSubjectIndicator: true,
      triggeredBy: 'Admin',
      staffOnly: false,
    });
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
    expect(h.claimForSending).not.toHaveBeenCalled();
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

  it('enqueues nothing while the job is already sending', async () => {
    h.claimForSending.mockResolvedValue(null);
    await expect(call()).rejects.toThrow('currently being sent');
    expect(h.sendToQueue).not.toHaveBeenCalled();
  });
});
