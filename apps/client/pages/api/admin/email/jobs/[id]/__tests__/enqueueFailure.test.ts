// @vitest-environment node
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { createMocks } from 'node-mocks-http';

type RouteFn = (req: unknown, res: unknown) => unknown;

const h = vi.hoisted(() => ({
  assertBonusTokens: vi.fn(),
  findById: vi.fn(),
  claimForSending: vi.fn(),
  findSendable: vi.fn(),
  claimForStart: vi.fn(),
  releaseSendingClaim: vi.fn(),
  transitionStatus: vi.fn(),
  sendToQueue: vi.fn(),
  assertCampaignSendAllowed: vi.fn(),
}));

vi.mock('@server/middlewares/adminApi', () => ({
  adminApi: () => {
    const routes: Record<string, RouteFn> = {};
    const chain = Object.assign(
      (req: unknown, res: unknown) => routes[(req as { method?: string }).method ?? 'GET']?.(req, res),
      { post: (fn: RouteFn) => ((routes.POST = fn), chain) }
    );
    return chain;
  },
}));
vi.mock('@bike4mind/database', () => ({
  emailJobRepository: {
    findById: h.findById,
    claimForSending: h.claimForSending,
    findSendable: h.findSendable,
    claimForStart: h.claimForStart,
    releaseSendingClaim: h.releaseSendingClaim,
    transitionStatus: h.transitionStatus,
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

import sendHandler from '../send';
import testSendHandler from '../test-send';
import startHandler from '../start';

type Handler = (req: unknown, res: unknown) => Promise<void>;

const call = (handler: unknown, body: Record<string, unknown> = {}) => {
  const { req, res } = createMocks({ method: 'POST', query: { id: 'job-1' }, body });
  (req as Record<string, unknown>).user = { id: 'admin-1', isAdmin: true, name: 'Admin', email: 'me@example.com' };
  return (handler as Handler)(req, res);
};

const previousRun = { lastSentAt: new Date('2026-01-01T00:00:00Z'), startedAt: new Date('2026-01-01T00:00:00Z') };
const draftJob = {
  id: 'job-1',
  name: 'Launch',
  templateId: 'tpl-1',
  category: 'newsletter',
  testEmailAddresses: ['qa@example.com'],
  status: 'draft',
  overallStatus: 'partial',
  lastSentBy: 'admin-0',
  startedBy: 'admin-0',
  ...previousRun,
  updatedAt: new Date('2026-02-01T00:00:00Z'),
};
const queueDown = new Error('queue unavailable');

beforeEach(() => {
  vi.clearAllMocks();
  h.findById.mockResolvedValue(draftJob);
  h.claimForSending.mockResolvedValue({ ...draftJob, overallStatus: 'sending' });
  h.findSendable.mockResolvedValue(draftJob);
  h.claimForStart.mockResolvedValue({ ...draftJob, status: 'queued', updatedAt: new Date('2026-03-01T00:00:00Z') });
  h.releaseSendingClaim.mockResolvedValue(true);
  h.transitionStatus.mockResolvedValue(true);
  h.sendToQueue.mockRejectedValue(queueDown);
  h.assertCampaignSendAllowed.mockResolvedValue({ recipientCount: 1, internalOnly: true });
});

const expectSendingClaimReleased = () => {
  const claimedAt = h.claimForSending.mock.calls[0][1].lastSentAt;
  expect(claimedAt).toBeInstanceOf(Date);
  // Keyed on this claim, restoring the pre-claim run fields so every claim path accepts the job again.
  expect(h.releaseSendingClaim).toHaveBeenCalledExactlyOnceWith(
    'job-1',
    claimedAt,
    expect.objectContaining({ overallStatus: 'partial', lastSentBy: 'admin-0', startedBy: 'admin-0', ...previousRun })
  );
};

describe('a failed enqueue hands the claim back', () => {
  it('send releases its sending claim and rethrows', async () => {
    await expect(call(sendHandler)).rejects.toBe(queueDown);
    expectSendingClaimReleased();
  });

  it.each([
    ['a test-mode send', () => call(sendHandler, { testMode: true })],
    ['test-send', () => call(testSendHandler)],
  ])('%s claims nothing, so it rethrows without a release', async (_label, run) => {
    await expect(run()).rejects.toBe(queueDown);
    expect(h.claimForSending).not.toHaveBeenCalled();
    expect(h.releaseSendingClaim).not.toHaveBeenCalled();
  });

  it('send still surfaces the enqueue error when the release itself fails', async () => {
    h.releaseSendingClaim.mockRejectedValue(new Error('db down'));
    await expect(call(sendHandler)).rejects.toBe(queueDown);
  });

  it('start returns its QUEUED claim to DRAFT, keyed on the claim write, and rethrows', async () => {
    await expect(call(startHandler)).rejects.toBe(queueDown);
    expect(h.transitionStatus).toHaveBeenCalledExactlyOnceWith(
      'job-1',
      'queued',
      'draft',
      new Date('2026-03-01T00:00:00Z'),
      ['startedAt', 'startedBy']
    );
  });

  it('a successful enqueue releases nothing', async () => {
    h.sendToQueue.mockResolvedValue(undefined);
    await call(sendHandler);
    expect(h.releaseSendingClaim).not.toHaveBeenCalled();
  });
});
