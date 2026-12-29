// @vitest-environment node
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { createMocks } from 'node-mocks-http';

type RouteFn = (req: unknown, res: unknown) => unknown;

const h = vi.hoisted(() => ({
  assertBonusTokens: vi.fn(),
  audit: vi.fn(),
  findById: vi.fn(),
  update: vi.fn(),
  updateIfCurrent: vi.fn(),
  claimForSchedule: vi.fn(),
  create: vi.fn(),
  claimForSending: vi.fn(),
  findSendable: vi.fn(),
  claimForStart: vi.fn(),
  transitionStatus: vi.fn(),
  cancelPendingAttempts: vi.fn(),
  sendToQueue: vi.fn(),
  reconcile: vi.fn(),
  findTemplate: vi.fn(),
  findNewsletterIssue: vi.fn(),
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
    updateIfCurrent: h.updateIfCurrent,
    claimForSchedule: h.claimForSchedule,
    create: h.create,
    claimForSending: h.claimForSending,
    findSendable: h.findSendable,
    claimForStart: h.claimForStart,
    transitionStatus: h.transitionStatus,
    findNewsletterIssue: h.findNewsletterIssue,
  },
  emailSendAttemptRepository: { cancelPendingAttempts: h.cancelPendingAttempts },
  emailTemplateRepository: { findById: h.findTemplate },
  withTransaction: (fn: () => Promise<unknown>) => fn(),
}));
vi.mock('@bike4mind/server-utils/utils/sqs', () => ({ sendToQueue: h.sendToQueue }));
// The send safeguards have their own suites (campaignSendSafeguards.test.ts, sendSafeguards.test.ts).
vi.mock('@bike4mind/server-utils/email/campaignSendSafeguards', async importOriginal => ({
  ...(await importOriginal<typeof import('@bike4mind/server-utils/email/campaignSendSafeguards')>()),
  assertBonusTokensResolvable: h.assertBonusTokens,
  assertCampaignSendAllowed: async () => ({ recipientCount: 1, internalOnly: true }),
}));
vi.mock('@bike4mind/server-utils/email/reconcileEmailJob', () => ({ reconcileEmailJob: h.reconcile }));
vi.mock('@bike4mind/server-utils/utils/dlqRegistry', () => ({
  getSourceQueueUrl: (name: string) => `queue://${name}`,
}));
vi.mock('@bike4mind/server-utils/utils/adminAudit', () => ({
  recordAdminActionFromRequest: h.audit,
  definedKeys: (data: Record<string, unknown>) => Object.keys(data).filter(key => data[key] !== undefined),
}));

import startHandler from '../start';
import sendHandler from '../send';
import cloneHandler from '../clone';
import scheduleHandler from '../schedule';
import cancelHandler from '../cancel';
import updateHandler from '../index';

type Handler = (req: unknown, res: unknown) => Promise<void>;

const call = async (handler: unknown, method: 'POST' | 'PUT', body: Record<string, unknown> = {}) => {
  const { req, res } = createMocks({ method, query: { id: 'job-1' }, body });
  (req as Record<string, unknown>).user = { id: 'admin-1', isAdmin: true, name: 'Admin', email: 'a@example.com' };
  await (handler as Handler)(req, res);
  return { req, res };
};

const draftJob = {
  id: 'job-1',
  name: 'Launch',
  templateId: 'tpl-1',
  subject: 'Hi',
  isTestMode: false,
  status: 'draft',
  updatedAt: new Date('2026-01-01T00:00:00Z'),
};

