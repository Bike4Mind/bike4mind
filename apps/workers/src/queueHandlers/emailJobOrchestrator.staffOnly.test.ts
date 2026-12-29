import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  findJob: vi.fn(),
  findSendable: vi.fn(),
  updateJob: vi.fn(),
  markOrchestrationProcessing: vi.fn(),
  failOrchestration: vi.fn(),
  ensureToken: vi.fn(),
  createCandidate: vi.fn(),
  findTemplate: vi.fn(),
  createAttempt: vi.fn(),
  findOrCreateTestAttempt: vi.fn(),
  resolveFromFilter: vi.fn(),
  sqsSend: vi.fn(),
  gearLinks: vi.fn(),
}));

vi.mock('@bike4mind/database', () => ({
  emailJobRepository: {
    findById: h.findJob,
    findSendable: h.findSendable,
    update: h.updateJob,
    markOrchestrationProcessing: h.markOrchestrationProcessing,
    failOrchestration: h.failOrchestration,
    ensureWebVersionToken: h.ensureToken,
    createWebVersionCandidate: h.createCandidate,
  },
  emailTemplateRepository: { findById: h.findTemplate },
  emailSendAttemptRepository: { create: h.createAttempt, findOrCreateTestAttempt: h.findOrCreateTestAttempt },
}));
vi.mock('@bike4mind/server-utils/email/emailRecipients', () => ({
  configuredInternalStaffDomains: () => ['staff.example'],
  filterUnsubscribed: async (recipients: unknown[]) => recipients,
  resolveRecipientsForUserIds: vi.fn(),
  resolveRecipientsFromFilter: h.resolveFromFilter,
}));
vi.mock('@bike4mind/server-utils/queueHandlers/utils', () => ({
  dispatchWithLogger:
    (fn: (event: unknown, context: unknown, logger: unknown) => Promise<unknown>) =>
    (event: unknown, context: unknown) =>
      fn(event, context, { info: vi.fn(), error: vi.fn(), updateMetadata: vi.fn() }),
}));
vi.mock('@bike4mind/server-utils/gearPromotions/campaignPools', () => ({ campaignBonusVariables: h.gearLinks }));
vi.mock('sst', () => ({ Resource: { emailBatchQueue: { url: 'queue://emailBatchQueue' } } }));
vi.mock('@aws-sdk/client-sqs', () => ({
  SQSClient: class {
    send = h.sqsSend;
  },
  SendMessageBatchCommand: class {
    constructor(readonly input: unknown) {}
  },
}));

import { dispatch } from './emailJobOrchestrator';

const run = (payload: Record<string, unknown>, messageId = 'message-1') =>
  dispatch({ Records: [{ messageId, body: JSON.stringify({ jobId: 'job-1', ...payload }) }] } as never, {} as never);

const recipient = (email: string) => ({ id: `id-${email}`, type: 'user' as const, email });
const testRun = {
  id: '987f350e-9a9d-4fcc-9af6-d3731e87da15',
  requestedAt: '2026-03-01T10:00:00.000Z',
  jobUpdatedAt: '2026-03-01T09:59:00.000Z',
};
const manualTest = { testMode: true, testRun, testRecipients: ['me@staff.example'] };

beforeEach(() => {
  vi.clearAllMocks();
  h.findJob.mockResolvedValue({
    id: 'job-1',
    templateId: 'tpl-1',
    category: 'newsletter',
    recipientFilter: { segment: 'internal_staff' },
    recipientCount: 0,
  });
  h.findTemplate.mockResolvedValue({ id: 'tpl-1', subject: 'Hello {{userFirstName}}', htmlContent: '<p>Hi</p>' });
  h.findSendable.mockResolvedValue({ id: 'job-1', status: 'draft' });
  h.findOrCreateTestAttempt.mockImplementation(async (id: string) => ({ id }));
  h.createAttempt.mockImplementation(async (input: Record<string, unknown>) => ({
    id: `attempt-${h.createAttempt.mock.calls.length}`,
    ...input,
  }));
  h.createCandidate.mockResolvedValue('candidate-1');
  h.markOrchestrationProcessing.mockResolvedValue(true);
  h.sqsSend.mockResolvedValue({});
});

