import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  findJob: vi.fn(),
  updateJob: vi.fn(),
  ensureToken: vi.fn(),
  findTemplate: vi.fn(),
  createAttempt: vi.fn(),
  resolveFromFilter: vi.fn(),
  sqsSend: vi.fn(),
}));

vi.mock('@bike4mind/database', () => ({
  emailJobRepository: { findById: h.findJob, update: h.updateJob, ensureWebVersionToken: h.ensureToken },
  emailTemplateRepository: { findById: h.findTemplate },
  emailSendAttemptRepository: { create: h.createAttempt },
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

const run = (payload: Record<string, unknown>) =>
  dispatch({ Records: [{ body: JSON.stringify({ jobId: 'job-1', ...payload }) }] } as never, {} as never);

const recipient = (email: string) => ({ id: `id-${email}`, type: 'user' as const, email });

beforeEach(() => {
  vi.clearAllMocks();
  h.findJob.mockResolvedValue({
    id: 'job-1',
    templateId: 'tpl-1',
    category: 'newsletter',
    recipientFilter: { segment: 'internal_staff' },
    recipientCount: 0,
  });
  h.findTemplate.mockResolvedValue({ id: 'tpl-1' });
  h.createAttempt.mockImplementation(async (input: Record<string, unknown>) => ({ id: 'attempt-1', ...input }));
  h.sqsSend.mockResolvedValue({});
});

describe('emailJobOrchestrator staff-only restriction', () => {
  it('fails the run and creates no attempts when a final recipient is outside the staff domains', async () => {
    h.resolveFromFilter.mockResolvedValue([recipient('ann@staff.example'), recipient('bob@outside.example')]);

    await run({ staffOnly: true });

    expect(h.createAttempt).not.toHaveBeenCalled();
    expect(h.sqsSend).not.toHaveBeenCalled();
    expect(h.updateJob).toHaveBeenLastCalledWith({ id: 'job-1', status: 'failed', overallStatus: 'failed' });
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

  it('sends when every final recipient is on a staff domain', async () => {
    h.resolveFromFilter.mockResolvedValue([recipient('ann@staff.example')]);

    await run({ staffOnly: true });

    expect(h.createAttempt).toHaveBeenCalledTimes(1);
    expect(h.sqsSend).toHaveBeenCalledTimes(1);
  });

  it('sends to anyone when the send was authorized for a broad audience', async () => {
    h.resolveFromFilter.mockResolvedValue([recipient('bob@outside.example')]);

    await run({});

    expect(h.createAttempt).toHaveBeenCalledTimes(1);
  });
});