beforeEach(() => {
  vi.clearAllMocks();
  h.audit.mockResolvedValue(null);
  h.findById.mockResolvedValue(draftJob);
  h.findNewsletterIssue.mockResolvedValue(null);
  h.update.mockImplementation(async (input: Record<string, unknown>) => ({ ...draftJob, ...input }));
  h.updateIfCurrent.mockImplementation(async (existing: typeof draftJob, input: Record<string, unknown>) => ({
    ...existing,
    ...input,
  }));
  h.claimForSchedule.mockImplementation(async (_id: string, _at: Date, input: Record<string, unknown>) => ({
    ...draftJob,
    status: 'scheduled',
    ...input,
  }));
  h.create.mockImplementation(async (input: Record<string, unknown>) => ({ id: 'job-2', ...input }));
  h.claimForSending.mockResolvedValue(draftJob);
  h.findSendable.mockResolvedValue(draftJob);
  h.claimForStart.mockResolvedValue(draftJob);
  h.transitionStatus.mockResolvedValue(true);
  h.cancelPendingAttempts.mockResolvedValue(3);
  h.sendToQueue.mockResolvedValue(undefined);
});

describe('POST /api/admin/email/jobs/:id/start', () => {
  it('writes the strict audit after the claim and before the enqueue', async () => {
    const { req, res } = await call(startHandler, 'POST');

    expect(res._getStatusCode()).toBe(200);
    expect(h.audit).toHaveBeenCalledTimes(1);
    expect(h.audit.mock.calls[0][0]).toBe(req);
    expect(h.audit.mock.calls[0][1]).toMatchObject({
      action: 'email.job.started',
      target: { kind: 'settings', id: 'job-1', displayName: 'Launch' },
    });
    expect(h.audit.mock.calls[0][1].details).not.toHaveProperty('subject');
    expect(h.claimForStart).toHaveBeenCalledWith(
      'job-1',
      { startedBy: 'admin-1', startedAt: expect.any(Date) },
      draftJob.updatedAt
    );
    expect(h.claimForStart.mock.invocationCallOrder[0]).toBeLessThan(h.audit.mock.invocationCallOrder[0]);
    expect(h.audit.mock.invocationCallOrder[0]).toBeLessThan(h.sendToQueue.mock.invocationCallOrder[0]);
  });

  it('records a stored test-mode job as a real start, since the worker sends it to the full filter', async () => {
    h.claimForStart.mockResolvedValue({ ...draftJob, isTestMode: true });

    await call(startHandler, 'POST');

    expect(h.audit.mock.calls[0][1]).toMatchObject({ action: 'email.job.started' });
  });

  it('rejects an already-started job without auditing or enqueuing', async () => {
    h.claimForStart.mockResolvedValue(null);
    h.findById.mockResolvedValue({ ...draftJob, status: 'queued' });

    await expect(call(startHandler, 'POST')).rejects.toThrow('Job has already been started');

    expect(h.audit).not.toHaveBeenCalled();
    expect(h.sendToQueue).not.toHaveBeenCalled();
  });

  it('rejects a missing job', async () => {
    h.claimForStart.mockResolvedValue(null);
    h.findById.mockResolvedValue(null);

    await expect(call(startHandler, 'POST')).rejects.toThrow('Job not found');
  });

  it('sends nothing when the audit write fails', async () => {
    h.audit.mockRejectedValue(new Error('audit down'));

    await expect(call(startHandler, 'POST')).rejects.toThrow('audit down');

    expect(h.sendToQueue).not.toHaveBeenCalled();
  });
});