describe('emailJobOrchestrator staff-only restriction', () => {
  it('fails the run and creates no attempts when a final recipient is outside the staff domains', async () => {
    h.resolveFromFilter.mockResolvedValue([recipient('ann@staff.example'), recipient('bob@outside.example')]);

    await run({ staffOnly: true });

    expect(h.createAttempt).not.toHaveBeenCalled();
    expect(h.sqsSend).not.toHaveBeenCalled();
    expect(h.failOrchestration).toHaveBeenLastCalledWith('job-1', undefined, false);
  });

  it('gives a job without a web version token one before any attempt is created', async () => {
    h.resolveFromFilter.mockResolvedValue([recipient('ann@staff.example')]);
    h.ensureToken.mockImplementation(async () => {
      expect(h.createAttempt).not.toHaveBeenCalled();
      return 'tok';
    });

    await run({ staffOnly: true });

    expect(h.ensureToken).toHaveBeenCalledWith('job-1');
    expect(h.createAttempt).toHaveBeenCalledTimes(1);
  });

  it('leaves the token of a job that has one alone', async () => {
    h.findJob.mockResolvedValue({ id: 'job-1', templateId: 'tpl-1', webVersionToken: 'existing', recipientCount: 0 });
    h.resolveFromFilter.mockResolvedValue([recipient('ann@staff.example')]);

    await run({ staffOnly: true });

    expect(h.ensureToken).not.toHaveBeenCalled();
  });

  it.each([true, false])('records whether a refused run was a test (%s)', async testMode => {
    h.resolveFromFilter.mockResolvedValue([recipient('bob@outside.example')]);

    await run({ staffOnly: true, testMode, testRecipients: ['bob@outside.example'] });

    expect(h.failOrchestration).toHaveBeenLastCalledWith('job-1', undefined, testMode);
  });

  it.each([true, false])('records whether a run that threw was a test (%s)', async testMode => {
    h.resolveFromFilter.mockRejectedValue(new Error('no staff domains'));

    await expect(run({ testMode, testRecipients: ['me@staff.example'] })).rejects.toThrow('no staff domains');

    expect(h.failOrchestration).toHaveBeenLastCalledWith('job-1', undefined, testMode);
  });

  it('skips a test message from before the newsletter was rewritten', async () => {
    h.findJob.mockResolvedValue({ id: 'job-1', templateId: 'tpl-1', newsletterRevision: 'newer' });

    await run({ testMode: true });

    expect(h.markOrchestrationProcessing).not.toHaveBeenCalled();
    expect(h.createAttempt).not.toHaveBeenCalled();
    expect(h.sqsSend).not.toHaveBeenCalled();
  });

  it('skips a message if the newsletter is rewritten while the template is loading', async () => {
    h.markOrchestrationProcessing.mockResolvedValueOnce(false);

    await run({});

    expect(h.markOrchestrationProcessing).toHaveBeenCalledWith('job-1', undefined);
    expect(h.createAttempt).not.toHaveBeenCalled();
    expect(h.sqsSend).not.toHaveBeenCalled();
  });

  it('sends when every final recipient is on a staff domain', async () => {
    h.resolveFromFilter.mockResolvedValue([recipient('ann@staff.example')]);

    await run({ staffOnly: true });

    expect(h.createAttempt).toHaveBeenCalledTimes(1);
    expect(h.createAttempt).toHaveBeenCalledWith(expect.objectContaining({ isStaffOnly: true }));
    expect(h.sqsSend).toHaveBeenCalledTimes(1);
  });

  it('sends to anyone when the send was authorized for a broad audience', async () => {
    h.resolveFromFilter.mockResolvedValue([recipient('bob@outside.example')]);

    await run({});

    expect(h.createAttempt).toHaveBeenCalledTimes(1);
    expect(h.createAttempt).toHaveBeenCalledWith(expect.objectContaining({ isStaffOnly: false }));
  });
});

describe('emailJobOrchestrator test runs', () => {
  it.each([
    ['an audience-free test', { ...manualTest, audienceFreeTest: true }],
    ['a test-mode send', manualTest],
  ])("sends %s without changing the job's status or recipient count", async (_label, payload) => {
    h.resolveFromFilter.mockResolvedValue([recipient('ann@staff.example')]);

    await run(payload);

    expect(h.findOrCreateTestAttempt).toHaveBeenCalledExactlyOnceWith(
      expect.any(String),
      expect.objectContaining({ isTestEmail: true, testRequestedAt: new Date(testRun.requestedAt) })
    );
    expect(h.sqsSend).toHaveBeenCalledTimes(1);
    expect(h.markOrchestrationProcessing).not.toHaveBeenCalled();
    expect(h.updateJob).not.toHaveBeenCalled();
    expect(h.failOrchestration).not.toHaveBeenCalled();
    expect(h.ensureToken).not.toHaveBeenCalled();
  });

  it('reuses attempt IDs on a retry after a partial batch queue failure', async () => {
    h.resolveFromFilter.mockResolvedValue([recipient('ann@staff.example')]);
    h.sqsSend.mockResolvedValueOnce({ Failed: [{ Id: 'batch-1' }] });

    await expect(run(manualTest)).rejects.toThrow('Failed to enqueue 1 manual test batch');
    await run(manualTest, 'replayed-message');

    expect(h.findOrCreateTestAttempt).toHaveBeenCalledTimes(2);
    expect(h.findOrCreateTestAttempt.mock.calls[1][0]).toBe(h.findOrCreateTestAttempt.mock.calls[0][0]);
    expect(h.failOrchestration).not.toHaveBeenCalled();
  });

  it('skips a queued manual test when the checked job changed or a real run claimed it', async () => {
    h.resolveFromFilter.mockResolvedValue([recipient('ann@staff.example')]);
    h.findSendable.mockResolvedValue(null);

    await run(manualTest);

    expect(h.findSendable).toHaveBeenCalledExactlyOnceWith('job-1', new Date(testRun.jobUpdatedAt));
    expect(h.findOrCreateTestAttempt).not.toHaveBeenCalled();
    expect(h.sqsSend).not.toHaveBeenCalled();
  });

  it('refuses outside addresses without failing the campaign', async () => {
    h.resolveFromFilter.mockResolvedValue([recipient('ann@staff.example')]);
    await run({ ...manualTest, staffOnly: true, testRecipients: ['outside@example.com'] });
    expect(h.findOrCreateTestAttempt).not.toHaveBeenCalled();
    expect(h.failOrchestration).not.toHaveBeenCalled();
    expect(h.sqsSend).not.toHaveBeenCalled();
  });

  it('handles an empty scheduled test as a claimed run', async () => {
    h.resolveFromFilter.mockResolvedValue([]);
    await run({ testMode: true, testRecipients: ['me@staff.example'], triggeredBy: 'scheduler' });
    expect(h.markOrchestrationProcessing).toHaveBeenCalledWith('job-1', undefined);
    expect(h.updateJob).toHaveBeenCalledWith(expect.objectContaining({ status: 'completed' }));
  });

  it('leaves the job as it was when a test has nobody to send to', async () => {
    h.resolveFromFilter.mockResolvedValue([]);

    await run({ ...manualTest, audienceFreeTest: true });

    expect(h.findOrCreateTestAttempt).not.toHaveBeenCalled();
    expect(h.updateJob).not.toHaveBeenCalled();
  });

  it('marks a real run as processing and counts its recipients', async () => {
    h.resolveFromFilter.mockResolvedValue([recipient('ann@staff.example')]);

    await run({});

    expect(h.markOrchestrationProcessing).toHaveBeenCalledWith('job-1', undefined);
    expect(h.updateJob).toHaveBeenCalledWith({ id: 'job-1', recipientCount: 1 });
  });
});