describe('POST /api/admin/email/jobs/:id/send', () => {
  it('writes the strict audit after the claim and before the enqueue', async () => {
    const { req, res } = await call(sendHandler, 'POST', { userIds: ['u1', 'u2'] });

    expect(res._getStatusCode()).toBe(200);
    expect(h.audit).toHaveBeenCalledTimes(1);
    expect(h.audit.mock.calls[0][0]).toBe(req);
    expect(h.audit.mock.calls[0][1]).toMatchObject({
      action: 'email.job.sent',
      target: { kind: 'settings', id: 'job-1', displayName: 'Launch' },
      details: { userIdCount: 2, testMode: false },
    });
    expect(h.audit.mock.calls[0][1].details).not.toHaveProperty('subject');
    const claimUpdates = h.claimForSending.mock.calls[0][1];
    expect(claimUpdates.startedAt).toBeInstanceOf(Date);
    expect(claimUpdates.startedAt).toEqual(claimUpdates.lastSentAt);
    expect(h.claimForSending.mock.invocationCallOrder[0]).toBeLessThan(h.audit.mock.invocationCallOrder[0]);
    expect(h.audit.mock.invocationCallOrder[0]).toBeLessThan(h.sendToQueue.mock.invocationCallOrder[0]);
  });

  it('records a test-mode send under its own action', async () => {
    await call(sendHandler, 'POST', { testMode: true, testRecipients: ['t@example.com'] });

    expect(h.audit.mock.calls[0][1]).toMatchObject({
      action: 'email.job.test_sent',
      details: { testMode: true, testRecipientCount: 1 },
    });
    expect(h.findSendable).toHaveBeenCalledWith('job-1', draftJob.updatedAt);
    expect(h.claimForSending).not.toHaveBeenCalled();
  });

  it.each([
    {
      scenario: 'stored addresses only',
      testRecipients: undefined,
      expectedRecipients: ['stored@example.com', 'other-stored@example.com'],
    },
    {
      scenario: 'overlapping requested and stored addresses',
      testRecipients: ['requested@example.com', 'stored@example.com'],
      expectedRecipients: ['requested@example.com', 'stored@example.com', 'other-stored@example.com'],
    },
  ])('audits and enqueues the merged test recipients for $scenario', async ({ testRecipients, expectedRecipients }) => {
    h.findSendable.mockResolvedValue({
      ...draftJob,
      testEmailAddresses: ['stored@example.com', 'other-stored@example.com'],
    });

    await call(sendHandler, 'POST', { testMode: true, testRecipients });

    expect(h.audit.mock.calls[0][1]).toMatchObject({
      action: 'email.job.test_sent',
      details: { testMode: true, testRecipientCount: expectedRecipients.length },
    });
    expect(h.sendToQueue.mock.calls[0][1]).toMatchObject({
      testMode: true,
      testRecipients: expectedRecipients,
      testRun: {
        id: expect.any(String),
        requestedAt: expect.any(String),
        jobUpdatedAt: draftJob.updatedAt.toISOString(),
      },
    });
  });

  it('rejects test mode with no recipients without auditing or enqueuing', async () => {
    await expect(call(sendHandler, 'POST', { testMode: true })).rejects.toThrow('at least one test recipient');

    expect(h.audit).not.toHaveBeenCalled();
    expect(h.sendToQueue).not.toHaveBeenCalled();
  });

  it('rejects a job that is already sending without auditing or enqueuing', async () => {
    h.claimForSending.mockResolvedValue(null);
    h.findById.mockResolvedValueOnce(draftJob).mockResolvedValueOnce({ ...draftJob, overallStatus: 'sending' });

    await expect(call(sendHandler, 'POST')).rejects.toThrow('currently being sent');

    expect(h.audit).not.toHaveBeenCalled();
    expect(h.sendToQueue).not.toHaveBeenCalled();
  });

  it('rejects a missing job', async () => {
    h.claimForSending.mockResolvedValue(null);
    h.findById.mockResolvedValue(null);

    await expect(call(sendHandler, 'POST')).rejects.toThrow('Job not found');
  });

  it('records recipient filter counts, never the addresses or ids', async () => {
    await call(sendHandler, 'POST', {
      recipientFilter: { allUsers: true, userIds: ['u1'], specificEmails: ['a@example.com', 'b@example.com'] },
    });

    const details = h.audit.mock.calls[0][1].details;
    expect(details.recipientFilter).toEqual({
      all: false,
      allUsers: true,
      allSubscribers: false,
      segment: null,
      userIdCount: 1,
      subscriberIdCount: 0,
      specificEmailCount: 2,
    });
    expect(JSON.stringify(details)).not.toContain('example.com');
    expect(JSON.stringify(details)).not.toContain('u1');
  });

  it('sends nothing when the audit write fails', async () => {
    h.audit.mockRejectedValue(new Error('audit down'));

    await expect(call(sendHandler, 'POST')).rejects.toThrow('audit down');

    expect(h.sendToQueue).not.toHaveBeenCalled();
  });
});