describe('emailJobOrchestrator web version snapshot', () => {
  it('freezes one candidate and links only outside recipients in a mixed run', async () => {
    const startedAt = new Date('2026-03-01T10:00:00Z');
    h.findJob.mockResolvedValue({ id: 'job-1', templateId: 'tpl-1', variables: { offer: 'Sale' }, startedAt });
    h.resolveFromFilter.mockResolvedValue([
      recipient('ann@staff.example'),
      recipient('bob@outside.example'),
      recipient('carol@outside.example'),
    ]);

    await run({});

    expect(h.createCandidate).toHaveBeenCalledExactlyOnceWith(
      'job-1',
      expect.objectContaining({
        subject: 'Hello {{userFirstName}}',
        htmlContent: '<p>Hi</p>',
        variables: expect.objectContaining({ offer: 'Sale', userFirstName: 'there', userEmail: '' }),
        sentAt: startedAt,
      })
    );
    expect(h.createCandidate.mock.invocationCallOrder[0]).toBeLessThan(h.createAttempt.mock.invocationCallOrder[0]);
    expect(h.createAttempt).toHaveBeenCalledTimes(3);
    expect(h.createAttempt.mock.calls[0][0]).toMatchObject({ isStaffOnly: false, webVersionCandidateId: null });
    expect(h.createAttempt.mock.calls[1][0]).toMatchObject({ webVersionCandidateId: 'candidate-1' });
    expect(h.createAttempt.mock.calls[2][0]).toMatchObject({ webVersionCandidateId: 'candidate-1' });
    expect(h.createAttempt.mock.calls[1][0]).not.toHaveProperty('webVersionCandidate');
  });

  it("freezes the campaign's bonus links and deadlines into the snapshot", async () => {
    vi.stubEnv('APP_URL', 'https://app.example.com');
    h.gearLinks.mockResolvedValue({
      gearLinks: { gearLink: 'https://app.example.com/gears?gear=spring' },
      deadlines: { bonusEndsAt: 'Monday, December 21, 2026, 12:00 PM CT' },
    });
    h.resolveFromFilter.mockResolvedValue([recipient('bob@outside.example')]);

    await run({});
    vi.unstubAllEnvs();

    expect(h.gearLinks).toHaveBeenCalledWith({ channel: 'email', id: 'job-1' }, 'https://app.example.com');
    expect(h.createCandidate).toHaveBeenCalledWith(
      'job-1',
      expect.objectContaining({
        variables: expect.objectContaining({
          gearLink: 'https://app.example.com/gears?gear=spring',
          bonusEndsAt: 'Monday, December 21, 2026, 12:00 PM CT',
        }),
      })
    );
  });

  it.each([
    ['a staff-only run', { staffOnly: true }],
    ['a test run', { testMode: true, testRecipients: ['me@staff.example'] }],
  ])('writes no snapshot for %s', async (_label, payload) => {
    h.resolveFromFilter.mockResolvedValue([recipient('ann@staff.example')]);

    await run(payload);

    expect(h.createAttempt).toHaveBeenCalled();
    expect(h.createAttempt.mock.calls[0][0]).toMatchObject({ webVersionCandidateId: null });
    expect(h.createCandidate).not.toHaveBeenCalled();
  });
});