describe('POST /api/admin/email/jobs/:id/clone', () => {
  it('records email.job.cloned for the new job', async () => {
    const { res } = await call(cloneHandler, 'POST');

    expect(res._getStatusCode()).toBe(201);
    expect(h.audit).toHaveBeenCalledTimes(1);
    expect(h.audit.mock.calls[0][1]).toMatchObject({
      action: 'email.job.cloned',
      target: { kind: 'settings', id: 'job-2' },
      details: { sourceJobId: 'job-1' },
    });
    expect(h.create.mock.invocationCallOrder[0]).toBeLessThan(h.audit.mock.invocationCallOrder[0]);
  });

  it('copies the variables and computed variables', async () => {
    const computedVariables = [{ key: 'ends', kind: 'offerEndsAt', offsetHours: 48 }];
    h.findById.mockResolvedValue({ ...draftJob, variables: { promo: 'X' }, computedVariables });

    await call(cloneHandler, 'POST');

    expect(h.create.mock.calls[0][0]).toMatchObject({ variables: { promo: 'X' }, computedVariables });
  });

  it("leaves the source job's web version token behind, so the copy gets its own", async () => {
    h.findById.mockResolvedValue({ ...draftJob, webVersionToken: 'AbCdEfGhIjKlMnOpQrStUv' });

    await call(cloneHandler, 'POST');

    expect(h.create.mock.calls[0][0]).not.toHaveProperty('webVersionToken');
  });

  it('copies the newsletter issue without its id or coverage, so history lists the issue once', async () => {
    const issue = { subject: 'Hi', title: 'A title' };
    h.findById.mockResolvedValue({ ...draftJob, newsletter: { issueId: 'issue-1', coverage: [] } });
    h.findNewsletterIssue.mockResolvedValue(issue);

    await call(cloneHandler, 'POST');

    expect(h.findNewsletterIssue).toHaveBeenCalledWith('job-1');
    expect(h.create.mock.calls[0][0].newsletter).toEqual({ issue });
  });

  it('gives the copy no newsletter when the source campaign stored no issue', async () => {
    h.findById.mockResolvedValue({ ...draftJob, newsletter: { issueId: 'issue-1' } });

    await call(cloneHandler, 'POST');

    expect(h.create.mock.calls[0][0]).not.toHaveProperty('newsletter');
  });
});

describe('POST /api/admin/email/jobs/:id/schedule', () => {
  it('records email.job.scheduled after the status update', async () => {
    const scheduledAt = new Date(Date.now() + 3_600_000).toISOString();

    const { res } = await call(scheduleHandler, 'POST', { scheduledAt });

    expect(res._getStatusCode()).toBe(200);
    expect(h.audit).toHaveBeenCalledTimes(1);
    expect(h.audit.mock.calls[0][1]).toMatchObject({
      action: 'email.job.scheduled',
      target: { kind: 'settings', id: 'job-1', displayName: 'Launch' },
      details: { scheduledAt },
    });
    expect(h.claimForSchedule.mock.invocationCallOrder[0]).toBeLessThan(h.audit.mock.invocationCallOrder[0]);
  });
});

describe('POST /api/admin/email/jobs/:id/cancel', () => {
  it('records email.job.cancelled with the cancelled count', async () => {
    h.findById.mockResolvedValue({ ...draftJob, status: 'queued', cancelledCount: 0 });

    const { res } = await call(cancelHandler, 'POST');

    expect(res._getStatusCode()).toBe(200);
    expect(h.audit).toHaveBeenCalledTimes(1);
    expect(h.audit.mock.calls[0][1]).toMatchObject({
      action: 'email.job.cancelled',
      target: { kind: 'settings', id: 'job-1', displayName: 'Launch' },
      details: { cancelledCount: 3, wholeJob: true },
    });
    expect(h.update.mock.invocationCallOrder[0]).toBeLessThan(h.audit.mock.invocationCallOrder[0]);
    expect(h.update.mock.calls[0][0]).not.toHaveProperty('cancelledCount');
    expect(h.reconcile).toHaveBeenCalledWith('job-1');
    expect(h.update.mock.invocationCallOrder[0]).toBeLessThan(h.reconcile.mock.invocationCallOrder[0]);
  });

  const scheduledJob = {
    ...draftJob,
    status: 'scheduled',
    overallStatus: 'draft',
    updatedAt: new Date('2030-01-01T00:00:00Z'),
  };

  const expectInFlightCancel = () => {
    expect(h.update).toHaveBeenCalledExactlyOnceWith({ id: 'job-1', status: 'cancelled', overallStatus: 'partial' });
    expect(h.reconcile).toHaveBeenCalledExactlyOnceWith('job-1');
    expect(h.update.mock.invocationCallOrder[0]).toBeLessThan(h.reconcile.mock.invocationCallOrder[0]);
    expect(h.audit).toHaveBeenCalledTimes(1);
  };

  const expectNothingCancelled = () => {
    expect(h.update).not.toHaveBeenCalled();
    expect(h.cancelPendingAttempts).not.toHaveBeenCalled();
    expect(h.reconcile).not.toHaveBeenCalled();
    expect(h.audit).not.toHaveBeenCalled();
  };

  it('returns a scheduled campaign that never started to draft', async () => {
    h.findById.mockResolvedValue(scheduledJob);

    const { res } = await call(cancelHandler, 'POST');

    expect(res._getStatusCode()).toBe(200);
    expect(res._getJSONData()).toMatchObject({
      success: true,
      message: 'Cancelled the schedule and returned the campaign to draft',
      cancelledCount: 0,
    });
    expect(h.transitionStatus).toHaveBeenCalledExactlyOnceWith('job-1', 'scheduled', 'draft', scheduledJob.updatedAt, [
      'scheduledAt',
      'confirmedRecipientCount',
    ]);
    expect(h.update).not.toHaveBeenCalled();
    expect(h.cancelPendingAttempts).not.toHaveBeenCalled();
    expect(h.reconcile).not.toHaveBeenCalled();
    expect(h.audit).toHaveBeenCalledTimes(1);
    expect(h.audit.mock.calls[0][1]).toMatchObject({
      action: 'email.job.cancelled',
      summary: `cancelled the schedule of email job ${scheduledJob.name}`,
      details: { cancelledCount: 0, wholeJob: true, returnedToDraft: true },
    });
  });

  it.each([
    ['the scheduler queues the campaign', { status: 'queued' }],
    ['a manual send claims the campaign', { overallStatus: 'sending' }],
  ])('stops the send when %s first', async (_label, state) => {
    h.transitionStatus.mockResolvedValue(false);
    h.findById.mockResolvedValueOnce(scheduledJob).mockResolvedValueOnce({ ...scheduledJob, ...state });

    const { res } = await call(cancelHandler, 'POST');

    expect(res._getStatusCode()).toBe(200);
    expectInFlightCancel();
  });

  it.each([
    ['409 when the campaign was edited but is still scheduled', scheduledJob, 409],
    ['400 when the schedule was already cancelled', { ...scheduledJob, status: 'draft' }, 400],
    ['404 when the campaign was deleted', null, 404],
  ])('answers %s, without cancelling anything', async (_label, reread, statusCode) => {
    h.transitionStatus.mockResolvedValue(false);
    h.findById.mockResolvedValueOnce(scheduledJob).mockResolvedValueOnce(reread);

    await expect(call(cancelHandler, 'POST')).rejects.toMatchObject({ statusCode });

    expectNothingCancelled();
  });

  it.each([
    ['a scheduled campaign with a send under way', { status: 'scheduled', overallStatus: 'sending' }],
    ['a processing campaign', { status: 'processing', overallStatus: 'draft' }],
  ])('marks %s cancelled and partial', async (_label, state) => {
    h.findById.mockResolvedValue({ ...scheduledJob, ...state });

    await call(cancelHandler, 'POST');

    expect(h.transitionStatus).not.toHaveBeenCalled();
    expectInFlightCancel();
  });

  it('leaves the status alone when cancelling chosen recipients', async () => {
    h.findById.mockResolvedValue(scheduledJob);

    await call(cancelHandler, 'POST', { recipientIds: ['r1'] });

    expect(h.cancelPendingAttempts).toHaveBeenCalledWith('job-1', ['r1']);
    expect(h.transitionStatus).not.toHaveBeenCalled();
    expect(h.update).not.toHaveBeenCalled();
    expect(h.reconcile).toHaveBeenCalledWith('job-1');
  });
});

describe('PUT /api/admin/email/jobs/:id', () => {
  it('records email.job.updated with the changed field names only', async () => {
    const { res } = await call(updateHandler, 'PUT', { name: 'Renamed', subject: 'New subject' });

    expect(res._getStatusCode()).toBe(200);
    expect(h.audit).toHaveBeenCalledTimes(1);
    expect(h.audit.mock.calls[0][1]).toMatchObject({
      action: 'email.job.updated',
      target: { kind: 'settings', id: 'job-1' },
      details: { updatedFields: ['name', 'subject'] },
    });
    expect(h.updateIfCurrent.mock.invocationCallOrder[0]).toBeLessThan(h.audit.mock.invocationCallOrder[0]);
  });

  it('answers 409 and does not audit an edit when the checked campaign state is stale', async () => {
    h.updateIfCurrent.mockResolvedValueOnce(null);

    await expect(call(updateHandler, 'PUT', { subject: 'New subject' })).rejects.toMatchObject({ statusCode: 409 });
    expect(h.updateIfCurrent).toHaveBeenCalledExactlyOnceWith(draftJob, { subject: 'New subject' }, []);
    expect(h.update).not.toHaveBeenCalled();
    expect(h.audit).not.toHaveBeenCalled();
  });

  it('clears a stored subject override when sent an empty subject', async () => {
    await call(updateHandler, 'PUT', { subject: '' });

    expect(h.updateIfCurrent.mock.calls[0][1]).toMatchObject({ subject: '' });
  });

  it('changes the template and takes its category', async () => {
    const templateId = 'a'.repeat(24);
    h.findTemplate.mockResolvedValue({ id: templateId, category: 'marketing' });

    await call(updateHandler, 'PUT', { templateId });

    expect(h.findTemplate).toHaveBeenCalledWith(templateId);
    expect(h.updateIfCurrent.mock.calls[0][1]).toMatchObject({ templateId, category: 'marketing' });
    expect(h.audit.mock.calls[0][1]).toMatchObject({
      details: { updatedFields: ['templateId'] },
    });
  });

  it('answers 404 for a missing template, and rejects a malformed id, without saving', async () => {
    h.findTemplate.mockResolvedValue(null);
    await expect(call(updateHandler, 'PUT', { templateId: 'b'.repeat(24) })).rejects.toThrow('Template not found');
    await expect(call(updateHandler, 'PUT', { templateId: 'tpl-2' })).rejects.toThrow('Invalid request body');
    expect(h.update).not.toHaveBeenCalled();
    expect(h.updateIfCurrent).not.toHaveBeenCalled();
  });

  it('refuses subject and variable edits while a started campaign is queued or processing', async () => {
    for (const status of ['queued', 'processing']) {
      h.findById.mockResolvedValue({ ...draftJob, status });
      await expect(call(updateHandler, 'PUT', { subject: 'New subject' })).rejects.toThrow(
        'Cannot change the subject or variables while the campaign is being sent'
      );
      await expect(call(updateHandler, 'PUT', { variables: { promoCode: 'SAVE10' } })).rejects.toThrow(
        'Cannot change the subject or variables'
      );
      await expect(
        call(updateHandler, 'PUT', { computedVariables: [{ key: 'offerEnds', kind: 'offerEndsAt', offsetHours: 24 }] })
      ).rejects.toThrow('Cannot change the subject or variables');
    }
    expect(h.update).not.toHaveBeenCalled();
    expect(h.updateIfCurrent).not.toHaveBeenCalled();
  });

  it('still accepts subject edits on a scheduled campaign', async () => {
    h.findById.mockResolvedValue({ ...draftJob, status: 'scheduled' });

    await call(updateHandler, 'PUT', { subject: 'New subject' });

    expect(h.updateIfCurrent.mock.calls[0][1]).toMatchObject({ subject: 'New subject' });
  });

  it('refuses a template change on a scheduled campaign', async () => {
    h.findById.mockResolvedValue({ ...draftJob, status: 'scheduled' });

    await expect(call(updateHandler, 'PUT', { templateId: 'c'.repeat(24) })).rejects.toThrow(
      'Cancel the schedule to change the template'
    );
    expect(h.findTemplate).not.toHaveBeenCalled();
    expect(h.update).not.toHaveBeenCalled();
    expect(h.updateIfCurrent).not.toHaveBeenCalled();
  });

  it('saves variables and computed variables', async () => {
    const computedVariables = [{ key: 'ends', kind: 'offerEndsAt', offsetHours: 48 }];

    await call(updateHandler, 'PUT', { variables: { promoCode: 'SAVE10' }, computedVariables });

    expect(h.updateIfCurrent.mock.calls[0][1]).toMatchObject({ variables: { promoCode: 'SAVE10' }, computedVariables });
  });

  it.each([
    ['a dotted key', { variables: { 'a.b': 'x' } }],
    ['a non-object', { variables: ['x'] }],
    ['zero hours', { computedVariables: [{ key: 'ends', kind: 'offerEndsAt', offsetHours: 0 }] }],
    ['fractional hours', { computedVariables: [{ key: 'ends', kind: 'offerEndsAt', offsetHours: 1.5 }] }],
  ])('rejects %s without saving', async (_label, body) => {
    await expect(call(updateHandler, 'PUT', body)).rejects.toThrow('Invalid request body');
    expect(h.update).not.toHaveBeenCalled();
    expect(h.updateIfCurrent).not.toHaveBeenCalled();
  });

  it('names the failing field in the 400 message', async () => {
    await expect(call(updateHandler, 'PUT', { variables: { 'a.b': 'x' } })).rejects.toThrow(
      /^Invalid request body: variables/
    );
  });

  it('leaves unchanged subject and variables out of the write and the audit', async () => {
    const computedVariables = [{ key: 'ends', kind: 'offerEndsAt', offsetHours: 48 }];
    h.findById.mockResolvedValue({
      ...draftJob,
      variables: new Map([['promoCode', 'SAVE10']]),
      computedVariables,
    });

    await call(updateHandler, 'PUT', {
      name: 'Renamed',
      subject: 'Hi',
      variables: { promoCode: 'SAVE10' },
      computedVariables,
    });

    expect(h.update).toHaveBeenCalledWith({ id: 'job-1', name: 'Renamed' });
    expect(h.audit.mock.calls[0][1]).toMatchObject({ details: { updatedFields: ['name'] } });
  });

  it('keeps a content save that lands after an overlapping rename read the job', async () => {
    const readByRename = { ...draftJob, subject: 'Old' };
    let stored: Record<string, unknown> = { ...readByRename };
    const write = (changes: Record<string, unknown>) => {
      stored = { ...stored, ...changes };
      return stored;
    };
    h.update.mockImplementation(async (changes: Record<string, unknown>) => write(changes));
    h.updateIfCurrent.mockImplementation(async (_existing: unknown, changes: Record<string, unknown>) =>
      write(changes)
    );

    h.findById.mockResolvedValueOnce({ ...stored });
    await call(updateHandler, 'PUT', { subject: 'New' });
    h.findById.mockResolvedValueOnce(readByRename);
    await call(updateHandler, 'PUT', { name: 'Renamed', subject: 'Old' });

    expect(stored).toMatchObject({ name: 'Renamed', subject: 'New' });
  });

  it('rejects a computed key that a stored variable already uses', async () => {
    h.findById.mockResolvedValue({ ...draftJob, variables: new Map([['ends', 'x']]) });

    await expect(
      call(updateHandler, 'PUT', { computedVariables: [{ key: 'ends', kind: 'offerEndsAt', offsetHours: 1 }] })
    ).rejects.toThrow('both as a value and as a computed rule: ends');
    expect(h.update).not.toHaveBeenCalled();
    expect(h.updateIfCurrent).not.toHaveBeenCalled();
  });
});
